# Experiment 001 — pre-authorization review

**Status: awaiting authorization.** Nothing provisioned. This document answers the seven questions
posed before approval; it does not replace `docs/experiment-001-plan.md`, which holds the commands.

---

## 1. Approval checklist, with what each item actually decides

Each row is a **decision**, not a step. "Charges?" answers whether approving it can create spend;
"Reversible?" answers whether it can be undone without a new decision.

| # | Decision requested | Why it is necessary | Enables | Charges? | Security risk | Reversible? | Recommendation |
|---|---|---|---|---|---|---|---|
| **A1** | Create a **new** project `$EXP_PROJECT`; do not use `creativoatwork-54e65` | The experiment must not touch production, and a shared project would contaminate both the measurement and the isolation model | Project, APIs, network, VM, disks | Project creation is free; the disks created inside it are not | Isolates the experiment from everything real; no risk to the studio site | Yes — project deletion; 30-day undelete window | **APPROVE** |
| **A2** | Billing cap of **$5.00**, alert at $2 | Converts an unknown exposure into a stated one | Budget alert on the billing account | The alert itself is free; the cap is a number you enforce, not a Google control (§4) | None | Yes | **APPROVE** |
| **A3** | Accept that the idle floor is real: two disks bill from S1 onwards, before anything runs | The measurement's whole point is that stopped ≠ free; pretending otherwise would make the result untrustworthy | 40 GiB of pd-balanced storage | **Yes — ≈ $0.0055/hour**, ≈ $4.00/month if left | None | Yes — delete the disks | **APPROVE** |
| **A4** | Grant the operator six roles, on `$EXP_PROJECT` only, for the experiment's duration | Nothing can be provisioned or measured without them | serviceusageAdmin, compute.admin, storage.admin, iam.serviceAccountAdmin, iam.serviceAccountUser, projectDeleter (corrected in `experiment-001-iam-audit.md`; the earlier list could not create a service account or change IAM) | Indirectly: they can create chargeable resources | **Yes — the broadest grant in the plan.** `compute.admin` can create any VM in this project, and the creator is separately Owner | Yes — remove the bindings; project deletion removes them entirely | **APPROVE, with the scope limitation and the Owner fact written down** |
| **A5** | Worker service account gets exactly **two** roles (corrected from three; see §1.1) | The VA needs to write logs and read/write its own checkpoint bucket, and nothing else | logging.logWriter (project), storage.objectAdmin (bucket only) | No | Minimal: no compute, no IAM, no secrets | Yes | **APPROVE** |
| **A6** | Accept that Unix permissions are **not** the sandbox | Otherwise the evidence would be mislabelled as "isolation" when it is "permissions" | Nothing; it is an acceptance of a limitation | No | **The risk of believing the wrong thing** | N/A | **APPROVE — this is the honest reading** |
| **A7** | Accept that gVisor (G1–G8) is out of scope here and blocks unattended agents | The experiment runs a harmless harness, not a coding agent; conflating the two would let the sandbox ship unvalidated | Nothing yet | No | If ignored, an agent could run under permissions-only and be described as sandboxed | N/A | **APPROVE** |
| **A8** | Derive and record the egress allowlist CIDRs, with the fetch date | The allowlist is what N3/N4 test; a stale list makes them meaningless | Firewall rules | No | A too-broad list weakens N4's meaning; a too-narrow one fails N3 | Yes — recreate the rules | **APPROVE, and record the date in the evidence file** |
| **A9** | Accept that N6, and half of N7/N8, are unit-tested only | They are supervisor behaviours; no supervisor is deployed | Nothing | No | None — it is a limit on what the experiment proves | N/A | **APPROVE** |
| **A10** | Run S6's NAT-removal check and record whether NAT billing stops | This is the one ambiguity in the cost model (§2.1) that only a bill can settle | A pending cost assumption resolved | No | None | N/A | **APPROVE — it is the experiment's most reusable output** |
| **A11** | Never widen a firewall rule to make a test pass (see §1.2) | Widening it converts a security test into a connectivity test | Firewall rule integrity | No | **Yes — it silently invalidates the entire result** | Yes, but the invalid run is not detectable afterwards | **APPROVE** |
| **A12** | Copy the checkpoint and evidence out before deleting the bucket | The bucket is the only durable copy; cleanup deletes it | Local copies of the evidence | No | None | No — deletion is final | **APPROVE** |
| **A13** | Accept that the data disk does **not** auto-delete and must be deleted explicitly | Deleting the VM silently leaves 30 GiB billing | Nothing; it prevents a lingering charge | It *prevents* ≈ $3.00/month | None | Yes | **APPROVE** |
| **A14** | Run cleanup through to project deletion within 24 hours | The project is the only true cap on spend (§4) | End of all charges | Ends charges | None | The 30-day window allows undelete | **APPROVE** |
| **A15** | Record results and update `docs/cost-model.md` §2.1 if the NAT observation differs | An unrecorded measurement is an anecdote | A corrected cost model | No | None | N/A | **APPROVE** |

