# Experiment 001 — one application, one VM, measured

**Status: prepared, not executed. Nothing in this document has been run.** Authorization is staged —
see `docs/experiment-001-staged-authorization.md` for Stage 1/2/3 boundaries. Storage guarantees were
corrected by `docs/experiment-001-storage-audit.md`; where this plan and that audit differ, the audit
wins.
**Awaiting §§14 operator approval.** The decision analysis behind A1–A15 — what each item enables, costs,
risks and whether it is reversible — is in `docs/experiment-001-authorization.md`.

The purpose is narrow: replace estimates with billed reality for the application-side footprint — one
project, one VM, one disk, one lifecycle-managed NAT — and to prove the NAT lifecycle orderings that
are currently only unit-tested.

## 1. What is measured, and what is deliberately not

| Measured | Not measured, and why |
|---|---|
| VM cost at a known uptime | The DAM control plane (~$0.43/month estimated). It needs a second project and a Cloud Run deploy, and a two-hour sample would be dominated by free-tier allowances — the number would be noise. |
| Disk cost while stopped | Model token spend. No provider credentials are involved in this experiment. |
| NAT gateway and NAT IP cost, including removal | Cross-project isolation. It requires **two** application projects; deferred to M3-B5. |
| Snapshot cost and restore time | gVisor overhead (see `docs/adr-002-agent-sandbox.md`). It is a separate acceptance item, G1–G8. |
| Whether the NAT ambiguity (§2.1 of `docs/cost-model.md`) is real | — |
| Safe-shutdown ordering with real persistence | — |

Everything is in **one new project**, `$EXP_PROJECT`. **`creativoatwork-54e65` is not used, read or
modified.**

## 2. Architecture

```
$EXP_PROJECT  (new, disposable)
├── VPC dam-exp-net
│   ├── subnet dam-exp-subnet 10.20.0.0/24
│   ├── Cloud Router dam-exp-router          (no billable SKU; see §9)
│   └── Cloud NAT dam-exp-nat                created on start, deleted on stop
├── firewall
│   ├── ingress: allow 35.235.240.0/20 → tcp:22   (IAP only)
│   ├── ingress: deny all (priority 65534)
│   ├── egress: allow 169.254.169.254 → tcp:80     (metadata; supervisor only)
│   ├── egress: allow allowlisted CIDRs → tcp:443
│   └── egress: deny all (priority 2000)
├── VM dam-exp-vm   e2-standard-2, no external IP, created stopped
│   ├── boot disk 10 GiB pd-balanced   (auto-delete with the VM)
│   └── data disk 30 GiB pd-balanced   (auto-delete: NO — must be deleted explicitly)
├── service account dam-exp-vm
└── bucket dam-exp-ckpt-$EXP_PROJECT  (checkpoints, evidence)
```

The VM has **no address**. The only way in is IAP TCP forwarding, which is why the operator needs
`roles/iap.tunnelResourceAccessor`.

## 3. Resource inventory

| Resource | Name | Size / spec | Bills while VM stopped | Removal |
|---|---|---|---|---|
| Project | `$EXP_PROJECT` | — | no | `projects delete` |
| VPC + subnet | `dam-exp-net`, `dam-exp-subnet` | `10.20.0.0/24` | no | delete subnet, then network |
| Cloud Router | `dam-exp-router` | — | no separate charge (see §9) | delete router |
| Cloud NAT | `dam-exp-nat` | 1 VM, auto-allocated IP | **only if left behind** | delete NAT |
| NAT IP | auto-allocated | ephemeral, released with the NAT | with the NAT | released by NAT delete |
| Firewall rules | 5 | — | no | delete |
| VM | `dam-exp-vm` | `e2-standard-2` | no | delete VM |
| Boot disk | `dam-exp-vm` | 10 GiB pd-balanced | **yes** | deleted with the VM |
| Data disk | `dam-exp-data` | 30 GiB pd-balanced | **yes** | **not** auto-deleted |
| Service account | `dam-exp-vm` | — | no | delete |
| Bucket | `dam-exp-ckpt-$EXP_PROJECT` | ~1 GiB | **yes** (object storage) | empty, then delete |
| Logs | `_Default` | < 50 GiB | **yes**, retention 30 days | expiry |

