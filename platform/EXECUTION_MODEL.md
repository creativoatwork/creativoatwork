# EXECUTION MODEL

How a task gets from "not started" to "done", what makes it stop, and how it survives a restart.
Everything here maps to code in `src/domain/task.ts` and `src/orchestrator/engine.ts`.

## 1. The cycle

```
select → check dependencies → implement on dam/<task> → deterministic gates
   → adversarial review → correct if needed → independent verification
   → final gate evaluation → record → advance
```

The engine implements this as **one phase per tick**. A single tick that did all six steps would be
easier to write and impossible to resume: a crash halfway through would leave no description of what
had already happened. With one phase per tick, the event log always describes a state the engine can
pick up from.

```ts
await engine.tick();           // one phase
await engine.runUntilIdle();   // ticks until nothing is eligible (bounded at 64)
```

`TickOutcome.from` is the state at the **start** of the tick and `to` is the state at the end, so the
reported sequence is a continuous chain even though a tick may involve two transitions internally.

## 2. States

| State | Meaning | Ticks that act on it |
|---|---|---|
| `pending` | Created; dependencies not yet satisfied | promote → `ready` |
| `ready` | Eligible to be worked on | implement → `testing` |
| `implementing` | An implementation attempt is running | resume the attempt → `testing` |
| `testing` | Deterministic gates run | → `reviewing` \| `verifying` \| `gating` \| `ready` \| `suspended` |
| `reviewing` | Adversarial review runs | → `verifying` \| `gating` \| `ready` \| `suspended` |
| `verifying` | Independent verification runs | → `gating` \| `ready` \| `suspended` |
| `gating` | Final evaluation over every required gate | → `succeeded` \| `ready` \| `suspended` |
| `succeeded` | Terminal. Every required gate satisfied | — |
| `suspended` | Terminal until an operator resumes it | manual resume → `ready` |
| `cancelled` | Terminal. Deliberately abandoned | — |

The transition table is closed and lives in one place:

```ts
pending:      ['ready', 'cancelled', 'suspended']
ready:        ['implementing', 'cancelled', 'suspended']
implementing: ['testing', 'ready', 'cancelled', 'suspended']
testing:      ['reviewing', 'gating', 'ready', 'cancelled', 'suspended']
reviewing:    ['verifying', 'gating', 'ready', 'cancelled', 'suspended']
verifying:    ['gating', 'ready', 'cancelled', 'suspended']
gating:       ['succeeded', 'ready', 'cancelled', 'suspended']
succeeded:    []
suspended:    ['ready', 'cancelled']
cancelled:    []
```

What is absent is the point: no path from `pending` to `succeeded`, no way back out of `succeeded`, no
self-loops. A task that must be redone goes through `ready`, which is what increments the attempt
counter and therefore what spends budget.

## 3. Gates

A gate is the only thing that can complete a task. There are two families, and the distinction is
enforced by which component produces the result.

| Gate | Source | Evidence required | Required when |
|---|---|---|---|
| `build` | execution | command + exit code | stack has a package manager |
| `typecheck` | execution | command + exit code | stack is TypeScript |
| `unit-tests` | execution | command + exit code | stack has a test runner |
| `rules-tests` | execution | command + exit code | project declares it (e.g. Firestore rules) |
| `e2e` | execution | command + exit code | stack has Playwright |
| `security` | execution | command + exit code | always, once the scanner exists (M4) |
| `isolation` | execution | command + exit code | always |
| `review` | review | review artifact reference | always |
| `verification` | verification | verification artifact reference | always |

`requiredGatesFor(profile)` derives the first six from a discovered stack, and always appends
`isolation`, `review` and `verification` — the platform's own invariants are not the project's choice.

**A gate pass requires five things**, checked in `evaluateGates()`:

1. a result exists for the kind (otherwise `missing`),
2. its status is `pass` (otherwise `not-passed`),
3. `evidence.executed` is true (otherwise `unverified-evidence`),
4. its `source` matches what that kind requires (otherwise `wrong-source`),
5. for approval gates, the recording actor is not the implementer (otherwise `self-approval`).

A skipped gate is not a pass. When a stack has no way to run a gate, the runtime returns
`command: null`, the result is recorded as `skipped` with `executed: false`, and the task does not
complete. Missing tooling shows up as a blocker rather than as a quiet success.

An approval with no artifact is treated as a rejection. The engine checks `artifactRef !== null`
before it will call a review approved, so a reviewer that says "looks good" and records nothing
cannot advance the task.

## 4. Retries and budget

- `maxAttempts` (default 3) bounds implementation attempts. The budget is checked **before** an
  attempt is spent, so `maxAttempts: 2` permits two implementations and suspends on the third
  failure.
- A failed cycle returns the task to `ready` with a `lastFailure` note naming the gates that failed
  and the detail. That note is fed to the implementer as `prompt.correction` on the next attempt —
  the correction loop is informed, not blind.
- `lastFailure` is not cleared on the next attempt. It is the record of why this attempt exists, and
  clearing it is how a correction prompt loses its context.
- When the budget is gone, the task is suspended with a blocker and the scheduler moves to an
  independent task. Suspension is per-task, not per-project.
- A dependency that is `suspended` or `cancelled` never unblocks its dependents. Unfinished work does
  not quietly become foundational; `tasksBlockedByDependencies()` reports the set so the dashboard can
  show why a milestone is stalled.