### 1.1 A5 — the exact IAM grants (corrected)

The plan said three roles. On review, `roles/monitoring.metricWriter` is **not needed**:
`compute.googleapis.com/instance/uptime_total` is collected by the platform, not written by the guest, so
the worker never has to publish it. Adding a role "because it was in the list" is how service accounts
accumulate privilege. Corrected to two:

| Role | Scope | Why exactly this | What it does **not** allow |
|---|---|---|---|
| `roles/logging.logWriter` | project | The guest logging agent writes syslog and the harness's output; the audit trail is evidence | No read access to logs, no metric writes, no compute |
| `roles/storage.objectAdmin` | **`dam-exp-ckpt-$EXP_PROJECT` only**, via a bucket-level binding | Read/write/delete checkpoint and evidence objects | No other bucket, no bucket creation, no project-wide storage |

Explicitly **not** granted: `roles/compute.viewer` (the guest never calls the Compute API),
`roles/datastore.user` (no database in this experiment), `roles/iam.serviceAccountUser` (the VM cannot
impersonate anything), `roles/secretmanager.*` (no secrets). The metadata-server block means the guest
cannot even reach its own token, so a missing role is a defence rather than a gap.

### 1.2 A11 — the firewall test, and why a rule is never widened to pass it

The test is: from the VM as the agent uid, `curl https://example.com` must **fail**, while
`curl https://registry.npmjs.org` must **succeed**. Two outcomes, both required.

The failure mode this prevents is specific and tempting. Suppose `example.com` succeeds when it should
not — the natural fixes are to check DNS, then the route, then the NAT, and eventually to "temporarily"
add `0.0.0.0/0` to the egress allowlist to see whether the rest of the path works. That edit converts the
test from *"is egress restricted?"* into *"is egress configured?"*, and both then pass. The rule gets
narrowed afterwards, the test goes green, and nobody knows whether it ever tested anything.

The correct sequence when N4 fails is to prove the path independently — `curl` the allowlisted host
(succeeds), check `iptables`/firewall logs for the deny, verify the packet left via the expected NAT —
and then fix the *cause*. If the cause cannot be found, the experiment records a failed security check,
which is a valid and valuable result. A wide rule and a green tick is not.

**A rule that was widened during a run must be rebuilt from the recorded definition before the evidence
is accepted.** That is why A8 records the CIDR list and its fetch date.

---

## 2. gVisor readiness

### 2.1 Can Experiment 001 run safely without real coding agents?

**Yes, and it must.** The experiment's workload is a local `git init` + `npm install is-number` + one
commit, executed as the `dam-agent` uid (§S4 of the plan). It exercises:

- egress allowlist behaviour under real packets;
- uid separation and workspace permissions;
- the metadata block, with a mutation test;
- checkpoint write, durable copy, restore;
- disk and NAT cost behaviour.

It exercises **none** of the risks that gVisor exists for: no model-driven code, no prompt injection, no
untrusted repository content, no agent tool-calling. Running OpenCode or Codex here would add exactly the
risk the sandbox is meant to contain, in an environment where the sandbox is not yet installed.