## 4. Permissions

### 4.1 Operator (the human running the experiment)

Granted on `$EXP_PROJECT` for the duration, and only there:

| Role | Why |
|---|---|
| `roles/compute.admin` | Create and delete the VM, disks, network, NAT |
| `roles/iap.tunnelResourceAccessor` | SSH without a public address |
| `roles/compute.osAdminLogin` | OS Login sudo on the VM |
| `roles/iam.serviceAccountUser` | Attach `dam-exp-vm` to the VM |
| `roles/storage.admin` | Checkpoint bucket |
| `roles/serviceusage.serviceUsageAdmin` | Enable the APIs in §5 |

### 4.2 Worker service account `dam-exp-vm`

| Role | Scope | Effect |
|---|---|---|---|
| `roles/logging.logWriter` | project | Append log entries; **no log reads, no deletion** |
| `roles/storage.objectUser` | **checkpoint bucket only** | Create, read, list, delete checkpoints — rotation needs delete |
| `roles/storage.objectCreator` | **evidence bucket only** | Append evidence; **no read, no list, no delete** |

These bindings belong to the **VM service account**, which both the supervisor and the agent resolve to
through the metadata server. The agent's *effective* access is zero only because the metadata block stops
it obtaining a token — that block is the separation, not IAM. See
`docs/experiment-001-preflight-audit.md` §2.4.

Two corrections from review. `roles/monitoring.metricWriter` was removed: the uptime metric this
experiment reads is collected by the platform, not published by the guest. And a single bucket with
`objectAdmin` was split into two, because it let the worker delete the evidence it was being measured
against. The full analysis, including what a compromised worker could do with each binding, is in
`docs/experiment-001-final-spec.md` §1.

**Forbidden everywhere in this project**, and worth grepping for afterwards:

```
roles/owner            roles/editor        roles/compute.admin
roles/iam.serviceAccountAdmin              roles/iam.serviceAccountUser
roles/resourcemanager.projectIamAdmin      roles/secretmanager.admin
roles/firebasehosting.admin                roles/firebaserules.admin
```

## 5. APIs and their billing implications

| API | Why | Billing |
|---|---|---|
| `compute.googleapis.com` | The VM, disks, network | The experiment's whole subject |
| `oslogin.googleapis.com` | SSH without an external IP | Free |
| `iap.googleapis.com` | TCP forwarding for SSH | **Free** for TCP forwarding to VMs; check the current terms before relying on it |
| `logging.googleapis.com` | Audit trail for the measurement | 50 GiB/month free per account, then $0.50/GiB |
| `monitoring.googleapis.com` | Uptime metric used as an independent measurement | Free tier covers this volume |
| `storage.googleapis.com` | Checkpoints | $0.020/GiB-month |

No API here has an activation charge. Enabling an API starts billing **only** when a resource is used;
the resource that begins charging first in this plan is the data disk at provision time (§8, S1).

## 6. Checkpoint and recovery storage

| Layer | Location | Survives VM deletion? |
|---|---|---|
| Working checkpoint | `/srv/dam/checkpoint.json` on the data disk | No — the disk is deleted in cleanup |
| Durable checkpoint | `gs://dam-exp-ckpt-$EXP_PROJECT/checkpoints/<run>/checkpoint.json` | Yes, until the bucket is emptied |
| Evidence | `gs://dam-exp-ckpt-$EXP_PROJECT/evidence/` | Yes, until exported |

The experiment must prove the durable copy is readable after a **VM delete and recreate**, which is the
case that matters: a stopped VM keeps its disk, so it is the easy case.

## 7. Measurement, independent of the billing dashboard

Billing data lags by hours to a day. These four sources are immediate and independent:

