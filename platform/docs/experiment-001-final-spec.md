# Experiment 001 — final IAM and authorization review

**Status: authorized in principle, not authorized to provision.**

> **Partially superseded** by `docs/experiment-001-storage-audit.md`. That audit corrects §1.2 (the
> evidence bucket needs versioning, and `objectCreator` does not prevent overwrite) and §2 (the billing
> link should be performed by the billing-account owner rather than granted to the operator). Read the
> audit first; where the two differ, the audit wins. Nothing created, no API enabled, no IAM
changed, no charge incurred.

This document resolves the last four items: worker IAM, operator IAM, spending safeguards, and one
consolidated specification. It supersedes the corresponding sections of
`docs/experiment-001-authorization.md` where they differ; the plan remains
`docs/experiment-001-plan.md`.

## 0. What changed in this review

| Change | Reason |
|---|---|
| **Two buckets instead of one**, with different permissions | The worker could delete the evidence it was being measured on. That is the "immutable audit evidence" failure, and it was in my own plan. |
| Worker gets **write-only** access to the evidence bucket | A compromised worker can add evidence, not remove it |
| Worker IAM goes from **two roles to three bindings** | Not broader: one project role plus two bucket-scoped bindings, one of which is strictly narrower than what it replaced |
| **Billing-account permission** added as a prerequisite, separate from the six project roles | Linking a project to a billing account needs `roles/billing.user` on the *billing account*. The earlier list omitted it, and it is the one permission that can indirectly create spend anywhere on that account |
| A5 reworded accordingly | The old wording ("two roles") would have become false |

## 1. Worker IAM

The worker is the untrusted-ish side: it runs agent-shaped processes. Everything it holds must be
assumed to be in an attacker's hands after a compromise.

### 1.1 `roles/logging.logWriter` — project scope

| Aspect | Detail |
|---|---|
| **Exact permissions** | The role is a managed bundle; the ones that matter are `logging.logEntries.create` and `logging.logEntries.route`. It does **not** include log reads or log deletion. Verify with `gcloud iam roles describe roles/logging.logWriter`, which is a read-only call the operator can run before provisioning. |
| **Scope** | The `$EXP_PROJECT` project |
| **Why required** | The guest logging agent writes syslog and the harness's output. Without it, the experiment has no record of what ran inside the VM — the evidence would be only the operator's terminal. |
| **What a compromised worker could do** | **Create log entries**, including false ones. It cannot read, delete or alter existing entries. The real risk is *log spoofing*: an attacker could make a log claim that appears authoritative. |
| **Narrower option** | A **custom role** containing only `logging.logEntries.create`. That is strictly less than the predefined role. It is **not** used for the experiment because creating a custom role requires `roles/iam.roleAdmin` for the operator — a broader operator permission than the worker narrowing is worth during a two-hour run. Recommended for production (§1.4). |

**Mitigation for log spoofing, independent of permissions:** the evidence of record is the **evidence
bucket**, which is write-once from the worker's side and cannot be deleted by it (§1.2). Logs are
corroboration; the bucket is the claim. The results document must say which is which.

### 1.2 Storage — split into two buckets

The previous plan gave the worker `roles/storage.objectAdmin` on a single bucket holding both checkpoints
and evidence. That lets the worker delete the evidence it is being evaluated against, and "the worker was
compromised" is exactly the scenario where evidence matters. Split:

| Bucket | Contents | Worker binding | Effect |
|---|---|---|---|
| `dam-exp-ckpt-$EXP_PROJECT` | Working checkpoints, restored after restart | `roles/storage.objectUser` **on this bucket** | Create, read, list, delete — deletion is genuinely required for checkpoint rotation |
| `dam-exp-evidence-$EXP_PROJECT` | Audit evidence: preflight output, security-check results, measurements | `roles/storage.objectCreator` **on this bucket** | Append only. No read, no list, **no delete** |

| Aspect | Checkpoints | Evidence |
|---|---|---|
| **Exact permissions** | `storage.objects.create`, `.get`, `.list`, `.delete`, `.update` (`objectUser`) | `storage.objects.create` only (`objectCreator`) |
| **Why required** | The worker writes a checkpoint before shutdown and reads it after restart; rotation needs delete | The worker reports what it observed; without write access there is no evidence |
| **Compromise impact** | Can destroy or forge its own checkpoints. Consequence: a task is resumed from a stale point, or the experiment's restore step fails visibly | Can append misleading evidence. **Cannot remove or alter the real evidence**, and cannot read it to learn what was recorded |
| **Narrower option** | A custom role with exactly those five permissions | Already the minimum that permits writing. Immutability comes from the bucket, not the role |