So the experiment is safe *because* it is not an agent run, and it cannot validate the sandbox *because*
of the same fact. Both statements belong in the result.

### 2.2 The G1–G8 gates

From `docs/adr-002-agent-sandbox.md`, with the phase each gate blocks:

| # | Gate | Blocks |
|---|---|---|
| **G1** | `runsc` installed, pinned, and the default runtime for agent containers | Any agent execution |
| **G2** | Agent runs as a sandbox process; the host uid separation remains as defence in depth | Any agent execution |
| **G3** | Metadata unreachable **from inside the sandbox** — IPv4, hostname, IPv4-mapped IPv6 | Any agent execution |
| **G4** | Mutation: removing the `FORWARD`/`DOCKER-USER` rule makes G3 **succeed**; restoring it makes G3 fail | Any agent execution — without it G3 is unproven |
| **G5** | Supervisor files **absent** from the sandbox mount table, not merely unreadable | Any agent execution |
| **G6** | Toolchain: `node`, `npm`, `tsc`, `vitest`, `git`, and the specific CLIs the application uses | Any agent execution on that stack |
| **G7** | Playwright/Chromium works with `--no-sandbox`, and the trade is recorded per application | Any application whose stack includes browser tests |
| **G8** | Memory, PID and runtime limits enforced *inside* the sandbox | Any agent execution |

**G1–G6 and G8 must pass before any unattended OpenCode, Codex or Claude Code execution.** G7 is
additionally required for any application with Playwright. None is done.

### 2.3 Chromium and the `--no-sandbox` exception

Chromium ships its own multi-process sandbox, which normally contains a compromised renderer. Under
gVisor that sandbox cannot be enabled, so Playwright passes `--no-sandbox` and the renderer runs directly
inside the gVisor sandbox.

What that means, precisely:

| Layer | Without gVisor | With gVisor + `--no-sandbox` |
|---|---|---|
| Renderer compromise (malicious page) | Contained by Chromium's sandbox | Reaches the **sandbox kernel**, not the host |
| Sandbox escape | Requires two bugs (renderer + host kernel) | Requires a gVisor escape, which is a different and narrower class |
| Host protection | Weak, because the agent runs on the host kernel | Strong: the host kernel is not directly reachable |

So the trade is real but not obviously negative: one layer is removed and a stronger one sits behind it.
The honest consequence is a policy: **a DAM worker should not browse untrusted web content.** If an
application's test suite loads third-party or user-controlled pages, that application is flagged, and
running it requires an explicit operator acknowledgement recorded against the application — not a silent
default.

---

## 3. NAT orphan recovery

A supervisor that crashes, a VM deleted by hand, or a process killed mid-shutdown leaves a NAT gateway
billing. The supervisor cannot reliably audit its own omissions, so recovery is a separate mechanism.

### 3.1 Ownership metadata

Every resource the platform creates carries labels:

| Label | Value | Purpose |
|---|---|---|
| `dam-managed` | exactly `"true"` | Anything else means "not ours" |
| `dam-application` | application id | Attribution and scoping |
| `dam-purpose` | `vm` \| `disk` \| `snapshot` \| `nat` | Classification |
| `dam-scope` | `experiment-001`, `prod`, … | An experiment reconciler cannot see beyond its scope |
| `dam-created-at` | ISO timestamp | Age without trusting the provider's clock |

**Where a resource cannot carry labels** — Cloud Router NAT labelling is not uniformly supported across
`gcloud` versions — the ownership record lives in the control plane, keyed by resource name and written
at creation time. The reconciler treats an unlabelled resource as **an alert, never a deletion**. That
asymmetry is the point: a false keep costs a few dollars, a false delete costs an outage.

### 3.2 Classification, implemented and tested

`src/reliability/reconcile.ts` is a pure function from (resources, registry, worker activity, now) to a
plan of `delete` / `keep` / `alert` / `skip`. Twenty tests cover it. The rules, in order:

1. `dam-managed != "true"` → **alert** (unmanaged). Never delete.
2. Scope mismatch → **skip**, silently. Another experiment is not this experiment.
3. Unknown purpose → **alert**. A new resource type appears before the reconciler learns it.
4. Missing application label → **alert**.
5. Application not in the registry → **alert**. A typo and a mid-registration resource both need a human.
6. Provider says `inUse` (attached to a running VM, serving a route) → **keep**.
7. Worker `starting`/`running`/`stopping` → **keep**.
8. Last activity within grace (default **30 minutes**) → **keep**. Grace is measured from the last thing
   that happened, not from creation, so a long-lived worker that stopped a minute ago is not reaped.
9. Otherwise → **delete** (abandoned).

Because it is deterministic, a retry cannot disagree with the first attempt. `classifyDeleteOutcome`
treats `NOT_FOUND` as success (a retried cleanup sees exactly that), retries rate limits and timeouts,
and does **not** retry permission errors — repeating those fills a log and fixes nothing.

### 3.3 Alerts, retries, audit

| Requirement | How |
|---|---|
| Identify through ownership metadata | Labels above; unlabelled means alert, not delete |
| Distinguish active from abandoned | In-use, worker state, and a grace window from last activity |
| Never delete another application's networking | `dam-scope` filter, application registry check, per-resource decision |
| Alert on failed cleanup | After three retryable failures a resource is reported as `stuck`; a `delete` that returns `fatal` is reported immediately |
| Retry safely | Deterministic plan + `NOT_FOUND` as success + bounded retries with backoff |
| Record all actions | `auditPlan()` emits one row per decision, including keeps and alerts |

### 3.4 What runs it, and what it costs

| Phase | Runner | Cost |
|---|---|---|
| During Experiment 001 | The operator runs a `gcloud`-backed script by hand, before and after S10 | **$0** — no compute, no scheduler |
| From M3-B | Cloud Scheduler → control-plane endpoint, every 15 minutes, plus a daily `stuck` report | **≈ $0.10/month** for the scheduler; invocations fall inside the Cloud Run free tier |

The endpoint reads labels with `gcloud ... --filter='labels.dam-managed=true'` (or the Compute API
equivalent) and deletes only what §3.2 selected. The script form is deliberately first: during a
two-hour experiment, an automated reconciler is a second thing that can be wrong.

---

## 4. Experiment cost controls

### 4.1 How the $5 ceiling is actually managed

**A Google Cloud budget is an alert, not a cap.** It sends a notification at a threshold; it does not
stop a VM, delete a disk or refuse an API call. Nothing in this plan claims otherwise.

So the $5 is enforced by five things, none of which is Google:

1. **A short, scripted lifetime.** Ten stages, ≈ 2 hours, with an explicit delete at the end rather than
   "we'll clean up later".
2. **The cap is set at the abandonment figure, not the expected one.** Expected ≈ $0.09; abandoned for
   48 hours ≈ $3.91. $5 covers the failure case, so the number cannot be exceeded by forgetting.
3. **Budget alerts as tripwires**, at 50% and 100% of $2 — they tell you something is wrong, which is all
   an alert can do.
4. **A verifier that fails loudly** if any NAT or NAT IP remains after shutdown (§4.6).
5. **Project deletion as the only true cap.** A deleted project stops charging immediately; nothing else
   is guaranteed to.

**What is *not* true:** that spend cannot exceed $5. If the operator leaves the VM running for a month
and ignores the alerts, the bill is ≈ $58 (§4.7). The cap is a decision made in advance, enforced by
deletion.

### 4.2 Resource inventory

| Resource | Spec | Bills when idle |
|---|---|---|
| Project `$EXP_PROJECT` | — | no |
| VPC, subnet, 5 firewall rules | 10.20.0.0/24 | no |
| Cloud Router | `dam-exp-router` | no separate SKU (§9 of the plan) |
| Cloud NAT | `dam-exp-nat`, auto IP | **yes if left** — $0.0014/h + $0.005/h |
| VM `dam-exp-vm` | `e2-standard-2`, no address | no |
| Boot disk | 10 GiB pd-balanced, auto-delete | **yes** |
| Data disk | 30 GiB pd-balanced, **no auto-delete** | **yes** |
| Bucket | ≈ 1 GiB | **yes** |
| Logs | < 50 GiB | free tier, then retained 30 days |
| Service account | `dam-exp-worker` | no |

