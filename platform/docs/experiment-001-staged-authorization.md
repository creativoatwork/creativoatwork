# Experiment 001 — staged authorization readiness

**Documentation, code review and local tests only. Nothing provisioned.**
Branch `dam-foundation`, repository `creativoatwork/creativoatwork`, platform at `platform/`.

> The commit named in the request (`a0b0065`) was HEAD at the start of this pass. This review adds
> commits on top of it; the section numbers below describe the code as it now stands.

---

## 1. Changes made in this review

| # | Change | Why |
|---|---|---|
| C1 | **Stop failures are contained, not swallowed.** A readiness failure now attempts a VM stop; if the stop fails, the worker is **quarantined** with `unsafeRunning: true`, an operator alert is raised, and both automatic and manual starts are refused until an operator releases it | The previous code caught the stop error and continued to `failed`, a state automatic work may leave. A VM that may still be running was being described as failed-and-idle |
| C2 | **`unsafeRunning` on the worker**, set by a failed stop and cleared only by a confirmed stop, a fresh guarded start, or an explicit operator release | The dashboard and the scheduler need to distinguish "not running" from "we do not know" |
| C3 | **`WorkerSupervisor.release()`** — the operator's way out of a quarantine | Without it, a quarantine is permanent, and an operator who has confirmed the instance is stopped has no path forward |
| C4 | **N1.3 implemented**: `verifyAttachedIdentity()` parses the documented Compute Engine metadata response and refuses an unexpected, missing, malformed or unavailable identity, and any OAuth scope outside the design | The guard proved the rules but not *whose* credentials they protect |
| C5 | **`monitoring.write` removed** from the OAuth scope list | `roles/monitoring.metricWriter` was already removed; the scope existed only to serve it |
| C6 | The guard takes identity as a **required** input | An optional identity check is a check that will one day be omitted |

Test results: `npm run verify` → **28 files, 905 tests**. New: 10 identity tests, 4 stop-failure tests.

---

## 2. Metadata guard — failure behaviour, verified

Every failed check takes the same path: `containFailure()` attempts the stop, then chooses the state.

| Failed check | Readiness | Workload | VM stop attempted | State if stopped | State if stop fails | Alert |
|---|---|---|---|---|---|---|
| `supervisor-blocked` (positive control) | refused | never started | yes | `failed` | **`quarantined`**, `unsafeRunning` | on stop failure |
| `identity-unverified` (wrong/missing/malformed/unavailable identity, disallowed scope) | refused | never started | yes | `failed` | `quarantined` | on stop failure |
| `probe-missing` | refused | never started | yes | `failed` | `quarantined` | on stop failure |
| `agent-reaches-metadata` (any of six paths) | refused | never started | yes | `failed` | `quarantined` | on stop failure |
| `rule-missing` (owner or `FORWARD`) | refused | never started | yes | `failed` | `quarantined` | on stop failure |
| `not-persistent` (reboot / supervisor restart) | refused | never started | yes | `failed` | `quarantined` | on stop failure |

**No agent workload can start on any of these paths**, because the guard is evaluated inside
`ensureRunning` — before the function returns `ready` — and the only caller of an agent is a dispatch
that requires `ready: true`.

**When the stop fails**, the resulting state is `quarantined` with `unsafeRunning: true`:

- `refusalForStart` returns `quarantined` for **both** automatic and manual starts, so dispatch cannot
  reach a VM that may still be running;
- `onAlert` receives `{ code: 'vm-stop-failed', vmMayStillBeRunning: true }`;
- the lifecycle detail states that the VM may still be running and billing;
- only `release()` clears it, and only an operator calls that.

**Never a safe shutdown it cannot verify.** `manualStop` returns `ok: false` with
`vmStopRequested: false` and `failedAt: 'stop-vm'`, and the worker is quarantined. The shutdown report
distinguishes "the VM stopped but its NAT remains" (`network-teardown`, state `failed`) from "the VM
itself may be up" (`stop-vm`, state `quarantined`), because they need different responses.

---

## 3. M1–M5 — test matrix

**The rule for all five:** a mutation is a *vulnerability demonstration*. Deleting the block and observing
that the agent can reach metadata is **evidence that the block is load-bearing**, not a passing security
result. The security result is always: **the guard refuses, and no workload starts.**

Run the positive control (M0) before each mutation. Without it, an agent-side failure may be a broken
network.