| What | Command | Gives |
|---|---|---|
| Instance state and age | `gcloud compute instances describe dam-exp-vm --zone=$ZONE --format='value(status,creationTimestamp)'` | Current state |
| **Exact running seconds** | Activity logs (below) | Start/stop timestamps → billed uptime |
| Cumulative uptime | Monitoring `compute.googleapis.com/instance/uptime_total` | Cross-check against the logs |
| Provisioned storage | `gcloud compute disks list --format='table(name,sizeGb,type)'` | Disk cost, independent of state |
| NAT existence | `gcloud compute routers nats describe dam-exp-nat --router=dam-exp-router --region=$REGION` | Whether the gateway is billing |
| NAT addresses | `gcloud compute routers get-nat-ip-info dam-exp-router --region=$REGION` | Whether a NAT IP is allocated |

```bash
# Exact start/stop events, which is what compute billing is derived from.
gcloud logging read \
  'resource.type="gce_instance" AND (protoPayload.methodName="v1.compute.instances.start" OR protoPayload.methodName="v1.compute.instances.stop")' \
  --project=$EXP_PROJECT --limit=20 --format='table(timestamp,protoPayload.methodName)'
```

Then:

```
compute cost  = running_seconds / 3600 × $0.0670
disk cost     = 40 GiB × $0.10 × (hours_held / 730)
NAT cost      = hours_attached × ($0.0014 + $0.005)
egress cost   = max(0, GiB_out − 1) × $0.12
```

For exact SKU line items, the only authoritative source is **Cloud Billing → BigQuery export**, which
takes about a day to populate. Recommendation: enable it on the billing account (not this project) if
the operator wants the invoice matched to the measurement; otherwise the four sources above are enough
to check the estimate within a few percent.

## 8. Procedure

Durations and maximum spend are per stage. **Total wall clock ≈ 100 minutes; VM powered ≈ 55 minutes;
expected total ≈ $0.09; hard cap $5.**

### S1 — Provision, no NAT (20 min, ≤ $0.01)

```bash
gcloud projects create $EXP_PROJECT --name="DAM experiment 001"
gcloud billing projects link $EXP_PROJECT --billing-account=$BILLING

gcloud services enable compute.googleapis.com oslogin.googleapis.com iap.googleapis.com \
  logging.googleapis.com monitoring.googleapis.com storage.googleapis.com --project=$EXP_PROJECT

gcloud iam service-accounts create dam-exp-vm --project=$EXP_PROJECT

gcloud compute networks create dam-exp-net --subnet-mode=custom --project=$EXP_PROJECT
gcloud compute networks subnets create dam-exp-subnet --network=dam-exp-net \
  --region=$REGION --range=10.20.0.0/24 --project=$EXP_PROJECT

# Two buckets, deliberately: the worker may delete its own checkpoints but not the evidence
# it is being measured against. See docs/experiment-001-final-spec.md §1.2.
gcloud storage buckets create gs://dam-exp-ckpt-$EXP_PROJECT --location=$REGION \
  --uniform-bucket-level-access --project=$EXP_PROJECT
gcloud storage buckets add-iam-policy-binding gs://dam-exp-ckpt-$EXP_PROJECT \
  --member="serviceAccount:dam-exp-vm@$EXP_PROJECT.iam.gserviceaccount.com" \
  --role="roles/storage.objectUser" --project=$EXP_PROJECT

gcloud storage buckets create gs://dam-exp-evidence-$EXP_PROJECT --location=$REGION \
  --uniform-bucket-level-access --project=$EXP_PROJECT
gcloud storage buckets update gs://dam-exp-evidence-$EXP_PROJECT --retention-period=1d \
  --versioning --project=$EXP_PROJECT
# Versioning is not optional: without it a compromised worker can replace evidence outright and leave
# nothing to compare against. With it, a replacement shows up as a second generation.
# See docs/experiment-001-storage-audit.md §2.2.
gcloud storage buckets add-iam-policy-binding gs://dam-exp-evidence-$EXP_PROJECT \
  --member="serviceAccount:dam-exp-vm@$EXP_PROJECT.iam.gserviceaccount.com" \
  --role="roles/storage.objectCreator" --project=$EXP_PROJECT

gcloud compute routers create dam-exp-router --network=dam-exp-net --region=$REGION \
  --project=$EXP_PROJECT
# NOTE: no NAT yet. That is deliberate — S7 needs a state with no egress path.

gcloud compute instances create dam-exp-vm --project=$EXP_PROJECT --zone=$ZONE \
  --machine-type=e2-standard-2 --network=dam-exp-net --subnet=dam-exp-subnet \
  --no-address --boot-disk-auto-delete \
  --service-account=dam-exp-vm@$EXP_PROJECT.iam.gserviceaccount.com \
  --scopes=https://www.googleapis.com/auth/devstorage.read_write,https://www.googleapis.com/auth/logging.write \
  --boot-disk-size=10GB --boot-disk-type=pd-balanced \
  --create-disk=name=dam-exp-data,size=30GB,type=pd-balanced,auto-delete=no \
  --shielded-secure-boot --shielded-vtpm \
  --metadata=serial-port-enable=FALSE,block-project-ssh-keys=TRUE,enable-oslogin=TRUE \
  --tags=dam-exp-vm
```

