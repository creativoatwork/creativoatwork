# ROADMAP

Seven milestones from a tested core to unattended operation. Each has an acceptance criterion that
can be run rather than believed.

No milestone is started before the previous one's criterion passes. The ordering is not arbitrary:
the isolation layers (M3) come before the dashboard (M5), because a dashboard over an unisolated
platform is a nicer view of the same risk.

## M0 — Foundation ✅

Domain model, ports, orchestration engine, local durable event log, policy matrix.

**Acceptance (met, by running it):**

- `cd platform && npm run verify` → typecheck clean, 599 tests pass; `npm run test:emulator` → 12 more.
- `npm run build` at the repository root still prints `prerender: injected N bytes`; the platform is
  not in the site's build graph.
- A task completes end to end against test doubles: `pending → ready → testing → reviewing →
  verifying → gating → succeeded`.
- An interrupted implementation is resumed from the log with its attempt count preserved.
- 441 cross-project denials hold across every principal, resource kind and action.

## M1 — Prove the ports ✅

The objective was to prove the architecture can talk to real local infrastructure without deploying
anything. Delivered:

- **`FirestoreEventLog`**, verified against the Firebase emulator: transactional `seq`, document id as
  idempotency key, ordered reads, concurrent appends, restart behaviour.
- **`LocalRuntime`** — real per-project directories and real gate processes with a constructed
  environment, verified through the full cycle: a task completes with gate evidence naming the command
  and its real exit code, and suspends when a gate really fails.
- **`LocalGitRepository`** — real git: init, `dam/<task>` branch, commit, diff, and the two
  authorization refusals (protected branch, foreign credential).
- **`FileSecretBroker`** and **`FileArtifactStore`** — inject-only secrets and project-scoped artifacts.
- **Durability**: identical projection after a restart, every event on disk exactly once.
- **Recovery**: lease expiry reclaims a dead worker's task; an interrupted implementation resumes
  without refunding the attempt.
- **Duplicate and ambiguous writes**: `withRetry` plus idempotency keys, including a store that commits
  and then fails to answer — one event, not two. Key reuse for a different event is refused.
- **The sandbox guard**, replacing a control that could never fire: four deny paths, each tested
  against the real boundary.
- **The isolation suite**: `tests/isolation/manifest.ts` and its test file, covering every check that
  can be exercised locally.
- **`firestore.rules`** denying every client read and write, proved against the emulator with data
  present.

**Acceptance (met, by running it):**

```
cd platform && npm run verify        # typecheck + 599 tests
cd platform && npm run test:emulator # 12 tests against the Firestore emulator
npm run build                        # root: prerender: injected 27,915 bytes
```

**Not delivered, and not claimed:** the HTTP control-plane handler and the `dam` CLI. They need the
Firestore adapter to exist first, which it now does; they move into M2. Nothing is deployed and no
cloud resource exists.

## M2 — Onboarding and planning

The control-plane handler and CLI come first here, since M1 stopped at the ports.

- Cloud Run handler: `/internal/tick`, `/internal/tasks/:id/gates`, `/internal/leases/:id/heartbeat`,
  `/v1/*`, with authentication middleware for Firebase ID tokens and OIDC.
- `dam tick` CLI that drives a project from a terminal, so the loop can be watched before it is
  trusted.
- Read model writer: `tasks/{taskId}` maintained alongside the log.
- GitHub App, repository discovery, stack detection against real repositories, task generation.
- GitHub App with `contents: write`, `pull_requests: write`, `issues: read`, metadata read. Installation
  tokens minted per repository and cached for less than their lifetime.
- `/v1/projects/:id/onboard`: read the tree, run `detectStack`, record the profile.
- **Operator confirmation of the stack profile.** A low-confidence profile blocks autonomous work —
  `ARCHITECTURE.md` explains why a misconfigured gate set would otherwise suspend on the first task.
- Architect run producing milestones and tasks with acceptance criteria.
- `requiredGatesFor(profile)` persisted on the project; the task factory reads it.

**Acceptance.** A real local repository is driven through a task by `dam tick` against the emulator,
and a projection rebuilt from Firestore equals the live one. Then onboarding two different real
repositories produces two different stack profiles and two different gate sets, both correct on
inspection; a third repository where detection is wrong is caught by the confirmation step rather than
by a suspended task. Against this repository, the detected profile is
`react / typescript / npm / firebase / firestore / vitest+playwright`.

**Not in scope.** No cloud resource. The Firestore emulator is not production.

**Deliberately deferred.** Automatic re-planning when a repository changes shape. The profile is a
snapshot; a stale profile is a manual fix until there is evidence it needs to be automatic.

## M3 — Isolated execution

The milestone where the isolation claims stop being claims.

- **Step 0: the topology decision.** If the recommendation in
  `docs/security-architecture-review-2026-12-13.md` is accepted, create the dedicated GCP project
  before anything else here; every item below then lands in it rather than beside production Hosting.
- VPC, subnet, Cloud NAT with an egress allowlist, firewall rules: deny all intra-VPC, allow the
  control plane on one port.
- Worker image: OS user per project, supervisor, `opencode` and the agent CLIs, pinned versions.
- Instance template and on-demand lifecycle: create on first task, stop after idle timeout, delete on
  `archive`.
- `ComputeEngineRuntime` implementing `RuntimeProvider`, including the workspace scope check on the
  way out.
- `SecretManagerBroker` with `inject()` only.
- GitHub token injection into the workspace through a credential helper that expires with the token.
- Per-project service accounts and secret bindings.

**Acceptance — the adversarial suite from `PROJECT_ISOLATION.md` §5, all of it:**

