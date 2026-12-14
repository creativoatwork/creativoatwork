# Experiment 001 — storage isolation and authorization audit

**Read-only audit. Nothing provisioned, no API enabled, no IAM changed, no billing changed.**
**Supersedes** `docs/experiment-001-final-spec.md` §1.2 and §2 where they differ.

Two defects were found in the previous design. Both are the same class of mistake: a permission was
described as enforcing a boundary it does not enforce.

---

## 1. Checkpoint ownership — the claim was not enforceable as written

### 1.1 What the design actually says

`roles/storage.objectUser` bound on the checkpoint bucket grants object-level create, read, list, update
and delete **on every object in that bucket**. There is no per-object or per-prefix restriction in the
binding itself.

So the statement "the worker may delete its own checkpoints" is only true because there is exactly one
worker. It is not enforced by ownership; it is enforced by arithmetic.

| Question | Answer |
|---|---|
| Can multiple worker identities or processes access the same checkpoint bucket? | **In Experiment 001: no.** Exactly one principal has any object-level binding (the worker SA). The operator has `storage.admin` on the project, which is intended and is not the worker. |
| Can one worker delete another worker's checkpoint? | **Today: there is no second worker, so the question is latent.** The moment a second worker is bound to the same bucket — a blue/green replacement, a parallel task worker, a re-provisioned VM whose SA was not removed — **yes, unrestricted.** |
| Is isolation enforced by IAM, managed folders, separate buckets, or naming? | **By exactly one binding, and by one bucket per application.** Object names (`checkpoints/<taskId>/…`) are a convention and enforce nothing. Cross-*application* isolation is real (separate buckets). Cross-*worker* isolation is incidental. |
| Can a compromised worker modify or delete another worker's recovery state? | With one binding, only its own. With two, both freely. |

**The claim in the documents was too strong and is now corrected.** The honest statement is: *one
application, one checkpoint bucket, one worker binding — the bucket is single-tenant by construction.*

### 1.2 The smallest secure correction

Two options, both $0, both enforced by IAM rather than by naming:

| Option | Mechanism | Cost | Operational implication |
|---|---|---|---|
| **Managed folders** (preferred) | `workers/<workerId>/` as a GCS managed folder; bind `objectUser` **on the folder**, not the bucket | $0 | Requires `storage.managedFolders.create` for setup; one binding per worker; must remove the binding when a worker is decommissioned |
| **IAM condition on object name** | Bind `objectUser` with a CEL condition `resource.name.startsWith("projects/_/buckets/<bucket>/objects/workers/<workerId>/")` | $0 | No managed-folder support needed; conditions on `resource.name` are supported for object permissions; the prefix is part of the security boundary, so changing the layout becomes an IAM change |
| Separate bucket per worker | One bucket per worker | $0 (storage is per-GiB) | Correct but heavy: buckets multiply with restarts, cleanup must enumerate them, and bucket quota becomes a concern at scale |

**Recommendation.** Keep the experiment as designed — **one worker, one bucket** — and make the
single-tenancy an **asserted precondition** rather than an assumption:

```bash
# Run before S3 and again at S10. Must show exactly the worker SA and nothing else.
gcloud storage buckets get-iam-policy gs://dam-exp-ckpt-$EXP_PROJECT --format=json \
  | jq -r '.bindings[] | "\(.role) -> \(.members[])"'
```

A reconciler or supervisor that binds a second worker to an existing bucket is a bug; the assertion
turns it into a visible one.

For production, adopt **managed folders** (or the prefix condition) at the moment a second worker per
application becomes possible — not before, because with one worker it adds a moving part that protects
nothing.

### 1.3 What the audit can and cannot test

| Property | Tested? |
|---|---|
| A checkpoint sealed for worker A is refused when opened for worker B | **Yes — `tests/checkpoint-evidence.test.ts`, 10 tests** |
| A checkpoint whose payload was altered after sealing is refused | **Yes** |
| A checkpoint resealed with an attacker's key is refused | **Yes** |
| A replayed older attempt is refused | **Yes** |
| **A worker cannot delete another worker's checkpoint** | **Unverified — IAM, requires cloud + two workers.** Not claimed anywhere. |

The envelope detects *forgery and attribution errors*. It cannot prevent *deletion*: that is IAM's job,
and IAM is only as good as the binding count. The two mechanisms are complementary and neither is
optional.

### 1.4 One more consequence worth stating