### 4.3 Estimated cost by stage

| Stage | Duration | Max |
|---|---|---|
| S1 provision | 20 min | $0.002 |
| S2 firewall + baseline | 10 min | $0.001 |
| S3 NAT, start, validate | 20 min | $0.020 |
| S4 harmless workload | 15 min | $0.020 |
| S5 checkpoint | 10 min | $0.010 |
| S6 stop + NAT delete | 10 min | $0.001 |
| S7 no-egress start | 10 min | $0.012 |
| S8 recreate NAT, restore | 15 min | $0.020 |
| S9 measure | 10 min | $0.001 |
| S10 cleanup | 15 min | — |
| **Total, normal run** | ≈ 2 h | **≈ $0.09** |
| **Abandoned 48 h** | | ≈ $3.91 |
| **Authorized cap** | | **$5.00** |

### 4.4 Emergency shutdown (≈ 2 minutes, then disk-only cost)

```bash
# Stops network billing first, then compute. Safe to run in this order while the VM is still up.
gcloud compute routers nats delete dam-exp-nat --router=dam-exp-router --region=$REGION \
  --project=$EXP_PROJECT --quiet || true
gcloud compute instances stop dam-exp-vm --zone=$ZONE --project=$EXP_PROJECT --quiet || true
```

After this, the only charges are the two disks, the bucket and retained logs — ≈ $0.006/hour.

### 4.5 Automated cleanup

`docs/experiment-001-plan.md` §11, in order: NAT → VM → data disk → evidence out → bucket → firewall →
router → subnet → VPC → service account → project. Each remote call is idempotent (`|| true` plus a
verification step), so a re-run converges.

### 4.6 Independent verification (do not trust the delete commands)

```bash
# 1. Nothing billable in networking.
gcloud compute routers nats list --router=dam-exp-router --region=$REGION \
  --project=$EXP_PROJECT --format='value(name)'      # expect empty
gcloud compute routers get-nat-ip-info dam-exp-router --region=$REGION \
  --project=$EXP_PROJECT --format='value(natIp[])'   # expect empty

# 2. No disks (the data disk does not auto-delete).
gcloud compute disks list --project=$EXP_PROJECT --format='value(name)'   # expect empty

# 3. No addresses, static or NAT.
gcloud compute addresses list --project=$EXP_PROJECT --format='value(name)'  # expect empty

# 4. Logs remain, deliberately, and expire on their own.
gcloud logging logs list --project=$EXP_PROJECT | head
```

**A cleanup that cannot show empty output from steps 1–3 is not a cleanup**, whatever the delete commands
printed.

### 4.7 What still charges, and what happens if cleanup fails

| State | Still charging | ≈ monthly |
|---|---|---|
| VM stopped | disks, bucket, logs | $4.10 |
| VM deleted, data disk forgotten | 30 GiB disk, bucket, logs | $3.10 |
| NAT left behind with the VM stopped | NAT + IP + disks | $8.80 |
| Everything left running 30 days | VM + disks + NAT + egress | **≈ $58** |
| Project deleted | nothing | $0 |

If cleanup fails: run §4.4 first (removes the recurring network cost), then the reconciler (§3) with
`dam-scope=experiment-001`, which will list exactly what remains and delete only what it can prove is
ours. Anything it refuses to delete is by definition something a human must look at — that is the design,
not a bug.

---

## 5. Scope — what one project proves, and what it does not

**Experiment 001 creates one project and one VM.** It is not a two-application test and must never be
described as one.

