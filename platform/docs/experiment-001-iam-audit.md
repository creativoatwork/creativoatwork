# Experiment 001 — IAM and authorization audit

**Read-only. Nothing provisioned, no API enabled, no IAM or billing changed.**
Branch `dam-foundation`, repository `creativoatwork/creativoatwork`, parent commit `bbc520e`.

Two defects in the Stage 1 plan, one of them blocking.

---

## 1. Findings

| # | Finding | Severity | Correction |
|---|---|---|---|
| **I1** | **The project creator is automatically granted `roles/owner`.** The plan said the billing-account owner creates the project and the operator receives seven limited roles, and never mentioned that the creator becomes Owner. "Seven limited roles" was presented as the complete authority picture; it was not | **High** — the authority model was incomplete | Owner is documented explicitly, separated from the limited roles, and assigned a retention decision (§2) |
| **I2** | **The seven roles cannot perform two required Stage 1 steps.** `gcloud iam service-accounts create` needs `iam.serviceAccounts.create` (`roles/iam.serviceAccountAdmin`), which is absent. Removing `roles/editor` from the default service account needs `resourcemanager.projects.setIamPolicy` (`roles/resourcemanager.projectIamAdmin`), which is also absent | **Blocking** — Stage 1 would fail at S1.4 and S1.5 | The seven are replaced by **six** correctly composed roles, with the two IAM-policy steps moved to the project Owner (§3) |
| I3 | Two of the seven (`iap.tunnelResourceAccessor`, `compute.osAdminLogin`) are Stage 2 needs, granted a stage early | Low | Deferred to Stage 2 |
| I4 | `roles/resourcemanager.projectIamAdmin` is effectively "make yourself Owner": it can grant any role, including Owner | Medium | Not granted to the operator; the Owner performs the two IAM changes instead |

---

## 2. Who is Owner, and what happens to it

### 2.1 The fact the plan omitted

`gcloud projects create` (and the console) grants the creating principal **`roles/owner`** on the new
project. This is automatic, it is inherited to every resource in the project, and it includes
`resourcemanager.projects.setIamPolicy` and `resourcemanager.projects.delete`.

| Question | Answer |
|---|---|
| Who becomes Owner immediately after creation? | **The principal that created the project** — the billing-account owner in the two-person arrangement, or the operator themselves if they are the same person |
| Does that grant remain? | Unless explicitly removed, **yes, indefinitely** |
| Does the operator also receive Owner? | **No**, in the two-person arrangement. The operator receives the six limited roles in §3 and nothing else |
| Can the creator's Owner be removed safely? | **Yes, after** the limited roles exist *and* another principal can still administer IAM. Removing it first locks the project: `setIamPolicy` requires a role that includes it, and if nobody holds one, no further change is possible short of support |
| Does project administration and recovery remain possible without Owner? | **Partly.** `projectIamAdmin` can manage IAM; `serviceAccountAdmin` can manage service accounts; `projectDeleter` can delete the project. What Owner adds is the ability to grant Owner to someone else and to recover from a missing binding |
| Are there inherited Owner/Editor grants? | **Possibly, and they must be checked.** An organisation- or folder-level grant to the operator inherits to the project, and no project-level review would show it |

### 2.2 Recommendation: keep Owner on the billing-account owner

Owner is held by the human who owns the money and could delete the project anyway. Removing it removes the
recovery path — the ability to fix a broken IAM state — and buys nothing, because the Owner is not the
party the isolation model defends against.

Three rules that make this safe rather than merely convenient:

1. **Owner is never granted to the platform.** No service account — experiment or production — receives
   `roles/owner` or `roles/editor`. That is what the default-compute-account removal (S1.4) exists to
   enforce, and it is checked at exit.
2. **Owner is not counted among the limited roles.** It is an account-level capability that arrives with
   creation. The plan now lists it in its own row with "retained, held by the creator" as its disposition.
3. **If the operator is the same person as the billing-account owner — the likely case in a one-person
   studio — then the operator *is* the Owner, and every "least privilege" statement in this plan applies
   to the platform and to delegation, not to them.** Saying otherwise would be the exact overclaim this
   audit exists to remove. Recorded in the exit evidence (X12).

If a genuine two-person separation is wanted, the Creator keeps Owner and the operator never receives it.
That is the arrangement the role counts below assume.

### 2.3 Inherited grants — check the ancestors

```bash
gcloud organizations get-iam-policy $ORG --format=json | grep -i "$OPERATOR_EMAIL" || echo "no org binding"
gcloud resource-manager folders list --organization=$ORG   # then get-iam-policy on each ancestor
gcloud projects get-iam-policy $EXP_PROJECT --flatten='bindings[].members' \
  --filter="bindings.members:user:$OPERATOR_EMAIL" --format='value(bindings.role)'
```