A compromised worker **can still destroy its own checkpoint**. The consequence is bounded: the control
plane refuses to resume from a forge, and the task re-runs from the previous checkpoint or from the
branch, costing an attempt. That is an availability cost inside one application, not a security failure —
and it is the honest limit of a design where the worker writes its own recovery state.

---

## 2. Evidence bucket — the previous guarantee was also too strong

### 2.1 What `roles/storage.objectCreator` actually grants

| Permission | Included | Consequence |
|---|---|---|
| `storage.objects.create` | **yes** | Write new objects **and replace existing ones of the same name** |
| `storage.multipartUploads.*` | likely, for large uploads | No additional reach |
| `storage.objects.get` | **no** | Cannot read |
| `storage.objects.list` | **no** | Cannot enumerate |
| `storage.objects.delete` | **no** | Cannot delete |
| `storage.objects.update` | **no** | Cannot change metadata |
| `storage.buckets.*` | **no** | Cannot change IAM, retention or configuration |

Verify the exact set before provisioning with `gcloud iam roles describe roles/storage.objectCreator` —
a read-only call. The table above is the design-relevant subset.

### 2.2 The correction: overwrite was claimed to be prevented, and it is not

`ifGenerationMatch=0` is a **request precondition chosen by the client**. The worker holds the service
account; a compromised worker issues its own request without it and replaces the object. Our harness
using the flag is not a control — it is a discipline that protects against our own bugs, not against an
adversary.

**The previous revision of this design claimed "create-only writes" as a guarantee. That was wrong**, and
the correction is structural:

| Property | Enforced by | Strength |
|---|---|---|
| Cannot read or list | No `objects.get` / `objects.list` in the role | IAM |
| Cannot delete | No `objects.delete`; plus a retention policy | IAM + bucket |
| **Cannot silently replace** | **Object versioning + retention policy** | A replacement creates a new generation; the retained original survives |
| Cannot modify metadata | No `objects.update` | IAM |
| Cannot change bucket IAM / retention | No bucket permissions | IAM |

So the evidence bucket gains **object versioning**, reversing the earlier "versioning off" decision. That
earlier reasoning — "versioning would let a writer manufacture confusing history" — was backwards: with
versioning off, a writer can replace evidence outright and leave nothing behind to compare against.

**Detection, then:** at export time the operator lists **generation counts per object name**. More than
one generation for a name that was written once is evidence of a replacement attempt. That check is part
of the export step (§3).

### 2.3 How the supervisor associates and validates evidence

Evidence written by the worker is **corroboration, not authority**, because the worker could have written
anything. Authority comes from two sources the worker cannot write:

1. **The DAM event log** — what was dispatched, to which worker, for which task and attempt.
2. **The supervisor's own record** — start/stop times, gate exit codes, the chain head it observed.

Association and checking, in order:

| Step | Mechanism |
|---|---|
| Attribution | Each record carries `applicationId`, `workerId`, `taskId`, and is chained; `verifyEvidenceChain(records, {workerId, applicationId})` rejects a record from another worker or application |
| Integrity | Per-record digest plus `prevDigest`; a removed, altered or reordered record breaks the chain (`tests/checkpoint-evidence.test.ts`, 9 tests) |
| Completeness | Sequence numbers must increase by one; a gap is a break |
| **Truncation and full replacement** | **Not detectable from the chain alone.** Requires an external anchor: the expected count and head digest, captured by the supervisor at run end and recorded **outside** the experiment project |
| Authority | The operator's transcript and the event log are the record of record; evidence is compared against them, not trusted on its own |

**What this means for Experiment 001:** the authoritative evidence is the operator's own recorded output
and the exported evidence directory with its digests, not the bucket's contents as such. The bucket is a
convenience and a tamper-detection surface.

---

## 3. Retention and cleanup — exact sequence

Run in this order. Each step has a failure condition that stops the sequence.

| # | Step | Actor | Failure condition | Consequence if skipped |
|---|---|---|---|---|
| 1 | Stop worker execution and prevent further writes: stop the VM, then delete the NAT | Operator | VM will not stop | Export races live writes; export is inconsistent |
| 2 | Export evidence to an operator-controlled destination **outside** the project | Operator, `storage.admin` | Disk full, auth error | Nothing to verify; the retention window becomes a deadline |
| 3 | Verify export completeness and integrity: object count, per-object `md5Hash`/`crc32c` against a manifest, generation count per name, chain head digest | Operator | Any mismatch | Evidence may be incomplete or replaced; **stop** |
| 4 | Remove the retention policy (`--clear-retention-period`) | Operator, `storage.admin` | Policy locked (must never be), object holds present | Bucket cannot be deleted |
| 5 | Confirm the bucket and project can be deleted: `storage rm -r` succeeds, then `projects delete` | Operator | Objects held, policy retained, lien present | Project survives, and so do the disks |
| 6 | Confirm the retained evidence is readable outside the project and its digests match | Operator | Copy unreadable | The audit trail exists only in a project you are about to delete |

