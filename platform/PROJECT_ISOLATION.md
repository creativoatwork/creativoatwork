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

## 3. The layers, and which of them exist

Two are now the load-bearing pair: **identity** decides what a worker may touch, and **compute**
decides whether the operating system agrees.

"Local proof" means a real adapter or registry refuses the attempt and a test would fail if it
stopped refusing. It does not mean a kernel, firewall or cloud IAM is enforcing anything.

| Layer | Mechanism | Status |
|---|---|---|
| Project | One application, one Firebase/Google Cloud project; DAM has its own | Registry enforces uniqueness — **local proof**. IAM independence is **cloud-required (M3)** |
| Compute | One Compute Engine VM per application; no shared kernel, stopped by default | Design + local lifecycle proof (`worker/lifecycle.ts`); VM is **M3-B** |
| OS identity | Dedicated unprivileged user per application, plus a **separate uid for agents** and `systemd-run` limits | Design (**M3-B**); process-group termination is proven locally |
| Filesystem | Own disk mounted at `/srv/dam/<applicationId>` | Local proof: `LocalRuntime` refuses an unregistered application and a repository outside the sandbox |
| Cloud identity | `dam-worker-<application>` service account bound only to its own secrets and bucket | Planned (M3) |
| Network | No external IP; NAT egress allowlist; VPC rule denying VM-to-VM traffic; **metadata server blocked for the agent uid** | Design (**M3-B**). The allowlist *decision* is checked locally; there is no firewall. |
| Credentials | GitHub App installation token per repository, ~1 hour lifetime | Local proof of the checks; the App is M3 |
| Secrets | One secret per credential; `inject`-only API with no way to read a value | Local proof: `FileSecretBroker` |
| Data | One database, one principal; every client read and write denied | Rules emulator-verified; worker IAM is M3 |
| **Identity** | Signed worker token + operator binding, checked before dispatch | **Local proof: `worker/identity.ts`, `dispatch/dispatcher.ts`** |
| Context | Every record carries the application id; prompts and jobs built from one application only | Implemented: `eventsForProject`, `replayProject`, `tasksFor`, job allowlist test |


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

### 4.2 Worker identity and dispatch scoping — `src/worker/identity.ts`, `src/dispatch/dispatcher.ts`

This is the enforcement the brief asks for by name: *do not trust an agent-reported project
identifier as proof of identity.*

A worker's application is derived from two things it cannot forge together:

1. **A token the platform verifies.** Locally, HMAC-SHA256 over a payload that names the worker.
   In the cloud, a Google-signed identity token whose `sub` is the service account's unique id, whose
   `aud` is this control plane, and whose signature is checked against Google's JWKS. `alg: none` and
   HS256 are refused by name, because those are the two ways this check is bypassed.
2. **An operator binding** — external identity → `applicationId`, recorded at provisioning time. A
   *correctly signed* token for a workload nobody authorized is refused (`WORKER_NOT_BOUND`).

The second check is the one that survives a leaked signing key, because the binding is data an agent
never touches. With Google-issued tokens there is nothing to leak.

**The token never names the application.** The HMAC token does and is cross-checked; the Google token
does not, and a test proves that an `applicationId` claim inside one is ignored rather than trusted.

The dispatch surface then takes no application id at all. Its methods accept an
`AuthenticatedWorker`, filter the projection by the project that identity carries, and prove ownership
before mutating anything:

| Attempt | Result |
|---|---|
| Claim work for another application | that application's tasks are not in the filtered projection → `no-work` |
| Run a job minted for another application | `isolation-violation`, offending application quarantined, alert emitted |
| Heartbeat / report a gate for / release a foreign task | `DispatchError`, nothing mutated |
| Claim for a quarantined application | `application-not-dispatchable` |

**Containment is targeted, not reflexive.** The *offending* application is quarantined, which stops
every execution it had in flight. The target is untouched: suspending the target would let any worker
deny service to any task, which is a worse failure than the one being contained.

### 4.3 The sandbox guard — `src/orchestrator/workspace-guard.ts`

`WorkspaceRef` is a self-report from the runtime. An adapter that resolves the wrong project —
through a cache key bug, a stale container, or a lookup that fell through to a default — would hand
an agent a shell in another application's tree, and the type system does not prevent a lie.

So the engine checks the claim against values the runtime does not control:

| Check | Deny reason | Test |
|---|---|---|
| The workspace reports the same application | `cross-project` | `tests/engine.test.ts` |
| The path is inside the operator's root for that application | `workspace-outside-root` | `tests/engine.test.ts` |
| A write-capable role was not handed a read-only workspace | `workspace-not-writable` | `tests/engine.test.ts` |
| Declared egress is inside the platform allowlist | `egress-host-not-allowlisted` | `tests/engine.test.ts` |