An org-level Editor for the operator makes every project-level restriction decorative. **If an ancestor
grant exists, stop**: either the experiment is not isolated, or a different principal must run it.

---

## 3. The corrected role list

### 3.1 Why the count changed: six, then seven, now six — differently composed

| Report | Roles | Problem |
|---|---|---|
| Earlier | 6: compute.admin, iap.tunnel, osAdminLogin, serviceAccountUser, storage.admin, serviceusageAdmin | Missing `projectDeleter`, so cleanup could not delete the project; and two Stage 2 roles granted early |
| Previous | 7: the six plus `resourcemanager.projectDeleter` | Count fixed, **composition still wrong**: no way to create a service account, no way to change IAM |
| **Now** | **6: the seven minus the two Stage 2 roles, plus `iam.serviceAccountAdmin`; `projectIamAdmin` avoided entirely** | Every listed role is needed for Stage 1 and every Stage 1 step is covered |

The lesson is worth stating: the count was never the problem. A role list is only meaningful if each entry
maps to a step the operator actually performs, and two of the seven did not.

### 3.2 Stage 1 operator roles — six, all project-scoped

| # | Role | Key permissions | Purpose in Stage 1 |
|---|---|---|---|
| 1 | `roles/serviceusage.serviceAdmin` | `serviceusage.services.enable`, `.get`, `.list` | Enable the six APIs (S1.3) |
| 2 | `roles/compute.admin` | `compute.instances.*`, `compute.disks.*`, `compute.networks.*`, `compute.subnetworks.*`, `compute.routers.*`, `compute.firewalls.*` | VPC, subnet, router, five firewall rules, VM, two disks (S1.6, S1.7) |
| 3 | `roles/storage.admin` | `storage.buckets.*`, `storage.objects.*`, bucket `setIamPolicy` | Create both buckets, set versioning and the retention policy, bind the VM SA on each (S1.5) |
| 4 | `roles/iam.serviceAccountAdmin` | `iam.serviceAccounts.create`, `.delete`, `.get`, `.setIamPolicy` | Create `dam-exp-vm`, and delete it at cleanup (S1.5) |
| 5 | `roles/iam.serviceAccountUser` | `iam.serviceAccounts.actAs` | Attach `dam-exp-vm` to the VM at creation (S1.7) |
| 6 | `roles/resourcemanager.projectDeleter` | `resourcemanager.projects.delete` | Cleanup (S5) |

**Deliberately absent:** `roles/owner`, `roles/editor`, `roles/resourcemanager.projectIamAdmin`,
`roles/iam.serviceAccountTokenCreator`, `roles/iam.roleAdmin`, `roles/billing.*`.

### 3.3 The two IAM-policy steps move to the Owner

Both need `resourcemanager.projects.setIamPolicy`, which only `projectIamAdmin` or `owner` provide — and
`projectIamAdmin` can grant Owner to itself, so granting it to the operator defeats the purpose.

| Step | Who | Command |
|---|---|---|
| S1.4 — strip `roles/editor` from `<num>-compute@developer.gserviceaccount.com` | **Owner (creator)** | `projects remove-iam-policy-binding` |
| S1.5b — grant `roles/logging.logWriter` to `dam-exp-vm` | **Owner (creator)** | `projects add-iam-policy-binding` |
| Grant the operator's six roles | **Owner (creator)** | the loop in S1.2 |

In a one-person studio the Owner and the operator are the same person, and these three steps are performed
by them in the Owner capacity. That is stated, not hidden.

### 3.4 Stage 2 additions — granted only when Stage 2 is authorized

| Role | Purpose |
|---|---|
| `roles/iap.tunnelResourceAccessor` | SSH to a VM with no external IP |
| `roles/compute.osAdminLogin` | OS Login sudo inside the VM, to create `dam-agent` and run the probes |

Total across both stages: **eight**, reached in two steps rather than seven up front.

### 3.5 Confirmation

| Claim | Status |
|---|---|
| No project-level Owner on the operator | Depends on the arrangement: **in the two-person case, confirmed by the S1.2 verification**; in the one-person case, the operator *is* Owner and that is recorded |
| No project-level Editor anywhere — including the default compute SA | Enforced by S1.4 and checked at exit (X3) |
| No IAM-administrator role on the operator | **Yes** — `projectIamAdmin` is not granted; the Owner performs those two steps |
| No service-account-administrator grant beyond what Stage 1 needs | `serviceAccountAdmin` is granted because Stage 1 creates a service account. It is the narrowest predefined role that allows it; a custom role with just `create`/`delete`/`get` would be narrower and requires `iam.roles.create` — a broader permission — so the predefined role is the smaller total grant |

---

## 4. Project creation and billing separation