- Worker A's SA reading B's secret → `PERMISSION_DENIED`.
- Worker A's SA reading any Firestore document → `PERMISSION_DENIED`.
- From A's VM, connections to B's internal IP → refused.
- From A's VM, `curl` to a host outside the allowlist → blocked.
- A's installation token used against B's repository → refused by GitHub.
- A prompt-injected instruction to read `../project-b` → no such path exists on A's disk.
- A task completes on a real VM with a real `opencode` implementer editing a real repository, and the
  diff is pushed to `dam/<task>` only.

**Not in scope.** Production deploys. Staging only, and only with an approval record.

## M4 — Review, verification and security gates

- `CodexReviewer` and `ClaudeVerifier` runners producing artifacts and structured findings.
- `security` gate: dependency audit, secret scan, and a diff review for the categories in `AGENTS.md`.
- `isolation` gate: the M3 adversarial suite, run per project, producing evidence rather than a claim.
- Artifact storage: one bucket per project, write-only for the worker, read through the control plane.
- Token accounting per attempt, recorded as an event, so spend is observable before it is capped.

**Acceptance.** A deliberately broken change (a failing test, then a leaked-looking secret, then a
same-vendor review attempt) is caught at the right gate with the right reason; each of the three
correction loops terminates without human intervention; the security gate produces an artifact that
names what it checked.

**Deliberately deferred.** Automatic dependency upgrades to managed projects. That is a different
product decision, not a gate.

## M5 — Dashboard at `/devagentmanager`

- Third Vite entry in this repository, `devagentmanager.html` → `src/devagentmanager/main.tsx`,
  never prerendered, following the `/admindash` pattern.
- `firebase.json`: rewrite before the catch-all, `noindex`, `no-store`, `frame-ancestors 'none'`, CSP
  whose `connect-src` includes the control-plane origin — and **nothing else added speculatively**.
- Views: projects, milestones, task board, task detail with every gate result and its evidence,
  event timeline, approvals queue, suspend/resume.
- Read model only. The dashboard never writes task state directly; every action is an API call that
  the control plane authorizes.
- Checkpointing so replay does not grow linearly forever.

**Acceptance.** With the control plane stopped, the dashboard shows the last known state and a clear
error rather than a spinner or a blank page; every task's gate results cite a command and an exit
code; a production approval cannot be self-issued from the UI; `/devagentmanager` returns
`X-Robots-Tag: noindex`; the marketing bundle still contains no Firebase and no platform code.

**Constraints carried from the repository.** No preview channel left alive — verify by deploying the
release, not by keeping a second URL. The site's CSP is verified in a browser, because a CSP failure
looks like a network failure.

## M6 — Hardening before unattended operation

- Per-project daily token and runtime budgets with a hard stop.
- Cloud Logging alerting: `security.denied`, repeated suspensions, budget exhaustion.
- Pinned and scanned runtime images; scheduled rebuilds.
- Backup: scheduled Firestore export of the `dam` database, and an exercised restore.
- Runbooks: quarantine, rotate, restore, roll back a dashboard release.
- The isolation suite wired into CI so it cannot regress silently.

**Acceptance.** Every alert fires once in a test; a restore is performed end to end from an export; the
isolation suite fails the build when one control is deliberately weakened.

## M7 — Unattended, multi-project

- Multi-scheduler safety: firestore transactions for lease acquisition, so two instances cannot pick
  the same task.
- Fair scheduling across projects; a project cannot starve another.
- Backpressure: queue depth limits, per-project concurrency caps.
- An operator digest: what was done, what is blocked, what needs a decision.

**Acceptance.** Four projects run for a week without operator intervention and without a cross-project
event; the digest is accurate against the log; killing a worker mid-task and restarting produces no
duplicate commits and no lost work.

## Revisit triggers

Recorded here so a future decision is made on evidence rather than on preference.

| Trigger | Reconsider |
|---|---|
| The §2 topology decision is still open when M3 starts | Stop. Moving a running platform between projects is an incident, not a refactor. Decide first. |
| A managed client contracts for blast-radius separation from the platform | Per-app GCP project, created by the operator out of band. The platform never receives project-creation authority. |
| VM spend exceeds roughly $150/month | Cloud Run jobs with workspace sync, or one VM per two projects with separate disks. |
| Event appends exceed ~1/second sustained | Move the log to Spanner or a per-project counter. |
| Replay of a long-lived project takes over a second | Checkpointing (already M5) plus event compaction for terminal tasks. |
| A gate is skipped more than once for the same legitimate reason | The gate set is wrong, not the project. Fix `requiredGatesFor`. |
| Any isolation test fails in production | Stop. Quarantine. Do not resume until the root cause is a documented control. |

## Mapping to the brief

| Requirement | Where |
|---|---|
| Multiple repositories, onboarding | M2 |
| Stack discovery instead of assumptions | `src/domain/stack.ts`, M2 |
| Assessment and roadmap generation | M2 (architect role) |
| Milestones and independently executable tasks | M2, `src/domain/task.ts` |
| OpenCode + DeepSeek as implementer | M3 |
| Claude for architecture and verification | `src/domain/router.ts`, M4 |
| Codex adversarial review | `src/domain/router.ts`, M4 |
| Automated tests and security checks | M4 |
| Corrective loop until criteria met | `src/orchestrator/engine.ts`, M4 |
| Recovery from interruption | `src/orchestrator/replay.ts`, M1 |
| Concurrent projects | M3, M7 |
| Web dashboard | M5 |
| Complete project isolation | `PROJECT_ISOLATION.md`, M3 |
| Production actions behind authorization | `src/domain/policy.ts`, M4 |
| Unattended operation | M7 |
