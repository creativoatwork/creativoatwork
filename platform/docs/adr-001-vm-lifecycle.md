# ADR-001 — One dedicated VM per application, off by default

**Status:** accepted as the architecture; not provisioned.
**Date:** 2026-12-13
**Supersedes:** the M3-A assumption that a worker VM runs continuously, and the M3-A cost figure for
Cloud NAT (see §11 and `docs/cost-model.md` §2).

## 1. Context

The platform must run coding agents for several applications. Each application already has its own
Firebase/Google Cloud project, its own service account, secrets, storage and logs. What was
underspecified is the *compute*: whether a worker VM exists per application, whether it runs
continuously, and what happens to it between tasks.

Running a VM per application continuously costs roughly $49/month each in compute alone before any
disk, NAT or model spend. For a studio running a few dozen tasks a week across a handful of
applications, that is paying for idle time.

Deleting workers aggressively claws the money back but destroys the local caches — `node_modules`, git
objects, build output — that make an agent productive. Re-downloading them per task costs minutes and
bandwidth on every run.

## 2. Decision

**Every managed application has its own Compute Engine VM. That VM exists but is stopped by default,
and is started only by authorized work or by an operator.**

The VM identity, network and lifecycle are all per application. Nothing about a worker is shared:
not the machine, not the service account, not the disk, not the network, not the logs.

```
application A project ── VM A (stopped) ── disk A
application B project ── VM B (running) ── disk B
application C project ── VM C (stopped) ── disk C
        ▲
        └── DAM control plane: schedules, never executes, never mounts a workspace
```

### 2.1 The one invariant that carries the requirement

> **Automatic start is permitted only from `idle-stopped`. A manual stop moves the worker to
> `stopped`, which no automatic transition may leave.**

Everything else — modes, idle timeouts, maximum runtimes — is policy layered on that single state
distinction. The distinction is a *state*, not a boolean, so it cannot be skipped by a second code path
that forgets to consult a flag. `mayAutoStart()` is three lines and `tests/worker-lifecycle.test.ts`
proves a manual stop survives an automatic dispatch attempt.

### 2.2 Lifecycle state machine

| State | Meaning | May leave to | Trigger |
|---|---|---|---|
| `provisioning` | Created by the operator, never started | `idle-stopped`, `failed`, `quarantined` | provisioned |
| `idle-stopped` | Stopped because there was no work | `starting`, `stopped`, `failed`, `quarantined` | auto or manual start |
| `starting` | Boot in progress | `running`, `stopping`, `failed`, `quarantined` | VM reports running |
| `running` | Accepting work | `stopping`, `failed`, `quarantined` | idle / max runtime / manual stop |
| `stopping` | Draining, then powering off | `idle-stopped`, `stopped`, `failed`, `quarantined` | VM reports stopped |
| `stopped` | **Stopped by a human** | `starting`, `failed`, `quarantined` | manual start only |
| `failed` | Start, stop or health failure | `starting`, `idle-stopped`, `stopped`, `quarantined` | operator repair |
| `quarantined` | Isolation failure or operator action | `stopped` | release |

Two details worth stating:

- **`stopping` resolves to a different resting state depending on who asked.** Manual → `stopped`;
  idle or max-runtime → `idle-stopped`. That is how "who stopped it" is remembered without a separate
  field that could disagree with the state.
- **A failed start lands in `failed`, not `starting`.** A worker stuck in `starting` looks healthy to
  every check that only asks "is it powered?".

### 2.3 Time-based transitions

| Rule | Condition | Action |
|---|---|---|
| Idle | `running`, no active execution, no activity for `idleTimeoutMs` | `stop` (reason `idle-timeout`) |
| Maximum runtime | `running` for `maxRuntimeMs`, **with** an active execution | `drain` — stop after the current phase |
| Maximum runtime | `running` for `maxRuntimeMs`, **without** an active execution | `stop` (reason `max-runtime`) |
| Never | An active execution | No idle stop; a maximum runtime drains rather than kills |
| Start failure | Automatic | Bounded: one scheduled retry with backoff, then `failed`. A manual start that fails goes straight to `failed` |

A drain is deliberate: interrupting an agent mid-write wastes the tokens already spent and can leave a
half-applied change. The phase boundary is the safe point.

### 2.4 Start failures are bounded

A boot loop that retried immediately would hammer the Compute API and, worse, keep a failing VM's
cost accruing while looking like progress. So:

| Attempt | Source | Result |
|---|---|---|
| 1 | automatic | Back to `idle-stopped` with `retryAfter = now + 60s`, `startFailures = 1` |
| 2 | automatic, after `retryAfter` | `failed`, `startFailures = 2`; no further automatic attempts |
| any | manual | `failed` immediately — an operator is watching, and a silent retry hides the error |

