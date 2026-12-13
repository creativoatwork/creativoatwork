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

## 2. Where this runs

The stated intention was a separate cloud control plane. The choice made for this phase is to use
the **existing `creativoatwork-54e65` project** rather than a second GCP project. That is a deliberate
trade with a real cost, recorded here rather than hidden.

**What one project buys:** no new billing relationship, one Firebase Auth tenant (the same
allowlisted accounts that already use `/admindash`), a `cleanUrls` deploy that needs no cross-project
IAM, and a Hosting rewrite that could later reach Cloud Run without CORS.

**What it costs:** every identity in this platform lives in the same IAM universe as the studio
website. A mistake in a service-account binding is a mistake next to production Hosting.

**The four mitigations, all of which are requirements rather than suggestions:**

1. **A dedicated Firestore database.** Firestore supports multiple named databases per project. The
   platform uses a database named `dam`; the site keeps `(default)`. Rules are per-database, so the
   site's catch-all deny never governs platform data and the platform's rules never widen the site's.
2. **No Hosting authority anywhere in the platform.** Neither the control plane service account
   nor any worker service account gets `roles/firebasehosting.admin`, `roles/firebase.admin`, or
   `roles/owner`. A compromised platform component cannot change, deploy or delete the website.
   Publishing the dashboard is an operator action performed by the operator's own credentials.
3. **One identity holds platform data.** Only the control plane's service account gets Firestore
   access. Workers get **none** — not read, not write. Firestore IAM is project-scoped and cannot be
   narrowed to one database, which is exactly why exactly one component may hold it.
4. **Separate secrets.** Every secret is a distinct Secret Manager secret with an IAM binding to a
   single service account. There is no shared "platform secrets" secret.

**The residual risk, stated plainly.** Firestore IAM (`roles/datastore.user`) is project-wide. The
control plane's service account can therefore technically read the site's `(default)` database, which
holds the studio's private project list. That list is low-sensitivity and already exported as JSON
by hand. It is not zero risk, and the fix — a second GCP project — remains available and is recorded
in `ROADMAP.md` as a revisit trigger rather than as a deferred nice-to-have.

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

### 3.2 Worker VM per project (Compute Engine)

One VM per managed project, created on demand, stopped when idle.

- Dedicated boot+data disk, mounted at `/srv/dam/<projectId>`. The workspace is the only thing that
  persists between tasks, which is why a VM was chosen over a per-task container: a cold container
  would have to restore `node_modules` and a git checkout on every run.
- Its own Linux identity. Agents run as an unprivileged user whose home is the workspace; the
  supervisor runs as a second user with no ability to reach another project's disk.
- Its own service account, `dam-worker-<project>-<suffix>@`. Bound to exactly: its own secret names,
  its own artifact bucket prefix, and the GitHub repository it manages. Not bound to Firestore.
- No external IP. Egress through Cloud NAT with an allowlist: `github.com`, `api.github.com`,
  `codeload.github.com`, `registry.npmjs.org`, the model API hosts, and the control plane.
- A VPC firewall rule denies all traffic between worker VMs. The only thing a worker can reach on the
  network is the internet allowlist and the control plane.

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
- **`adapters/`** implement ports. One adapter per concern. A new project stack means a new adapter,
  never a change to the state machine.

A second rule: **the dashboard imports `src/index.ts` and the ports only**. It never reaches into
`domain/` internals, so the state machine can change without a dashboard rewrite.

## 5. Data model

Database `dam` (Native mode, `nam5`, same region as the site). All documents carry `projectId`.

| Collection | Shape | Written by |
|---|---|---|
| `projects/{projectId}` | repo owner/name, stack profile, status (`active`/`paused`/`quarantined`), worker state, `createdAt`/`updatedAt` | Control plane; stack profile confirmed by operator |
| `tasks/{taskId}` | read model of the task projection: state, attempt, milestone, blocker | Control plane (derived, rebuildable) |
| `events/{seq}` | `{seq, type, at, projectId, taskId, …payload}` — append-only | Control plane only |
| `approvals/{id}` | action, resource, `approvedBy`, `at`, expiry | Operator, through the control plane |
| `counters/events` | `{seq}` | Control plane, inside a transaction |

**Why a read model at all.** Tasks are projections of the event log; deriving them per dashboard query
would mean replaying every event on every page load. `tasks/{taskId}` is a cache that can be deleted
and rebuilt, and `ROADMAP.md` includes the rebuild path so it is never the only copy.

**Sequence allocation.** Firestore has no auto-increment. `POST` allocates `seq` in a transaction
against `counters/events`, then creates `events/{seq}`. That serialises event appends to roughly one
per second, which is fine for a task scheduler ticking every minute and is documented as the first
thing to replace (Spanner, or a per-project counter) if tick rate ever matters.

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
| Compute Engine worker, `e2-standard-2` | $0.067/h while running | ~$49/mo per project if run 24/7; near zero if auto-stopped between cycles |
| Persistent disk per project | 20 GB standard | ~$0.80/mo |
| Cloud NAT | $0.044/h + $0.045/GB | ~$32/mo shared across workers + egress |
| Cloud Run control plane | per vCPU-second, scales to zero | a few dollars at one tick/minute |
| Cloud Scheduler | $0.10/job/mo (3 free) | ~$0 |
| Firestore `dam` | 50k reads / 20k writes per day free | $0 at this volume; $0.06/100k reads beyond |
| Secret Manager | $0.06 per 10k accesses, $0.06/version/mo | cents |
| Cloud Storage (artifacts) | $0.020/GB/mo | cents to a few dollars |
| Model spend | DeepSeek / Claude / Codex | the dominant variable cost, and the one to cap |

**The variable cost that matters is model tokens**, not infrastructure. A correction loop is the
expensive case: three attempts × (implement + review + verify) on a large repository. `maxAttempts`
exists as a spend control as much as a correctness one, and the roadmap adds a per-project daily
token budget before unattended operation is enabled.

## 8. Operational trade-offs, accepted explicitly

| Trade | Chosen | Cost |
|---|---|---|
| VM per project vs. containers on one host | VM | ~$25–50/mo per active project |
| Same GCP project vs. second project | Same project | Wider IAM blast radius; four mitigations in §2 |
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