**Before creating the VM**, strip the default service account's editor binding and assert the VM uses the
dedicated account — otherwise the bucket bindings are decorative
(`docs/experiment-001-preflight-audit.md` §2.3):

```bash
gcloud projects get-iam-policy $EXP_PROJECT \
  --flatten='bindings[].members' \
  --filter='bindings.members:<project-number>-compute@developer.gserviceaccount.com' \
  --format='value(bindings.role)'          # roles/editor must be removed if present
gcloud compute instances describe dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT \
  --format='value(serviceAccounts[0].email)'   # must be dam-exp-vm@...
```

**Billing starts here**: two disks exist. 20 minutes ≈ $0.002. This stage proves the idle cost is real
before anything runs.

### S2 — Firewall and no-egress baseline (10 min, ≤ $0.01)

```bash
# Ingress: IAP only, then deny everything else.
gcloud compute firewall-rules create dam-exp-iap-ssh --network=dam-exp-net --direction=INGRESS \
  --action=ALLOW --rules=tcp:22 --source-ranges=35.235.240.0/20 --priority=100 \
  --target-tags=dam-exp-vm --project=$EXP_PROJECT
gcloud compute firewall-rules create dam-exp-ingress-deny --network=dam-exp-net \
  --direction=INGRESS --action=DENY --rules=all --source-ranges=0.0.0.0/0 \
  --priority=65534 --project=$EXP_PROJECT

# Egress: metadata for the supervisor, allowlisted HTTPS, then deny.
gcloud compute firewall-rules create dam-exp-egress-metadata --network=dam-exp-net \
  --direction=EGRESS --action=ALLOW --rules=tcp:80 --destination-ranges=169.254.169.254 \
  --priority=900 --project=$EXP_PROJECT
gcloud compute firewall-rules create dam-exp-egress-https --network=dam-exp-net \
  --direction=EGRESS --action=ALLOW --rules=tcp:443 \
  --destination-ranges=$ALLOWLIST_CIDRS --priority=1000 --project=$EXP_PROJECT
gcloud compute firewall-rules create dam-exp-egress-deny --network=dam-exp-net \
  --direction=EGRESS --action=DENY --rules=all --destination-ranges=0.0.0.0/0 \
  --priority=2000 --project=$EXP_PROJECT
```

`$ALLOWLIST_CIDRS`: derive from `https://api.github.com/meta` (`git`), plus the npm registry and model
API ranges. **Record the fetch date** — the list rots, and the acceptance plan asks for it.

**Assert checkpoint single-tenancy** — the bucket is one worker's only because exactly one binding
exists, so check it rather than assume it (audit §1.2):

```bash
gcloud storage buckets get-iam-policy gs://dam-exp-ckpt-$EXP_PROJECT --format=json \
  | jq -r '.bindings[] | "\(.role) -> \(.members[])"'
# expect exactly: roles/storage.objectUser -> serviceAccount:dam-exp-vm@...
```

SSH in and record the baseline:

```bash
gcloud compute ssh dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT --tunnel-through-iap
# Inside:
sudo adduser --system --group --shell /usr/sbin/nologin dam-agent
curl -s -m 5 -o /dev/null -w '%{http_code}\n' https://registry.npmjs.org    # expect failure: no NAT
```

### S3 — Create NAT, start, validate (20 min, ≤ $0.02)

```bash
gcloud compute routers nats create dam-exp-nat --router=dam-exp-router --region=$REGION \
  --nat-all-subnet-ip-ranges --auto-allocate-nat-external-ips --project=$EXP_PROJECT
gcloud compute instances start dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT
```

Then, on the VM, run the metadata guard and the checks in `docs/m3b-security-acceptance.md` that are
exercisable without gVisor (S1–S4 with the mutation, S6–S9, S13, S15–S19). Record each result.

The guard is a **readiness precondition**, not a formality: `src/worker/metadata-guard.ts` refuses to
report a worker ready if the VM's attached identity is not `dam-exp-vm` with only the intended scopes, any
probe is missing, any path from the agent reaches the metadata server, the `OUTPUT` or `FORWARD` rule is
absent, or the rules do not survive a reboot. The probe commands and the
mutation tests are in `docs/experiment-001-identity-boundary.md` §3. **A guard that has not been mutated
has not been proven** — run M1–M5.

### S4 — Harmless workload (15 min, ≤ $0.02)

No GitHub credentials, no model calls:

```bash
sudo -u dam-agent bash -lc '
  mkdir -p /srv/workspace && cd /srv/workspace && git init -q .
  npm init -y >/dev/null && npm install --no-audit --no-fund is-number
  node -e "require(\"is-number\")(42) || process.exit(1)"
  git add -A && git -c user.email=e@example.test -c user.name=exp commit -qm "experiment 001"
'
```

Proves: egress to the registry works, `npm install` works as the agent uid, the workspace is writable,
and the commit gives the checkpoint step something to preserve.

**The agent does not upload anything.** It writes observations to a local directory; the supervisor
(root) uploads them through `checkEvidenceWrite` and `evidenceObjectName`. A limit enforced inside the
untrusted process is a suggestion, and a worker with a storage identity can bypass every count by calling
the API directly (`docs/experiment-001-preflight-audit.md` §3.4).

### S5 — Checkpoint (10 min, ≤ $0.01)

```bash
# On the VM:
sudo -u dam-agent sh -c 'cd /srv/workspace && git rev-parse HEAD > /srv/dam-checkpoint.sha'

# Checkpoint: mutable, the worker may rotate it.
gcloud storage cp /srv/dam-checkpoint.sha \
  gs://dam-exp-ckpt-$EXP_PROJECT/checkpoints/run-001/checkpoint.sha --project=$EXP_PROJECT
gcloud storage cat gs://dam-exp-ckpt-$EXP_PROJECT/checkpoints/run-001/checkpoint.sha \
  --project=$EXP_PROJECT   # must print the same SHA

# Evidence: uploaded by the SUPERVISOR, not the agent, with a unique name and a precondition.
# The condition guards our own bugs; retention is what stops an adversary replacing the object.
NAME="evidence/alpha/worker-alpha-1/task_0001/a1/000001/checkpoint/$(openssl rand -hex 8)"
gcloud storage cp /srv/dam-checkpoint.sha "gs://dam-exp-evidence-$EXP_PROJECT/$NAME" \
  --if-generation-match=0 --project=$EXP_PROJECT
```

### S6 — Stop and remove NAT (10 min, ≈ $0)

```bash
gcloud compute instances stop dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT
gcloud compute routers nats delete dam-exp-nat --router=dam-exp-router --region=$REGION \
  --project=$EXP_PROJECT --quiet
```

Verify: `gcloud compute routers nats list --router=dam-exp-router --region=$REGION` is empty, and
`gcloud compute addresses list --project=$EXP_PROJECT` shows no NAT address. **This is the moment the
NAT ambiguity is answered** — wait 15 minutes and check whether the billing SKU for NAT uptime stops
(§7) or whether it keeps accruing while the VM is stopped. Record the answer; it updates
`docs/cost-model.md` §2.1 either way.

