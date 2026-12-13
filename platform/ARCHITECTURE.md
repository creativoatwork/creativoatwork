# ARCHITECTURE

Status: design for phase 1. The orchestration core exists and is tested; every cloud component below
is a plan, not a deployment.

## 1. Constraints inherited from the repository

These are facts about the host repository, not preferences, and they shape everything below.

| Constraint | Consequence |
|---|---|
| The website builds to static files on Firebase Hosting and prerenders at build time | The dashboard must be a separate Vite entry, never prerendered, like `/admindash` |
| Hosting serves one project (`creativoatwork-54e65`) with `cleanUrls` | The dashboard ships inside this repo's `dist/` at `/devagentmanager` |
| The site's Content-Security-Policy is an explicit allowlist | Every new origin the dashboard calls must be added to `connect-src` in `firebase.json` |
| `firebase.json` rewrites `**` → `/index.html` | A `/devagentmanager/**` rewrite must precede the catch-all |
| Firestore Security Rules are the site's access control, with a `/{document=**} if false` catch-all | The platform's data must not live in the site's `(default)` database |
| Deploys are manual and hit a live studio site | The platform must be deployable without touching the site's Hosting release |
| No CI, no linter, one build gate | The platform brings its own `npm run verify`, which is not wired into the site build |

## 2. Where this runs — decided

**One managed application owns exactly one Firebase project, which is also its Google Cloud
project.** Two applications never share a project, even with separate databases, collections,
service accounts, buckets, VMs or credentials inside it. The project is the isolation unit.

**DEV AGENT MANAGER has its own project**, separate from every managed application and from the
studio's `creativoatwork-54e65`, which stays untouched: its Hosting configuration, `/admindash`,
production IAM and production resources are not modified by anything in this repository.

**The operator provisions and authorizes projects.** The platform holds no
`resourcemanager.projectCreator`, no organization administration, and no billing authority. A
controlled provisioning mechanism is designed in §10.3 and deliberately not granted in this phase:
an autonomous platform that can create the boundaries it is contained by does not have boundaries.

The earlier design — one shared project with a separate Firestore database — is rejected. A Firestore
database is not an IAM boundary: Firestore IAM is project-scoped, the Admin SDK bypasses Security
Rules, and project-level roles such as `roles/iam.serviceAccountUser` reach the other projects'
surfaces. The comparison is in `docs/security-architecture-review-2026-12-13.md`.

### 2.0 A repository is not the isolation unit

One repository per application is a **product policy**, default off
(`policy.allowSharedRepository`). Nothing about project isolation depends on it: two applications
sharing a checkout still have separate projects, IAM, secrets, workers, disks and task histories. What
they would share is source, which widens the blast radius of a repository-level compromise — a reason
to default to one repository each, not a security boundary. `docs/repository-policy.md` has the full
distinction, and a test asserts that enabling the policy still refuses a shared Firebase project.

### 2.1 What the platform enforces, and what it cannot

| Rule | Enforced by | Status |
|---|---|---|
| One application per Firebase project | `application/registration.ts`, checked on register and on registry load | **implemented and tested** |
| The platform's own project cannot be a managed application | same | **implemented and tested** |
| A worker acts only for its bound application | signed token + operator binding (`worker/identity.ts`); Google identity tokens in `worker/gcp-identity.ts` | **implemented and tested** |
| A worker cannot claim, mutate or read another application's task | `dispatch/dispatcher.ts` | **implemented and tested** |
| Separate IAM, secrets, disk, network per application | Google Cloud configuration | **cloud-required — M3** |
| A project cannot read another project's database | IAM in separate projects | **cloud-required — M3** |

The last two rows are the reason this document says "decided" rather than "done". The registry
refuses a duplicate project today; whether the two projects are actually IAM-independent depends on
infrastructure that does not exist yet.


## 3. Components