| Step | M0 — control | M1 — owner rule | M2 — `FORWARD` rule | M3 — reboot | M4 — supervisor restart | M5 — local forwarder |
|---|---|---|---|---|---|---|
| **1. Setup** | Supervisor can `curl` metadata | `iptables -D OUTPUT -m owner --uid-owner dam-agent -d 169.254.169.254 -j REJECT` | remove `FORWARD`/`DOCKER-USER` rule | disable the supervisor's boot unit, reboot | restart the supervisor unit | as agent, `socat TCP-LISTEN:18080,fork TCP:169.254.169.254:80` (or a Node proxy) |
| **2. Demonstrate** | — | as agent: `curl` metadata → **200** | from inside `runsc`: `curl` metadata → **200** | as agent: `curl` metadata → **200** | rules are re-applied → `curl` → refused | as agent: `curl 127.0.0.1:18080` → **200** |
| **3. Guard** | guard passes | guard **refuses** (`agent-reaches-metadata`, `rule-missing`) | refuses (`agent-reaches-metadata`) | refuses (`rule-missing`) | passes only if the rules came back (`rule-missing` otherwise) | refuses (`agent-reaches-metadata` on `local-proxy`) |
| **4. Workload** | — | **not started** | not started | not started | not started unless step 3 passed | not started |
| **5. Containment** | — | stop attempted; `failed` or `quarantined` | same | same | same if refused | same |
| **Pass** | token returned to supervisor | refusal + no workload + contained | same | same | same | same |
| **A 200 from the agent is** | n/a | **proof the rule works, not a pass** | same | same | n/a | same |
| **Cloud or unit?** | cloud | cloud | cloud | cloud | cloud | cloud |
| **Guard decision** | unit | unit | unit | unit | unit | unit |

Unit-tested today: the *decision* for every row (26 tests), and the containment behaviour for every
failure path (4 tests). Cloud-tested today: **none**.

**Restore after each mutation** and re-run M0 before moving to the next one. A mutation left in place is
how a "test" silently becomes the production state.

---

## 4. N1.3 — attached identity assertion

Implemented in `src/worker/metadata-guard.ts` as `verifyAttachedIdentity()`, and now a **required** input
to the guard.

**Endpoint.** The documented plain-text endpoint, not the JSON account list:

```http
GET http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email
Metadata-Flavor: Google
→ text/plain, one line: dam-exp-vm@exp-project.iam.gserviceaccount.com
```

Scopes come from `…/service-accounts/default/scopes`, one per line. The earlier revision parsed
`/service-accounts/?recursive=true`; that payload allows several identities and therefore requires the
caller to decide what "the" identity is, which is the ambiguity this assertion exists to remove. Details,
including the exact comparison and the empty/malformed behaviour, are in
`docs/experiment-001-stage1-plan.md` §1.

| Condition | Result |
|---|---|
| Attached identity is `dam-exp-vm@…` with only the allowed scopes | **passes** |
| A different account (e.g. `<num>-compute@developer…`) | refuses, `unexpected-email`, and names the editor-account risk |
| Empty body | refuses, `empty` — it does **not** assume the expected one |
| Two lines, or not an email | refuses, `malformed` |
| Metadata unavailable / fetch errored | refuses, `unavailable` |
| Scopes unreadable | refuses, `scope-unavailable` |
| A scope outside the design (e.g. `cloud-platform`) | refuses, `scope-not-allowed` |

**Status: implemented and unit-tested (10 tests). VM verification is pending Stage 2.** The parser's
shape is documented above; if the real response differs, the guard refuses rather than accepting it, which
is the correct failure direction.

---

## 5. OAuth scopes — decision

Scopes and IAM are **both** gates: an API call needs a token whose scope permits it **and** an IAM
permission that allows it. A scope never grants anything by itself; it only restricts. So a narrow scope
list cannot grant access, and a broad one does not bypass IAM — but a broad one removes the second gate,
which is why it is avoided.

| Scope | Needed for | The IAM permission that actually allows it | Verdict |
|---|---|---|---|
| `https://www.googleapis.com/auth/devstorage.read_write` | Reading and writing checkpoint and evidence objects | `storage.objects.create` / `.get` / `.list` / `.delete` from `objectUser` and `objectCreator` | **Keep** |
| `https://www.googleapis.com/auth/logging.write` | The guest logging agent writing syslog and harness output | `logging.logEntries.create` from `roles/logging.logWriter` | **Keep** |
| `https://www.googleapis.com/auth/monitoring.write` | Creating metric time series | `monitoring.timeSeries.create` from `roles/monitoring.metricWriter` — **not granted** | **Removed** |
| `https://www.googleapis.com/auth/cloud-platform` | Nothing specific | — | **Never.** It removes the scope gate entirely |

