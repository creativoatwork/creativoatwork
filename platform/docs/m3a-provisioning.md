# M3-A — cloud security foundation

An exact provisioning specification for the operator. **Nothing here has been executed.** No project,
service account, database, bucket, secret, network or VM exists.

Placeholders:

| Placeholder | Example | Notes |
|---|---|---|
| `<DAM_PROJECT>` | `dam-control-a1b2` | DEV AGENT MANAGER's own project |
| `<APP_PROJECT>` | `app-alpha-a1b2` | The first test application's own project |
| `<BILLING>` | `01A2B3-C4D5E6` | The operator's billing account id |
| `<REGION>` | `us-central1` | Compute and Cloud Run |
| `<ZONE>` | `us-central1-a` | Test worker |
| `<FS_LOCATION>` | `nam5` | Firestore; per project, chosen deliberately |

`creativoatwork-54e65` appears nowhere in this document. It is not modified: no IAM binding, no
service, no rule set, no deploy.

## 0. Preconditions the operator must satisfy

- A Google Cloud organisation or an account that can create projects and link billing.
- `gcloud` authenticated as an operator with `roles/resourcemanager.projectCreator` **for this
  procedure only**. The platform never receives this role.
- The GitHub App does not exist yet; M3-B creates it. M3-A provisions only what the control plane and
  worker need before any repository is attached.

## A. DEV AGENT MANAGER project

### A1. Create and enable

```bash
# Operator runs. The platform is never given these permissions.
gcloud projects create "$DAM_PROJECT" --name="DEV AGENT MANAGER"
gcloud billing projects link "$DAM_PROJECT" --billing-account="$BILLING"

gcloud services enable \
  firestore.googleapis.com \
  run.googleapis.com \
  secretmanager.googleapis.com \
  storage.googleapis.com \
  iamcredentials.googleapis.com \
  logging.googleapis.com \
  monitoring.googleapis.com \
  cloudscheduler.googleapis.com \
  identitytoolkit.googleapis.com \
  firebase.googleapis.com \
  --project="$DAM_PROJECT"
```

### A2. Firestore

```bash
gcloud firestore databases create \
  --database='(default)' \
  --location="$FS_LOCATION" \
  --type=firestore-native \
  --project="$DAM_PROJECT"
```

The application uses the default database. Rules are committed at `platform/firestore.rules` and deny
every client read and write; the control plane reaches Firestore through its own IAM identity, which
bypasses rules by design. Deploy them before the first Cloud Run revision:

```bash
firebase deploy --only firestore:rules --project="$DAM_PROJECT"
# from a directory whose firebase.json points at platform/firestore.rules, or:
firebase deploy --only firestore:rules --project="$DAM_PROJECT" --config=platform/firebase.emulator.json
```

Verification: an unauthenticated REST read returns `403`.

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  "https://firestore.googleapis.com/v1/projects/$DAM_PROJECT/databases/(default)/documents/applications"
# expected: 403
```

### A3. Firebase Authentication (independent of the studio's)

```bash
# Enable the Google sign-in provider and register the dashboard origin.
gcloud identity-platform config update --project="$DAM_PROJECT"   # console equivalent below
```

The console path is the reliable one for M3-A: **Firebase console → Authentication → Sign-in method →
Google → Enable**, then **Settings → Authorized domains → add** the dashboard host.

**The dashboard is hosted in the DAM project, not the studio site.** The M1 plan put it at
`creativoatwork.com/devagentmanager`, which would require adding the DAM project's `authDomain` to the
site's CSP in `firebase.json` — a modification this phase forbids. Hosting it at
`$DAM_PROJECT.web.app` (optionally later `dam.creativoatwork.com` via DNS, which changes no Hosting
configuration) keeps the studio site untouched and keeps the platform's authentication inside its own
project. Recorded in `.ai/decisions.md`.

Verification: after the first dashboard build (M5), sign in and confirm the token's `aud` is
`$DAM_PROJECT`.

### A4. Service accounts

```bash
gcloud iam service-accounts create dam-control \
  --display-name="DAM control plane" --project="$DAM_PROJECT"

