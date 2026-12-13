# Operations

Inventory, cost, accounts, IAM, secrets, deployment, rollback and monitoring for M3-A. Everything here
is a plan: **nothing is provisioned**.

## 1. Resource inventory

### DEV AGENT MANAGER project (`<DAM_PROJECT>`)

| Resource | Type | Purpose | Cost driver |
|---|---|---|---|
| `dam-control` | Cloud Run service, private | Control plane: dispatch, budgets, gate evaluation | vCPU-seconds |
| `dam-tick` | Cloud Scheduler job | Invokes `/internal/tick` every minute | $0.10/job/month |
| `(default)` | Firestore database | Applications, tasks, events, usage, checkpoints | reads/writes/storage |
| `dam-control` SA | Service account | Only identity with Firestore access | free |
| `dam-scheduler` SA | Service account | Invoker only | free |
| `github-app-private-key` | Secret Manager v1 | Mints installation tokens | $0.06/version/mo |
| `dam-state-<project>` | Cloud Storage bucket | Exports and control-plane reports | $0.02/GB/mo |
| `dam_security_denials` | Log-based metric | Isolation tripwire | free tier |
| 4 alert policies | Cloud Monitoring | Denials, 5xx, budget, Firestore reads | free tier |

### Test application project (`<APP_PROJECT_A>`, and `<APP_PROJECT_B>` for the negative tests)

| Resource | Type | Purpose | Cost driver |
|---|---|---|---|
| `dam-worker-<app>` | Compute Engine VM, `e2-standard-2` | Executes one application's work | ~$0.067/h while running |
| `dam-data-<app>` | Persistent disk, 60 GB `pd-balanced` | Workspace, survives VM rebuild | ~$0.10/GB/mo |
| `dam-net` / `dam-subnet` | VPC + subnet, custom | No public address | free |
| `dam-router` / `dam-nat` | Cloud Router + NAT | Egress for a worker with no external IP | $0.044/h + $0.045/GB |
| 4 firewall rules | VPC firewall | Metadata allow, HTTPS allowlist, deny egress, deny ingress | free |
| `dam-worker-<app>` SA | Service account | Own secrets, own bucket only | free |
| `dam-artifacts-<app>` | Cloud Storage bucket | That application's artifacts | $0.02/GB/mo |
| App secrets | Secret Manager | App credentials and model keys | $0.06/version/mo |
| 4 alert policies | Cloud Monitoring | VM down, CPU, disk, egress | free tier |

## 2. Monthly cost estimate

Assumptions, stated so the estimate can be argued with: `us-central1`, list prices at the time of
writing, one test application, a worker running **20 hours per month** rather than 24/7, and no model
spend (which is unbounded by nature and belongs to the budget system, not this table).

| Line | Basis | Monthly |
|---|---|---|
| Worker VM | $0.0671/h × 20 h | **$1.34** |
| Worker VM, if left running | $0.0671/h × 730 h | $49.00 |
| Persistent disk ×2 apps | $0.10/GiB/mo × 40 GiB × 2 | **$8.00** |
| Cloud NAT ×2 | lifecycle-managed: only while running | **$0–1** |
| Cloud NAT data processing | $0.045/GB × ~20 GB | ~$0.90 |
| Cloud Run | scales to zero; ~43k ticks/mo at minimal CPU | **$0–5** |
| Cloud Scheduler | 1 job | $0.10 |
| Firestore | within free tier (50k reads / 20k writes per day) | **$0** |
| Secret Manager | ~8 versions, low access volume | ~$0.60 |
| Cloud Storage | ~5 GB | ~$0.10 |
| Monitoring / Logging | within free tier | $0 |
| Standard snapshots ×2 | 12 GiB compressed × $0.05 × 2 | **$1.20** |
| **Total, workers stopped when idle** | | **≈ $10/month** |
| **Total, workers left running** | | **≈ $120/month** |

**Correction:** an earlier version of this table used $0.044/hour for NAT and called it the dominant
cost. That is the rate for gateways serving more than 32 VMs. At this scale NAT is $0.0014 per VM per
hour plus $0.005 per IP, so two gateways are ≈ $9/month. **Persistent disk is the dominant fixed cost**,
not NAT. Full numbers and scenarios are in `docs/cost-model.md`.

With one test application the figure is roughly **$8/month** for that application plus under $1 for the
control plane — the number to approve before provisioning. `docs/cost-model.md` is the authority; this
table is a summary.

## 3. Accounts and projects the operator must create

| # | Item | Who | Why the platform cannot |
|---|---|---|---|
| 1 | Google Cloud billing account linkage | Operator | The platform holds no billing authority |
| 2 | `<DAM_PROJECT>` | Operator | The platform holds no `projectCreator` |
| 3 | `<APP_PROJECT_A>`, `<APP_PROJECT_B>` | Operator | Same |
| 4 | GitHub App (M3-B) | Operator | Requires an account-level action and repository installation |
| 5 | Model provider accounts and keys | Operator | Commercial relationship |
| 6 | Operator email for alerts | Operator | — |

## 4. IAM — the complete list