## 5. Durability and recovery

The event log is the only durable state. Tasks are projections produced by replaying it.

**Invariants the log gives:**

- `seq` is assigned by the store, monotonic, and total. A client cannot choose its own ordering.
- Appends are fsynced before they are reported as successful (local adapter), so a machine kill does
  not silently lose an event.
- Replay is strict: an event that cannot apply to the state before it throws `REPLAY_STATE_VIOLATION`
  rather than being skipped. A log that will not replay is corrupt or was written around the state
  machine, and both deserve a loud failure.
- The live engine and replay share one reducer, so live behaviour and restart behaviour cannot drift.

**Recovery procedure:**

```ts
const report = await engine.recover();
// report.expiredLeases — tasks whose worker stopped heartbeating
// report.recoveredStates — tasks that were mid-phase and will be resumed
```

1. Reload the projection from the log.
2. Release leases whose `expiresAt` has passed. A task in `implementing` stays in `implementing`; the
   next tick re-runs the implementation under the **same** attempt number.
3. Do not refund the attempt. An interrupted attempt consumed compute and may have left the workspace
   dirty, so counting it is the honest accounting.

A task that crashed during implementation therefore resumes with one attempt spent, not zero — which
is why recovery is "continue", not "restart". Asserted in `tests/engine.test.ts` (interrupted
implementation, expired lease, and identical state from replay).

**Leases.** A lease carries `workerId`, `acquiredAt` and `expiresAt` (15 minutes by default). Only one
live lease per task: `acquireLease` throws `LEASE_HELD` if one exists, so a second worker cannot start
the same task while the first is alive. Expiry is how a dead worker is distinguished from a slow one.

## 6. Concurrency

For this phase: **one scheduler process, one tick at a time.** The engine's projection is its own
cache, updated by the events it appends; it does not observe writes made by another instance unless
`load()` is called. That is a documented single-writer assumption, not an accident.

Two things bound the damage when that assumption is violated:

- `acquireLease` refuses a second lease, so two schedulers cannot both implement one task.
- The store assigns `seq`, so interleaved appends produce a valid total order, and replay remains
  possible even if the projections disagreed.

Multi-scheduler safety is M7. Until then the deployment runs one Cloud Run instance with concurrency 1.

Within a project, tasks run one at a time. Across projects, tasks run concurrently because each
project has its own VM — that is the parallelism the design buys, and it is also why the isolation
layers matter more than the scheduler's throughput.

## 7. Separation of duties

Three properties, all enforced rather than documented:

1. **Distinct identities.** The engine refuses to construct if the developer, reviewer and verifier
   identities are not distinct (`IDENTITY_COLLISION`).
2. **Independent vendors.** `assertIndependentReview()` refuses a review whose provider matches the
   implementer's, and refuses a review that ran on no model at all. DeepSeek implements, Codex
   reviews.
3. **No self-recorded approvals.** `recordGateResult()` throws `SELF_APPROVAL_REJECTED` if the
   implementer records its own `review` or `verification`.

A human may record a gate result — a manual security clearance, for instance — provided they are a
different actor from the implementer.

## 8. Failure taxonomy

| Failure | Handling | Task ends as |
|---|---|---|
| Execution gate fails | Correction with the failing gates named | `ready`, or `suspended` when budget is spent |
| Review rejects | Correction with findings | `ready` |
| Review approves with no artifact | Treated as a rejection | `ready` |
| Verification rejects | Correction | `ready` |
| Runtime throws while preparing a workspace | Correction attributable to infrastructure | `ready` |
| Runtime returns another project's workspace | `security.denied` + immediate suspension, agent not invoked | `suspended` (`isolation-violation`) |
| Workspace path is outside the project root | `security.denied` + suspension | `suspended` (`isolation-violation`) |
| Write-capable role handed a read-only workspace | `security.denied` + suspension | `suspended` (`isolation-violation`) |
| Sandbox declares non-allowlisted egress | `security.denied` + suspension | `suspended` (`isolation-violation`) |
| Event append outcome ambiguous (committed, no answer) | Retried with the same idempotency key | unchanged; one event |
| Gate cannot run in this stack | Recorded `skipped`, evaluated as unsatisfied | `ready` → `suspended` |
| Budget exhausted | Blocker recorded, task parked | `suspended` |
| Corruption in the log | Throws; no silent repair | engine refuses to start |

Nothing is swallowed. Every failure is an event with a reason, and the reason reaches the operator
through the read model.

## 9. What "done" means

A task is `succeeded` when, and only when, `evaluateGates()` returns `complete: true` for its declared
`requiredGates` at the `gating` phase. There is no partial completion, no "done except e2e", and no
path by which an agent's statement of success becomes completion.

That is the whole definition. It is narrow on purpose: a definition of done that can be argued with
is the failure mode this system exists to remove.

## 10. Known limits

- Nine gate kinds, but only the execution ones have a runtime that can produce real evidence; the
  `security` and `isolation` scanners are M4.
- A gate that requires a tool the project does not have is unsatisfiable, not waivable. That is
  intentional, and it means a freshly onboarded project with no test runner will suspend on its first
  task until the gate set is configured. M2 adds operator confirmation of the stack profile for
  exactly this reason.
- Agent invocations are not yet billed or token-capped. `maxAttempts` bounds the loop shape, not the
  spend.