gcloud iam service-accounts create dam-scheduler \
  --display-name="DAM scheduler" --project="$DAM_PROJECT"
```

### A5. IAM — least privilege, listed exactly

| Member | Role | Scope | Why |
|---|---|---|---|
| `dam-control@$DAM.iam.gserviceaccount.com` | `roles/datastore.user` | project | Read/write platform state. This is the only identity with Firestore access. |
| | `roles/secretmanager.secretAccessor` | **on the GitHub App key only** | Mint installation tokens |
| | `roles/logging.logWriter` | project | Structured logs |
| | `roles/monitoring.metricWriter` | project | Custom metrics |
| | `roles/run.invoker` | **not granted** | The control plane is invoked by the scheduler, not by itself |
| `dam-scheduler@$DAM.iam.gserviceaccount.com` | `roles/run.invoker` | **on the `dam-control` service only** | Trigger ticks |
| | `roles/datastore.user` | **not granted** | The scheduler holds no state access |

```bash
gcloud projects add-iam-policy-binding "$DAM_PROJECT" \
  --member="serviceAccount:dam-control@$DAM_PROJECT.iam.gserviceaccount.com" \
  --role="roles/datastore.user"
gcloud projects add-iam-policy-binding "$DAM_PROJECT" \
  --member="serviceAccount:dam-control@$DAM_PROJECT.iam.gserviceaccount.com" \
  --role="roles/logging.logWriter"
gcloud projects add-iam-policy-binding "$DAM_PROJECT" \
  --member="serviceAccount:dam-control@$DAM_PROJECT.iam.gserviceaccount.com" \
  --role="roles/monitoring.metricWriter"
```

**Never granted, to anyone in this project:** `roles/owner`, `roles/editor`,
`roles/iam.serviceAccountAdmin`, `roles/iam.serviceAccountUser` (except the operator, below),
`roles/resourcemanager.projectCreator`, `roles/resourcemanager.projectIamAdmin`,
`roles/firebasehosting.admin`, `roles/firebaserules.admin`.

Verify the absence, which matters more than the presence:

```bash
gcloud projects get-iam-policy "$DAM_PROJECT" --format=json \
  | grep -E 'projectCreator|projectIamAdmin|serviceAccountUser|owner|editor' || echo "clean"
```

### A6. Secrets

| Secret | Content | Readable by |
|---|---|---|
| `github-app-private-key` | PEM from the GitHub App (M3-B) | `dam-control` only |
| `github-app-id` | Numeric App id, not secret in the strict sense, kept here for one source of truth | `dam-control` |
| `worker-audience` | The audience string workers request (`dam-control-plane`) | `dam-control` |

```bash
gcloud secrets create github-app-private-key --replication-policy=automatic --project="$DAM_PROJECT"
# later, after the App exists:
gcloud secrets versions add github-app-private-key --data-file=./app.pem --project="$DAM_PROJECT"
gcloud secrets add-iam-policy-binding github-app-private-key \
  --member="serviceAccount:dam-control@$DAM_PROJECT.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor" --project="$DAM_PROJECT"
```

Model provider keys are **not** here. They belong to the workers, because that is where they are used;
see §B7.

### A7. Artifacts and exports

```bash
gcloud storage buckets create "gs://dam-state-$DAM_PROJECT" \
  --location="$REGION" --uniform-bucket-level-access --project="$DAM_PROJECT"
```

Holds Firestore exports and control-plane reports. **Application artifacts do not go here** — each
application's artifacts live in its own project, so a misconfigured URL cannot cross applications.

### A8. Monitoring — the alerts that must exist before execution

```bash
# A log-based metric for confirmed isolation failures.
gcloud logging metrics create dam_security_denials \
  --description="security.denied events from the control plane" \
  --log-filter='resource.type="cloud_run_revision" AND jsonPayload.event="security.denied"' \
  --project="$DAM_PROJECT"