**Why separate permission boundaries and not just separate prefixes:** GCS permissions are per-bucket
unless IAM conditions are used on prefix, and prefix conditions are awkward to maintain and easy to get
wrong. Two buckets make the boundary structural: the binding that can write evidence cannot delete
anything, anywhere, because it has no delete permission at all.

**Bucket-level hardening on the evidence bucket** (set by the operator at provisioning):

1. **Retention policy**, e.g. 7 days: objects cannot be deleted or replaced before it expires, even by a
   principal that has `storage.objects.delete`. This is the second lock, and it holds even against a
   misconfigured IAM binding.
2. **Create-only writes**: the worker passes `ifGenerationMatch=0`, so an existing object cannot be
   overwritten — evidence is append, never replace.
3. **Object versioning off** for this bucket, deliberately: versioning would let a compromised writer
   create confusing historical states, and the retention policy already covers accidental overwrite.

**What is deliberately *not* done:** bucket retention **lock** (the irreversible kind). It would prevent
the operator from deleting the project at cleanup, which violates A14. The retention policy protects
against the worker; the operator is trusted to remove it at cleanup. That is a stated trade, not an
oversight.

### 1.3 What a compromised worker can do, in total

| Capability | Consequence | Bound |
|---|---|---|
| Write log entries | Log spoofing | Evidence bucket is authoritative; logs are corroboration |
| Read/write/delete its own checkpoints | Lose or forge its own recovery point | Visible on restore; contained to one application's data |
| Append evidence | Misleading evidence | Cannot delete or alter; retention policy is a second lock |
| Reach allowlisted hosts | Exfiltrate through them | Allowlist is coarse — this is the known limit |
| Reach the metadata server | **Nothing** — blocked, and the mutation test proves which rule does it |

It **cannot**: read logs, delete evidence, read or write any other bucket, list or read another
application's data, call any Compute API, impersonate anything, or reach its own identity token.

### 1.4 How production restricts this further

| Experiment | Production |
|---|---|
| `roles/logging.logWriter` | Custom role: `logging.logEntries.create` only |
| `storage.objectUser` on checkpoint bucket | Custom role with the five object permissions, or per-application buckets with the same binding |
| `storage.objectCreator` on evidence bucket | Unchanged — already minimal — plus a **locked** retention policy on a bucket that is not deleted with the project (exported to a separate long-lived project or to the DAM project) |

The last row is the important one. In production, evidence must outlive the application's project,
otherwise deleting a project to stop billing also destroys the audit trail.

### 1.5 The corrected worker authorization

Three bindings, all narrower than or equal to what they replace:

```
roles/logging.logWriter                         → project $EXP_PROJECT
roles/storage.objectUser                        → bucket dam-exp-ckpt-$EXP_PROJECT only
roles/storage.objectCreator                     → bucket dam-exp-evidence-$EXP_PROJECT only
```

## 2. Operator IAM

Six project-scoped roles plus one billing-account permission. **All project-scoped grants are on
`$EXP_PROJECT` and nowhere else.**

| # | Role | Scope | Why | What it could do if misused |
|---|---|---|---|---|
| 1 | `roles/compute.admin` | `$EXP_PROJECT` | Create the VM, disks, VPC, subnet, router, NAT, firewall; start/stop for the lifecycle test | Create any VM in *this* project; no access to any other project |
| 2 | `roles/iap.tunnelResourceAccessor` | `$EXP_PROJECT` | SSH to a VM with no external IP, through Identity-Aware Proxy | Open a tunnel to VMs in this project only, and only those the firewall permits |
| 3 | `roles/compute.osAdminLogin` | `$EXP_PROJECT` | OS Login sudo inside the VM to create the `dam-agent` user and run the checks | Root inside this experiment's VM; no host outside it |
| 4 | `roles/iam.serviceAccountUser` | `$EXP_PROJECT` | Attach `dam-exp-worker` to the VM instance | Act as service accounts **in this project**; cannot act as `creativoatwork-54e65` service accounts |
| 5 | `roles/storage.admin` | `$EXP_PROJECT` | Create both buckets and set the evidence retention policy | Manage buckets in this project only |
| 6 | `roles/serviceusage.serviceAdmin` | `$EXP_PROJECT` | Enable the six APIs | Enable APIs in this project only, which is the step that makes spend possible |
| — | `roles/billing.user` | **billing account** | Link the new project to billing; without it `billing projects link` fails | **The broadest permission in this list**: it can associate projects with that billing account, which means it can authorise spend on any project it is given. It is not a technical necessity of the experiment so much as a prerequisite of creating a billable project |