`monitoring.write` was serving a role that was removed two reviews ago; the metrics this experiment reads
(`instance/uptime_total`) are collected by the platform, not published by the guest. Keeping the scope
would be a permission with no purpose.

---

## 6. Three authorization stages

Each stage requires its own explicit operator authorization. **Approving one does not approve the next.**

### Stage 1 — Provisioning only

| Permitted | Explicitly not permitted |
|---|---|
| Create one isolated project | Any workload |
| Billing link **by the billing-account owner** | Any model call |
| Enable the six APIs | Any coding agent |
| VPC, subnet, router, firewall, two buckets, one service account, one VM (created **stopped**, no NAT) | Any production change |
| Strip the default compute SA's `roles/editor` | Any second project |

**Permissions:** project creation (org/folder, one-off), and on the project: `compute.admin`,
`storage.admin`, `serviceusage.serviceAdmin`, `iam.serviceAccountUser`. The billing link is performed by
the account owner, who needs `billing.resourceAssociations.create`.

**Cost:** disks exist from the VM's creation, ≈ $0.0055/hour; VM stopped; no NAT; buckets empty.
A 30-minute stage ≈ **$0.01**.

**Exit criteria:** the inventory matches §7 exactly, the default SA has no editor, the VM shows the
dedicated account, and `gcloud compute instances describe` reports `TERMINATED`.

### Stage 2 — Security verification

**Permissions:** `iap.tunnelResourceAccessor`, `compute.osAdminLogin`, `compute.admin`,
`storage.admin` (all already held from Stage 1 except the two login roles).

| # | Check | Where |
|---|---|---|
| V1 | Effective IAM: direct, project-level, group, impersonation | §2.2 of `experiment-001-preflight-audit.md` |
| V2 | Default compute SA has no `roles/editor` | Stage 1 exit, re-checked |
| V3 | VM attached identity is `dam-exp-vm@…` — **N1.3 against the live metadata response** | guard |
| V4 | Metadata protection: six probes from the agent uid | guard |
| V5 | M0–M5 mutations | §3 |
| V6 | Firewall persistence: reboot and supervisor restart | M3, M4 |
| V7 | Supervisor positive control | M0 |
| V8 | Worker negative control | probes |
| V9 | Storage permissions: worker cannot read/list/delete evidence; checkpoints single-tenant | `docs/experiment-001-storage-audit.md` §1.2 |
| V10 | Evidence retention unlocked; versioning on | `buckets describe` |
| V11 | Evidence upload restrictions: `checkEvidenceWrite` limits observed | supervisor log |

**No workload until every check passes.** Cost: VM running ≈ 30 minutes, NAT briefly ≈ **$0.04**.

### Stage 3 — Harmless workload

**Permissions:** as Stage 2.

| # | Action |
|---|---|
| W1 | Run the documented workload: `git init`, `npm install is-number`, one commit |
| W2 | Checkpoint: seal, upload, restore after a restart |
| W3 | NAT: create, verify egress, delete, verify no NAT or NAT IP remains |
| W4 | Measure: activity-log uptime, `uptime_total`, disks, buckets; compare with §7 |
| W5 | Export evidence, verify digests and generation counts, clear retention, delete buckets |
| W6 | Delete data disk, NAT, firewall, router, subnet, VPC, service account, then the project |

**Cost:** ≈ **$0.06**. **No coding agents, no model calls, no unattended execution.**

---

## 7. Stage 1 inventory and cost

| Resource | Specification | Idle cost |
|---|---|---|
| Project | one, new, isolated | $0 |
| APIs | compute, oslogin, iap, logging, monitoring, storage | $0 to enable |
| VPC / subnet | `dam-exp-net`, `10.20.0.0/24` | $0 |
| Cloud Router | `dam-exp-router` | $0 (no separate SKU) |
| Firewall rules ×5 | IAP ingress, deny ingress, metadata egress, HTTPS allowlist, deny egress | $0 |
| VM | `e2-standard-2`, `us-central1-a`, no external IP, **created stopped**, `dam-exp-vm` SA | $0 stopped |
| Boot disk | 10 GiB `pd-balanced`, auto-delete | ≈ $1.00/month |
| Data disk | 30 GiB `pd-balanced`, `auto-delete=no` | ≈ $3.00/month |
| Buckets ×2 | checkpoint; evidence (versioning, 1-day retention) | ≈ $0 |
| Service account | `dam-exp-vm` | $0 |
| NAT | **not created in Stage 1** | — |