```

Then, in Cloud Monitoring (console is reliable for these):

| Alert | Condition | Notify |
|---|---|---|
| Isolation denial | `dam_security_denials` > 0 over 5 min | Operator email |
| Control plane errors | Cloud Run 5xx ratio > 5% over 10 min | Operator email |
| Budget | Billing budget `$50`, 50%/90%/100% thresholds | Operator email |
| Firestore reads | `document/read_count` > 50% of the daily free quota | Operator email |

The last one is the tripwire for a runaway loop; without it, quota exhaustion degrades to failed reads.

## B. Test application project

### B1. Create and enable

```bash
gcloud projects create "$APP_PROJECT" --name="DAM test application"
gcloud billing projects link "$APP_PROJECT" --billing-account="$BILLING"
gcloud services enable \
  compute.googleapis.com \
  firestore.googleapis.com \
  secretmanager.googleapis.com \
  storage.googleapis.com \
  iamcredentials.googleapis.com \
  logging.googleapis.com \
  monitoring.googleapis.com \
  --project="$APP_PROJECT"
```

### B2. Its own Firestore, Auth and storage

```bash
gcloud firestore databases create --database='(default)' --location="$FS_LOCATION" \
  --type=firestore-native --project="$APP_PROJECT"
gcloud storage buckets create "gs://dam-artifacts-$APP_PROJECT" \
  --location="$REGION" --uniform-bucket-level-access --project="$APP_PROJECT"
```

Firebase Auth is also enabled here if the application itself uses it. That is the application's own
authentication, separate from the platform's; the platform never reads it.

### B3. Worker service account

```bash
gcloud iam service-accounts create "dam-worker-$(echo "$APP_PROJECT" | tr -d '-')" \
  --display-name="DAM worker for $APP_PROJECT" --project="$APP_PROJECT"
```

Record its unique id — this becomes the worker's `identityKey`:

```bash
gcloud iam service-accounts describe \
  "dam-worker-...@$APP_PROJECT.iam.gserviceaccount.com" \
  --format='value(uniqueId)' --project="$APP_PROJECT"
```

### B4. Network — no public address, restricted egress

```bash
gcloud compute networks create dam-net --subnet-mode=custom --project="$APP_PROJECT"
gcloud compute networks subnets create dam-subnet \
  --network=dam-net --region="$REGION" --range=10.10.0.0/24 --project="$APP_PROJECT"

# NAT so the worker can reach an allowlist without an external address.
gcloud compute routers create dam-router --network=dam-net --region="$REGION" --project="$APP_PROJECT"
gcloud compute routers nats create dam-nat --router=dam-router --region="$REGION" \
  --nat-all-subnet-ip-ranges --auto-allocate-nat-external-ips --project="$APP_PROJECT"
```

Firewall. Priorities matter: GCE's implied egress allow is 65535, so a higher-priority deny is what
actually restricts traffic.

```bash
# 900: the metadata server, which is how the worker obtains its identity token.
gcloud compute firewall-rules create dam-egress-metadata \
  --network=dam-net --direction=EGRESS --action=ALLOW --rules=tcp:80 \
  --destination-ranges=169.254.169.254 --priority=900 --project="$APP_PROJECT"

# 1000: HTTPS to the maintainable allowlist.
gcloud compute firewall-rules create dam-egress-https-allowlist \
  --network=dam-net --direction=EGRESS --action=ALLOW --rules=tcp:443 \
  --destination-ranges='<ALLOWLIST_CIDRS>' --priority=1000 --project="$APP_PROJECT"

# 2000: deny everything else outbound, including RFC1918.
gcloud compute firewall-rules create dam-egress-deny-all \
  --network=dam-net --direction=EGRESS --action=DENY --rules=all \
  --destination-ranges=0.0.0.0/0 --priority=2000 --project="$APP_PROJECT"

# Ingress: none. Workers accept no connections.
gcloud compute firewall-rules create dam-ingress-deny \
  --network=dam-net --direction=INGRESS --action=DENY --rules=all \
  --source-ranges=0.0.0.0/0 --priority=1000 --project="$APP_PROJECT"