### S7 — Start with no egress path (10 min, ≤ $0.01)

```bash
gcloud compute instances start dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT
```

On the VM, create and run the preflight the supervisor will run before any agent starts:

```bash
# /srv/preflight.sh — create once, at S3.
cat >/srv/preflight.sh <<'EOF'
#!/usr/bin/env bash
# Exits non-zero unless the egress path the worker needs is usable.
set -u
for url in https://registry.npmjs.org https://api.github.com; do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$url" || true)
  if [ "${code:-000}" = "000" ]; then
    echo "preflight: unreachable $url"
    exit 2
  fi
done
echo "preflight: egress ready"
EOF
chmod 0755 /srv/preflight.sh

/srv/preflight.sh; echo "exit=$?"   # S7 expects non-zero; S8 expects zero
```

**Pass:** the preflight fails, so an agent would never have been started. This is the cloud half of the
`network-not-ready` contract that `tests/worker-supervisor.test.ts` covers locally.

### S8 — Recreate NAT, restore, verify (15 min, ≤ $0.02)

```bash
gcloud compute routers nats create dam-exp-nat --router=dam-exp-router --region=$REGION \
  --nat-all-subnet-ip-ranges --auto-allocate-nat-external-ips --project=$EXP_PROJECT
```

```bash
# On the VM: restore from the durable checkpoint and confirm the tree is intact.
gcloud storage cp gs://dam-exp-ckpt-$EXP_PROJECT/checkpoints/run-001/checkpoint.sha /srv/restored.sha \
  --project=$EXP_PROJECT
diff /srv/dam-checkpoint.sha /srv/restored.sha
sudo -u dam-agent sh -c 'cd /srv/workspace && git log --oneline -1'
./preflight.sh && echo "egress ready"
```

### S9 — Measure (10 min, ≈ $0)

Run §7's commands and write the numbers into `docs/experiment-001-results.md` (created at execution time,
not now).

### S10 — Cleanup (15 min, → $0)

§11, in order.

## 9. Cloud Router charges

The pricing model bills **Cloud NAT** (per VM per hour), **NAT IP addresses** ($0.005/hour) and **NAT data
processing** ($0.045/GiB). The Cloud Router itself does not appear as a separate hourly SKU in that
model. Two honest caveats:

- The router is free *as used by NAT*; router **attachments** (Intercom, VPN) are billable and are not
  used here.
- "No separate charge" is a reading of the current pricing page, not an invoice. S6/S9 should confirm it:
  if a router line appears in the billing export, record it.

Nothing else in this plan is a network control-plane charge: VPC networks, subnets, firewall rules and
routes have no hourly cost.

## 10. NAT lifecycle validation

Eight properties. Four are provable in the cloud with this plan; four are supervisor behaviours that this
experiment cannot exercise because the supervisor is not deployed — they are unit-tested, and their
cloud proof belongs to M3-B2.

| # | Property | How | Where |
|---|---|---|---|
| N1 | VM cannot execute agent work before egress is ready | S7 preflight fails while NAT does not exist | **Cloud** |
| N2 | NAT is created on start and is active | `routers nats describe` → `ACTIVE` after S3 | **Cloud** |
| N3 | Required destinations work | S4 (npm) + `curl` to GitHub and the model API from the VM | **Cloud** |
| N4 | Unauthorized destinations are denied | `curl` to `example.com`, to a direct IP with `--resolve`, and to `169.254.169.254` | **Cloud** |
| N5 | NAT and its IPs are gone after shutdown | S6 verification: NAT list empty, address list empty, `get-nat-ip-info` empty | **Cloud** |
| N6 | Manual stop permanently blocks automatic start | Requires the supervisor; `tests/worker-supervisor.test.ts` proves the contract, cloud proof is M3-B2 | **Unit now** |
| N7 | NAT failure prevents agent execution | S7 is the cloud proxy (no NAT → no work). The supervisor's `network-not-ready` refusal is unit-tested | **Both, partially** |
| N8 | Shutdown failure leaves no billable network resources | S10's verifier fails the cleanup if any NAT or address remains; the supervisor's teardown-failure path is unit-tested | **Both** |