| Principal | Role | Scope | Never |
|---|---|---|---|
| `dam-control` SA | `roles/datastore.user` | DAM project | No Hosting, no IAM, no project creation |
| `dam-control` SA | `roles/secretmanager.secretAccessor` | `github-app-private-key` only | Not project-wide secret access |
| `dam-control` SA | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | DAM project | — |
| `dam-scheduler` SA | `roles/run.invoker` | `dam-control` service only | No Firestore |
| worker SA (per app) | `roles/secretmanager.secretAccessor` | that project's secrets only | No `datastore.user`, no `serviceAccountUser` |
| worker SA (per app) | `roles/storage.objectAdmin` | that project's artifacts bucket only | Not project-wide storage |
| worker SA (per app) | `roles/logging.logWriter`, `roles/monitoring.metricWriter` | its own project | — |
| operator | `roles/owner` or equivalent | each project | Never granted to the platform |

Forbidden everywhere, and worth grepping for after provisioning:

```
roles/owner            roles/editor                  roles/iam.serviceAccountUser
roles/iam.serviceAccountAdmin                        roles/resourcemanager.projectCreator
roles/resourcemanager.projectIamAdmin                roles/firebasehosting.admin
roles/firebaserules.admin                            roles/cloudfunctions.admin
```

## 5. Secret inventory

| Secret | Project | Read by | Rotates |
|---|---|---|---|
| `github-app-private-key` | DAM | `dam-control` SA | Every 90 days, or on suspicion |
| `github-app-id` | DAM | `dam-control` SA | With the App |
| `worker-audience` | DAM | `dam-control` SA | With a control-plane release |
| `APP_DATABASE_URL` (example) | App | worker SA | Per application policy |
| `DEEPSEEK_API_KEY` | App | worker SA | Per provider policy |
| `OPENAI_API_KEY` | App | worker SA | Per provider policy |
| `ANTHROPIC_API_KEY` | App | worker SA | Per provider policy |

Rules: one secret per credential, one IAM binding, no shared "platform secrets" secret, no secret in
git, no secret in a prompt, no API that returns a secret value.

## 6. Deployment

### Order (M3-B)

1. Deploy `firestore.rules` — deny-all first, so nothing is exposed while the rest lands.
2. Build and push the control-plane image; deploy Cloud Run with `--no-allow-unauthenticated`.
3. Create the scheduler job; verify one tick returns 200 from the scheduler's identity and 403 from
   anything else.
4. Build the worker image; create the VM from it.
5. Register the worker binding with the service account's unique id.
6. Run `docs/m3a-acceptance-tests.md` T1–T10.

### Rollback

| Component | Procedure | State impact |
|---|---|---|
| Cloud Run | `gcloud run services update-traffic dam-control --to-revisions=<previous>=100` | None; Firestore unaffected |
| Rules | Re-deploy the previous `firestore.rules` from git | None; fails closed |
| Worker | Delete and recreate from the template; reattach the data disk | Uncommitted work lost; `dam/…` branches survive |
| Binding | Remove; worker cannot claim | Immediate |
| Application | Quarantine → stop VM → revoke binding | In that order, so work stops before access is removed |
| Whole platform | Quarantine every application; the control plane holds no application data beyond metadata | — |

## 7. Monitoring

| Signal | Alert | Threshold | Why it exists |
|---|---|---|---|
| `dam_security_denials` | Pager | > 0 in 5 min | A confirmed isolation failure or a misconfigured worker |
| Cloud Run 5xx ratio | Email | > 5% over 10 min | Control-plane fault |
| Firestore `document/read_count` | Email | > 50% of daily free quota | Runaway loop — the realistic failure mode |
| Billing budget | Email | 50 / 90 / 100% of $50 | Spend |
| Worker uptime missing | Email | 10 min | VM down mid-task |
| Worker CPU | Email | > 90% for 15 min | Agent loop |
| Worker disk | Email | > 85% | Workspace growth |
| NAT egress bytes | Email | > 5× baseline | Exfiltration attempt or a runaway `npm install` |

The last one is the closest thing to exfiltration detection without a proxy, and it is coarse. Recorded
honestly rather than presented as a DLP control.

## 8. Revocation runbook

| Scenario | Actions | Order |
|---|---|---|
| Suspected worker compromise | Quarantine application → stop VM → remove binding → delete SA → rotate that application's secrets → review its event log for other applications' identifiers | Contain first, then revoke |
| Suspected control-plane compromise | Stop the scheduler → redeploy the last known-good revision with traffic to zero → rotate the GitHub App key → rotate model keys → review `dam_security_denials` | Deny access, then investigate |
| GitHub App key leaked | Create a new key on the App, add as a new secret version, redeploy, delete the old version, review installation activity | Overlap, then remove |
| Operator account lost | Break-glass via the organisation; the platform holds no recovery path by design | — |

**Terminated worker, residual window:** a token already minted stays valid until it expires (≤1 hour).
Revocation closes the window immediately because the binding is gone; expiry closes it naturally. Both
are needed, and `docs/m3a-acceptance-tests.md` T10 records the sequence rather than claiming instant
invulnerability.

## 9. Operational risks, stated

- **Persistent disk dominates the idle cost**: $8/month per application for 80 GiB that mostly sits
  unused. Snapshot-and-delete after long idleness is the only lever, and it trades money for restore
  time.
- **Egress allowlisting is coarse.** CIDR lists for GitHub and CDN-fronted registries admit more than
  the intended host, and they rot. Documented in `docs/m3a-provisioning.md` §B4.
- **The metadata server is reachable inside the sandbox.** An agent can obtain its own worker's identity
  token; the token is only useful against the control plane, and the application is fixed by binding.
  Nested sandboxing is a recorded future hardening step.
- **A single control plane is a single trust domain for metadata.** It can read every application's task
  history. It cannot read workspaces or secrets.
- **No tested restore yet.** Firestore export exists as a plan; an untested backup is not a backup.