```

**How to build `<ALLOWLIST_CIDRS>`.** GitHub publishes its ranges at `https://api.github.com/meta`
(`git` and `hooks` keys); the npm registry sits behind a CDN whose ranges are large and change. This is
coarse and the document says so rather than pretending otherwise:

```bash
curl -s https://api.github.com/meta | jq -r '.git[]' | paste -sd, -
# plus the model API host ranges, plus the control-plane URL's range
```

Two honest limitations:

1. IP allowlisting for CDN-fronted services admits more than the intended host. The compensating
   control is that a worker holds no credential for anything it should not reach.
2. A CIDR list rots. It must be re-derived on a schedule, and the `ROADMAP.md` revisit trigger records
   that a secure web proxy replaces it when that maintenance becomes real work.

### B5. Dedicated disk and VM

```bash
gcloud compute instances create "dam-worker-$APP_PROJECT" \
  --project="$APP_PROJECT" --zone="$ZONE" --machine-type=e2-standard-2 \
  --network=dam-net --subnet=dam-subnet --no-address \
  --service-account="dam-worker-...@$APP_PROJECT.iam.gserviceaccount.com" \
  --scopes=https://www.googleapis.com/auth/cloud-platform \
  --boot-disk-size=20GB --boot-disk-type=pd-balanced \
  --create-disk="name=dam-data-$APP_PROJECT,size=60GB,type=pd-balanced,auto-delete=no" \
  --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
  --tags=dam-worker \
  --metadata=serial-port-enable=FALSE,block-project-ssh-keys=TRUE
```

`--no-address` is the requirement, not a preference: a worker with a public IP is reachable from the
internet and its token is worth stealing.

**The VM is stopped by default** — see `docs/adr-001-vm-lifecycle.md`. Provisioning creates it and
leaves it stopped; dispatch starts it. The `--metadata` flags here are the minimum; the supervisor adds
the per-uid metadata block and process limits at boot.

The data disk is persistent and auto-delete is off, so a recreated VM reattaches the same workspace.

### B6. Its own IAM

| Member | Role | Scope |
|---|---|---|
| worker SA | `roles/secretmanager.secretAccessor` | **on this project's secrets only** |
| | `roles/storage.objectAdmin` | **on `dam-artifacts-$APP_PROJECT` only** |
| | `roles/logging.logWriter` | project |
| | `roles/monitoring.metricWriter` | project |
| | `roles/datastore.user` | **NOT granted** — the worker has no reason to read platform state |
| | `roles/iam.serviceAccountUser` | **NOT granted** — no impersonation of anything |

```bash
gcloud storage buckets add-iam-policy-binding "gs://dam-artifacts-$APP_PROJECT" \
  --member="serviceAccount:dam-worker-...@$APP_PROJECT.iam.gserviceaccount.com" \
  --role="roles/storage.objectAdmin" --project="$APP_PROJECT"
```

### B7. Application secrets

```bash
gcloud secrets create APP_DATABASE_URL --replication-policy=automatic --project="$APP_PROJECT"
gcloud secrets create DEEPSEEK_API_KEY   --replication-policy=automatic --project="$APP_PROJECT"
```

Model keys live in the application's project because that is where they are consumed, and a worker can
read only its own. The consequence is honest: spend is per application, and a leaked key costs money
for one application — not access to another.

### B8. Monitoring per application

| Alert | Condition |
|---|---|
| VM down | `compute.googleapis.com/instance/uptime` missing for 10 min |
| CPU sustained | > 90% for 15 min (an agent loop) |
| Disk pressure | > 85% used |
| Egress spikes | NAT bytes > baseline × 5 |

## C. Cross-cutting security checks

Run these immediately after provisioning, before any job is dispatched. They are the M3-A half of
`docs/m3a-acceptance-tests.md`.