### 2.1 Proof that production cannot be affected

| Claim | Why it holds | How to verify before provisioning |
|---|---|---|
| No binding is added to `creativoatwork-54e65` | All six project roles are granted with `--project=$EXP_PROJECT` | `gcloud projects get-iam-policy creativoatwork-54e65 --format=json` before and after; the diff must be empty |
| The operator cannot impersonate production service accounts | `roles/iam.serviceAccountUser` is project-scoped; the production project's SAs are not in this project | `gcloud iam service-accounts list --project=creativoatwork-54e65` is not even callable with these grants |
| No production resource is visible | Compute, storage and service-usage roles are project-scoped | `gcloud compute instances list --project=creativoatwork-54e65` must fail with `PERMISSION_DENIED` |
| No production Hosting or Firestore access | No Firebase, Hosting, Firestore or datastore role is granted at all | `gcloud firestore databases list --project=creativoatwork-54e65` must fail |

The operator should run those four checks and paste the output into the results file. "I did not touch it"
is a claim; a `PERMISSION_DENIED` is evidence.

**The one thing these roles do not bound** is the billing account. That is stated rather than glossed:
`roles/billing.user` is account-scoped by Google's model, and there is no project-scoped equivalent. The
experiment relies on the operator being the only holder and on the fact that no other project is named
anywhere in the procedure.

## 3. Spending safeguards

| # | Safeguard | Status |
|---|---|---|
| 1 | `$2` billing-alert budget on the billing account, with 50% and 100% thresholds | Must exist **before S1**; A2 and C2 |
| 2 | Two-hour experiment timeout | The plan is ten stages totalling ≈ 2 h; if the operator is not finished in three, cleanup starts |
| 3 | Operator present throughout | C4. The procedure has no unattended step; nothing is scheduled |
| 4 | Automated cleanup verifier | §3.1 below |
| 5 | Emergency shutdown | §3.2 below |
| 6 | Final resource inventory | §5.2 |
| 7 | Project deletion procedure | §3.3 below, and A14 |

### 3.1 Cleanup verifier

Must be run, and its output pasted into the results, whatever it says:

```bash
set -euo pipefail
P=$EXP_PROJECT; R=$REGION; Z=$ZONE
fail=0
chk() { if [ -n "$2" ]; then echo "FAIL: $1: $2"; fail=1; else echo "ok: $1"; fi; }

chk "NAT gateways"  "$(gcloud compute routers nats list --router=dam-exp-router --region=$R --project=$P --format='value(name)' 2>/dev/null)"
chk "NAT IPs"       "$(gcloud compute routers get-nat-ip-info dam-exp-router --region=$R --project=$P --format='value(natIp[])' 2>/dev/null)"
chk "disks"         "$(gcloud compute disks list --project=$P --format='value(name)' 2>/dev/null)"
chk "addresses"     "$(gcloud compute addresses list --project=$P --format='value(name)' 2>/dev/null)"
chk "instances"     "$(gcloud compute instances list --project=$P --format='value(name)' 2>/dev/null)"
chk "buckets"       "$(gcloud storage ls --project=$P 2>/dev/null | grep -E 'dam-exp-' || true)"
exit $fail
```

### 3.2 Emergency shutdown (≈ 2 minutes, then disk-only cost)

```bash
gcloud compute routers nats delete dam-exp-nat --router=dam-exp-router --region=$REGION \
  --project=$EXP_PROJECT --quiet || true
gcloud compute instances stop dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT --quiet || true
```

Network billing stops first; compute stops second. Remaining: two disks, two buckets, logs ≈ $0.006/hour.

### 3.3 Project deletion

```bash
gcloud projects delete $EXP_PROJECT --quiet
```

Irreversible after 30 days, recoverable within them. This is the only mechanism that *guarantees* no
further charge.

### 3.4 The ceiling is an authorization, not a guarantee

**`$5` is an authorization ceiling. It is not a guaranteed billing cap.** Google Cloud budgets notify;
they do not throttle, suspend or refuse. Concretely:

- Expected run: **≈ $0.09**.
- Abandoned for 48 hours: **≈ $3.91** — which is why the ceiling is set there and not at the expected
  figure.
- Abandoned for a month, with nothing cleaned up: **≈ $58**.
- No configuration in this plan can make the last row impossible except deleting the project.

### 3.5 Delayed billing

Billing data lags. Expect the following, and do not read a quiet dashboard as a zero:

| Data | Lag |
|---|---|
| Cloud Billing reports / BigQuery export | minutes to ~24 h |
| SKU-level line items in the invoice | up to 24 h, sometimes 48 |
| Sustained-use discount credits | applied at the end of the billing month |

So a cleanup that runs at 16:00 may still show charges for the preceding hours the next morning — those
are the hours that were billed, not a leak. The independent measurement (§7 of the plan) is what
distinguishes "billed for time that elapsed" from "resource left behind".

## 4. Complete checklist A1–A15

Grouped by what each item actually authorises. **A technical GO in this document is not authorization to
provision.** Only the operator's explicit instruction, after ticking these, authorises §5.

### 4.1 Operator permissions

| # | Decision | Recommendation | Note |
|---|---|---|---|
| A4 | Grant the operator six roles on `$EXP_PROJECT` only; the billing link and the Owner grant are the creator's | **APPROVE** | The six are serviceusageAdmin, compute.admin, storage.admin, iam.serviceAccountAdmin, iam.serviceAccountUser, projectDeleter — see `experiment-001-iam-audit.md` §3 |
| A5 | Worker gets **three bindings**: logWriter (project), objectUser (checkpoint bucket), objectCreator (evidence bucket) | **APPROVE** | Corrected from two roles; §1.5 explains why this is narrower, not broader |

### 4.2 Security acknowledgements

| # | Decision | Recommendation | Note |
|---|---|---|---|
| A6 | Accept that Unix permissions are not the sandbox | **APPROVE** | Evidence must name the mechanism |
| A7 | Accept that gVisor is out of scope and blocks unattended agents | **APPROVE** | G1–G8 unticked |
| A8 | Derive the egress allowlist and record the fetch date | **APPROVE** | Without it N3/N4 are meaningless |
| A9 | Accept that N6 and half of N7/N8 are unit-tested only | **APPROVE** | Supervisor not deployed |
| A11 | Never widen a firewall rule to make a test pass | **APPROVE** | A widened rule invalidates the run, undetectably |
| A12 | Copy checkpoint and evidence out before deleting buckets | **APPROVE** | Two buckets now; both |
| A13 | Accept the data disk does not auto-delete | **APPROVE** | ≈ $3/month if forgotten |

### 4.3 Financial authorization

| # | Decision | Recommendation | Note |
|---|---|---|---|
| A2 | `$5` ceiling, `$2` alert, on the billing account | **APPROVE** | Alert exists *before* S1; §3.4 says what the ceiling is not |
| A3 | Accept that two disks bill from S1 onward | **APPROVE** | Stopped ≠ free |
| A14 | Run cleanup through to project deletion within 24 h | **APPROVE** | The only true cap |

### 4.4 Resource provisioning approval

| # | Decision | Recommendation | Note |
|---|---|---|---|
| A1 | Create `$EXP_PROJECT`; never `creativoatwork-54e65` | **APPROVE** | §2.1 gives four commands that prove isolation |
| A10 | Run S6's NAT-removal check and record whether NAT billing stops | **APPROVE** | The experiment's most reusable output |

### 4.5 Cleanup obligations

| # | Decision | Recommendation | Note |
|---|---|---|---|
| A12 | Evidence and checkpoints copied out before bucket deletion | **APPROVE** | Duplicated from §4.2 deliberately: it is a security and a cleanup duty |
| A14 | Deletion of the project within 24 h | **APPROVE** | Duplicated for the same reason |
| A15 | Record results; update `docs/cost-model.md` §2.1 if NAT differs | **APPROVE** | An unrecorded measurement is an anecdote |

## 5. Final consolidated specification

### 5.1 Identity

| Item | Value |
|---|---|
| Project | `$EXP_PROJECT` — new, disposable, not `creativoatwork-54e65` |
| Region / zone | `us-central1` / `us-central1-a` |
| Operator | Six project roles (§2) + `roles/billing.user` on the billing account |
| Worker service account | `dam-exp-worker@$EXP_PROJECT.iam.gserviceaccount.com` |