`maxStartAttempts` (default 2) and `startBackoffMs` (default 60s, doubling) are per-worker
configuration. A successful start resets both. An operator can start during backoff, which clears it.

### 2.5 Switching back to automatic mode is a permission, not an action

`set-mode automatic` on a manually stopped worker does **not** start it and does **not** clear the
manual stop. The mode says "the platform may start this"; the state says "a human stopped it". Both must
agree before anything powers on, which is why switching to automatic and then waiting produces nothing
until the operator starts it once by hand. `tests/worker-lifecycle.test.ts` asserts exactly that,
because the alternative reading — "automatic mode resumes automatic behaviour immediately" — is a
reasonable expectation that the UI must therefore state explicitly.

## 3. Safe shutdown

Nine ordered steps. The rule: **nothing irreversible happens before the work is durable**, and if
persistence cannot be verified the VM is *not* stopped.

| # | Step | If it fails |
|---|---|---|
| 1 | Stop accepting new tasks | Abort; VM stays up |
| 2 | Check for an active execution | Abort |
| 3 | Wait `graceMs` for completion, then request controlled interruption | Abort if the wait errors |
| 4 | Persist task state and recovery checkpoints | Abort; VM stays up |
| 5 | Persist git changes, logs and artifacts | Abort; VM stays up |
| 6 | **Verify** the persisted state by reading it back | Abort; VM stays up, state → `failed` |
| 7 | Terminate agent processes (process group) | Abort; VM stays up |
| 8 | Stop the VM | Report failure; everything before it stayed durable |
| 9 | Update DAM worker status | The supervisor's own store write |

A shutdown that cannot persist reports `ok: false` and does not power off. A worker that claims to have
stopped safely after losing a checkpoint is worse than one that stayed running, because the platform
would schedule the next task onto a machine that lied about its state.

Nothing in the shutdown path deletes persistent data. Disks, workspaces and checkpoints survive by
design; deletion is a separate, explicit operator action (`archive`).

## 4. Recovery

| Failure | What survives | What resumes |
|---|---|---|
| Unexpected VM shutdown | Disk, checkpoints, git branches | Recreate or start the VM; the engine replays from the checkpoint and resumes the attempt |
| Host failure | Same | Same, possibly in another zone |
| Network interruption | Everything local | The control plane retries; the worker re-authenticates with a fresh identity token |
| Worker process crash | Disk | Supervisor restarts it; in-flight phase is re-run with the same attempt number |
| Browser closure | Everything | The dashboard is a view; nothing depends on it |
| Control-plane restart | Firestore event log, checkpoints | Replay from the last checkpoint |
| Model provider outage | Everything; the attempt is recorded | Task suspends with `provider-unavailable`; a later dispatch retries |

The engine's M1/M2 properties carry this: one phase per tick, append-only event log, idempotent appends,
leases with expiry, checkpoints that must equal a full replay.

## 5. Security assessment

### 5.1 Enforced locally (tested)

| Control | Where |
|---|---|
| Project-per-application, registry-enforced | `application/registration.ts` |
| Worker identity: signed token + operator binding | `worker/identity.ts`, `worker/gcp-identity.ts` |
| Dispatch scoping and ownership checks | `dispatch/dispatcher.ts` |
| Quarantine stops in-flight work | `dispatch/dispatcher.ts` (`run` re-checks state) |
| Manual stop survives automatic dispatch | `worker/lifecycle.ts` |
| Shutdown refuses to power off without verified persistence | `worker/shutdown.ts` |
| Agent processes killed as a process group | `agents/command-executor.ts` |
| Fleet limits before a VM starts | `budget/fleet.ts` |

### 5.2 The trusted supervisor / untrusted agent boundary

The requirement is explicit: the supervisor is trusted, the agent is not, and the agent must not reach
the metadata server. Design:

| Concern | Mechanism |
|---|---|
| Identity credentials | Supervisor fetches the identity token **once before** starting agents and holds it in memory. It is never placed in an agent's environment or workspace. |
| Metadata access from agents | `iptables -m owner --uid-owner dam-agent -d 169.254.169.254 -j REJECT`, applied at boot by the supervisor. Belt: agents run as a uid with no ability to change firewall rules. |
| Filesystem | Workspace owned by `dam-agent`; `$HOME` is the workspace; host secrets are root-only and outside it. |
| Processes | Agents run under `systemd-run` transient units with `MemoryMax`, `CPUQuota`, `TasksMax`, `RuntimeMax`. |
| Privileged sockets | **No Docker socket is mounted.** Agents do not get container runtime access; if one needs a container it uses rootless tooling inside its own namespace, not the host daemon. |
| Credentials | Identity token ≈1h, GitHub installation token ≈1h, model keys injected per invocation. Nothing long-lived on disk. |
| Network | No external IP; egress allowlist; the metadata exception is the only link-local allowance. |