| Check | Command (from where) | Expected |
|---|---|---|
| Worker SA cannot read platform Firestore | from the worker VM, using the metadata token | `403 PERMISSION_DENIED` |
| Worker SA cannot read another project's secret | `gcloud secrets versions access` from the worker | `PERMISSION_DENIED` |
| Worker SA cannot list another project's bucket | `gcloud storage ls gs://other` | `403` |
| Worker cannot reach another VM | `curl` to the other VM's internal IP | timeout |
| Worker cannot impersonate any other SA | `gcloud iam service-accounts keys create` / `signJwt` | `PERMISSION_DENIED` |
| No external IP on the worker | `gcloud compute instances describe ... natIP` | empty |
| Platform project has no Hosting authority | `get-iam-policy` grep | no `firebasehosting` or `firebaserules` |

## D. Deployment and rollback

### Deploy order

1. Rules (`firestore.rules`) — deny-all before anything writes.
2. Control plane image and Cloud Run revision, private.
3. Scheduler job pointing at it.
4. Worker VM.
5. Worker binding (operator, `identityKey` = the SA's unique id).
6. First acceptance test.

Nothing is deployed in M3-A. This order is for M3-B.

### Rollback

| Component | Procedure | Notes |
|---|---|---|
| Cloud Run | `gcloud run services update-traffic dam-control --to-revisions=<previous>=100` | Keeps state; Firestore is unaffected |
| Firestore rules | Re-deploy the previous `firestore.rules` from git | Fails closed if a deploy is missed |
| Worker | Delete the VM and recreate from the template; reattach the data disk | Uncommitted work is lost, committed work is on `dam/…` branches |
| Binding | Remove it; the worker stops being able to claim | Immediate |
| Whole application | `applications.transition(id, 'quarantine')`, then stop the VM, then revoke the binding | Order matters: stop work before removing access |

## E. Inventory and cost

See `docs/operations.md` for the full inventory, IAM list, secret inventory and monthly estimate.

## F. Provisioning checklist

Copy this into the operator's runbook and tick as you go. Nothing above is ticked.

**DAM project**

- [ ] F1. Project created, billing linked
- [ ] F2. APIs enabled (11 listed in §A1)
- [ ] F3. Firestore default database created
- [ ] F4. `firestore.rules` deployed; unauthenticated REST read returns `403`
- [ ] F5. Firebase Auth enabled with Google provider; dashboard domain authorized
- [ ] F6. `dam-control` and `dam-scheduler` service accounts created
- [ ] F7. IAM bindings applied exactly as §A5; forbidden roles verified absent
- [ ] F8. GitHub App secrets created (values arrive in M3-B)
- [ ] F9. State bucket created
- [ ] F10. Log metric `dam_security_denials` created
- [ ] F11. Four alert policies created (denials, 5xx, budget, Firestore reads)

**Test application project**

- [ ] F12. Project created, billing linked, APIs enabled
- [ ] F13. Firestore default database created
- [ ] F14. Artifacts bucket created
- [ ] F15. Worker service account created; unique id recorded
- [ ] F16. VPC, subnet, router, NAT created
- [ ] F17. Firewall rules applied: metadata allow, HTTPS allowlist, deny-all egress, deny-all ingress
- [ ] F18. Allowlist CIDRs derived and recorded with the date they were fetched
- [ ] F19. Data disk and VM created: no external address, shielded, OS Login, serial port off
- [ ] F20. Worker IAM applied; `datastore.user` and `serviceAccountUser` verified absent
- [ ] F21. Application secrets created
- [ ] F22. Per-application alerts created

**Cross-cutting**

- [ ] F23. Every row of §C executed, with output pasted into `docs/m3a-acceptance-tests.md`
- [ ] F24. Worker binding registered with the SA's unique id
- [ ] F25. `creativoatwork-54e65` confirmed untouched: no new binding, service or rule in it
- [ ] F26. Budget alert confirmed against the billing account
- [ ] F27. A **second** test application provisioned identically (`<APP_PROJECT_B>`), because the
      negative tests in `docs/m3a-acceptance-tests.md` T3–T7 and T10 need a real second project to
      attack. A single application cannot demonstrate cross-project isolation.

Only after F1–F27 may the first job be dispatched. Then run T1–T10; execution is not authorized until
those pass with recorded evidence.
