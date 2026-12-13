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

"Local proof" means a real adapter in this repository refuses the attempt and a test would fail if it
stopped refusing. It does **not** mean a kernel, firewall or cloud IAM is enforcing anything.

| # | Layer | Mechanism | Status |
|---|---|---|---|
| 1 | Compute | One Compute Engine VM per project; no shared kernel | Planned (M3) |
| 2 | OS identity | Dedicated unprivileged user per project | Planned (M3) |
| 3 | Filesystem | Own disk mounted at `/srv/dam/<projectId>`, nothing else | Local proof: `LocalRuntime` refuses an unregistered project and a repository outside the sandbox |
| 4 | Cloud identity | `dam-worker-<project>` service account, bound only to its own secrets and bucket | Planned (M3) |
| 5 | Network | No external IP; NAT egress allowlist; VPC rule denying all VM-to-VM traffic | Planned (M3). The allowlist *decision* is checked locally; there is no firewall. |
| 6 | Credentials | GitHub App installation token per repository, ~1 hour lifetime | Local proof of the checks (credential scope, branch refusal); the App itself is M2 |
| 7 | Secrets | One secret per credential; `inject`-only API with no way to read a value | Local proof: `FileSecretBroker` |
| 8 | Data | One database, one principal; every client read and write denied | Rules emulator-verified; worker IAM is M3; the **project boundary is under review** (see `docs/security-architecture-review-2026-12-13.md`) |
| 9 | Context | Every record carries `projectId`; prompts built from one project only | Implemented: `eventsForProject`, `replayProject` |

Layer 9 is the one closest to the agents, and therefore the one a model can be talked into attacking.
It is also the only layer implemented entirely in the domain rather than in an adapter.

## 4. What is enforced in code now, and by what

Four enforcement points, each with a deny path that a test exercises.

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

### 4.2 The sandbox guard — `src/orchestrator/workspace-guard.ts`

`WorkspaceRef` is a self-report from the runtime. A runtime adapter that resolves the wrong project —
through a cache key bug, a stale container, or a lookup that fell through to a default — would hand an
agent a shell in another project's tree, and the type system does not prevent a lie.

So the engine checks the claim against values the runtime does not control. Four checks, in order:

| Check | Deny reason | Test |
|---|---|---|
| The workspace reports the same project | `cross-project` | `tests/engine.test.ts` |
| The workspace path is inside the operator's root for that project | `workspace-outside-root` | `tests/engine.test.ts` |
| A write-capable role was not handed a read-only workspace | `workspace-not-writable` | `tests/engine.test.ts` |
| Declared egress is inside the platform allowlist | `egress-host-not-allowlisted` | `tests/engine.test.ts` |

Path containment uses `path.relative`, not a string prefix, because `/srv/dam/proj-alpha-evil` starts
with `/srv/dam/proj-alpha`. There is a test for exactly that.

On a violation the engine appends `security.denied`, suspends the task with `isolation-violation`, and
**returns before an agent is invoked**. A violation while opening the *reviewer's* read-only sandbox
suspends the task too, rather than retrying the same broken claim.

**This replaced a check that could never fire.** The earlier guard asked the policy matrix whether the
developer role may write a workspace, which is always true, and therefore denied nothing. It is
deleted, not kept as decoration. `.ai/backlog.md` recorded it as an open defect; this is the fix.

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

Isolation is proven by attempting the forbidden thing, not by reading the code. The machine-readable
form of this table is `tests/isolation/manifest.ts`: every check has a status, and a test in
`tests/isolation/isolation.test.ts` fails if a `cloud-required` check is ever described as enforced or
if an exercised check points at a file that does not exist.

Status legend: **local** = a real adapter refuses it and a test proves it. **emulator** = verified
against the Firestore emulator. **cloud** = cannot be exercised here and is not claimed.

| Attempt | Expected | Status |
|---|---|---|
| Agent of A requests any action on any resource of B | deny, reason `cross-project` | **local** (441 cases) |
| Any principal reads a secret value | no such API exists | **local** |
| Project A asks for a secret in B's namespace | refusal | **local** |
| Secret name contains `../` | refusal before any path is built | **local** |
| A gate process reads a variable from the worker's own environment | absent | **local** |
| Project B's process finds a secret injected for A | absent | **local** |
| Runtime returns B's workspace for A's task | suspend + `security.denied`, agent never invoked | **local** |
| Workspace path outside the project root, or a prefix sibling | refusal | **local** |
| Write-capable role handed a read-only workspace | refusal | **local** |
| Sandbox declares egress to a non-allowlisted host | refusal, `egress-host-not-allowlisted` | **local** (policy only; no firewall) |
| Runtime asked for a project it does not own | `UNKNOWN_PROJECT`, no process starts | **local** |
| Repository path configured outside the sandbox | refusal | **local** |
| Credential for A used against B's repository | `CredentialScopeError` | **local** |
| Credential expired | refusal | **local** |
| Push to `main` / `master` / `production` / non-`dam/` | `BranchAuthorizationError` | **local** |
| Artifact reference minted for A resolved as B | `ArtifactScopeError` | **local** |
| Artifact name with path traversal | refusal | **local** |
| One project's events replayed as another's | filter excludes them | **local** |
| Client reads or writes the platform database | `403` | **emulator** |
| Worker SA reads any Firestore document | `PERMISSION_DENIED` | **cloud** (M3) |
| Worker SA reads another project's secret | `PERMISSION_DENIED` | **cloud** (M3) |
| From A's VM, connect to B's internal address | refused | **cloud** (M3) |
| From A's VM, connect to a non-allowlisted host | blocked | **cloud** (M3) |
| A's installation token used against B's repository at GitHub | refused by GitHub | **cloud** (M3) |
| A process in A's sandbox signals or inspects B's processes | impossible | **cloud** (M3) |
| A malicious `postinstall` in A's repo reads A's own secrets | **succeeds by design** — it is A's sandbox; it must not reach B's or the control plane | **cloud**, documented limit |

That last row is deliberate honesty. A project's own code can read that project's own credentials;
that is what running a build means. The invariant protects *other* projects, and claiming otherwise
would be false.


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

- **Layers 1, 2, 4, 5, 6 and the worker half of 8 do not exist.** They are plans. Nothing has run on
  a VM, and no cloud resource has been created.
- **The local evidence is adapter-level.** `LocalRuntime` runs as the operator's user and there is no
  kernel boundary. What it proves is that the platform refuses to *hand* an agent the wrong thing —
  the decision the VM will enforce, tested before the VM exists.
- **The Firestore rules are emulator-verified, not deployed.** `firestore.rules` denies every client
  read and write and `tests/integration/emulator/firestore-rules.test.ts` proves it against the
  emulator with data present. No rule set has been deployed anywhere.
- **The project boundary is under review.** A separate Firestore database is not an IAM boundary; see
  `docs/security-architecture-review-2026-12-13.md`. Until that decision is made, any claim about
  project-level isolation in the cloud is unsupported.
- **The control plane is a single trust domain for orchestration metadata.** It can read every
  project's task history. It cannot read workspaces or secrets, by design.
- **Prompt-level isolation is not the boundary.** Instructions in `AGENTS.md` reduce the chance an
  agent *tries* something; the filesystem, network and credential boundaries are what stop it
  succeeding.
- **Nothing runs in CI.** The isolation suite is a command an operator runs, not a gate that blocks a
  merge.