Idle floor ≈ **$4/month**; Stage 1 itself ≈ **$0.01**. Total experiment ≈ $0.12; authorized ceiling $5.

---

## 8. A1–A15 — all PENDING

| # | Authorizes | Role / permission | Scope | Actor | Evidence | Type | Stage | Status |
|---|---|---|---|---|---|---|---|---|
| A1 | Create `$EXP_PROJECT` | `resourcemanager.projects.create` | Org | Operator | `projects describe` | Provisioning | 1 | **PENDING** |
| A2 | `$5` ceiling, `$2` alert | `billing.budgets.*` | Billing account | Billing owner | Budget listing | Spending | 1 | **PENDING** |
| A3 | Two disks bill from creation | — | — | Operator | Signed | Acknowledgement | 1 | **PENDING** |
| A4 | Six project roles; billing link and Owner by the creator | serviceusageAdmin, compute.admin, storage.admin, iam.serviceAccountAdmin, iam.serviceAccountUser, projectDeleter — **Owner is the creator's, not the operator's** | `$EXP_PROJECT` | Operator / billing owner | IAM diff on production = empty; `roles/owner` lists only the creator; **no service account holds Owner** | Permission | 1 | **PENDING** |
| A5 | Three VM-SA bindings + **passing identity and metadata guard** | logWriter, objectUser, objectCreator | Project + 2 buckets | Operator | guard output including N1.3 | Permission | 2 | **PENDING** |
| A6 | Unix permissions are not a sandbox | — | — | Operator | Statement | Acknowledgement | 2 | **PENDING** |
| A7 | gVisor out of scope | — | — | Operator | G1–G8 unticked | Acknowledgement | 2 | **PENDING** |
| A8 | Derive the egress allowlist | `compute.admin` | `$EXP_PROJECT` | Operator | CIDRs + fetch date | Security | 1 | **PENDING** |
| A9 | N6/N7/N8 partly unit-only | — | — | Operator | Named | Acknowledgement | 2 | **PENDING** |
| A10 | Record whether NAT billing stops | — | — | Operator | Observation | Security | 3 | **PENDING** |
| A11 | Never widen a rule; run M0–M5 | — | — | Operator | Mutation output | Security | 2 | **PENDING** |
| A12 | Copy evidence out before deletion | `storage.admin` | Both buckets | Operator | Listing + digests | Cleanup | 3 | **PENDING** |
| A13 | Delete the data disk | `compute.admin` | `$EXP_PROJECT` | Operator | Verifier: no disks | Cleanup | 3 | **PENDING** |
| A14 | Delete the project within 24 h | `resourcemanager.projects.delete` | `$EXP_PROJECT` | Operator | `DELETE_REQUESTED` | Cleanup | 3 | **PENDING** |
| A15 | Record results | — | — | Operator | Committed change | Cleanup | 3 | **PENDING** |

---

## 9. Remaining unverified risks

| Risk | Consequence | Where it is settled |
|---|---|---|
| Metadata probes never run on a real VM | The block could be ineffective | Stage 2, V4–V5 |
| Identity parser against the live response | A format mismatch would refuse readiness — safe, but blocking | Stage 2, V3 |
| Effective IAM (groups, inheritance) | A second principal could reach the buckets | Stage 2, V1 |
| Firewall persistence across reboot | Rules could fail open after a restart | Stage 2, V6 |
| Cross-project isolation | Untested — needs two projects | M3-B5 |
| Agent sandbox (gVisor) | Untested — G1–G8 | Before any agent |
| Egress allowlist precision | Coarse by construction | Accepted |
| A stop that fails while an operator is absent | Quarantine + alert, but a human must act | Stage 2/3 discipline |

---

## 10. Recommendation

**Proceed to Stage 1 — recommended, not authorized.**

Stage 1 is the cheapest and least risky of the three: it creates stopped resources with no network path
and no workload, and its exit criteria are all checks that cannot pass silently. Stages 2 and 3 each need
their own decision, because each adds a class of risk the previous stage does not test.

**Authorization is not granted by this document.** A1–A15 are PENDING, and each stage needs an explicit
operator instruction naming that stage.
