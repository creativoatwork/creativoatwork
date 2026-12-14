# Experiment 001 — Stage 1 execution plan

**Provisioning only. Nothing in this document has been executed. Awaiting explicit Stage 1 authorization.**
Branch `dam-foundation`, repository `creativoatwork/creativoatwork`, parent commit `d21829f`.

---

## 1. N1.3 corrected — the plain-text identity endpoint

The previous revision parsed the JSON form of `/instance/service-accounts/?recursive=true`. That endpoint
works, but it is the wrong shape for an assertion: an object with one expected key, or several, or a
different payload all require the caller to decide what "the" identity is. **Corrected to the documented
plain-text endpoints**, where "ambiguous" is a rejection rather than an interpretation.

### 1.1 The requests

```http
GET http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email
Metadata-Flavor: Google
```

```http
GET http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/scopes
Metadata-Flavor: Google
```

| Property | Value |
|---|---|
| Exact URL | `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email` — `169.254.169.254` is equivalent and is covered by the same block |
| Required header | `Metadata-Flavor: Google`. Without it the server returns `403` |
| Response | `text/plain`, **one line**: the attached service account's email, e.g. `dam-exp-vm@exp-project.iam.gserviceaccount.com`, with a trailing newline |
| Scopes response | `text/plain`, one scope per line, possibly empty |
| Timeout used by the supervisor | 3 seconds; a timeout is `unavailable` |

Nothing else is requested. `?recursive=true`, `alt=json`, and the account-list endpoint are all valid
Compute Engine API surface, and all of them invite the ambiguity this assertion exists to avoid.

### 1.2 The comparison

```
response  = GET …/email
lines     = response.split("\n").map(trim).filter(non-empty)

if the fetch failed            → unavailable
if lines.length == 0           → empty
if lines.length > 1            → malformed      (two identities is not something to choose between)
if !/^[^@\s]+@[^@\s]+$/.test(lines[0])
                               → malformed
if lines[0].toLowerCase() != expectedEmail.toLowerCase()
                               → unexpected-email
scopes = GET …/scopes, one per line
if the scopes fetch failed     → scope-unavailable
if any scope ∉ allowedScopes   → scope-not-allowed
otherwise                      → pass
```

Case-insensitive comparison because the endpoint normalises case; **everything else is exact**. An empty
scope list passes — a VM with no scopes is the most restricted state, not a missing answer.

### 1.3 Failure behaviour

| Response | Guard result | Worker |
|---|---|---|
| Normal, one line, expected account, allowed scopes | pass | may become ready |
| Fetch error / timeout | `identity-unverified` (`unavailable`) | refused, VM stopped, `failed` or `quarantined` |
| Empty body | `empty` | same |
| Two lines, or not an email | `malformed` | same |
| A different account (e.g. `<num>-compute@developer…`) | `unexpected-email`, naming the editor risk | same |
| Scopes unreadable | `scope-unavailable` | same |
| `cloud-platform` or any unlisted scope | `scope-not-allowed` | same |

**Implemented and unit-tested: 31 tests in `tests/metadata-guard.test.ts`, 13 of them on the identity
path.** Against a real VM this is Stage 2 checkpoint V3; a format mismatch refuses rather than accepts.

---

## 2. Stage 1 resource inventory

Every resource is created **stopped or empty**. No NAT, no external IP, no workload, no model call.