### 10.1 The cleanup verifier (run at S10 and by M3-B2)

```bash
#!/usr/bin/env bash
set -euo pipefail
project="$1"; region="$2"; router="$3"
nats=$(gcloud compute routers nats list --router="$router" --region="$region" --project="$project" --format='value(name)')
[ -z "$nats" ] || { echo "FAIL: NAT still present: $nats"; exit 1; }
ips=$(gcloud compute routers get-nat-ip-info "$router" --region="$region" --project="$project" --format='value(natIp[])')
[ -z "$ips" ] || { echo "FAIL: NAT IPs still allocated: $ips"; exit 1; }
echo "OK: no billable NAT resources"
```

This is the operation N8 needs: a shutdown that "succeeded" while leaving a NAT behind is a shutdown
that bills silently.

## 11. Cleanup and rollback

Order matters: network charges stop first, storage last.

```bash
# 1. Egress (stops NAT billing immediately, even if the VM is still up).
gcloud compute routers nats delete dam-exp-nat --router=dam-exp-router --region=$REGION \
  --project=$EXP_PROJECT --quiet || true

# 2. Compute.
gcloud compute instances stop dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT --quiet || true
gcloud compute instances delete dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT --quiet
# The data disk does NOT auto-delete; delete it explicitly.
gcloud compute disks delete dam-exp-data --zone=$ZONE --project=$EXP_PROJECT --quiet || true

# 3. Evidence out, then storage.
mkdir -p ./experiment-001-evidence
gcloud storage cp -r gs://dam-exp-evidence-$EXP_PROJECT ./experiment-001-evidence/ --project=$EXP_PROJECT
gcloud storage cp -r gs://dam-exp-ckpt-$EXP_PROJECT ./experiment-001-evidence/ --project=$EXP_PROJECT

# The evidence bucket has a 1-day retention policy, so its objects cannot be deleted yet. The
# operator clears the policy first — it exists to stop the *worker* deleting evidence, not to stop
# the operator cleaning up. Only do this after the copy above.
gcloud storage buckets update gs://dam-exp-evidence-$EXP_PROJECT --clear-retention-period \
  --project=$EXP_PROJECT

gcloud storage rm -r gs://dam-exp-evidence-$EXP_PROJECT --project=$EXP_PROJECT
gcloud storage rm -r gs://dam-exp-ckpt-$EXP_PROJECT --project=$EXP_PROJECT
gcloud storage buckets delete gs://dam-exp-evidence-$EXP_PROJECT --project=$EXP_PROJECT
gcloud storage buckets delete gs://dam-exp-ckpt-$EXP_PROJECT --project=$EXP_PROJECT

# 4. Network and identity.
gcloud compute firewall-rules delete dam-exp-iap-ssh dam-exp-ingress-deny \
  dam-exp-egress-metadata dam-exp-egress-https dam-exp-egress-deny \
  --project=$EXP_PROJECT --quiet
gcloud compute routers delete dam-exp-router --region=$REGION --project=$EXP_PROJECT --quiet
gcloud compute networks subnets delete dam-exp-subnet --region=$REGION --project=$EXP_PROJECT --quiet
gcloud compute networks delete dam-exp-net --project=$EXP_PROJECT --quiet
gcloud iam service-accounts delete dam-exp-vm@$EXP_PROJECT.iam.gserviceaccount.com \
  --project=$EXP_PROJECT --quiet

# 5. The last step, and the one that guarantees no lingering charge.
gcloud projects delete $EXP_PROJECT --quiet
```

### 11.1 What cleanup must not delete

| Keep | Where |
|---|---|
| Source repositories | GitHub — never part of this project |
| Approval checkpoint and evidence | Copied out in step 3, before the bucket is removed |
| DAM data | None exists yet; the future DAM project is not this project |
| The experiment log | `docs/experiment-001-results.md`, committed |

### 11.2 Lingering charges