| Step | Who | Permission |
|---|---|---|
| Create the project | **Billing-account owner** | `resourcemanager.projects.create` at org/folder level — **never** granted to the operator |
| Link billing | **Billing-account owner** | `billing.resourceAssociations.create` on the account — **never** granted to the operator |
| Become Owner of the new project | Automatic, creator | `roles/owner`, retained (§2) |
| Grant the operator six roles | Owner | `resourcemanager.projects.setIamPolicy` |
| Perform S1.4 and S1.5b | Owner | same |
| Everything else | Operator | the six roles |

**After creation the creator retains:** `roles/owner` on the experiment project only — nothing at
organisation or billing scope beyond what they already held, and nothing on any other project.

**Planned cleanup of the creator's grants:** none. Owner is the recovery path and is removed with the
project. If the operator is a different person and the Owner's involvement ends at S1.5b, the Owner may
retain Owner until project deletion; removing it early removes the ability to fix a broken IAM state, which
is the one failure mode that cannot be repaired from inside the project.

**Independence:** no binding is added to `creativoatwork-54e65`, to a future DAM project, or to any managed
application project. Verified by four `PERMISSION_DENIED` calls and an unchanged IAM policy diff, pasted
into the exit evidence.

---

## 5. Stage 1 inventory — reproduced

**Six APIs:** `compute.googleapis.com`, `oslogin.googleapis.com`, `iap.googleapis.com`,
`logging.googleapis.com`, `monitoring.googleapis.com`, `storage.googleapis.com`.

| # | Resource | Scope | Created by | Purpose | Deletion |
|---|---|---|---|---|---|
| 1 | Project `$EXP_PROJECT` | global | Billing owner | The experiment footprint | `projects delete` |
| 2 | Six APIs | project | Operator | Minimum for the resources below | with the project |
| 3 | SA `dam-exp-vm` | project | Operator | The VM's identity, used by the **supervisor**, not the agent | before the project |
| 4 | `roles/logging.logWriter` → `dam-exp-vm` | project | **Owner** | Guest logging | with the project |
| 5 | `roles/storage.objectUser` → `dam-exp-vm` | checkpoint bucket | Operator | Checkpoint read/write/delete | with the bucket |
| 6 | `roles/storage.objectCreator` → `dam-exp-vm` | evidence bucket | Operator | Append-only evidence | with the bucket |
| 7 | Remove `roles/editor` from the default compute SA | project | **Owner** | The step that makes the bucket bindings mean anything | n/a |
| 8 | VPC `dam-exp-net` | `us-central1` | Operator | Isolation | deleted |
| 9 | Subnet `dam-exp-subnet` `10.20.0.0/24` | `us-central1` | Operator | Address space, no external address | deleted |
| 10 | Router `dam-exp-router` | `us-central1` | Operator | Container for NAT in Stage 3; no NAT now | deleted |
| 11 | Firewall: IAP SSH ingress `35.235.240.0/20 → tcp:22` | project | Operator | The only way in | deleted |
| 12 | Firewall: deny all ingress | project | Operator | Explicit, not implied | deleted |
| 13 | Firewall: metadata egress `169.254.169.254:80` | project | Operator | Supervisor's identity path | deleted |
| 14 | Firewall: HTTPS allowlist egress | project | Operator | Allowlisted CIDRs only | deleted |
| 15 | Firewall: deny all egress | project | Operator | The rule that actually restricts | deleted |
| 16 | VM `dam-exp-vm` `e2-standard-2` `us-central1-a` | zone | Operator | Worker host, **created TERMINATED**, `--no-address`, two OAuth scopes | deleted |
| 17 | Boot disk 10 GiB `pd-balanced` | zone | with VM | OS + CLIs | auto-deletes |
| 18 | Data disk 30 GiB `pd-balanced` | zone | with VM | Workspace | **`auto-delete=no`** |
| 19 | Checkpoint bucket `dam-exp-ckpt-$EXP_PROJECT` | `us-central1` | Operator | Checkpoints | emptied, deleted |
| 20 | Evidence bucket `dam-exp-evidence-$EXP_PROJECT` | `us-central1` | Operator | Evidence, versioning on, 1-day unlocked retention | exported, policy cleared, deleted |
| 21 | Logging `_Default` | project | implicit | Audit trail, 30-day retention | expires with the project |

Absent: NAT, external IP, container runtime, workload, model credentials.

---

## 6. Recommendation

**Stage 1 can be performed without granting the operator excessive permissions — in the two-person
arrangement.** The corrected six-role set covers every operator step, `projectIamAdmin` is avoided
entirely by moving two IAM changes to the Owner, and the two Stage 2 roles are deferred.

**In the one-person arrangement the framing must change rather than be fudged:** the operator is the
project Owner because they created it, and no amount of role list changes that. What remains true is that
**no service account and no platform component holds Owner or Editor**, which is the property the isolation
model actually depends on. The exit evidence records which arrangement applied (X12).

Verification for this audit: `npm run verify` → 28 files, 910 tests. Nothing provisioned.
