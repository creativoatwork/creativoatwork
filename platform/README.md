# DEV AGENT MANAGER

An autonomous, multi-project development platform. It connects to GitHub repositories, discovers
each project's stack, plans milestones, and runs implementation → testing → adversarial review →
independent verification → quality gates without a human in the loop for routine work.

This directory is the platform. It is a separate package with its own `package.json`, tests and
deployment target; it is **not** part of the studio website build, and nothing in it is imported by
`src/` at the repository root. The website and this platform share one Firebase project and exactly
one other thing: nothing.

```
platform/
  README.md              this file — what exists, how to run it, what is verified
  ARCHITECTURE.md        control plane, workers, data flow, costs, trade-offs
  PROJECT_ISOLATION.md   the isolation invariant and its enforcement points
  EXECUTION_MODEL.md     task lifecycle, gates, retries, recovery, concurrency
  AGENTS.md              agent roles, permissions, model routing, independence rules
  SECURITY.md            threat model, secret handling, incident response
  ROADMAP.md             milestones and acceptance criteria
  src/                   the domain, the ports, the orchestration engine
  tests/                 the test suite (551 tests as of this commit)
```

## Status — phase 1, foundation only

What exists is a **tested orchestration core**, not a working system. Specifically:

| Exists | Does not exist yet |
|---|---|
| Domain model: tasks, gates, policy, stack detection, model routing | Any cloud resource. Nothing is provisioned. |
| A closed task state machine with a durable event log | A Firestore event-log adapter |
| An orchestration engine that runs the full cycle against ports | A GCE runtime adapter (no VM, no container) |
| A local, fsynced JSONL event log | A GitHub App integration |
| 551 tests, including a 441-case cross-project denial matrix | Agent runners that call OpenCode, Claude or Codex |
| A documented isolation model with one enforced boundary check | The dashboard at `/devagentmanager` |

Nothing in this phase provisions infrastructure, deploys anything, or touches the live studio
site. See `ROADMAP.md` for what comes next and `SECURITY.md` for what that means for what can be
trusted today.

## Run it

```bash
cd platform
npm install
npm run verify        # typecheck + 551 tests
npm run typecheck
npm test
```

Requires Node 22.6+ (developed on Node 26). There is no build step and no runtime dependency: the
package's only dependencies are development-time.

## What the tests actually demonstrate

They are the evidence for the design, not a formality. The ones worth knowing about:

- **`tests/engine.test.ts`** drives a task from `pending` to `succeeded` across six phases and
  asserts the transition chain; a rejected review produces a correction prompt that names the
  failed gate; an exhausted retry budget suspends the task and lets an independent task proceed;
  a task is resumed, not restarted, after a simulated crash mid-implementation, with its attempt
  count preserved.
- **`tests/policy.test.ts`** asserts the full isolation matrix: every principal × every resource
  kind × every action against another project's resource is denied, 441 cases. It also asserts
  that no agent role can read or inject a secret value, and that no principal can reach a database.
- **`tests/gates.test.ts`** asserts that a pass without executed evidence does not satisfy a gate,
  and that an approval recorded by the implementer is refused.
- **`tests/jsonl-log.test.ts`** asserts the sequence survives a restart, that concurrent appends
  cannot duplicate a sequence number, and that a corrupt line fails loudly instead of being
  skipped.

Everything asserted is a property of code that runs. Nothing here has been exercised against a real
VM, a real repository, or a real model — because none of those adapters exists yet.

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

## Relationship to the repository root

The root repository is a marketing site for Creativo@Work. `/admindash` is a private project list
built as a second Vite entry, and this platform is a third surface with the same pattern: static
bytes served by Firebase Hosting, talking to a separate origin over an allowlisted CSP.

Working agreements for the root repository are in `../.ai/`. They bind this directory too, except
where `../.ai/decisions.md` records an explicit, scoped override for the platform.
