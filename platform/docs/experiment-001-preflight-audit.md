# Experiment 001 — pre-experiment security verification

**Read-only audit. Nothing provisioned, no API enabled, no IAM or billing changed.**
Branch `dam-foundation`, commit `e0bfe9d`, repository `creativoatwork/creativoatwork`.

> A note on naming: the request refers to the repository as `dev-agent-manager`. The branch and commit
> exist in `creativoatwork/creativoatwork`, and that is what was inspected; no other repository was read.

Four findings, one of which is a hole in the "one binding" claim and one of which changes the procedure.

---

## 1. Findings

| # | Finding | Severity | Correction |
|---|---|---|---|
| **P1** | **The default Compute Engine service account holds `roles/editor`**, which includes `storage.objects.*` on every bucket in the project. If it exists and the VM were created without `--service-account`, the single-binding claim is false | **High** — silently defeats the checkpoint boundary | Strip the default SA's editor binding before creating the VM; assert the VM's `serviceAccount` field is the dedicated SA; never create a VM without `--service-account` |
| **P2** | **The supervisor and the worker share one cloud identity** (the VM's service account). There is no second identity to separate | **Medium** — the separation is uid + metadata block, not IAM | State it plainly; make the metadata block a boot-time precondition with a mutation test; keep the worker's effective access at zero by removing its need for one (§3) |
| **P3** | **The worker performs evidence uploads**, so the abuse limits would live in the untrusted process | **Medium** — a compromised worker bypasses any limit it enforces itself | Move uploads to the supervisor: the agent writes to a local directory, root uploads. The worker then has no storage path at all |
| **P4** | Effective access cannot be established from the repository | **Unavoidable** | Every claim below is marked verified or unverified; §2 gives the exact commands to settle it at S3 |

---

## 2. Checkpoint bucket — effective access

### 2.1 What the design intends

One application, one checkpoint bucket, one worker service account with `roles/storage.objectUser` on
that bucket.

### 2.2 What can actually reach an object

A bucket binding is not the whole picture. Effective access is the union of direct bindings, inherited
project bindings, group membership, and anyone who can impersonate a principal that has access.

| Principal | How it could reach checkpoint objects | Intended? | Verified? |
|---|---|---|---|
| `dam-exp-worker` SA | Direct bucket binding, `roles/storage.objectUser` | **Yes** | Unverified (cloud) |
| **Default Compute Engine SA** (`<project-number>-compute@developer.gserviceaccount.com`) | **`roles/editor` at project level, which it receives when the Compute API is enabled** | **No** | Unverified (cloud) — **must be removed** |
| Default App Engine / Cloud Run SAs | `roles/editor` by default, if created | No | Unverified; they are not created unless those services are enabled |
| Operator | `roles/storage.admin` at project level (A4) | Yes, for export | Unverified (cloud) |
| Operator's Google groups | Any group granted a storage role on the project | No, if none exist | Unverified (cloud) |
| `allUsers` / `allAuthenticatedUsers` | Only if bound; never by this plan | **Must be absent** | Unverified (cloud) |
| Anyone with `roles/iam.serviceAccountUser` or `serviceAccountTokenCreator` **on the worker SA** | **Impersonate** the worker SA and act with its rights | Operator only | Unverified (cloud) |
| A previous worker SA whose binding was not removed | Direct bucket binding (left over) | **No** | Not applicable in Experiment 001 — one SA, created fresh, deleted with the project — but the rule matters for production |

### 2.3 The specific hole: the default service account

Enabling `compute.googleapis.com` creates `<project-number>-compute@developer.gserviceaccount.com` and,
in most projects, grants it `roles/editor`. Editor includes `storage.objects.create`, `.get`, `.list` and
`.delete` on every bucket in the project.

So if that account exists with editor:

- it can read, overwrite and delete **checkpoints and evidence**, regardless of the bucket bindings;
- the claim "exactly one principal can modify checkpoint objects" is **false**;
- and if the VM is ever created without `--service-account=dam-exp-worker@…`, the guest runs as that
  editor account, which is the worst case: the worker itself would have project-wide storage rights.

**Correction, added to S1:**

```bash
# After enabling compute, before creating the VM.
gcloud iam service-accounts list --project=$EXP_PROJECT --format='value(email)'
gcloud projects get-iam-policy $EXP_PROJECT \
  --flatten='bindings[].members' \
  --filter='bindings.members:<project-number>-compute@developer.gserviceaccount.com' \
  --format='value(bindings.role)'
# Expect: roles/compute.viewer or nothing. If roles/editor, remove it:
gcloud projects remove-iam-policy-binding $EXP_PROJECT \
  --member="serviceAccount:<project-number>-compute@developer.gserviceaccount.com" \
  --role="roles/editor"

# And assert the VM uses the dedicated account, not the default.
gcloud compute instances describe dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT \
  --format='value(serviceAccounts[0].email)'
# Expect: dam-exp-worker@$EXP_PROJECT.iam.gserviceaccount.com
```

### 2.4 Supervisor versus worker identity

**They are the same identity.** One VM has one attached service account; both the root supervisor and
the `dam-agent` uid resolve to it via the metadata server.

The separation is therefore **not IAM**. It is:

1. **uid separation** — the agent cannot read the supervisor's files;
2. **the metadata block** — `iptables -m owner --uid-owner dam-agent -d 169.254.169.254 -j REJECT`, so the
   agent cannot obtain a token at all.

If the block is absent or has not applied, the agent's effective cloud access equals the VM service
account's: checkpoint read/write/delete, evidence append, log write. That is why the mutation test (§2.5)
is a precondition rather than a nice-to-have.

### 2.5 What can and cannot be verified without cloud resources

| Claim | Status |
|---|---|
| The plan specifies one binding on the checkpoint bucket | **Verified** — it is in `docs/experiment-001-plan.md` S1 |
| Exactly one principal can modify checkpoint objects | **UNVERIFIED.** Depends on the default SA's editor binding, group bindings, impersonation grants and `allUsers` absence — all cloud state |
| The worker's effective access is zero | **UNVERIFIED.** Depends entirely on the metadata block being present and effective |
| Old worker identities retain no access | **Not applicable here** (one SA, project deleted at the end); **unverified as a rule** for production |

**Do not read the bucket binding as proof of exclusivity.** It is one of five things that decide access,
and the other four live in project IAM.

---

## 3. Evidence bucket — properties, permissions and abuse

### 3.1 `roles/storage.objectCreator`, design-relevant subset

| Permission | Included | Effect |
|---|---|---|
| `storage.objects.create` | **yes** | Create objects **and replace an existing object of the same name** |
| `storage.objects.get` / `.list` | **no** | Cannot read or enumerate |
| `storage.objects.delete` | **no** | Cannot delete |
| `storage.objects.update` | **no** | Cannot change metadata |
| `storage.buckets.*` | **no** | Cannot change IAM, retention or versioning; cannot delete the bucket |

Verify with `gcloud iam roles describe roles/storage.objectCreator` before provisioning — a read-only
call. The table is the subset the design depends on, not the complete role.

### 3.2 The layered answer, and why no single layer is immutability

| Layer | Answers | Does **not** answer |
|---|---|---|
| **IAM** (`objectCreator`) | Who may attempt a write, and that the writer has no read, delete, metadata or bucket rights | Whether a *write* is a replacement |
| **Object Versioning** | A replacement creates a new generation, so history is preserved | Deleting all generations, if the principal has delete; a writer cannot delete here, but versioning alone removes nothing |
| **Unlocked retention policy** | Objects cannot be deleted or replaced while retained, even by a principal with delete rights | Nothing — but it protects only for its window, and it can be removed by an administrator |
| **Evidence chain** | A record was altered, removed, reordered or written by a foreign worker | Truncation or full replacement without an external anchor |
| **Supervisor/operator record** | The authoritative account: what was dispatched and what came back | — |

**Versioning is not immutability.** A principal with `storage.objects.delete` can delete every generation;
a principal with `storage.objects.create` can add one. What versioning buys is that a *replacement is
visible* — the operator sees two generations for a name that was written once. Retention is what actually
prevents deletion and replacement, and only within its window.

### 3.3 Unique names

The uploader generates names with `evidenceObjectName()`
(`evidence/<app>/<worker>/<task>/a<attempt>/<seq6>/<kind>/<nonce>`), so:

- every write has a distinct name by construction — a second write cannot collide with the first;
- the attempt and sequence are in the name, so a resumption does not reuse an earlier name;
- the nonce removes even an accidental collision within one attempt;
- `isUniqueEvidenceName()` rejects a name that does not match the structure, so a caller cannot
  "helpfully" pass a stable name like `checkpoint.sha`.

**And a caveat that must not be lost:** a compromised principal with `storage.objects.create` can still
call the API with any name it likes. Unique naming prevents *accidental* replacement by our own code; it
does not prevent deliberate replacement by an adversary. That is what retention covers.

### 3.4 Abuse: append-only is not abuse-proof

`objectCreator` cannot delete, but it can append without limit. Controls, and where they are enforced:

| Limit | Value (default) | Enforced by |
|---|---|---|
| Max object size | 1 MiB | `checkEvidenceWrite`, before upload |
| Objects per task | 200 | same |
| Bytes per task | 16 MiB | same |
| Bytes per application | 256 MiB | same |
| Write rate | 60/minute | same |
| Bucket growth | alert at 2× the expected ceiling | Cloud Monitoring on bucket size |

**Where they live matters more than the numbers.** If the worker enforced them, they would be theatre:
the worker would simply call the API directly. So the procedure changes (P3):

> **The agent does not upload evidence. The supervisor does.**

The agent writes observations into a directory the supervisor owns; the supervisor counts, applies
`checkEvidenceWrite`, and uploads with credentials the agent cannot obtain. The limits are then outside
the compromised worker's control by construction, not by policy.

`src/reliability/evidence-budget.ts` implements the decisions and naming, with 16 tests covering each cap,
precedence (the narrowest scope is named), the rolling rate window, and name uniqueness.

### 3.5 Stopping evidence writes without the worker's cooperation

| Action | Mechanism | Actor |
|---|---|---|
| Stop accepting uploads | The supervisor stops uploading; it is the only uploader | Supervisor (root) |
| Stop the worker producing anything | `systemctl stop` the sandbox unit, or stop the VM | Supervisor / operator |
| Remove the identity | Delete the binding, then the service account | Operator (`iam.serviceAccountAdmin` — **not** in the six roles; requires a separate elevation, deliberately) |
| Kill the run | Stop the VM; the metadata token dies with it | Operator (`compute.admin`) |

Note the gap and keep it: **the supervisor cannot revoke IAM.** The service account's bindings are
managed by an operator. That is the correct split — a supervisor that could rewrite IAM would be a larger
target than the sandbox it supervises.

---

## 4. Evidence authority

| Source | Authoritative? | Why |
|---|---|---|
| DAM event log | **Yes** | Written by the control plane, never by a worker; append-only with an idempotent sequence |
| Supervisor execution records | **Yes** | Written by root on the VM, outside the agent's uid and mount |
| Worker-generated evidence | **Corroborating only** | The worker produces it, so it can be wrong or fabricated |
| Evidence chain (`verifyEvidenceChain`) | **Detection** | Catches gaps, reordering, altered payloads and foreign workers (9 tests) |
| External anchor (count + head digest, recorded outside the project) | **Yes, for completeness** | Without it, truncation and full replacement verify cleanly |

### 4.1 What a compromised worker can still do

| Action | Consequence | Bound |
|---|---|---|
| Write false observations | Misleading corroboration | Cannot alter the event log or the supervisor's record; the chain catches edits after the fact |
| Delete its local evidence before upload | Missing corroboration | The supervisor's own records remain |
| Destroy its workspace | Lose the attempt | Checkpoints are the supervisor's; the task re-runs |
| Replay an older checkpoint | Resume from stale state | The envelope refuses a regressed attempt (`tests/checkpoint-evidence.test.ts`) |
| **Forge the chain head** | Nothing, if the anchor is recorded outside | The anchor is the control |
| **Replace the entire chain** | Nothing, for the same reason | Same |
| Reach the metadata server | **Nothing, if the block holds** — and the mutation test proves it | The one precondition §2.4 identifies |

---

## 5. Cleanup and billing

### 5.1 Export, verify, remove retention, delete

| # | Step | Verification |
|---|---|---|
| 1 | Stop writes: stop the VM, delete NAT | `instances describe` shows `TERMINATED`; `routers nats list` empty |
| 2 | Export both buckets to a destination **outside** the project | Directory exists and is non-empty |
| 3 | Verify: object count and `md5Hash` against a manifest; **generation count per name**; chain head equals the anchor | Any mismatch stops the sequence |
| 4 | Clear the unlocked retention policy | `buckets describe` shows no `retentionPolicy` |
| 5 | Delete bucket, then disks, then project | `storage ls`, `disks list` empty; `projects describe` shows `DELETE_REQUESTED` |
| 6 | Confirm the export is readable outside the project and digests match | Recompute locally |

A **locked** retention policy makes this impossible and is forbidden. Object holds must be released before
step 5.

### 5.2 Billing

- **The billing-account owner links the project.** The DAM operator does not receive
  `roles/billing.user`, `roles/billing.admin`, or any account-scoped role.
- If no second principal exists, the fallback is a time-boxed `roles/billing.user` **revoked before S2**,
  not after S10.
- **No** project-creation at organisation scope, **no** organisation administration, **no** billing
  administration, **no** production-project permissions.

### 5.3 The six operator roles

| Role | Permissions that matter | Why |
|---|---|---|
| `roles/compute.admin` | `compute.*` on the project | VM, disks, network, router, NAT, firewall |
| `roles/iap.tunnelResourceAccessor` | `iap.tunnels.*` | SSH with no external IP |
| `roles/compute.osAdminLogin` | OS Login with sudo | Create the `dam-agent` user; run the checks |
| `roles/iam.serviceAccountUser` | `iam.serviceAccounts.actAs` on **project SAs** | Attach the worker SA to the VM |
| `roles/storage.admin` | `storage.*` on the project | Buckets, retention policy, export |
| `roles/serviceusage.serviceAdmin` | `serviceusage.services.enable` | Enable the six APIs |

Plus `roles/resourcemanager.projectDeleter` for A14. A14 and A1 are the only reasons any
resource-manager permission is needed; neither grants project *creation*.

---

## 6. Scope, restated

| Boundary | Value |
|---|---|
| Project | One new, isolated test project. **Never** `creativoatwork-54e65` |
| VM | One `e2-standard-2`, `us-central1-a`, **dedicated service account**, no external IP |
| Network | Lifecycle-managed NAT; ingress only from `35.235.240.0/20:22`; egress allowlist + metadata, deny the rest |
| Disks | 10 GiB boot `pd-balanced` (auto-delete), 30 GiB data `pd-balanced` (`auto-delete=no`) |
| Buckets | `dam-exp-ckpt-…` (`objectUser`, single-tenant) and `dam-exp-evidence-…` (`objectCreator`, versioning on, retention 1 day unlocked) |
| Workload | `git init` + `npm install is-number` + one commit. **No coding agents, no model calls** |
| Execution | Operator present throughout; nothing unattended |
| Out of scope | M3-B, general provisioning, any production change |

---

## 7. A1–A15 — all PENDING

**Nothing is authorized by this document.** Every row is pending an explicit operator decision.

| # | Authorizes | Role / permission | Scope | Actor | Evidence | Type | Status |
|---|---|---|---|---|---|---|---|
| A1 | Create `$EXP_PROJECT` | `resourcemanager.projects.create` | Org/folder | Operator | `projects describe` showing a new id | Provisioning | **PENDING** |
| A2 | `$5` ceiling, `$2` alert | `billing.budgets.*` | Billing account | Billing owner | Budget listing | Spending | **PENDING** |
| A3 | Two disks bill from S1 | — | — | Operator | Signed checklist | Acknowledgement | **PENDING** |
| A4 | Six project roles; billing link by the account owner | See §5.3 | `$EXP_PROJECT` | Operator | IAM policy diff on `creativoatwork-54e65` = empty | Permission | **PENDING** |
| A5 | Three VM-SA bindings; **agent has no effective cloud identity** | logWriter, objectUser (ckpt), objectCreator (evidence) | Project + two buckets | Operator | `get-iam-policy` at S3 and S10; metadata mutation test | Permission | **PENDING** |
| A6 | Unix permissions are not a sandbox | — | — | Operator | Statement in results | Acknowledgement | **PENDING** |
| A7 | gVisor out of scope; no agent execution | — | — | Operator | G1–G8 unticked | Acknowledgement | **PENDING** |
| A8 | Derive the egress allowlist | `compute.admin` | `$EXP_PROJECT` | Operator | CIDRs + fetch date | Security | **PENDING** |
| A9 | N6 / N7 / N8 partly unit-only | — | — | Operator | Named in results | Acknowledgement | **PENDING** |
| A10 | Record whether NAT billing stops | — | — | Operator | The observation | Security | **PENDING** |
| A11 | Never widen a firewall rule to pass a test | — | — | Operator | Rule definitions + date | Security | **PENDING** |
| A12 | Copy evidence out before deleting buckets | `storage.admin` | Both buckets | Operator | Listing + digests | Cleanup | **PENDING** |
| A13 | Delete the data disk explicitly | `compute.admin` | `$EXP_PROJECT` | Operator | Verifier shows no disks | Cleanup | **PENDING** |
| A14 | Delete the project within 24 h | `resourcemanager.projects.delete` | `$EXP_PROJECT` | Operator | `DELETE_REQUESTED` | Cleanup | **PENDING** |
| A15 | Record results; update the cost model | — | — | Operator | Committed doc change | Cleanup | **PENDING** |

---

## 8. Recommendation

**GO — conditional. Not authorization.**

The experiment is worth running and is bounded: one project, one VM, no agent, ≈ $0.09 expected, ≈ $3.91
if abandoned for two days, deleted at the end. But four conditions were added by this audit and must hold
before S1:

| # | New condition |
|---|---|
| N1 | **Strip `roles/editor` from the default Compute Engine service account**, and assert the VM's `serviceAccounts[0].email` is `dam-exp-worker@…` |
| N2 | **The agent does not upload evidence.** The supervisor uploads, applying `checkEvidenceWrite` and `evidenceObjectName` |
| N3 | **Metadata block verified with the mutation test before any workload runs**, since it is the only thing separating the agent from the VM service account's rights |
| N4 | **Bucket-size alert** at 2× the expected ceiling, in addition to the byte caps |

Remaining limitations, unchanged and unverified: cross-project isolation (needs two projects), the agent
sandbox (G1–G8), effective IAM access (cloud state only), and coarse egress allowlisting.

Verification for this audit: `npm run verify` → 27 files, 872 tests.
