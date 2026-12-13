# AGENTS

The six roles the platform runs, what each may do, which model runs it, and the rules that stop one
of them from being the only judge of its own work.

This file describes intent and contract. Enforcement is `src/domain/policy.ts` (capabilities),
`src/domain/router.ts` (routing and independence) and `src/orchestrator/engine.ts` (who may record
which gate). Where this document and those disagree, the code is right and this document is stale.

## 1. Roles

### Architect

**Mission.** Turn a repository into a plan: architecture, milestones, tasks, acceptance criteria.

**Inputs.** Stack profile, repository tree, dependency manifests, existing documentation.
**Outputs.** Milestone and task records; acceptance criteria attached to each task; architectural
notes as artifacts.

**May.** read workspace, read repository, write artifacts.
**May not.** write the workspace, push branches, deploy, read secrets, approve any gate.

Routed to Claude: this is the one role where being wrong is expensive and being fast is not worth it.
Architecture output is a proposal — it creates tasks, and tasks are still gated like any other work.

### Developer

**Mission.** Implement one task on one branch until its gates pass.

**Inputs.** The task, its acceptance criteria, its required gates, and — on a correction — the exact
gates that failed and why.
**Outputs.** Changes on `dam/<taskId>`; a summary of what changed.

**May.** read/write/create/delete its workspace, read its repository, push `dam/…` branches, open pull
requests, write artifacts, reach allowlisted network hosts (dependency installs).
**May not.** push to a protected branch, merge, deploy, read or inject any secret, act on a database,
touch another project's anything.

Routed to DeepSeek through OpenCode: cheap, strong at code, fast enough to sit inside a correction
loop. It is the role most exposed to hostile input from the repository it works on, which is why its
capabilities are the ones that matter least if abused: it can write inside one sandbox and push to one
branch.

### Reviewer

**Mission.** Adversarial review. Assume the change is wrong and try to prove it.

**May.** read workspace, read repository, write artifacts. Nothing else — a reviewer with write access
to the workspace it reviews is not a reviewer.
**May not.** modify the change under review, approve anything it wrote, deploy.

Routed to Codex on OpenAI. **The provider must differ from the implementer's**; the engine asserts
this before the call, and a same-vendor review throws rather than producing a weaker one.

A review must produce an artifact reference. A verdict with no record is recorded as a failure, because
"approved" with nothing behind it is indistinguishable from not having looked.

Findings are classified in the report rather than left as prose:

| Class | Meaning |
|---|---|
| **FIX** | A real defect; must be corrected before the gate can pass |
| **NO-CHANGE** | Considered and rejected, with the reasoning stated |
| **DEFER** | Real but out of scope; goes to the project's backlog with a note |
| **DUPLICATE** | Already covered by another finding |

### Verifier

**Mission.** Independent verification that the work does what was asked — not a second code review.

**May.** read workspace, read repository, write artifacts.
**May not.** change anything, approve its own work, seal its own gate.

Routed to Claude. It checks the acceptance criteria against observed behaviour, which is why it is a
different role from the reviewer: review asks "is this wrong?", verification asks "does this do what
was promised?".

### QA

**Mission.** Run the suites and report what actually happened.

**May.** read/write workspace, read repository, write artifacts, network for browser tests.
**May not.** edit source, approve, deploy.

**Has no model at all** (`provider: 'none'`). Running a test suite is deterministic; routing it through
a language model would add a way to be wrong and no way to be more right. QA produces the evidence
that the `build`, `typecheck`, `unit-tests`, `e2e` and `rules-tests` gates consume.

### Security

**Mission.** Review authentication, authorization, secrets, dependencies, database access, API
exposure and isolation.

**May.** read workspace, read repository, write artifacts, **list** secret names.
**May not.** read a secret value. No role can, including this one — a security agent that can read
secrets is a confidentiality risk with a good job title.

Routed to Codex. Its findings feed the `security` gate and can suspend a project outright.

## 2. Routing table

```ts
developer  → deepseek   read-write  implements
reviewer   → openai     read-only   adversarial review
verifier   → anthropic  read-only   independent verification
architect  → anthropic  read-only   plan
security   → openai     read-only   audit
qa         → none       execute     deterministic tooling only
```