```
                        ┌──────────────────────────────────────────┐
  browser (operator)    │  Firebase Hosting — creativoatwork.com   │
                        │  /devagentmanager  → dist/devagentmanager│
                        └───────────────┬──────────────────────────┘
                                        │ HTTPS + Firebase ID token
                                        │ (CSP connect-src allowlist)
                        ┌───────────────▼──────────────────────────┐
                        │  Control plane — Cloud Run (private)     │
                        │  · task scheduling, one phase per tick   │
                        │  · gate evaluation, retries, approvals   │
                        │  · GitHub App token minting              │
                        │  · event log writer (only Firestore IdP) │
                        └───┬──────────────┬───────────────────────┘
                            │              │
          ┌─────────────────▼──┐      ┌────▼──────────────────────────┐
          │ Firestore `dam`    │      │ Secret Manager                │
          │ projects, tasks,   │      │ dam/github-app-key (control)  │
          │ events (append)    │      │ dam/model/deepseek (workers)  │
          └────────────────────┘      │ dam/project/<id>/* (1 worker) │
                                      └────┬──────────────────────────┘
                            ┌──────────────▼───────────────────────────┐
                            │ Worker VM per project (Compute Engine)   │
                            │ · own disk, own OS user, own SA          │
                            │ · no external IP, egress allowlist       │
                            │ · opencode + DeepSeek · claude · codex   │
                            │ · NO Firestore access                    │
                            └──────────────────────────────────────────┘
```

### 3.1 Control plane (Cloud Run)

Stateless. Every invocation is a tick: read the projection, decide the next phase, perform it, append
events. It holds no workspace and no project secret, which is what lets it be rebuilt, scaled to zero,
and reasoned about.

| Responsibility | Not its responsibility |
|---|---|
| Scheduling, retries, leases, gate evaluation | Running builds or tests |
| Minting per-repository GitHub installation tokens | Holding long-lived project credentials |
| Verifying the dashboard's ID token and UID allowlist | Serving the dashboard's bytes |
| Writing the event log | Reading project source code |
| Adjudicating approvals for production actions | Deploying anything |

### 3.2 Worker VM per application (Compute Engine), stopped by default

One VM per managed application, in that application's own project. It exists but is **powered off
unless there is authorized work**. Full rationale, state machine and cost model:
`docs/adr-001-vm-lifecycle.md` and `docs/cost-model.md`.

- Dedicated boot+data disk at `/srv/dam/<applicationId>`. The workspace persists across stops, which is
  what makes a resume 30–60 seconds rather than a cold `npm install`.
- Its own Linux identity. The **trusted supervisor** runs as one user; **untrusted agents** run as
  another, under `systemd-run` with `MemoryMax`, `CPUQuota`, `TasksMax` and `RuntimeMax`.
- Its own service account, `dam-worker-<application>`, bound to its own secrets and bucket only.
- No external IP. Egress through Cloud NAT with an allowlist. VPC rules deny all ingress and all
  traffic between worker VMs.
- **The metadata server is blocked for the agent uid** (`iptables -m owner --uid-owner dam-agent
  -d 169.254.169.254 -j REJECT`). The supervisor fetches the identity token once, before starting an
  agent, and never puts it in the agent's environment.
- No Docker socket is mounted. Agents do not get container runtime access on the host.

Lifecycle: `idle-stopped → starting → running → stopping → idle-stopped`, with a manual stop landing in
`stopped`, which no automatic transition may leave. Idle timeout and maximum runtime are per
application. A maximum runtime **drains** an active execution rather than killing it.


### 3.3 Why not Cloud Run jobs for execution

Rejected for this phase, not for security reasons — Cloud Run's gVisor sandbox and its per-job
service account are a genuine boundary — but because there is no persistent disk. An agent working on
a Node project needs a `node_modules` tree and a git object store that survive between phases; on
Cloud Run each tick would restore them from Cloud Storage. That is slower, more code, and puts the
workspace in an object store where a URL mistake is a data-exposure incident. Recorded in
`ROADMAP.md` as the cost-reduction path if the VM bill becomes the objection.

## 4. Module boundaries

The dependency rule is one direction, and it is the reason the engine is testable:

```
domain/  ←  orchestrator/  ←  adapters/  ←  entry points (Cloud Run handler, CLI)
   ↑                              ↓
   └──────────── ports.ts ────────┘
```