Path containment uses `path.relative`, not a string prefix, because `/srv/dam/alpha-evil` starts with
`/srv/dam/alpha`. There is a test for exactly that.

On a violation the engine appends `security.denied`, suspends the task with `isolation-violation`, and
returns before an agent is invoked. A violation while opening the *reviewer's* read-only sandbox
suspends the task too, rather than retrying the same broken claim.

This replaced a check that could never fire: the earlier guard asked the policy matrix whether a
developer may write its own workspace, which is always true. It is deleted, not kept as decoration.


### 4.4 Branch authorization — `src/ids.ts`

### 4.5 Truthfulness of evidence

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
| Register a second application on an existing Firebase project | `duplicate-cloud-project` | **local** |
| Register an application on the platform’s own project | `reserved-cloud-project` | **local** |
| Hand-edit the registry to duplicate a project | registry refuses to load | **local** |
| Present a tampered or foreign-signed worker token | `WORKER_TOKEN_INVALID` | **local** |
| Present a valid token naming an unbound application | `WORKER_APPLICATION_MISMATCH` | **local** |
| Run a job minted for another application | `isolation-violation` + quarantine + alert | **local** |
| Heartbeat or report a gate on a foreign task | `DispatchError` | **local** |
| Retrieve another application’s tasks | projection is filtered by identity | **local** |
| Read a dispatched job for foreign identifiers or credentials | field allowlist test | **local** |
| Keep invoking an agent after the task budget is spent | pre-call refusal, no further spend | **local** |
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

An isolation failure is not a warning. What is implemented and what is not:

| Step | Mechanism | Status |
|---|---|---|
| Suspend the execution | task suspended with `isolation-violation`; no further agent invoked | **implemented** |
| Quarantine the offending application | `applications.transition(id, 'quarantine')`; dispatch refuses it afterwards | **implemented** for cross-application jobs |
| Raise an alert | `onSecurityAlert` callback in the dispatcher | **implemented as a callback**; the production sink and Cloud Monitoring policy are M6 |
| Revoke credentials | rotate secrets, revoke the GitHub installation, recreate the worker SA | runbook only |
| No silent recovery | a quarantined application never resumes autonomously; activation is an operator transition | **implemented** |

Two deliberate choices:

- **The offending application is quarantined, not the target.** The target was not affected, and
  letting any worker suspend any task would make every task a denial-of-service target.
- **The alert is a callback, not a claim of paging.** Until M6 wires it to Cloud Monitoring, an alert
  is a function call an operator's composition root receives. It is not a page, and this document does
  not say it is.

## 7. Known gaps

Recorded so a later session does not mistake them for oversights, and so nobody describes this
platform as more isolated than it is.

- **Compute, OS identity, cloud identity, network and worker IAM do not exist.** They are plans.
  Nothing has run on a VM, and no cloud resource has been created. Today's identity layer decides
  what the platform hands out; it does not constrain what the operating system would allow.
- **The local evidence is adapter-level.** `LocalRuntime` runs as the operator's user and there is no
  kernel boundary. What it proves is that the platform refuses to *hand* an agent the wrong thing —
  the decision the VM will enforce, tested before the VM exists.
- **The Firestore rules are emulator-verified, not deployed.** `firestore.rules` denies every client
  read and write and `tests/integration/emulator/firestore-rules.test.ts` proves it against the
  emulator with data present. No rule set has been deployed anywhere.
- **The project boundary is decided but not yet real.** One application, one Firebase project is
  enforced in the registry and tested. Whether two provisioned projects are actually IAM-independent
  has not been tested, because neither project exists.
- **The worker token is a shared-secret HMAC.** A leaked signing key lets an attacker mint tokens;
  the operator binding blocks the ones that name another application, and M3 replaces the token with
  GCE instance identity.
- **Budgets cannot bound a provider that reports no usage**, so the effective control for CLI agents
  is the duration ceiling. A configured cost ceiling over unreported usage is refused rather than
  silently unenforced.
- **The control plane is a single trust domain for orchestration metadata.** It can read every
  project's task history. It cannot read workspaces or secrets, by design.
- **Prompt-level isolation is not the boundary.** Instructions in `AGENTS.md` reduce the chance an
  agent *tries* something; the filesystem, network and credential boundaries are what stop it
  succeeding.
- **Nothing runs in CI.** The isolation suite is a command an operator runs, not a gate that blocks a
  merge.