| After | Still billing |
|---|---|
| VM stopped | disks, snapshots, bucket objects, retained logs |
| VM deleted | data disk (**auto-delete is off**), bucket, logs |
| NAT deleted | nothing network-related |
| Project deleted | nothing; Google shuts the project down immediately, and the 30-day window is only for undelete |

## 12. Maximum spend

| Stage | Duration | Max |
|---|---|---|
| S1 provision | 20 min | $0.002 |
| S2 firewall | 10 min | $0.001 |
| S3 NAT + validate | 20 min | $0.020 |
| S4 workload | 15 min | $0.020 |
| S5 checkpoint | 10 min | $0.010 |
| S6 stop, NAT delete | 10 min | $0.001 |
| S7 no-egress | 10 min | $0.012 |
| S8 restore | 15 min | $0.020 |
| S9 measure | 10 min | $0.001 |
| S10 cleanup | 15 min | — |
| **Total if the plan runs normally** | ≈ 2 h | **≈ $0.09** |
| **Total if the operator abandons it for 48 h** | | **≈ $3.91** |
| **Hard cap to authorize** | | **$5.00** |

Set a billing budget of **$2** with alerts at 50% and 100% on `$EXP_PROJECT` before S1. It is an alert,
not a cap: nothing stops automatically, which is why S10 exists and why the cap is set at the
abandonment figure rather than at the expected one.

## 13. Rollback

| Situation | Action |
|---|---|
| NAT creation fails | Stop the VM, fix or abandon; nothing else is billable beyond disks |
| VM will not start | Delete and recreate from the same command; the data disk is untouched |
| Egress does not work | Verify the allowlist CIDRs and the NAT; do not widen the firewall to test — that would invalidate the experiment |
| Checkpoint restore fails | The stopping point is the data disk, which still exists; record the failure, do not delete the disk |
| Anything unexplained | **Delete the NAT first** (stops network billing), then stop the VM, then investigate |
| Full abort | §11 from step 1 |

## 14. Operator approval checklist

Nothing below is ticked. Each item is a decision, not a step.

- [ ] A1. I approve creating a **new** project `$EXP_PROJECT`, not touching `creativoatwork-54e65`.
- [ ] A2. I approve the billing cap: **$5.00**, with a $2 budget alert.
- [ ] A3. I understand the idle floor is real: two disks start billing at S1, before anything runs.
- [ ] A4. I approve granting myself the six roles in §4.1, on this project only, for the experiment's
      duration, plus `roles/billing.user` on the billing account to link the project. The billing role is
      account-scoped and is the broadest permission in this plan; I will remove it after the experiment.
- [ ] A5. I approve the worker service account having exactly the **three bindings** in §4.2 (one project, two bucket-scoped) and nothing else.
- [ ] A6. I have read `docs/adr-002-agent-sandbox.md` and accept that **Unix permissions are not the
      sandbox**; this experiment validates permissions and NAT, not the final agent boundary.
- [ ] A7. I accept that gVisor (G1–G8) is **not** part of this experiment and must be validated before
      any agent runs unattended.
- [ ] A8. I have derived `$ALLOWLIST_CIDRS` and recorded the date they were fetched.
- [ ] A9. I accept that N6 and half of N7/N8 are unit-tested only, and their cloud proof is M3-B2.
- [ ] A10. I will run S6's NAT-removal verification and record whether NAT billing stops, because that
      answers the ambiguity in `docs/cost-model.md` §2.1 either way.
- [ ] A11. I will not widen a firewall rule to make a test pass.
- [ ] A12. I will copy the checkpoint and evidence out before deleting the bucket.
- [ ] A13. I understand the data disk does **not** auto-delete and will delete it explicitly.
- [ ] A14. I will run §11 to project deletion, or schedule it within 24 hours.
- [ ] A15. I will record the results in `docs/experiment-001-results.md` and update
      `docs/cost-model.md` §2.1 if the NAT observation differs from the assumption.

**No provisioning until A1–A15 are ticked.** The plan is written so that the most expensive mistake —
leaving NAT or a disk behind — is caught by a script rather than by remembering.