### 5.2 Resources

| Resource | Exact specification | Bills when idle |
|---|---|---|
| VM | `e2-standard-2` (2 vCPU, 8 GiB), `--no-address`, shielded boot + vTPM, serial port disabled, OS Login enabled | no |
| Boot disk | **10 GiB**, `pd-balanced`, auto-delete with the VM | **yes** |
| Data disk | **30 GiB**, `pd-balanced`, `auto-delete=no` | **yes** |
| VPC | `dam-exp-net`, custom subnet `10.20.0.0/24` | no |
| Cloud Router | `dam-exp-router` | no separate SKU |
| Cloud NAT | `dam-exp-nat`, auto-allocated IP, created at S3 and S8, deleted at S6 and S10 | **yes if left** |
| Checkpoint bucket | `dam-exp-ckpt-$EXP_PROJECT`, ≈ 1 GiB, worker `objectUser` | **yes** |
| Evidence bucket | `dam-exp-evidence-$EXP_PROJECT`, retention policy 7 days, worker `objectCreator`, create-only writes | **yes** |
| Logs | `_Default`, < 50 GiB | free tier, retained 30 days |
| Service account | `dam-exp-worker` | no |

### 5.3 Network

| Direction | Rule |
|---|---|
| Ingress | Allow `35.235.240.0/20 → tcp:22` (IAP only); deny all, priority 65534 |
| Egress | Allow `169.254.169.254 → tcp:80` (metadata, supervisor only); allow **`$ALLOWLIST_CIDRS` → tcp:443**; deny all, priority 2000 |
| External IP | **none** (`--no-address`) |
| Metadata from agent uid | Blocked by `iptables -m owner --uid-owner dam-agent`, verified with the mutation test |

### 5.4 Outbound allowlist

Derived at S2 from `https://api.github.com/meta` (`git` ranges) plus the npm registry and the model-API
host ranges, with the **fetch date recorded**. No wildcard, no `0.0.0.0/0`. The list is coarse by
construction and is stated as such in the results.

### 5.5 Workload

No coding agent. No model call. No GitHub credential. Exactly:

```bash
sudo -u dam-agent bash -lc '
  mkdir -p /srv/workspace && cd /srv/workspace && git init -q .
  npm init -y >/dev/null && npm install --no-audit --no-fund is-number
  node -e "require(\"is-number\")(42) || process.exit(1)"
  git add -A && git -c user.email=e@example.test -c user.name=exp commit -qm "experiment 001"
'
```

Plus the preflight script, the checkpoint write, the durable copies, and the security checks in
`docs/m3b-security-acceptance.md` that do not require gVisor (S1–S4 with mutation, S6–S9, S13, S15–S19).

### 5.6 Cost

| | |
|---|---|
| Expected | **≈ $0.09** |
| Abandoned 48 h | ≈ $3.91 |
| Authorized ceiling | **$5.00** (an authorization, not a cap) |
| Per stage | See `docs/experiment-001-plan.md` §12 |

### 5.7 Cleanup and rollback

Order: NAT → VM → data disk → both buckets after copying evidence out → firewall rules → router → subnet
→ VPC → service account → **project**. Emergency path: NAT delete then VM stop (§3.2). Rollback for any
unexplained state: delete NAT first, then stop the VM, then investigate.

### 5.8 Security limitations, stated once

| Limitation | Consequence |
|---|---|
| No sandbox | Filesystem checks prove permissions, not isolation (A6) |
| Metadata block is one rule, host-scoped | Must be mutation-tested; does not cover a container (`FORWARD`) |
| Egress allowlist is CIDR-based and per VM | Admits more than one host; the agent shares the VM's network identity |
| DNS is not blocked | A low-bandwidth exfiltration channel |
| One project | **Cross-application isolation unverified** — needs two projects and T3–T7 |
| No supervisor deployed | Manual-stop precedence, NAT-failure refusal and teardown-failure handling are unit-tested only |
| Evidence retention is a policy, not a lock | The operator can delete it; that is required for A14 |

## 6. Authorization statement

**This document recommends GO.** A GO is a technical assessment.

**It is not authorization to provision.** Provisioning requires the operator's explicit instruction after
ticking A1–A15, with A5 corrected to the three bindings in §1.5. Until then, nothing in this repository
has created, enabled or spent anything.