### 5.3 Still requires real cloud validation

The following are **designs, not verified controls** until M3-B runs against real projects:

- That the per-uid metadata block actually holds (the `iptables` owner match is the right primitive,
  but it must be tested from an agent process).
- That no egress escapes the allowlist (CIDR-based; coarse by construction).
- That the worker service account truly cannot reach another project's Firestore, secrets or storage.
- That the identity token's `sub` binding behaves as designed across token rotation.
- That an OS-level user separation actually prevents reading another application's disk — the disks are
  attached to different VMs, so this is only meaningful for a compromised VM, not a shared host.
- That `systemd-run` limits are enforced under load.

None of these is claimed as working. `PROJECT_ISOLATION.md` §5 keeps each as `cloud-required` until
`docs/m3a-acceptance-tests.md` records evidence.

## 6. Dashboard requirements

Application-level worker controls. The dashboard never writes VM state directly; every action is an
API call the control plane authorizes and applies through the supervisor.

| Field | Notes |
|---|---|
| Worker status | One of the eight states, rendered with `describeWorkerState()` |
| Start failures | `startFailures` of `maxStartAttempts`, and the time of the next automatic attempt when in backoff |
| Start / Stop / Restart | Manual actions; stop is immediate in intent but graceful in execution |
| Mode | `automatic` or `manual`; switching to automatic does not start anything |
| Idle timeout | Minutes; editing it does not restart the VM |
| Maximum runtime | Hours; a reduction affects the *next* evaluation, never a running phase |
| Active task | Task id and phase, or none |
| Execution status | Running / draining / idle |
| Last startup, last shutdown | Timestamps, plus the stop reason |
| Worker health | `healthy` / `unreachable` / `unknown` |
| Estimated infrastructure cost | Month-to-date from the usage ledger, with the pricing version shown |

Status vocabulary must distinguish **automatically stopped** from **manually stopped** — they have
different consequences and only one of them resumes on its own. The UI must not collapse them into
"off".

Manual stop has priority over scheduling by construction: it moves the worker to `stopped`, and
dispatch refuses with `worker-not-ready` / `manual-stop`.

## 7. Cost controls

| Control | Enforced at | Behaviour at the limit |
|---|---|---|
| Global monthly ceiling | Before any VM start | Refuse to start; running work finishes its phase |
| Per-application monthly ceiling | Before that application's VM start | Same |
| Per-task execution budget | Before each agent invocation | Task suspends with `budget-exhausted` |
| Maximum concurrent VMs | Before any VM start | Refuse; the claim reports `worker-not-ready` |
| Maximum runtime | Lifecycle evaluation | Drain, then stop |
| Maximum retries | Task state machine | Task suspends with a blocker |
| AI token/cost ceilings | Before and after each invocation | Suspend; configured cost ceilings over unpriced usage are refused rather than ignored |

**Google Cloud budgets are alerts, not caps.** They notify; they do not stop a VM. Enforcement therefore
lives in the dispatcher and the supervisor, before money can begin accruing. A limit never kills a
running phase: the tokens are already spent, and the next phase is refused anyway.

## 8. AI model cost

Routing is unchanged: DeepSeek implements, Codex reviews, Claude verifies and reasons. The cost rules
are about *not calling models that are not needed*:

| Task risk | Implement | Review | Verify |
|---|---|---|---|
| Trivial (typo, docs, config value) | DeepSeek | none — the verifier's check is a gate, not a model call | deterministic gates only |
| Standard | DeepSeek | Codex | Claude, only if the acceptance criteria are behavioural |
| High (auth, money, migrations, isolation) | DeepSeek | Codex | Claude, always |

Every model call is recorded with provider, model, tokens (when reported), duration and outcome, and
budgets are enforced before and after each call. Providers that do not report usage are recorded as
`unreported`, which deliberately disables a cost ceiling rather than pretending it is binding.

## 9. Implementation milestones