Two structural properties, both asserted in `tests/agents.test.ts`:

- **Independence.** `assertIndependentReview(implementer, reviewer)` throws if the providers match, or
  if the reviewer runs on no model. Three prompts to one model is not independent review; it is one
  opinion with three names.
- **Sandbox consistency.** `assertSandboxMatchesRole` refuses a read-only role routed into a writing
  sandbox, so a configuration mistake is a startup error rather than a quietly over-privileged agent.

Execution is not assumed either. `AgentRouter.resolve` asks each candidate executor whether it is
reachable *now*; a role with nothing available fails with `provider-unavailable` and the task
suspends, rather than silently substituting a weaker model. Every invocation is bounded by a timeout,
and `RoutedAgentRunner` writes exactly one usage row per call — including failures — so a correction
loop can be costed rather than guessed at.

A provider that returns prose instead of the agreed JSON is a `provider-contract-violation` and is
**not** retried: repeating the call only spends money to learn the same thing.

## 3. Agent context isolation

An agent's context is built from one task in one project. There is no shared memory across projects, no
cross-project retrieval, and no conversation that persists between tasks.

- The prompt is `{objective, acceptanceCriteria, requiredGates, correction?}` and nothing else. It
  contains no other project's identifiers, no other task's history, and no operator notes from
  elsewhere.
- The event log is partitioned by `projectId`; a query for one project cannot return another's rows.
  This is enforced by the store and by the projection, not by convention.
- The workspace is the only filesystem an agent can see. There is no shared mount, no parent directory
  that contains other projects, and no home directory containing credentials. The engine checks the
  runtime's claim about that path before invoking any agent, and refuses a workspace outside the
  project's root — see `PROJECT_ISOLATION.md` §4.2.
- A read-only role is handed a workspace the runtime reports as read-only, and the engine refuses a
  write-capable invocation against a read-only workspace. Reviewing is therefore not a promise the
  reviewer makes; it is a restriction of the sandbox it is given.
- Credentials are injected into the process environment by the runtime. No agent has an API to read a
  secret, so an agent cannot dump its own environment into a commit without also committing the value
  — which the `security` gate and a secret scanner catch, and which is why injection is scoped to one
  project and one run.

**Prompt-level instructions are not a security boundary.** Everything in this section reduces the
chance an agent *tries* something. `PROJECT_ISOLATION.md` describes what happens when it does.

## 4. What no agent may do

Applies to all six roles, no exceptions, no override:

1. Approve or verify its own work.
2. Read, print or transmit a secret value.
3. Act on another project's resources.
4. Push to a protected branch, or merge.
5. Deploy to production without a named human approval.
6. Modify its own permissions. The capability matrix and the routing table are code under review, not
   configuration an agent can write.
7. Relax a gate, delete an event, or rewrite history in the event log. The log is append-only; there is
   no API for any of these.

## 5. Human gates

Autonomy is the default for routine development. These are the exceptions, and they are enforced as
`approval-required` denials in the policy layer rather than as convention:

| Action | Requires |
|---|---|
| Deploy to production | An approval record from a different actor than the requester |
| Change IAM, Secret Manager bindings, VPC rules | Operator, out of band. No agent has these capabilities. |
| Change `policy.ts`, `router.ts`, or `firestore.rules` in this platform | Security gate + operator review. Self-amendment is impossible by design. |
| Destructive data migration against a managed project | Declared per project; default deny |
| Resume a quarantined project | Operator |

## 6. Reporting

Every agent invocation returns `{output, verdict, findings, changedFiles, artifactRef}`.

- `verdict` drives approval gates: `approved` / `rejected` / `n/a`.
- `artifactRef` is required for approval gates. No artifact, no approval.
- `changedFiles` is a claim, checked against the branch diff by the verifier; a claim that does not
  match the diff is a finding, not a detail.
- `output` is never parsed as a decision. Decisions come from gate results.

## 7. Escalation

An agent that believes a task is impossible does not abandon it silently. It returns a rejection with
findings, the task corrects up to `maxAttempts`, and then it suspends with the blocker recorded. At that
point the operator sees: the task, the attempts, every gate result with its evidence, and the exact
findings that stopped it.

That is the escalation path — not a chat message, a durable record.
