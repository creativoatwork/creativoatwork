# DEV AGENT MANAGER

An autonomous, multi-project development platform. It connects to GitHub repositories, discovers
each project's stack, plans milestones, and runs implementation → testing → adversarial review →
independent verification → quality gates without a human in the loop for routine work.

This directory is the platform. It is a separate package with its own `package.json`, tests and
deployment target; it is **not** part of the studio website build, and nothing in it is imported by
`src/` at the repository root. The website and the platform currently share a GCP project — a
decision under review, see the status section below.

```
platform/
  README.md              this file — what exists, how to run it, what is verified
  ARCHITECTURE.md        control plane, workers, data flow, costs, trade-offs
  PROJECT_ISOLATION.md   the isolation invariant and its enforcement points
  EXECUTION_MODEL.md     task lifecycle, gates, retries, recovery, concurrency
  AGENTS.md              agent roles, permissions, model routing, independence rules
  SECURITY.md            threat model, secret handling, incident response
  ROADMAP.md             milestones and acceptance criteria
  docs/security-architecture-review-2026-12-13.md
                         GCP project topology: the finding, the options, the recommendation
  firestore.rules        denies every client read and write to the platform database
  src/domain/            pure: tasks, gates, policy, routing, stack detection
  src/ports.ts           the seamed boundaries
  src/orchestrator/      events, replay, engine, workspace guard, retry
  src/adapters/          JSONL and Firestore logs, local runtime, git, secrets, artifacts
  tests/                 599 local tests (unit, integration, isolation)
  tests/integration/emulator/
                         12 tests against the Firestore emulator, run separately
```

## Status — M1 complete, nothing deployed

The orchestration core is tested, and M1 proved it against real infrastructure **locally**. No cloud
resource has been created, nothing has been deployed, and the GCP topology is an open decision.

| Works | Does not work yet |
|---|---|
| Domain model: tasks, gates, policy, stack detection, model routing | Any cloud resource. Nothing is provisioned. |
| Orchestration engine, one phase per tick, with a four-check sandbox guard | A GCE runtime adapter (no VM, no container) |
| `JsonlEventLog` (fsynced, idempotent) and `FirestoreEventLog` (emulator-verified) | A GitHub App integration |
| `LocalRuntime`: real directories, real gate processes, constructed environment | Agent runners that call OpenCode, Claude or Codex |
| `LocalGitRepository`: real git, branch and credential refusals | The Cloud Run control-plane handler and `dam` CLI (now M2) |
| `FileSecretBroker`, `FileArtifactStore` | The dashboard at `/devagentmanager` |
| 599 local tests + 12 emulator tests, including a 441-case isolation matrix | CI: the suites are commands an operator runs |

**Topology is under review.** The first phase assumed the studio's GCP project with a separate
Firestore database. That is not an IAM boundary; see
[`docs/security-architecture-review-2026-12-13.md`](./docs/security-architecture-review-2026-12-13.md),
which recommends a dedicated project. Nothing in the code depends on the answer — the Firestore
adapter takes a database handle, not a project name.

## Run it

```bash
cd platform
npm install
npm run verify        # typecheck + 599 tests: unit, local integration, isolation
npm run test:emulator # 12 tests against the Firestore emulator (needs a JDK)
```

Requires Node 22.6+ (developed on Node 26), a JDK for the emulator, and `git` on PATH. The Firestore
client is the only runtime dependency; everything else is development-time.

The emulator suite is separate on purpose: a test suite that silently needs Java and a twenty-second
emulator boot is not one anybody runs before committing. It is also not skippable — if
`FIRESTORE_EMULATOR_HOST` is absent those tests fail rather than passing quietly.

## What the tests actually demonstrate

Three layers, and the distinction matters when reading a claim that something "works".

**Unit (`tests/*.test.ts`)** — the domain and the engine against test doubles:

- a task completes across six phases and the transition chain is continuous;
- a rejected review produces a correction prompt naming the failed gate;
- an exhausted retry budget suspends the task and an independent task proceeds;
- an approval recorded by the implementer is refused, and one with no artifact does not pass;
- the full isolation matrix: every principal × resource kind × action against another project, 441
  cases, all denied;
- idempotency: a store that commits and then fails to answer produces one event, not two, and a key
  reused for a different event is refused rather than silently resolved.

**Local integration (`tests/integration/*.test.ts`)** — real subprocesses, real git, real files:

- a task completes with gate evidence naming the command and its real exit code, and suspends when a
  gate genuinely fails;
- a child process cannot see a variable that exists only in the parent's environment;
- an injected secret reaches the gate process of its own project and no other;
- a real repository gets a `dam/<task>` branch, a commit and a diff;
- a credential for another repository, an expired credential, and a push to `main` are all refused
  before anything reaches a transport;
- the projection rebuilt from disk equals the live one, and every event was written exactly once.

**Emulator (`tests/integration/emulator/*.test.ts`)** — the Firestore adapter and the rules:

- sequence allocation, ordered reads, idempotent retries and restart behaviour against a real
  Firestore server;
- every client read and write to the platform database returns `403`, verified with a document that
  the Admin SDK really wrote.

**Not demonstrated at all:** kernel-level isolation, cloud IAM, network policy, real GitHub tokens,
real model calls, and anything that requires a VM. `PROJECT_ISOLATION.md` §5 gives each check a status
and `tests/isolation/manifest.ts` holds the same list as data.


## The one-sentence version of each document

- **ARCHITECTURE.md** — the control plane is stateless on Cloud Run, each project gets its own
  Compute Engine VM, durable state is an event log in a dedicated Firestore database.
- **PROJECT_ISOLATION.md** — isolation is enforced at nine layers and one of them is a check in the
  engine that refuses a workspace belonging to another project.
- **EXECUTION_MODEL.md** — a task advances one phase per tick so a crash between any two phases is
  resumable, and gates are evaluated from executed evidence, never from prose.
- **AGENTS.md** — DeepSeek implements, Claude verifies, Codex reviews adversarially, and the engine
  refuses to run a review on the same vendor that wrote the code.
- **SECURITY.md** — agents are treated as hostile once compromised; no agent can read a secret, and
  no credential that can deploy the website exists inside this platform.
- **ROADMAP.md** — seven milestones from this foundation to unattended operation, each with an
  acceptance criterion that can be checked rather than believed.
- **docs/security-architecture-review-2026-12-13.md** — why a separate Firestore database is not an
  IAM boundary, the three topology options compared, and the recommendation to move to a dedicated
  GCP project.

## Relationship to the repository root

The root repository is a marketing site for Creativo@Work. `/admindash` is a private project list
built as a second Vite entry, and this platform is a third surface with the same pattern: static
bytes served by Firebase Hosting, talking to a separate origin over an allowlisted CSP.

Working agreements for the root repository are in `../.ai/`. They bind this directory too, except
where `../.ai/decisions.md` records an explicit, scoped override for the platform.