### 3.1 Failure conditions that could leave resources undeleted

| Condition | Symptom | Detection | Remedy |
|---|---|---|---|
| Retention policy still set | `storage rm -r` fails with a retention error | Step 4's output | Clear the policy; it can be cleared while unlocked |
| Retention policy **locked** | Policy cannot be shortened or removed | `buckets describe` shows `retentionPolicy.isLocked: true` | **Must never happen**; if it does, project deletion is the only route, and it destroys the evidence — which is why locking is forbidden |
| Object hold (`temporaryHold` / `eventBasedHold`) | Delete blocked after retention cleared | `storage objects describe --format='value(temporaryHold,eventBasedHold)'` | Release the hold (operator, `storage.admin`) |
| Project lien | `projects delete` refuses | Error names the lien | Support must remove it |
| Worker still running | Bucket shrinks/regrows between export and delete | Step 1 verification | Stop the VM first |
| Second principal with `objectAdmin` | Evidence could vanish during the window | `buckets get-iam-policy` | Remove the binding |
| Export destination inside the project | Evidence dies with the project | Path check in step 2 | Re-export outside |

**The one condition that cannot be undone:** a locked retention policy. It is listed here so that the
prohibition has a reason attached, not just a rule.

---

## 4. Billing authorization — can the account-scoped grant be avoided?

Linking a project to a billing account requires `billing.resourceAssociations.create` on the **billing
account**. That permission exists only at account scope: there is no project-scoped equivalent, and the
console, `gcloud billing projects link`, and the API all enforce the same requirement.

So it cannot be avoided by doing the link differently. It **can** be avoided by **not being the person
who does it**:

| Approach | Verdict |
|---|---|
| **The billing-account owner links the project**; the experiment operator never holds `roles/billing.user` | **Recommended.** Technically identical, and the operator's grant list drops to the six project roles. Requires one coordination step before S1. |
| Operator holds `roles/billing.user`, links, then revokes immediately after S1 | Acceptable fallback if there is no second principal. The window is minutes; verify with `gcloud billing accounts get-iam-policy` after revocation. |
| Operator holds `roles/billing.user` for the duration | **Not recommended.** The permission can authorise spend on any project it is handed, and there is no reason to keep it once the link exists. |
| Billing administrator or organisation-level roles | **Forbidden.** Nothing in this experiment needs them. |
| Reusing an existing billable project | **Forbidden.** Violates the one-project-per-application invariant. |

If the grant is held at all: its permissions are `billing.resourceAssociations.create` and
`billing.resourceAssociations.delete` plus read access to the account; it permits associating any project
with that account; it **can affect other projects** in the sense that it can authorise spend on them, but
it grants no access to any other project's resources. It is revoked with
`gcloud billing accounts remove-iam-policy-binding` immediately after the link, and verified by listing
the account's policy.

**Revised recommendation:** have the billing owner link the project. If that is impossible, A4 becomes a
time-boxed grant that is revoked before S2, not after S10.

---

## 5. Complete authorization checklist

**Status column is the current state: everything is PENDING.** A technical GO is not authorization.