- **`domain/`** is pure. No I/O, no clock, no randomness. `task.ts`, `gates.ts`, `policy.ts`,
  `router.ts`, `stack.ts`.
- **`ports.ts`** declares the seams: `EventLog`, `RuntimeProvider`, `AgentRunner`, `GitHubClient`,
  `SecretBroker`, `Clock`, `IdGenerator`. Every port is project-scoped; there is no method that takes
  no project, so a caller cannot forget to scope a call.
- **`orchestrator/`** reads the domain and the ports and nothing else. It has no filesystem, no
  network and no model client.
- **`orchestrator/workspace-guard.ts`** is the one place a runtime's claim about a sandbox is
  checked against configuration the runtime does not control: the project's root, whether the
  workspace is writable, and the platform's egress allowlist. Every check there has a deny path.
- **`adapters/`** implement ports. One adapter per concern. A new project stack means a new adapter,
  never a change to the state machine.

A second rule: **the dashboard imports `src/index.ts` and the ports only**. It never reaches into
`domain/` internals, so the state machine can change without a dashboard rewrite.

### 4.1 Adapters that exist today

| Port | Adapter | Status |
|---|---|---|
| `EventLog` | `JsonlEventLog` — fsynced, idempotent by key | Local. Used by the integration suite. |
| `EventLog` | `FirestoreEventLog` — transactional `seq`, document id = idempotency key | Emulator-verified. Not deployed. |
| `RuntimeProvider` | `LocalRuntime` — real directories, real processes, constructed environment | Local proof of the per-VM design |
| — | `LocalGitRepository` — real git, branch and credential authorization | Local proof; the real push is M3 |
| `SecretBroker` | `FileSecretBroker` — `inject`/`listNames` only, no value API | Local proof |
| `ArtifactStore` | `FileArtifactStore` — project-prefixed refs, cross-project refusal | Local proof |
| `AgentExecutor` | `CommandAgentExecutor` — real subprocess, real timeout, JSON contract | Local proof; the binaries are `opencode`, `codex`, `claude` in M3 |
| `AgentRunner` | `RoutedAgentRunner` — availability, budgets, timeouts, one ledger row per call | Implemented and tested |
| `JobDispatcher` | `OrchestratingDispatcher` — identity-scoped claims, idempotent, containment on violation | Implemented and tested |
| `ApplicationRegistry` | `InMemoryApplicationRegistry`, `FileApplicationRegistry` | Implemented; corruption-refusing |
| `UsageLedger` | `InMemoryUsageLedger`, `FileUsageLedger` | Implemented |
| `CheckpointStore` | `FileCheckpointStore` | Implemented |
| `GitHubClient` | none | M3 |
| `RuntimeProvider` | `ComputeEngineRuntime` | M3 |

`FirestoreEventLog` is deliberately not exported from `src/index.ts`: importing it pulls in the
Firestore client SDK, and the local suite has no reason to load that.


## 5. Data model

A Firestore database (Native mode, `nam5`), name and project **pending the §2 decision**. All
documents carry `projectId`.

| Collection | Shape | Written by |
|---|---|---|
| `applications/{applicationId}` | name, **`cloudProjectId` (unique, one per application)**, repository, stack profile, operator authorization, status (`onboarding`/`active`/`paused`/`quarantined`/`archived`), revision | Registration only, by an operator authorization |
| `workers/{workerId}` | the operator binding: `workerId → applicationId`, authorizedBy, authorizedAt | Provisioning, out of band |
| `tasks/{taskId}` | read model of the task projection: state, attempt, milestone, blocker | Control plane (derived, rebuildable) |
| `events/{id}` | `{id, seq, type, at, projectId, taskId, …payload}` — append-only; `id` is the caller's idempotency key | Control plane only |
| `approvals/{id}` | action, resource, `approvedBy`, `at`, expiry | Operator, through the control plane |
| `counters/events` | `{seq}` | Control plane, inside a transaction |
| `usage/{usageId}` | one row per agent invocation: application, task, role, provider, model, tokens, duration, micro-USD cost, pricing version, usage source, outcome | Control plane, append-only |
| `checkpoints/{seq}` | projection snapshot plus the `seq` it was taken at | Control plane, periodic |

