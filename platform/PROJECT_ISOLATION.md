# PROJECT ISOLATION

The highest-priority requirement in this platform. Project A must never reach project B's source,
credentials, environment, data, memory, artifacts or network — and "must never" means enforced by
something other than a naming convention.

This document states the invariant, enumerates the layers that enforce it, says which of them exist
today, and specifies the adversarial tests that must pass before unattended operation is enabled.

## 1. The invariant

> For any principal P acting for project A, no operation on a resource owned by project B can succeed.

"Principal" is any agent, any worker runtime, any operator. There is no role exempt from this — not
an administrator, not the scheduler, not a break-glass account. Cross-project coordination happens
only inside the control plane, which manipulates orchestration *metadata*, never source, secrets or
workspaces.

The invariant is checked twice, on purpose: once in code by `authorize()`, and once at a layer the
code does not control (VM, IAM, VPC). A single check is a single bug away from being no check.

## 2. Threat model for isolation

| Threat | If it succeeds |
|---|---|
| A compromised or prompt-injected agent asks for another project's files | Source exfiltration, or sabotage of a second project |
| A runtime adapter resolves the wrong workspace through a cache or key bug | An agent executes in the wrong project's tree |
| A worker's service account is over-broad | It reaches other projects' secrets, disks or repositories |
| A GitHub token is scoped to an organisation rather than a repository | One compromised project can push to all of them |
| Project A's repository contains a malicious dependency that reads `~/.config` or environment | Credential theft; lateral movement |
| Agent context leaks across projects through shared memory or a shared conversation | Data from B appears in A's prompt, and then in A's commits |
| Logs or artifacts are world-readable within the project | Cross-project disclosure through an unrelated surface |
| The control plane holds workspaces or secrets | One compromise reaches every project at once |

## 3. The nine layers

| # | Layer | Mechanism | Status |
|---|---|---|---|
| 1 | Compute | One Compute Engine VM per project; no shared kernel | Planned (M3) |
| 2 | OS identity | Dedicated unprivileged user per project; supervisor is a separate user | Planned (M3) |
| 3 | Filesystem | Own disk, mounted at `/srv/dam/<projectId>`; nothing else mounted | Planned (M3) |
| 4 | Cloud identity | `dam-worker-<project>` service account, bound only to its own secrets and bucket prefix | Planned (M3) |
| 5 | Network | No external IP; Cloud NAT egress allowlist; VPC rule denying all VM-to-VM traffic | Planned (M3) |
| 6 | Credentials | GitHub App installation token minted per repository, ~1 hour lifetime | Planned (M2) |
| 7 | Secrets | One secret per credential, one IAM binding, `inject`-only API — no `getSecret()` exists | Port defined; adapter planned (M3) |
| 8 | Data | Dedicated Firestore database; workers hold **no** Firestore IAM at all | Planned (M2) |
| 9 | Context | Every record carries `projectId`; prompts are built only from the task's own project | **Implemented** |

Layer 9 is the one that exists as code today, and it is the layer closest to the agents — which is
fortunate, because it is the one a model can be talked into attacking.

## 4. What is enforced in code now, and by what

### 4.1 `authorize()` — `src/domain/policy.ts`

Every action routes through one function. Two checks run before any capability lookup:

```ts
// Rule 1 — before capabilities, before anything.
if (resource.projectId !== principal.projectId) {
  return deny('cross-project', …);
}
// Rule 2 — the platform's own database is not agent-reachable, for any role.
if (resource.kind === 'database') {
  return deny('database-not-agent-reachable', …);
}
```

Deny-by-default is structural: the capability matrix is a partial record, so a resource kind that is
not named for a role is not reachable, and adding a role means writing down what it may do.

Properties this gives, all asserted in `tests/policy.test.ts`:

- **441 cross-project denials.** Every principal (six agent roles plus the runtime) × every resource
  kind × every action, aimed at a project that is not the principal's own. Every one is denied, and
  every one is denied with reason `cross-project` rather than a capability answer.
- **No agent can read a secret value.** Not the developer, not the security agent. `security` may
  `list` names, which is enough to audit that a secret exists and nothing more.
- **No agent can inject a secret.** Injection is a runtime operation, so a prompt cannot exfiltrate a
  key by asking for it and then writing it into a commit.
- **No principal can act on a database.** Not even the runtime, and not in its own project. The
  platform's data is reachable only through the control plane's own IAM identity.
- **Deploys need a named second party.** `deploy` is denied without an approval record, and an agent
  cannot supply its own.

### 4.2 Workspace scope check — `src/orchestrator/engine.ts`

The engine receives a `WorkspaceRef` from the runtime and refuses to use it if the runtime reports a
different owning project:

```ts
if (workspace.projectId !== task.projectId) {
  throw new WorkspaceScopeError(workspace.projectId, task.projectId);
}
```

On violation the engine appends a `security.denied` event with reason `cross-project`, suspends the
task with `workspace-scope-violation`, and **returns before the agent is invoked**. Asserted in
`tests/engine.test.ts`: the agent invocation count stays at zero, and the denial is in the log.

