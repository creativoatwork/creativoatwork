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

## M2 — The orchestration engine ✅

Build the software layer above the engine: identity, dispatch, agents, budgets, checkpoints,
integrations, CI. Nothing provisioned; nothing deployed.

Delivered:

- **Application registration** with the one-to-one invariant: one application, one Firebase project,
  unique case-insensitively, the platform's own project reserved, one repository per application, and
  a named operator authorization required. A hand-edited registry that duplicates a project refuses to
  load.
- **Worker identity**: a signed token reconciled with an operator binding, so a correctly signed token
  naming an unbound application is refused. The dispatch surface takes no project id at all.
- **Durable dispatch**: jobs are deterministic projections of task state, so a restart cannot produce
  a different job; `requestId` makes a retried claim return the same one.
- **Containment**: a cross-application job quarantines the offending application and raises an alert.
- **Agent executors**: a real command-line executor with timeouts, contract validation and
  constructed environment; a router that checks availability before use and refuses a same-vendor
  review; a runner that enforces budgets before and after each call and writes one ledger row per
  invocation, including failures.
- **Budgets**: per-application, per-task, per-agent and global limits on cost, tokens and duration;
  integer micro-USD; configurable pricing with a recorded version and source; no invented prices; a
  cost ceiling over unpriced usage is refused rather than silently unenforced.
- **Checkpoints**: snapshot plus `seq`, with the invariant that resuming from a checkpoint equals a
  full replay.
- **Integration adapters**: Firebase, Supabase, Stripe, Playwright, GitHub, React, Tailwind, Node and
  TypeScript, unioned with the stack-derived gates so an adapter can add a gate but never remove one.
- **CI**: typecheck, unit + local integration, emulator integration, dependency audit, secret scan,
  isolation-manifest integrity, build verification, and a `security-gate` job to require in branch
  protection.

**Acceptance (met, by running it):**

```
cd platform && npm run verify         # typecheck + 723 tests
cd platform && npm run test:emulator  # 12 tests against the Firestore emulator
cd platform && npm run scan:secrets   # 55 tracked files, no findings
npm run build                         # root: prerender: injected 27,915 bytes
```

**Not delivered, and not claimed:** the HTTP control-plane handler. The dispatcher is the contract;
wrapping it in an HTTP surface with Firebase token verification is M3, because the token issuer does
not exist until the DAM project does. The dashboard is M5. Nothing is provisioned.

## M3-A — Cloud security foundation ✅ (specification only)

The deliverable is a specification precise enough that an operator can execute it without design
decisions. **No resource was created.**

- `docs/m3a-provisioning.md` — commands for the DAM project and two test-application projects:
  Firestore, Auth, service accounts, exact IAM bindings, secrets, VPC with no public address, firewall
  priorities that actually deny egress, monitoring, rollback, and a 27-item checklist.
- `docs/m3a-acceptance-tests.md` — T1–T10: authorized dispatch, unauthorized claim, cross-project
  Firestore/Secret Manager/storage/network/SA-impersonation, revoked identity, expired identity,
  terminated worker. Each with the exact command and an evidence field to fill in.
- `docs/worker-identity-m3.md` — the HMAC review and its replacement, implemented and tested.
- `docs/repository-policy.md` — the project invariant distinguished from the repository policy.
- `docs/model-integration.md` and `docs/operations.md` — provider contracts, inventory, cost, IAM list,
  secrets, deploy/rollback, monitoring, revocation.

**Acceptance (met, by running it):**

```
cd platform && npm run verify         # typecheck + 723 tests
cd platform && npm run test:emulator  # 12 tests
cd platform && npm run scan:secrets   # every tracked file, no findings
```

**Not met, and not claimable:** the checklist is unticked. Every isolation check that needs a real
project remains `cloud-required` in the manifest.

## M3-B — Provisioning and the worker lifecycle

The architecture for this milestone changed: one dedicated VM per application, **stopped by default**.
`docs/adr-001-vm-lifecycle.md` records the decision; `docs/cost-model.md` the economics.

Blocked on the operator completing `docs/m3a-provisioning.md` F1–F27 and approving the idle floor
(≈ $8/application for disks, plus < $1 for the control plane).