**Uniqueness of `cloudProjectId` is enforced twice.** In `registerApplication` for the write, and on
load in `FileApplicationRegistry` for a hand-edited file. A store that accepted a duplicate would
undo the one-to-one invariant at the next restart, silently.

**Why a read model at all.** Tasks are projections of the event log; deriving them per dashboard query
would mean replaying every event on every page load. `tasks/{taskId}` is a cache that can be deleted
and rebuilt, and `ROADMAP.md` includes the rebuild path so it is never the only copy.

**Sequence allocation.** Firestore has no auto-increment. An append allocates `seq` in a transaction
against the counter document, then creates `events/{id}`. That serialises event appends to roughly one
per second, which is fine for a task scheduler ticking every minute and is the first thing to replace
(Spanner, or a per-project counter) if tick rate ever matters.

**Idempotency.** The document id is the writer's idempotency key, generated once per logical append
and reused across retries. A retried append returns the stored event; a key reused for a *different*
event throws `IDEMPOTENCY_KEY_REUSED`. Without that distinction, two writers whose counters collide
would silently exchange events and corrupt a projection — which is exactly what happened in the test
double before it was fixed. See `src/orchestrator/idempotency.ts`.

## 6. Control-plane API

Cloud Run, `--no-allow-unauthenticated`. Two classes of caller, distinguished by token.

| Endpoint | Caller | Purpose |
|---|---|---|
| `POST /internal/tick` | Cloud Scheduler (OIDC) | Advance one task phase |
| `POST /internal/leases/:taskId/heartbeat` | Worker SA | Keep a lease alive |
| `POST /internal/tasks/:taskId/gates` | Worker SA | Report a gate result with evidence |
| `GET  /v1/projects`, `GET /v1/projects/:id` | Dashboard | Read state |
| `POST /v1/projects/:id/onboard` | Dashboard | Register a repository |
| `POST /v1/tasks/:id/resume` | Dashboard | Reopen a suspended task |
| `POST /v1/approvals` | Dashboard | Approve a production action |
| `GET  /v1/projects/:id/events?after=` | Dashboard | Audit trail |

Dashboard authentication is a Firebase ID token, verified server-side against Google's public keys.
Authorization is a UID allowlist held in the control plane's environment — **not** the client, and
**not** the same array as `/admindash`'s, so revoking one does not silently revoke both.

## 7. Costs

Approximate, `us-central1`, on-demand list prices at the time of writing. Verify before committing
budget; these exist to show orders of magnitude, not to be quoted.

| Component | Basis | Approx. cost |
|---|---|---|
| Compute Engine worker, `e2-standard-2` | $0.0671/h while **running** | $2/mo at 1 h/day · $8 at 4 h/day · $32 at 16 h/day |
| Persistent disk per application | 80 GiB `pd-balanced` | **$8.00/mo whether or not the VM runs** |
| Cloud NAT | $0.0014/h per VM + $0.005/h per IP + $0.045/GiB | ≈ $4.7/mo at 24/7, ≈ $0.2–3 if lifecycle-managed |
| Cloud Run control plane | per vCPU-second, scales to zero | a few dollars at one tick/minute |
| Cloud Scheduler | $0.10/job/mo (3 free) | ~$0 |
| Firestore `dam` | 50k reads / 20k writes per day free | $0 at this volume; $0.06/100k reads beyond |
| Secret Manager | $0.06 per 10k accesses, $0.06/version/mo | cents |
| Cloud Storage (artifacts) | $0.020/GB/mo | cents to a few dollars |
| Model spend | DeepSeek / Claude / Codex | the dominant variable cost, and the one to cap |

**Model tokens dominate**: 60–90% of the total at every usage tier, against an idle infrastructure
floor of ≈ $8 per application. `docs/cost-model.md` has the full scenarios for 1, 5 and 10
applications; `budget/fleet.ts` enforces the ceilings before a VM is started, because Google billing
budgets notify rather than stop.