| Proved by this experiment | Not proved, and why |
|---|---|
| VM, disk and NAT costs against a real bill | **Cross-project isolation.** Two applications need **two** projects; a single-project run cannot demonstrate that A cannot read B's Firestore, secrets, storage, VM or service account |
| NAT lifecycle: create on start, delete on stop, and whether a stopped VM keeps billing | The control plane's cost (needs the DAM project and a Cloud Run deploy) |
| Egress allowlist: allowlisted host works, arbitrary host denied, direct-IP bypass denied | IAM independence of two projects — the property the whole architecture rests on |
| Metadata block for a **host** uid, including the mutation test | The **sandbox** metadata block (`FORWARD` rules, G3/G4) — gVisor is not installed |
| uid separation, workspace permissions | Supervisor behaviours: manual-stop precedence, NAT-failure refusal, teardown-failure handling (unit-tested only) |
| Checkpoint write, durable copy, restore after restart | Model spend and agent behaviour |
| An independent measurement method that does not depend on the billing dashboard | Service-account impersonation denial across projects |

**One-project testing does not establish DAM security.** It establishes that the *mechanisms* work in one
project. Cross-application isolation is the platform's central claim, and it remains unverified until two
projects exist and `docs/m3a-acceptance-tests.md` T3–T7 pass. Anyone reading the experiment result should
find that sentence next to the numbers.

---

## 6. Final recommendation

### GO — conditional

The experiment is worth running: it converts three estimates (disk, NAT, lifecycle) into billed facts and
settles the Cloud NAT ambiguity, for under ten cents and about two hours.

**Conditions. All six must hold.**

| # | Condition |
|---|---|
| C1 | A1–A15 ticked, with A5 recorded as **two** roles, not three |
| C2 | The `$2` budget alert exists on the billing account **before** S1 |
| C3 | The allowlist CIDRs are derived and their fetch date recorded before S2 |
| C4 | The operator is available for the full ≈ 2 hours; this experiment is not left unattended |
| C5 | The cleanup verifier (§4.6) is run and pasted into the result, whatever it prints |
| C6 | Project deletion within 24 hours of S10 |

### Exact authorization being requested

| Dimension | Value |
|---|---|
| **Resources** | 1 project; 1 VPC; 1 subnet; 1 Cloud Router; 1 Cloud NAT (ephemeral); 5 firewall rules; 1 VM `e2-standard-2`; 10 GiB boot + 30 GiB data pd-balanced; 1 bucket ≈ 1 GiB; 1 service account |
| **IAM** | Operator: compute.admin, iap.tunnelResourceAccessor, compute.osAdminLogin, iam.serviceAccountUser, storage.admin, serviceusage.serviceAdmin — **on `$EXP_PROJECT` only**. Worker: logging.logWriter (project) + storage.objectAdmin **on the bucket only** |
| **APIs** | compute, oslogin, iap, logging, monitoring, storage |
| **Estimated charge** | **≈ $0.09** normal run; **$5.00** authorized cap; ≈ $3.91 if abandoned 48 h |
| **Security prerequisites** | Metadata block verified **with the mutation test**; allowlist verified in both directions; no external IP; no secrets created; gVisor **not** required for this run but required before any agent |
| **Rollback** | §4.4 (2 min, removes network charges) → plan §11 (full) → project deletion |

### What would change this to NO-GO

- If the allowlist cannot be derived with a defensible boundary, N4 becomes untestable and the run proves
  nothing about egress — defer.
- If the budget alert cannot be created on the billing account (permissions), the abandonment cap is
  uncontrolled — defer until it can.
- If the operator cannot commit to §4.6 and C6, the experiment risks becoming the $58 case.
- If anyone proposes running a real coding agent "while we're here", stop: G1–G8 are unmet and this
  document would then be the evidence that we knew.

---

## 7. Outstanding risks, stated once

| Risk | Consequence | Mitigation |
|---|---|---|
| gVisor untested | Agents cannot be described as sandboxed | G1–G8 gate; experiment 001 does not run agents |
| Cross-project isolation untested | The core claim is unproven | Two-project test is M3-B5; §5 says so |
| NAT stopped-VM behaviour unknown | Cost model may be off by ≈ $4.5/app | S6 measures it; A10 |
| CIDR allowlist is coarse | Admits more than one host | Recorded; proxy is future work |
| Unix-permission checks could be over-read | False confidence | A6, and the evidence must name the mechanism |
| Abandonment | ≈ $58/month | $5 cap at the abandonment figure, C4, C5, C6 |