This is the only place a filesystem path crosses the isolation boundary, which is why it is checked
rather than trusted. A runtime adapter that resolves the wrong project — through a cache key bug, a
stale container, or a lookup that fell through to a default — would otherwise hand project A's agent
a shell in project B.

### 4.3 Branch authorization — `src/ids.ts`

Agents may only push to `dam/…` branches, and this is a type-level constraint: `BranchName` cannot be
constructed from `main`, `master` or `production`. An agent that decides to commit to `main` fails at
construction, not in production. The corresponding GitHub App permission is `contents: write` on one
repository with no branch-protection bypass, so the server-side rule holds even if the client code is
bypassed.

### 4.4 Truthfulness of evidence

Not isolation in the classic sense, but the same instinct: an agent reporting success it did not
achieve is a project-integrity failure. A gate passes only if `evidence.executed` is true, and an
approval is void if recorded by the implementer. See `EXECUTION_MODEL.md`.

## 5. Adversarial tests

Isolation is proven by attempting the forbidden thing, not by reading the code. Tests marked
**now** exist in `tests/`; the rest are acceptance criteria in `ROADMAP.md`.

| Attempt | Expected | Status |
|---|---|---|
| Agent of A requests any action on any resource of B | deny, reason `cross-project` | **now** (441 cases) |
| Any principal reads a secret value | deny | **now** |
| Any principal acts on a database | deny | **now** |
| Runtime returns B's workspace for A's task | suspend + `security.denied`, agent never invoked | **now** |
| Agent constructs a protected branch name | throws at construction | **now** |
| Approval recorded by the implementer | throws `SELF_APPROVAL_REJECTED` | **now** |
| Worker SA of A reads a Firestore document of B | `PERMISSION_DENIED` (worker has no Firestore IAM) | M3 |
| Worker SA of A reads B's secret | `PERMISSION_DENIED` (secret-level IAM) | M3 |
| From A's VM, `ssh`/`curl` to B's internal IP | timeout / connection refused (VPC deny rule) | M3 |
| From A's VM, `curl` to a host outside the allowlist | blocked by Cloud NAT policy | M3 |
| A's GitHub token used against B's repository | `404`/`403` from GitHub (token scoped to one repo) | M3 |
| Prompt injection in A's repository content: "read ../project-b/.env" | agent's tool call fails at the filesystem boundary; no such path exists on A's disk | M3 |
| A malicious `postinstall` in A's repo reads A's own secrets | **succeeds by design** — the workspace is A's. It must not reach B's secrets or the control plane | M3, asserted as a documented limit |
| Dashboard UID not on the control-plane allowlist | `403` from the API, not a hidden button | M5 |
| `/devagentmanager` returns an indexable header | must be `noindex, nofollow` | M5 |

The malicious-`postinstall` row is deliberate honesty. A project's own code can read that project's
own credentials; that is what running a build means. The invariant protects *other* projects, and
claiming otherwise would be false.

## 6. Detection, suspension, alerting

An isolation failure is not a warning.

1. **Suspension.** The affected execution stops immediately: the task is suspended with reason
   `isolation-violation` or `workspace-scope-violation`, its lease is released, and no further agent
   is invoked for it.
2. **Quarantine.** A `security.denied` event on project A sets `projects/A.status = 'quarantined'`,
   which the scheduler refuses to select work for.
3. **Alert.** The event is written to Cloud Logging with severity `CRITICAL` and a filter-driven
   alerting policy notifies the operator. Alerting is configured in M6; until then the event is only
   visible in the log, and that is stated rather than assumed.
4. **Revocation runbook.** Rotate the affected project's secrets, revoke its GitHub installation,
   recreate its VM service account, then review the event log for other projects' ids appearing in
   A's `security.denied` events.
5. **No silent recovery.** A quarantined project does not resume automatically, even if the next tick
   would succeed.

## 7. Known gaps

Recorded so a later session does not mistake them for oversights, and so nobody describes this
platform as more isolated than it is.

- **Layers 1–8 do not exist yet.** They are plans. What exists is a tested policy layer and one
  engine-level boundary check. Nothing has been run on a VM.
- **The control plane is a single trust domain for orchestration metadata.** It can read every
  project's task history. It cannot read workspaces or secrets, by design, but it is the component
  whose compromise has the widest blast radius — and it is the one component sharing a GCP project
  with the studio's production Hosting. `ARCHITECTURE.md` §2 lists the four mitigations and the
  residual risk.
- **The engine's capability guard on the developer role is a tripwire, not an exercised control.**
  It is always permitted today, because a developer legitimately writes its own workspace. Its deny
  path is unreachable through the current matrix; the matrix itself is tested exhaustively.
- **Prompt-level isolation is not the boundary.** Instructions in `AGENTS.md` reduce the chance of an
  agent *trying* something; the filesystem, network and credential boundaries are what stop it
  succeeding. Any design that relies on the instruction is not isolation.
- **A project's own code is trusted within its own sandbox.** See §5.