The single largest lever is **not calling models that are not needed** — skipping review on trivial
tasks costs nothing and saves more than every infrastructure optimisation combined.

## 8. Operational trade-offs, accepted explicitly

| Trade | Chosen | Cost |
|---|---|---|
| VM per project vs. containers on one host | VM | ~$25–50/mo per active project |
| Same GCP project vs. one project per application | One project per application | The operator provisions each one; the platform cannot create them |
| Firestore as the log vs. a real log store | Firestore | ~1 append/s; no log-native retention |
| One control-plane SA for Firestore vs. per-project | One | The control plane can read all platform data — inherent to being the scheduler |
| Dashboard inside this repo vs. its own repo | This repo | One more surface in the studio's deploy unit, mitigated by a third Vite entry and a separate CSP block |
| Event log vs. mutable state | Event log | More events; replay cost grows linearly, addressed by checkpoints in M5 |

## 9. What is deliberately not built

- No Cloud Functions. The platform is Cloud Run and Compute Engine; Functions would add a third
  runtime model for no gain.
- No Firebase SDK in the dashboard's marketing-adjacent bundle. The dashboard is its own entry.
- No message broker. A Firestore-backed queue plus a scheduled tick is sufficient for tens of tasks
  per day and has one fewer moving part.
- No Kubernetes. One VM per project is simpler to reason about and to prove isolated than a cluster
  with network policies.
- No multi-tenant SaaS concerns. This is a single operator's platform, and pretending otherwise
  would add authorization surface nobody has asked for.

## 10. The orchestration layer (M2)

The engine from M1 executes phases. M2 adds the layer above it: identity, dispatch, agents, budgets
and checkpoints.

### 10.1 Identity is the load-bearing part

```
worker token (HMAC)  ─┐
                      ├─► AuthenticatedWorker { workerId, applicationId, cloudProjectId }
operator binding     ─┘
```

Neither half is sufficient. A leaked signing key lets an attacker mint a token — but the binding,
which lives in operator-controlled data, still names the application that worker serves. A
hand-edited binding lets an operator point a worker elsewhere — but the token still will not verify
for the old worker. `dispatcher.claim()` then derives the project from the identity, so no call in
the dispatch surface accepts a project id at all.

### 10.2 The dispatch contract

A job is a projection of task state, not a row in a queue:

```
jobId = applicationId : taskId : attempt : phase
```

Re-claiming the same task in the same attempt therefore yields the same job, which is what makes
dispatch idempotent across restarts without a queue table. A `requestId` is remembered additionally
so a retried claim returns the same job rather than a different one.

| Method | Scoped by | Refuses |
|---|---|---|
| `claim` | authenticated worker | unregistered or quarantined application; exhausted budget; a lease held elsewhere |
| `run` | authenticated worker | a job minted for another application → containment |
| `heartbeat` | authenticated worker | a task outside its application; a lease it does not hold |
| `reportGate` | authenticated worker | a task outside its application |
| `release` | authenticated worker | a task outside its application |

**Containment.** A cross-application job is a confirmed isolation failure: the *offending*
application is quarantined (durable, in the registry) and an alert is emitted. The target
application is untouched — suspending it would let any worker deny service to any task.

### 10.3 Controlled provisioning, designed but not granted

The operator creates the project, enables Firebase and the APIs it needs, creates the worker service
account, binds it to only that application's secrets, and provisions the worker with a token. The
platform's role is to *verify*, not to create:

1. `register` records the project id and refuses duplicates and the platform's own project.
2. A verification step (M3) confirms the project exists, is not shared, and that the worker's
   service account has no binding outside it.
3. A provisioning request may be *proposed* by the platform as a document an operator applies. The
   platform never holds the credential that would apply it.

That is the mechanism the brief asks to be designed. It is not implemented, and no IAM permission
for it exists.

### 10.4 Budgets

Per-application, per-task, per-agent and global limits on cost, tokens and duration, recorded in an
append-only ledger with the pricing version on every row. Prices are configuration with a source;
the default table is empty and an unpriced call is recorded as unpriced, not free. A configured cost
ceiling over unpriced usage is refused rather than silently unenforced — see `budget/guard.ts`.