| # | Item | What it authorizes | Role / permission | Scope | Actor | Evidence required | Type | Status |
|---|---|---|---|---|---|---|---|---|
| A1 | Create `$EXP_PROJECT` | A new, disposable project | `roles/resourcemanager.projectCreator` (or an inherited equivalent the operator already holds) | Organisation/folder | Operator | `gcloud projects describe` output showing the project id, distinct from `creativoatwork-54e65` | Provisioning approval | PENDING |
| A2 | `$5` ceiling, `$2` alert | Spend up to $5 expected, alerting at $2 | `roles/billing.costsManager` or `roles/billing.admin` **to create the budget**; none to be affected by it | Billing account | Operator | `gcloud billing budgets list` showing the budget and thresholds | Spending authorization | PENDING |
| A3 | Accept two disks bill from S1 | ≈ $0.0055/hour of storage regardless of VM state | — | — | Operator | Signature on this checklist | Acknowledgement | PENDING |
| A4 | Operator roles for the experiment | Six project roles, plus a billing link (by another principal where possible) | `compute.admin`, `iap.tunnelResourceAccessor`, `compute.osAdminLogin`, `iam.serviceAccountUser`, `storage.admin`, `serviceusage.serviceAdmin`; billing link separately | `$EXP_PROJECT`; billing account for the link | Billing owner (link) / operator (project roles) | IAM policy diff on `creativoatwork-54e65` (must be empty); `get-iam-policy` on `$EXP_PROJECT` listing exactly six roles | Permission grant | PENDING |
| A5 | Worker bindings (three) | Log writing, checkpoint CRUD, evidence append | `logging.logWriter` (project); `storage.objectUser` (ckpt bucket); `storage.objectCreator` (evidence bucket) | As stated | Operator | `gcloud projects get-iam-policy` + `storage buckets get-iam-policy` showing exactly three bindings | Permission grant | PENDING |
| A6 | Unix permissions are not a sandbox | Nothing; acceptance of a limit | — | — | Operator | The phrase appears in the results file | Acknowledgement | PENDING |
| A7 | gVisor out of scope | No agent execution | — | — | Operator | G1–G8 listed as unticked in the results | Acknowledgement | PENDING |
| A8 | Derive the egress allowlist | Firewall rules with specific CIDRs | `compute.admin` (already in A4) | `$EXP_PROJECT` | Operator | CIDR list and the date `api.github.com/meta` was fetched | Security acknowledgement | PENDING |
| A9 | N6 / N7 / N8 partly unit-only | Nothing; scope limit | — | — | Operator | The results file names them as unit-tested | Acknowledgement | PENDING |
| A10 | Measure NAT billing after removal | A decision recorded from the bill | — | — | Operator | The observation, and whichever §2.1 answer it supports | Security acknowledgement | PENDING |
| A11 | Never widen a firewall rule to pass a test | Integrity of the result | — | — | Operator | The rule definitions and the fetch date recorded at S2 | Security acknowledgement | PENDING |
| A12 | Copy evidence out before deleting buckets | Local copies that outlive the project | `storage.admin` (A4) | Both buckets | Operator | Directory listing + digests in the results | Cleanup obligation | PENDING |
| A13 | Data disk does not auto-delete | Explicit deletion of 30 GiB | `compute.admin` (A4) | `$EXP_PROJECT` | Operator | Verifier output showing no disks | Cleanup obligation | PENDING |
| A14 | Delete the project within 24 h | The only true cap on spend | `roles/resourcemanager.projectDeleter` | `$EXP_PROJECT` | Operator | `gcloud projects describe` showing `DELETE_REQUESTED` or absence | Cleanup obligation | PENDING |
| A15 | Record results; update the cost model | Durable knowledge | — | — | Operator | A committed change to `docs/` | Cleanup obligation | PENDING |

### 5.1 The exact six operator roles

| Role | Why |
|---|---|
| `roles/compute.admin` | VM, disks, VPC, subnet, router, NAT, firewall |
| `roles/iap.tunnelResourceAccessor` | SSH with no external IP |
| `roles/compute.osAdminLogin` | OS Login sudo inside the VM |
| `roles/iam.serviceAccountUser` | Attach the worker SA to the VM |
| `roles/storage.admin` | Buckets, retention policy, export |
| `roles/serviceusage.serviceAdmin` | Enable the six APIs |

Plus `roles/resourcemanager.projectDeleter` for A14, and either the billing-owner link (recommended) or a
time-boxed `roles/billing.user`.

**Not granted:** owner, editor, projectIamAdmin, serviceAccountAdmin, secretmanager.*, firebase*,
datastore.*, orgadmin, billing.admin.

---

## 6. Experiment boundaries, restated

| Boundary | Value |
|---|---|
| Projects | **One new, isolated project**, `$EXP_PROJECT`. `creativoatwork-54e65` is never used, read or modified |
| VMs | **One** `e2-standard-2` in `us-central1-a`, stopped when idle |
| External IP | **None** (`--no-address`) |
| Agents | **No real coding agents, no model calls, no GitHub credentials** |
| Workload | The single `git init` + `npm install is-number` + commit script in `docs/experiment-001-plan.md` §S4 |
| Other application projects | **None.** Cross-project isolation is untested by design (§6.1) |
| Production | No changes of any kind |
| Unattended execution | **Not permitted.** The operator is present for the whole run |
| M3-B / general provisioning | Not started, not authorised |