| Milestone | Contents | Acceptance |
|---|---|---|
| **M3-B1 — Control plane over the wire** | HTTP handler over the existing dispatcher; worker identity switched to Google tokens; ordering, timeouts, idempotency | T1, T2, T8, T9 from `docs/m3a-acceptance-tests.md` |
| **M3-B2 — VM lifecycle service** | `VmController` backed by Compute Engine; supervisor wired to dispatch; provision/start/stop/restart/mode; per-uid metadata block; systemd limits | A manual stop survives an automatic dispatch (local test + T10) |
| **M3-B3 — Safe shutdown and recovery** | Real checkpoint, git and artifact persistence; verification; kill/restart tests | A shutdown with a failing checkpoint leaves the VM running, with the reason recorded |
| **M3-B4 — Cost controls and dashboard** | Fleet limits, VM-hour accounting, dashboard worker panel, alerts | A ceiling refuses a start; the dashboard distinguishes the eight states |
| **M3-B5 — Real-cloud acceptance** | `docs/m3a-acceptance-tests.md` T1–T10 with recorded evidence | All ten pass, evidence pasted |

## 10. Test and acceptance criteria

Already implemented and passing locally (24 files, 789 tests):

- `tests/worker-lifecycle.test.ts` — every transition, the manual-stop invariant, idle and maximum
  runtime evaluation, drain versus stop.
- `tests/worker-shutdown.test.ts` — the nine steps in order; checkpoint failure, verification failure,
  git failure and stop failure all leave the VM up.
- `tests/worker-supervisor.test.ts` — start/stop/restart/mode, fleet limits, booting, failed start,
  safe-shutdown integration, idle stop and drain.
- `tests/fleet-cost.test.ts` — integer cost arithmetic, unpriced machines, ceiling order.
- `tests/dispatch.test.ts` — `worker-not-ready` denial; no VM start when there is no work.

Acceptance for the cloud half is `docs/m3a-acceptance-tests.md` T1–T10, plus three new ones to add
when the lifecycle exists: a stopped VM is started by authorized work; a manual stop is not overridden;
a VM with a failed checkpoint stays running.

## 11. Corrections to earlier documents

Two claims in the M3-A documents were wrong and are corrected here and in `docs/cost-model.md`:

1. **Cloud NAT does not cost $0.044/hour.** That is the rate for gateways serving more than 32 VMs.
   For up to 32, the gateway is `$0.0014 × number of VMs per hour` plus `$0.005`/hour per NAT IP plus
   `$0.045/GiB` processed. A single-VM gateway is therefore ≈ $4.67/month at 24/7, not ≈ $32.
   The consequence: **NAT is no longer the dominant fixed cost; persistent disk is.**
2. **The M3-A estimate assumed continuously running VMs.** With lifecycle management the compute line
   becomes proportional to actual execution hours.
3. **Standard snapshot storage is $0.05/GiB-month, not $0.026.** The lower figure is *archive* snapshots,
   which carry a 90-day minimum and retrieval charges.
4. **The $8 idle figure assumed 80 GiB.** 10 GiB boot + 30 GiB data is 40 GiB → $4.00/month, and that is
   the recommended configuration. `docs/cost-model.md` §8 has the comparison.
5. **A static external IP attached to a stopped VM costs $3.65/month.** Google counts it as "in use"
   whether the instance runs or not. The design allocates no external IP at all, which is both cheaper
   and smaller in attack surface.
6. **Cloud NAT's behaviour for a stopped VM is ambiguous** in the published model. Rather than assume
   it is free, the gateway becomes part of the VM lifecycle — created on start, deleted on stop —
   which removes the question instead of guessing at it.

## 12. Outstanding risks

- **Cold-start latency.** A stopped VM takes tens of seconds to boot plus agent startup. A queue of
  small tasks may spend more time starting than working. Mitigation: idle timeout long enough to batch
  a day's work; measure before tuning.
- **Disk cost dominates idle.** $6/month per application for 60 GB that mostly sits idle. Snapshot-and-
  delete is cheaper but adds restore time and a restore failure mode; recommended only for applications
  idle for weeks.
- **Metadata blocking is a single `iptables` rule.** If it fails to apply, agents can reach the token
  endpoint. The supervisor must verify the rule at boot and refuse to start work if it is missing.
- **A stopped VM still holds quota and an attached disk.** Quota exhaustion at scale is an operational
  surprise, not a security one.
- **Spot VMs are tempting and not default.** Up to 91% cheaper, but preemption mid-phase wastes tokens.
  Acceptable only with checkpointing proven under real preemption.
- **Every cloud control in §5.3 is unverified** until M3-B5. `docs/m3b-security-acceptance.md` is the
  checklist, including the mutation test that proves the metadata block is what is doing the work.
- **The cloud cost figures are estimates.** `docs/cost-model.md` §10 lists the six measurements that
  replace them with billed reality.