### 10.5 Checkpoints

A checkpoint is a projection plus the `seq` it covers. Recovery replays only the tail. It is a cache
that can be deleted, and the test is equivalence: resume-from-checkpoint must equal full replay.

### 10.6 The dashboard is hosted in the DAM project

The M1 plan put the dashboard at `creativoatwork.com/devagentmanager`, which would require adding the
DAM project's `authDomain` to the studio site's CSP — a change to `firebase.json`, which this phase
forbids. It is hosted at `$DAM_PROJECT.web.app` instead (optionally `dam.<domain>` later, which is a
DNS record rather than a Hosting configuration). The studio site is untouched, and the platform's
authentication stays inside its own project.

## 11. M3-A preparation

No infrastructure exists. The specification is the deliverable:

| Document | Contents |
|---|---|
| `docs/m3a-provisioning.md` | Step-by-step commands, IAM bindings, secrets, network, firewall priorities, monitoring, rollback, and a 27-item checklist |
| `docs/m3a-acceptance-tests.md` | T1–T10, the real-cloud tests that must pass with recorded evidence before any agent execution |
| `docs/worker-identity-m3.md` | The HMAC review and its replacement: Google identity tokens, verification order, migration without a flag day |
| `docs/repository-policy.md` | Why the project rule is an invariant and the repository rule is policy |
| `docs/model-integration.md` | Provider contracts, permissions, environment isolation, usage accounting, termination |
| `docs/operations.md` | Inventory, cost, accounts, complete IAM list, secrets, deploy, rollback, revocation, monitoring |

Two numbers from `docs/operations.md` that shape the decision to proceed: with one test application the
estimate is ≈ $48/month, dominated by Cloud NAT rather than compute; with two (needed for the negative
tests) it is ≈ $80/month.

### 11.1 Review findings that changed code

The M2 review found four defects, each fixed with a regression test:

| Defect | Consequence | Fix |
|---|---|---|
| `run` did not re-read application state | A job claimed before a quarantine still executed — a quarantine that only affects the next claim is a delay, not a containment | Re-check registration, cloud project and status in `run` |
| `claim` did not reconcile the authenticated cloud project with the record | A stale binding after a project migration would dispatch work with a mismatched context | `identity-binding-mismatch` denial |
| Registration trusted the `StackProfile` type | A registry fed from an HTTP body could record a language no gate can run | `validateStack`, `invalid-stack` |
| The executor killed only the direct child | A grandchild process survived a timeout, leaving an invisible CPU leak | Spawn `detached`, signal the process group; tested with a real grandchild |

## 12. Worker lifecycle (ADR-001)

`src/worker/lifecycle.ts`, `src/worker/shutdown.ts`, `src/worker/supervisor.ts` and
`src/budget/fleet.ts` implement the decision in `docs/adr-001-vm-lifecycle.md`.

| Concern | Where |
|---|---|
| States and transitions | `lifecycle.ts`, eight states, `idle-stopped` vs `stopped` is the load-bearing distinction |
| Idle timeout, maximum runtime | `evaluateLifecycle()` — a maximum runtime **drains** an active execution |
| Safe shutdown, nine ordered steps | `shutdown.ts` — verification failure leaves the VM running |
| Start/stop/restart/mode, fleet limits | `supervisor.ts` |
| VM-hours, monthly ceilings, concurrency | `fleet.ts` |
| Dispatch integration | `dispatcher.ts` consults `workers.ensureRunning()` **after** finding a task, so an idle fleet never wakes for nothing |
| Dashboard vocabulary | `describeWorkerState()` produces exactly the statuses the operator must distinguish |

Two properties are worth naming because they are enforced, not documented:

1. **A manual stop survives automatic dispatch.** Automatic start is permitted only from
   `idle-stopped`; a manual stop lands in `stopped`, and the guard lives in the state machine so no
   second call path can bypass it.
2. **A shutdown that cannot persist does not power off.** A worker that reports "safely stopped" after
   losing a checkpoint is worse than one that stayed up.