### 6.1 Resource inventory

| Resource | Specification |
|---|---|
| Region / zone | `us-central1` / `us-central1-a` |
| VM | `e2-standard-2`, 2 vCPU / 8 GiB, no external IP, shielded boot + vTPM, serial port disabled, OS Login |
| Boot disk | 10 GiB `pd-balanced`, auto-delete |
| Data disk | 30 GiB `pd-balanced`, `auto-delete=no` |
| VPC / subnet | `dam-exp-net`, `10.20.0.0/24` |
| Cloud Router | `dam-exp-router` — no separate SKU |
| Cloud NAT | `dam-exp-nat`, auto IP, created S3/S8, deleted S6/S10 |
| Checkpoint bucket | `dam-exp-ckpt-$EXP_PROJECT`, single-tenant, worker `objectUser` |
| Evidence bucket | `dam-exp-evidence-$EXP_PROJECT`, **versioning on**, retention 1 day (unlocked), worker `objectCreator` |
| Ingress | Allow `35.235.240.0/20 → tcp:22`; deny all else |
| Egress | Allow `169.254.169.254 → tcp:80`; allow `$ALLOWLIST_CIDRS → tcp:443`; deny all else |
| Service account | `dam-exp-worker` |

### 6.2 Why $5 is a ceiling and not a maximum

The ten stages total ≈ 2 hours and **≈ $0.09**. The $5 figure is set at the *abandonment* cost — leaving
everything running for 48 hours is ≈ $3.91 — so that a forgotten experiment cannot exceed the number
authorised. It is still not a technical maximum:

- Nothing in Google Cloud stops spend at $5. A budget is a notification.
- Left for a month with nothing running but nothing deleted: ≈ $8 (disks, buckets, retained logs).
- Left running for a month: **≈ $58**.
- Deleted: $0, immediately.

The ceiling is a promise about what the operator will do, backed by a verifier and project deletion —
not a property of the platform.

---

## 7. Findings, risks, and recommendation

### 7.1 Findings

| # | Finding | Severity | Correction |
|---|---|---|---|
| F1 | `objectUser` on a bucket is object-wide; "only its own checkpoints" was unenforced | **Medium** (latent — one worker today) | Claim corrected; single-tenancy made an asserted precondition; managed folders / prefix conditions specified for when a second worker exists |
| F2 | `objectCreator` + `ifGenerationMatch=0` does not prevent overwrite | **Medium** | Versioning enabled on the evidence bucket; overwrite becomes detectable via generation count; the earlier "versioning off" decision reversed with its reasoning |
| F3 | Evidence authenticity was implied to come from the worker | **Low** (documentation) | Evidence stated as corroboration; the event log and supervisor record are authority |
| F4 | `roles/billing.user` treated as unavoidable | **Low** | Recommended that the billing owner links the project; fallback is a time-boxed grant revoked before S2 |
| F5 | Retention policy would have blocked the operator's own cleanup | **Low** | Sequence §3 with `--clear-retention-period` after export, and the locked-policy prohibition given a reason |

### 7.2 Unresolved risks

| Risk | Status |
|---|---|
| Cross-worker checkpoint deletion | **Unverified.** One binding today; needs cloud + two workers, and is not claimed |
| Cross-application isolation | **Unverified.** Needs two projects; not in scope |
| Agent sandbox | **Unverified.** G1–G8 unticked |
| Egress allowlist precision | Coarse by construction |
| Truncation / full replacement of evidence | Detectable only with an external anchor, which Experiment 001 provides manually |
| Billing lag | 24–48 h; the independent measurement covers it |

### 7.3 Recommendation

**GO — conditional**, and **not authorization to provision.**

The two corrections are documentation-plus-configuration changes, not architecture changes: a versioning
flag on one bucket, a corrected claim, and one checklist item split. The experiment remains one project,
one VM, no agent, ≈ $0.09, hard-bounded by a verifier and project deletion.

Conditions: A1–A15 ticked with the corrected A5 (three bindings) and A4 (billing link by another
principal, or a time-boxed grant revoked before S2); the evidence bucket created **with versioning**; the
retention policy confirmed **unlocked**; the checkpoint IAM assertion run at S3 and S10; the export and
its digest verification completed before the retention policy is cleared.

Verification run for this audit:

```
cd platform && npm run verify   # tsc clean; 26 files, 856 tests
```

Nothing provisioned. Waiting for explicit authorization.
