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
  src/application/       registration and the one-application-one-project invariant
  src/worker/            worker identity: signed token + operator binding
  src/dispatch/          job contracts and the project-scoped dispatcher
  src/agents/            executor contracts, router, command executor, routed runner
  src/budget/            policy, pricing, ledger, guard
  src/execution/         the per-application execution context
  src/reliability/       checkpoints
  src/ports.ts           the seamed boundaries
  src/orchestrator/      events, replay, engine, workspace guard, retry
  src/adapters/          logs, runtime, git, secrets, artifacts, integrations, file stores
  scripts/scan-secrets.mjs
                         the self-tested secret scan CI runs
  tests/                 696 local tests (unit, integration, isolation, identity, dispatch)
  tests/integration/emulator/
                         12 tests against the Firestore emulator, run separately
```

## Status — M2 complete, nothing deployed

The orchestration engine exists and is tested. No cloud resource has been created and nothing has
been deployed, because the projects it will run in do not exist yet.

| Works | Does not work yet |
|---|---|
| Application registry: one application, one Firebase project, enforced on write **and** on load | Any cloud resource. Nothing is provisioned. |
| Worker identity: signed token + operator binding, refusing a token that names an unbound application | The HTTP control-plane handler (needs the DAM project) |
| Durable dispatch: deterministic job ids, idempotent claims, project-scoped selection | A GCE runtime adapter, and worker service accounts |
| Containment: a cross-application job quarantines the offender and raises an alert | Real GitHub App installation tokens |
| Agent routers and a real subprocess executor with timeouts and a wire contract | Real model CLIs wired to `opencode`, `codex`, `claude` |
| Budgets: four scopes, integer micro-USD, configurable pricing, no invented prices | A dashboard at `/devagentmanager` |
| Checkpoints, integration adapters, 696 tests, 12 emulator tests | CI has never actually run on GitHub |

**The architecture is decided.** One managed application owns one Firebase project, DAM has its own,
and the operator provisions both; the platform verifies rather than creates. The registry refuses a
duplicate project and refuses the platform's own. Whether two provisioned projects are truly
IAM-independent is M3 and is not claimed — see `PROJECT_ISOLATION.md` §5, where every check carries a
status.

## Run it

```bash
cd platform
npm install
npm run verify        # typecheck + 696 tests: unit, local integration, isolation, identity, dispatch
npm run test:emulator # 12 tests against the Firestore emulator (needs a JDK)
npm run scan:secrets  # scans every tracked file under platform/
npm run security      # secret scan + runtime dependency audit
```

Requires Node 22.6+ (developed on Node 26), a JDK for the emulator, and `git` on PATH. The Firestore
client is the only runtime dependency.

Two things are deliberate: the emulator suite never skips (a missing `FIRESTORE_EMULATOR_HOST` fails
it), and the secret scan is self-tested — a planted AWS key makes it exit 1, which is how it is known
not to be scanning nothing.

## What the tests actually demonstrate

Four layers. The distinction matters when reading any claim that something "works".

**Unit** — the domain and the engine against test doubles:

- a task completes across six phases; the transition chain is continuous;
- a rejected review produces a correction prompt naming the failed gate; an approval recorded by the
  implementer is refused; an approval with no artifact does not pass;
- the full isolation matrix: 441 cases of principal × resource × action against another application,
  all denied;
- idempotency: a store that commits and then fails to answer produces one event, not two;
- **one application, one Firebase project**: a duplicate is refused case-insensitively, the platform's
  own project is refused, and a hand-edited registry that duplicates a project does not load;
- **worker identity**: tampered payloads, foreign signatures, expired tokens, unbound workers, and a
  correctly signed token naming an application the worker is not bound to;
- **dispatch**: a worker sees only its own application's tasks, cannot mutate a foreign task, cannot
  run a foreign job (and gets quarantined for trying), and re-claims idempotently;
- **budgets**: integer arithmetic, unpriced usage is not free, and a cost ceiling over unpriced usage
  is refused rather than silently unenforced;
- **integrations**: adapters add gates but cannot remove `isolation`, `review` or `verification`.

**Local integration** — real subprocesses, real git, real files:

- a task completes with gate evidence naming the command and its real exit code;
- a child process cannot see the parent's environment; an injected secret reaches only its own
  application's gates;
- a real repository gets a `dam/<task>` branch, a commit and a diff; a foreign credential, an expired
  credential and a push to `main` are refused before any transport is touched;
- checkpoint resume equals full replay;
- the projection rebuilt from disk equals the live one, with every event written exactly once.

**Emulator** — the Firestore adapter and the rules: sequence allocation, ordered reads, idempotent
retries, restarts, and every client read/write returning `403` with data present.

**Not demonstrated at all:** kernel-level isolation, cloud IAM, network policy, real GitHub tokens,
real model calls. `PROJECT_ISOLATION.md` §5 and `tests/isolation/manifest.ts` give each check a status,
and a test fails if a `cloud-required` check is ever described as enforced.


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
  IAM boundary, the three topology options compared, and why the recommendation became the rule.

## Relationship to the repository root

The root repository is a marketing site for Creativo@Work. `/admindash` is a private project list
built as a second Vite entry, and this platform is a third surface with the same pattern: static
bytes served by Firebase Hosting, talking to a separate origin over an allowlisted CSP.

Working agreements for the root repository are in `../.ai/`. They bind this directory too, except
where `../.ai/decisions.md` records an explicit, scoped override for the platform.