| Step | Contents | Acceptance |
|---|---|---|
| **B1 — Control plane over the wire** | HTTP handler over the M2 dispatcher; Google identity tokens replace HMAC; ordering, timeouts, idempotency | Acceptance tests T1, T2, T8, T9 |
| **B2 — VM lifecycle service** | `VmController` over Compute Engine; supervisor wired to dispatch; per-uid metadata block; `systemd-run` limits | A manual stop survives an automatic dispatch; the metadata block is verified from an agent process |
| **B3 — Safe shutdown and recovery** | Real checkpoint, git and artifact persistence; verification; kill/restart scenarios | A shutdown with a failing checkpoint leaves the VM running, with the reason recorded |
| **B4 — Cost controls and dashboard** | Fleet limits, VM-hour accounting, the worker panel, alerts | A ceiling refuses a start; the dashboard distinguishes the eight worker states |
| **B5 — Real-cloud acceptance** | `docs/m3a-acceptance-tests.md` T1–T10 **plus** three lifecycle tests: authorized work starts a stopped VM; a manual stop is not overridden; a failed checkpoint keeps the VM running | All thirteen pass with evidence pasted into the document |

**Acceptance is evidence, not configuration.** "Provisioned" is not "isolated", and "stopped" is not
"safe to stop". Only the recorded tests make either claim.

**Not in scope.** Production deploys. Staging only, and only with an approval record.

## M4 — Review, verification and security gates

- `CodexReviewer` and `ClaudeVerifier` runners producing artifacts and structured findings.
- `security` gate: dependency audit, secret scan, and a diff review for the categories in `AGENTS.md`.
- `isolation` gate: the M3 adversarial suite, run per project, producing evidence rather than a claim.
- Artifact storage: one bucket per project, write-only for the worker, read through the control plane.
- Per-project spend surfaced in the dashboard from the M2 usage ledger.
- The `security` gate wired to deterministic scanners, not only to a model's opinion.

**Acceptance.** A deliberately broken change (a failing test, then a leaked-looking secret, then a
same-vendor review attempt) is caught at the right gate with the right reason; each of the three
correction loops terminates without human intervention; the security gate produces an artifact that
names what it checked.

**Deliberately deferred.** Automatic dependency upgrades to managed projects. That is a different
product decision, not a gate.

## M5 — Dashboard, hosted in the DAM project

- Third Vite entry in this repository, `devagentmanager.html` → `src/devagentmanager/main.tsx`,
  never prerendered, following the `/admindash` pattern.
- Deployed to the DAM project's own Hosting (`$DAM_PROJECT.web.app`), *not* the studio site: the
  site's CSP and `firebase.json` stay untouched, and the platform's Firebase Auth stays in its own
  project. A future `dam.<domain>` is a DNS record, not a Hosting change.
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
| A managed application needs to share a Firebase project for any reason | Stop. That is the invariant, not a configuration. Registering a second application on an existing project is refused in code. |
| VM spend exceeds roughly $150/month | Cloud Run jobs with workspace sync, or one VM per two projects with separate disks. |
| Event appends exceed ~1/second sustained | Move the log to Spanner or a per-project counter. |
| Replay of a long-lived project takes over a second | Checkpointing exists (M2); add event compaction for terminal tasks. |
| A gate is skipped more than once for the same legitimate reason | The gate set is wrong, not the project. Fix `requiredGatesFor`. |
| Any isolation test fails in production | Stop. Quarantine. Do not resume until the root cause is a documented control. |

## Mapping to the brief

| Requirement | Where |
|---|---|
| Multiple repositories, onboarding | M2 |
| Stack discovery instead of assumptions | `src/domain/stack.ts`, M2 |
| Assessment and roadmap generation | M2 (architect role) |
| Milestones and independently executable tasks | M2, `src/domain/task.ts` |
| OpenCode + DeepSeek as implementer | M3-B |
| Claude for architecture and verification | `src/domain/router.ts`, M3-B |
| Codex adversarial review | `src/domain/router.ts`, M3-B |
| Automated tests and security checks | M4 |
| Corrective loop until criteria met | `src/orchestrator/engine.ts`, M4 |
| Recovery from interruption | `src/orchestrator/replay.ts`, M1 |
| Concurrent projects | M3, M7 |
| Web dashboard | M5 |
| Complete project isolation | `PROJECT_ISOLATION.md`, M3-B |
| Production actions behind authorization | `src/domain/policy.ts`, M4 |
| Unattended operation | M7 |