| # | Resource | Region / scope | Owner (who creates) | Purpose | Permissions involved | On cleanup |
|---|---|---|---|---|---|---|
| 1 | Project `$EXP_PROJECT` | global | **Billing-account owner** creates and links; operator works only inside it | The experiment's whole footprint | `resourcemanager.projects.create` (org-level, **not** granted to the operator) | `projects delete` |
| 1b | **`roles/owner` on the project, held by its creator** | project | automatic on creation | Administration and the recovery path; **not** one of the operator's limited roles | `resourcemanager.projects.setIamPolicy`, `.delete` | removed with the project |
| 2 | APIs ×6: compute, oslogin, iap, logging, monitoring, storage | project | Operator | The minimum for the resources below | `serviceusage.services.enable` | removed with the project |
| 3 | Service account `dam-exp-vm` | project | Operator | **The VM's identity, used by the supervisor** — not by the agent | `iam.serviceAccounts.create` | deleted before the project |
| 4 | IAM: `roles/logging.logWriter` | project | **Owner** (needs `setIamPolicy`) | Guest logging | `resourcemanager.projects.setIamPolicy` | removed with the project |
| 5 | IAM: `roles/storage.objectUser` on the checkpoint bucket | bucket | Operator | Checkpoint read/write/delete by the supervisor | — | removed with the bucket |
| 6 | IAM: `roles/storage.objectCreator` on the evidence bucket | bucket | Operator | Append-only evidence | — | removed with the bucket |
| 7 | **Remove** `roles/editor` from `<num>-compute@developer.gserviceaccount.com` | project | **Owner** (needs `setIamPolicy`) | The single most important Stage 1 action: that account can otherwise read, overwrite and delete every object | `resourcemanager.projects.setIamPolicy` | n/a |
| 8 | VPC `dam-exp-net` | `us-central1` | Operator | Isolation for the VM | `compute.networks.create` | deleted |
| 9 | Subnet `dam-exp-subnet` `10.20.0.0/24` | `us-central1` | Operator | Address space, no external address | `compute.subnetworks.create` | deleted |
| 10 | Cloud Router `dam-exp-router` | `us-central1` | Operator | Required container for NAT in Stage 3; no NAT created now | `compute.routers.create` | deleted |
| 11 | Firewall: IAP SSH ingress | project | Operator | The only way in: `35.235.240.0/20 → tcp:22` | `compute.firewalls.create` | deleted |
| 12 | Firewall: deny all ingress | project | Operator | Explicit default, not the implied one | same | deleted |
| 13 | Firewall: metadata egress | project | Operator | Allow `169.254.169.254:80` for the supervisor; the guard blocks the agent uid at the OS | same | deleted |
| 14 | Firewall: HTTPS allowlist egress | project | Operator | `tcp:443` to the derived CIDRs only | same | deleted |
| 15 | Firewall: deny all egress | project | Operator | The rule that actually restricts: implied egress allow is priority 65535 | same | deleted |
| 16 | VM `dam-exp-vm` | `us-central1-a` | Operator | The worker host, **created and left TERMINATED**, `--no-address`, service account `dam-exp-vm`, narrow scopes | `compute.instances.create` | deleted |
| 17 | Boot disk 10 GiB `pd-balanced` | `us-central1-a` | (with the VM) | OS + three CLIs | — | auto-deletes with the VM |
| 18 | Data disk 30 GiB `pd-balanced` | `us-central1-a` | (with the VM) | Workspace, `node_modules`, git objects | — | **`auto-delete=no` — must be deleted explicitly** |
| 19 | Checkpoint bucket `dam-exp-ckpt-$EXP_PROJECT` | `us-central1` | Operator | Checkpoints; single-tenant | `storage.buckets.create` | emptied, deleted |
| 20 | Evidence bucket `dam-exp-evidence-$EXP_PROJECT` | `us-central1` | Operator | Evidence; **versioning on, retention 1 day (unlocked)** | same | exported, policy cleared, deleted |
| 21 | Logging: `_Default` bucket | project | (implicit) | Audit trail; 30-day retention | — | expires; removed with the project |

**Explicitly absent in Stage 1:** Cloud NAT, any external IP, any container runtime, any agent workload,
any model provider credential.

---

## 3. Project creation and billing

| Step | Who | Why not the operator |
|---|---|---|
| Create the project | **Billing-account owner** | The operator must not hold `resourcemanager.projects.create` at organisation scope. Project creation is an account-level capability, not an experiment-level one |
| Link it to billing | **Billing-account owner**, manually | `billing.resourceAssociations.create` exists only at account scope. The operator receiving it would be the broadest permission in the plan and could authorise spend on any project it was handed |
| Grant the operator roles **inside** the project | Owner, after creation | Six roles, project-scoped (see S1.2) |
| Everything else | Operator | Inside the project only |
| Perform the two IAM-policy changes (strip the default SA's Editor, bind `logWriter` to `dam-exp-vm`) | **Owner** | `resourcemanager.projects.setIamPolicy` belongs to `projectIamAdmin` or `owner`; `projectIamAdmin` can grant Owner to itself, so it is not given to the operator |

**The creator is Owner, automatically.** `gcloud projects create` grants `roles/owner` to the creating
principal; the plan previously omitted this and presented the limited roles as the whole picture. Owner is
retained by the creator as the recovery path (removing it removes the ability to repair a broken IAM
state), it is never granted to a service account, and it is not counted among the operator's roles.

**If the operator is also the billing-account owner** — likely in a one-person studio — then the operator
*is* the Owner, and the least-privilege statements here apply to the platform and to delegation rather than
to them. That is recorded in the exit evidence as X12 rather than glossed over.

**Independence, and how to prove it.**

| Comparison | Claim | How to check |
|---|---|---|
| `creativoatwork-54e65` | Not referenced, not modified, no binding added | `gcloud projects get-iam-policy creativoatwork-54e65` before and after; diff must be empty. `gcloud compute instances list --project=creativoatwork-54e65` must be `PERMISSION_DENIED` for the operator's experiment session |
| The future DAM production project | Does not exist yet; this experiment is not it | The project id is `$EXP_PROJECT`, not the DAM id; no shared service account |
| Existing managed application projects | None exist; the experiment is the first | Nothing to compare, and nothing is created alongside it |

The four `PERMISSION_DENIED` outputs are the evidence. "I did not touch it" is an assertion; a failed call
is a measurement.

---

## 4. Cost and cleanup

### 4.1 Stage 1 cost

| Item | Basis | Amount |
|---|---|---|
| Project, APIs, VPC, subnet, router, firewall rules | no charge | $0.00 |
| Buckets, empty | $0.020/GiB-month | $0.00 |
| Boot disk 10 GiB `pd-balanced` | $0.10/GiB-month → $0.000136986/GiB-hour | **$0.0014/hour** |
| Data disk 30 GiB `pd-balanced` | same rate | **$0.0041/hour** |
| VM compute | **stopped** | $0.00 |
| NAT | not created | $0.00 |
| **A 30-minute Stage 1** | | **≈ $0.003** |

**Round it to $0.01.** Stage 1 is essentially free because nothing runs.

### 4.2 Cost per hour after Stage 1, if resources remain

| Resource | Per hour | Per month |
|---|---|---|
| Two disks, 40 GiB | **$0.0055** | **≈ $4.00** |
| Buckets (a few KB) | ≈ $0 | ≈ $0 |
| Retained logs (free tier) | $0 | $0 |
| **Idle total** | **≈ $0.0055/hour** | **≈ $4.00/month** |

Nothing else bills: a stopped VM has no compute charge, there is no NAT, and no address exists.

### 4.3 Estimates versus limits

- **$0.003 is an estimate**, derived from published rates in `docs/cost-model.md`.
- **$5 is an authorization ceiling**, not a guarantee. Nothing in Google Cloud refuses spend at $5; a
  budget notifies. The ceiling is set at the abandonment figure (≈ $3.91 for 48 hours of a *running* VM),
  so forgetting cannot exceed what was authorised.
- **Stage 1 cannot reach the ceiling by itself.** With the VM stopped and no NAT, a forgotten Stage 1
  costs ≈ $4/month. The dangerous states are Stage 3's (running VM, NAT) and they need Stage 3.
- **Maximum time before Stage 2 or cleanup: 72 hours.** After that, either Stage 2 is authorized or the
  cleanup runs. A stopped-VM project left for a month costs ≈ $4 — acceptable but pointless, and the
  cleanup is ten minutes.

### 4.4 Exact cleanup (run at the end of Stage 1, if it does not proceed)

```bash
P=$EXP_PROJECT; R=us-central1; Z=us-central1-a

# 1. VM (the boot disk auto-deletes; the data disk does not).
gcloud compute instances delete dam-exp-vm --zone=$Z --project=$P --quiet
gcloud compute disks delete dam-exp-data --zone=$Z --project=$P --quiet

# 2. Buckets (both empty at this stage; if Stage 3 ran, export first).
gcloud storage rm -r gs://dam-exp-evidence-$P --project=$P
gcloud storage rm -r gs://dam-exp-ckpt-$P --project=$P
gcloud storage buckets delete gs://dam-exp-evidence-$P --project=$P
gcloud storage buckets delete gs://dam-exp-ckpt-$P --project=$P

# 3. Network and identity.
gcloud compute firewall-rules delete dam-exp-iap-ssh dam-exp-ingress-deny \
  dam-exp-egress-metadata dam-exp-egress-https dam-exp-egress-deny --project=$P --quiet
gcloud compute routers delete dam-exp-router --region=$R --project=$P --quiet
gcloud compute networks subnets delete dam-exp-subnet --region=$R --project=$P --quiet
gcloud compute networks delete dam-exp-net --project=$P --quiet
gcloud iam service-accounts delete dam-exp-vm@$P.iam.gserviceaccount.com --project=$P --quiet

# 4. The only true cap on spend.
gcloud projects delete $P --quiet

# 5. Verify.
gcloud projects describe $P --format='value(lifecycleState)'   # DELETE_REQUESTED or absent
```

---

## 5. Stage 1 exit criteria

Stage 1 is complete **only** when all of the following hold. Each has a command and an expected result;
none can pass by being skipped.

| # | Criterion | Check | Expected |
|---|---|---|---|
| X1 | The project exists and is not production | `gcloud projects describe $P --format='value(projectId,lifecycleState)'` | `$EXP_PROJECT ACTIVE` |
| X2 | Resources match the approved inventory | The `describe` / `list` commands in §6 | Exactly the resources in §2, nothing more |
| X3 | Default Compute SA has no Editor | `gcloud projects get-iam-policy $P --flatten='bindings[].members' --filter='bindings.members:<num>-compute@developer.gserviceaccount.com' --format='value(bindings.role)'` | No `roles/editor` |
| X4 | The VM uses the intended service account | `gcloud compute instances describe dam-exp-vm --format='value(serviceAccounts[0].email)'` | `dam-exp-vm@$P.iam.gserviceaccount.com` |
| X5 | Narrow OAuth scopes | `… --format='value(serviceAccounts[0].scopes)'` | `devstorage.read_write,logging.write` only |
| X6 | The VM is terminated | `gcloud compute instances describe dam-exp-vm --format='value(status)'` | `TERMINATED` |
| X7 | No NAT exists | `gcloud compute routers nats list --router=dam-exp-router --region=$R` | empty |
| X8 | No external IP exists | `gcloud compute instances describe dam-exp-vm --format='value(networkInterfaces[0].accessConfigs)'` | empty |
| X9 | No workload has executed | `gcloud compute instances get-serial-port-output` unavailable (serial off); check the boot log is absent and that the guard has never run | no workload record |
| X10 | Inventory independently verified | The §6 block run twice, compared | identical output |
| X11 | Evidence retained outside the project | `docs/experiment-001-stage1-evidence.md` committed with the pasted output | file exists |
| X12 | The Owner arrangement is recorded | `gcloud projects get-iam-policy $P --flatten='bindings[].members' --filter='bindings.role:roles/owner' --format='value(bindings.members)'` | Exactly the creator, named in the evidence; **no service account** |

**Stage 1 does not authorize Stage 2 or Stage 3.** Each needs its own instruction.

---

## 6. Operator execution checklist

Run in order. Paste the output of every **VERIFY** line into
`docs/experiment-001-stage1-evidence.md`.

### S1.0 — Preconditions (billing owner)

```bash
# VERIFY: the operator has no org-level project creation and no billing role.
gcloud organizations get-iam-policy $ORG --format=json | grep -i "$OPERATOR_EMAIL" || echo "no org binding"
gcloud billing accounts get-iam-policy $BILLING --format=json | grep -i "$OPERATOR_EMAIL" || echo "no billing binding"
```

Expected: both print `no … binding`. **If either prints a binding, stop** — A4 is not satisfied.

### S1.1 — Project and billing link (billing owner)

```bash
gcloud projects create $EXP_PROJECT --name="DAM experiment 001"
gcloud billing projects link $EXP_PROJECT --billing-account=$BILLING
# VERIFY
gcloud projects describe $EXP_PROJECT --format='value(projectId,lifecycleState)'
gcloud billing projects describe $EXP_PROJECT --format='value(billingAccountName)'
```

Expected: `ACTIVE`, and the expected billing account.

### S1.2 — Hand the project to the operator (billing owner)

```bash
# Six, each mapped to a Stage 1 step. IAP and OS Login belong to Stage 2 and are granted then.
for role in roles/serviceusage.serviceAdmin roles/compute.admin roles/storage.admin \
            roles/iam.serviceAccountAdmin roles/iam.serviceAccountUser \
            roles/resourcemanager.projectDeleter; do
  gcloud projects add-iam-policy-binding $EXP_PROJECT \
    --member="user:$OPERATOR_EMAIL" --role="$role" --condition=None
done
# VERIFY
gcloud projects get-iam-policy $EXP_PROJECT --flatten='bindings[].members' \
  --filter="bindings.members:user:$OPERATOR_EMAIL" --format='value(bindings.role)'
```

Expected: exactly those six, and **no `roles/owner` and no `roles/editor`** on the operator (unless the
operator is the project's creator, in which case Owner is expected and recorded as X12).

### S1.3 — APIs

```bash
gcloud services enable compute.googleapis.com oslogin.googleapis.com iap.googleapis.com \
  logging.googleapis.com monitoring.googleapis.com storage.googleapis.com --project=$EXP_PROJECT
# VERIFY
gcloud services list --enabled --project=$EXP_PROJECT --format='value(config.name)'
```

Expected: exactly six.

### S1.4 — **Strip the default compute account's Editor** (the important one — **Owner runs this**)

> This requires `resourcemanager.projects.setIamPolicy`. The operator's six roles deliberately do not
> include it (`projectIamAdmin` can grant Owner to itself), so the project Owner performs this step.

```bash
NUM=$(gcloud projects describe $EXP_PROJECT --format='value(projectNumber)')
DEFAULT_SA="$NUM-compute@developer.gserviceaccount.com"
# VERIFY: what does it hold now?
gcloud projects get-iam-policy $EXP_PROJECT --flatten='bindings[].members' \
  --filter="bindings.members:serviceAccount:$DEFAULT_SA" --format='value(bindings.role)'
# If roles/editor appears:
gcloud projects remove-iam-policy-binding $EXP_PROJECT \
  --member="serviceAccount:$DEFAULT_SA" --role="roles/editor" --condition=None
# VERIFY again: must be empty (or only roles/compute.viewer)
```

Expected: no `roles/editor`. **Stage 1 fails if this cannot be removed.**

### S1.5 — Service account and buckets

```bash
gcloud iam service-accounts create dam-exp-vm --display-name="DAM experiment VM identity" \
  --project=$EXP_PROJECT

gcloud storage buckets create gs://dam-exp-ckpt-$EXP_PROJECT --location=$R \
  --uniform-bucket-level-access --project=$EXP_PROJECT
gcloud storage buckets add-iam-policy-binding gs://dam-exp-ckpt-$EXP_PROJECT \
  --member="serviceAccount:dam-exp-vm@$EXP_PROJECT.iam.gserviceaccount.com" \
  --role="roles/storage.objectUser" --project=$EXP_PROJECT

gcloud storage buckets create gs://dam-exp-evidence-$EXP_PROJECT --location=$R \
  --uniform-bucket-level-access --project=$EXP_PROJECT
gcloud storage buckets update gs://dam-exp-evidence-$EXP_PROJECT --retention-period=1d --versioning \
  --project=$EXP_PROJECT
gcloud storage buckets add-iam-policy-binding gs://dam-exp-evidence-$EXP_PROJECT \
  --member="serviceAccount:dam-exp-vm@$EXP_PROJECT.iam.gserviceaccount.com" \
  --role="roles/storage.objectCreator" --project=$EXP_PROJECT

# Owner performs this binding: it is a project-level setIamPolicy.
gcloud projects add-iam-policy-binding $EXP_PROJECT \
  --member="serviceAccount:dam-exp-vm@$EXP_PROJECT.iam.gserviceaccount.com" \
  --role="roles/logging.logWriter" --condition=None
# VERIFY: exactly three bindings for this SA
gcloud projects get-iam-policy $EXP_PROJECT --flatten='bindings[].members' \
  --filter="bindings.members:serviceAccount:dam-exp-vm@$EXP_PROJECT.iam.gserviceaccount.com" \
  --format='value(bindings.role)'
gcloud storage buckets get-iam-policy gs://dam-exp-evidence-$EXP_PROJECT --format=json
```

Expected: `roles/logging.logWriter` at project scope; `objectUser` on checkpoints; `objectCreator` on
evidence. Nothing else, and no `allUsers`.

### S1.6 — Network

```bash
gcloud compute networks create dam-exp-net --subnet-mode=custom --project=$EXP_PROJECT
gcloud compute networks subnets create dam-exp-subnet --network=dam-exp-net \
  --region=$R --range=10.20.0.0/24 --project=$EXP_PROJECT
gcloud compute routers create dam-exp-router --network=dam-exp-net --region=$R --project=$EXP_PROJECT

gcloud compute firewall-rules create dam-exp-iap-ssh --network=dam-exp-net --direction=INGRESS \
  --action=ALLOW --rules=tcp:22 --source-ranges=35.235.240.0/20 --priority=100 \
  --target-tags=dam-exp-vm --project=$EXP_PROJECT
gcloud compute firewall-rules create dam-exp-ingress-deny --network=dam-exp-net --direction=INGRESS \
  --action=DENY --rules=all --source-ranges=0.0.0.0/0 --priority=65534 --project=$EXP_PROJECT
gcloud compute firewall-rules create dam-exp-egress-metadata --network=dam-exp-net --direction=EGRESS \
  --action=ALLOW --rules=tcp:80 --destination-ranges=169.254.169.254 --priority=900 --project=$EXP_PROJECT
gcloud compute firewall-rules create dam-exp-egress-https --network=dam-exp-net --direction=EGRESS \
  --action=ALLOW --rules=tcp:443 --destination-ranges=$ALLOWLIST_CIDRS --priority=1000 \
  --project=$EXP_PROJECT
gcloud compute firewall-rules create dam-exp-egress-deny --network=dam-exp-net --direction=EGRESS \
  --action=DENY --rules=all --destination-ranges=0.0.0.0/0 --priority=2000 --project=$EXP_PROJECT
# VERIFY
gcloud compute firewall-rules list --filter='network:dam-exp-net' --format='table(name,direction,priority,sourceRanges.list(),destinationRanges.list())'
```

No NAT is created. `$ALLOWLIST_CIDRS` is derived at this point and the fetch date recorded (A8).

### S1.7 — VM, created stopped

```bash
NUM=$(gcloud projects describe $EXP_PROJECT --format='value(projectNumber)')
gcloud compute instances create dam-exp-vm --project=$EXP_PROJECT --zone=$Z \
  --machine-type=e2-standard-2 --network=dam-exp-net --subnet=dam-exp-subnet \
  --no-address --boot-disk-auto-delete \
  --service-account=dam-exp-vm@$EXP_PROJECT.iam.gserviceaccount.com \
  --scopes=https://www.googleapis.com/auth/devstorage.read_write,https://www.googleapis.com/auth/logging.write \
  --boot-disk-size=10GB --boot-disk-type=pd-balanced \
  --create-disk=name=dam-exp-data,size=30GB,type=pd-balanced,auto-delete=no \
  --shielded-secure-boot --shielded-vtpm \
  --metadata=serial-port-enable=FALSE,block-project-ssh-keys=TRUE,enable-oslogin=TRUE \
  --tags=dam-exp-vm

gcloud compute instances stop dam-exp-vm --zone=$Z --project=$EXP_PROJECT
# VERIFY
gcloud compute instances describe dam-exp-vm --zone=$Z --project=$EXP_PROJECT \
  --format='value(status,serviceAccounts[0].email,serviceAccounts[0].scopes,networkInterfaces[0].accessConfigs)'
```

Expected: `TERMINATED`, `dam-exp-vm@…`, the two scopes, and **empty** access configs.

### S1.8 — Final verification and evidence

```bash
# Run the whole block twice; the outputs must be identical (X10).
for i in 1 2; do
  gcloud compute instances list --project=$EXP_PROJECT --format='value(name,status)'
  gcloud compute disks list --project=$EXP_PROJECT --format='value(name,sizeGb,type)'
  gcloud compute routers nats list --router=dam-exp-router --region=$R --project=$EXP_PROJECT
  gcloud compute addresses list --project=$EXP_PROJECT
  gcloud storage ls --project=$EXP_PROJECT
  gcloud iam service-accounts list --project=$EXP_PROJECT --format='value(email)'
done > stage1-verification.txt
```

Paste `stage1-verification.txt` into `docs/experiment-001-stage1-evidence.md` and commit it. **That file,
outside the experiment project, is the evidence** — deleting the project destroys everything else.

### 6.1 Rollback if any step fails

| Failed at | Action |
|---|---|
| S1.0 (a binding exists) | Stop. Do not create the project |
| S1.3 (an API will not enable) | Delete the project; nothing else exists |
| **S1.4 (cannot strip Editor)** | **Delete the project.** A project whose default SA has editor is not an environment this design can describe as isolated |
| S1.5–S1.7 | Run the cleanup in §4.4; the project deletion is the last step and the safest |
| Any step, unexplained behaviour | Delete the NAT first (none exists in Stage 1), stop the VM, then cleanup |

---

## 7. What Stage 1 does **not** do

- No NAT, no egress test, no workload, no checkpoint, no measurement.
- No verification of the metadata block, the guard, or the identity parser against a real response — all of
  that is Stage 2.
- No claim that isolation works. Stage 1 creates an isolated *shell* and proves nothing about behaviour
  inside it.

## 8. Authorization

**Stage 1 is not authorized by this document.** It is authorized only by an explicit operator instruction
naming Stage 1, after A1–A4, A8 and the Stage 1 items of A5 (inventory, Editor removal, identity, stopped
VM) are ticked.

Verification for this plan: `npm run verify` → 28 files, 910 tests, including 31 on the metadata guard and
13 on the identity path.
