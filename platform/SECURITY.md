# SECURITY

Threat model, trust boundaries, credential handling, and the honest list of what is not protected.
Read alongside `PROJECT_ISOLATION.md`, which covers the cross-project case in depth.

## 1. Trust boundaries

| Boundary | Inside | Outside |
|---|---|---|
| Operator ↔ dashboard | Firebase Auth session | Everything else |
| Dashboard ↔ control plane | Cloud Run, private, ID token required | The public internet |
| Control plane ↔ workers | Signed worker token **plus** an operator binding naming one application | Everything else |
| Application ↔ application | Nothing | See `PROJECT_ISOLATION.md` |
| Worker ↔ internet | Cloud NAT allowlist | Everything not on the list |
| Project ↔ project | Nothing | See `PROJECT_ISOLATION.md` |
| Agent ↔ platform | An unprivileged process in one sandbox, as a distinct uid from the supervisor | The scheduler, secrets, other projects, the metadata server |

**Topology is decided.** One managed application owns exactly one Firebase/Google Cloud project, and
DEV AGENT MANAGER has its own, separate from the studio's. The platform does not create projects: the
operator provisions and authorizes each one, and no `resourcemanager.projectCreator` or
organization-administration permission exists anywhere in this repository. The studio's
`creativoatwork-54e65` — Hosting, `/admindash`, production IAM — is out of scope and unmodified.

The registry enforces the one-to-one rule today; the IAM independence of the projects themselves is
M3 and is not claimed.

The critical asymmetry: **the agent is inside the sandbox and is treated as hostile.** An agent is a
language model driven by content from a repository that may itself be compromised. It is not a trusted
component that occasionally misbehaves; it is an untrusted component that usually behaves well.

## 2. Threat model

| # | Threat | Consequence | Control |
|---|---|---|---|
| T1 | Prompt injection in repository content or a dependency's README | Agent commits malicious code, or tries to read credentials | Capability matrix; no secret-read API; secret scanning before push; review gate |
| T2 | Compromised agent escalates to another project | Cross-project breach | VM per project, no cross-VM network, per-project SAs, `authorize()` matrix |
| T3 | Malicious dependency `postinstall` executes in the sandbox | It can read that project's own injected credentials | Accepted: a build runs the project's code. Confined to one project and one credential set. |
| T4 | Agent commits a secret | Credential in git history | Secrets never in the workspace in plaintext; injection at process level; pre-push scan; the `security` gate; GitHub push protection |
| T5 | Stolen GitHub token | Push to a repository the platform manages | GitHub App installation tokens: ~1 hour, one repository, `contents: write` only |
| T6 | Dashboard account compromised | Full platform control | Firebase Auth + server-side UID allowlist, distinct from `/admindash`'s; `noindex`; CSP; production actions need a second approval |
| T7 | Control-plane credentials stolen | Read all orchestration metadata | No Hosting authority, no project secrets, dedicated Firestore database; blast radius is metadata |
| T8 | Malicious or misconfigured runtime adapter hands over the wrong workspace | Agent executes in another project | `WorkspaceScopeError` — engine refuses before invoking the agent |
| T9 | A model provider retains or misuses code sent to it | Source disclosure to a vendor | Accepted by using hosted models; per-project opt-out of provider retention where available; recorded per project |
| T10 | Runaway model spend | Bill | `maxAttempts`; per-project daily token budget (M6) before unattended operation |
| T11 | The platform is used to attack a third party through a managed project's credentials | Third-party harm | Deploys need approval; no production write capability by default; security gate |
| T12 | An operator mistake deploys a broken dashboard over the studio site | Site outage | Dashboard is a separate Vite entry and a separate Hosting release; rollback is one release |

## 3. Secrets

**Rules, in descending order of how often they are broken in practice:**

1. A secret exists in exactly two places: Secret Manager, and the process environment of the worker
   that needs it. Never in git, never in the repository, never in a prompt, never in an event, never
   in an artifact.
2. **No API returns a secret value.** `SecretBroker` has `inject()` and `listNames()`. There is no
   `getSecret()`, so no code path can print one, log one, or put one in a model's context.
3. One secret, one IAM binding, one service account. No shared "platform secrets" secret, because a
   shared secret is a shared blast radius.
4. Environment variables are preferred over files. A file survives in a snapshot or a backup; an
   environment variable dies with the process.
5. Rotation is a recorded procedure, not a good intention: rotate in Secret Manager, restart the
   worker, verify with the project's own gates, record it. The platform never rotates silently.

| Secret | Readable by | Notes |
|---|---|---|
| GitHub App private key | Control plane SA | Mints per-repository installation tokens; never leaves the control plane |
| Model provider keys | Worker SAs | Shared across projects; compromise costs money, not data |
| Per-project credentials (DB, APIs, deploy tokens) | That project's worker SA only | Named `dam/project/<projectId>/<name>` |
| Firebase web config | Public | An identifier, not a secret — the same reasoning as `src/admin/config.ts` |
| Firestore access | Control plane SA only | Workers hold no Firestore IAM |

**What never enters this repository:** service-account JSON keys, App private keys, `.env` files
containing real values, and any file matching the root `.gitignore`'s secret patterns. A service
account key file is a long-lived credential that bypasses every rule in this document, which is why
the platform uses attached service accounts on Cloud Run and GCE rather than key files.

## 4. Authorization

Five independent checks, and a request must pass all five:

1. **Authentication** — Firebase ID token verified server-side against Google's keys, or an OIDC
   token from the scheduler, or a service-account token from a worker.
2. **Identity allowlist** — an operator UID list held in the control plane's environment. Not in the
   client, and not the same array as `/admindash`'s, so revoking one does not silently revoke both.
3. **Capability** — `authorize()` in `src/domain/policy.ts`, deny-by-default, project-scoped.
4. **Sandbox** — `checkSandbox()` in `src/orchestrator/workspace-guard.ts`, run before any agent is
   invoked. It compares the runtime's claim against configuration the runtime does not control: the
   project's root, whether the workspace is writable, and the egress allowlist. A violation suspends
   the task and records `security.denied`; the agent never runs.
5. **Worker identity** — a signed token reconciled with an operator binding. The project a worker
   acts for is derived from that pair, never from a request body, and the dispatch surface has no
   parameter in which to name another application. Two authenticators implement it: HMAC for local
   operation, and Google-signed identity tokens for the cloud, where the `sub` must match a binding
   and the audience must be this control plane. See `docs/worker-identity-m3.md`.

Which of these is strongest depends on which one is hardest to lie to. The first three take values
from the caller; the fourth compares the caller's claim against the operator's configuration; the
fifth takes nothing from the caller at all.

Client-side checks are convenience only. The dashboard's email gate hides a button; the server refuses
the request. This mirrors the repository's existing stance that client-side authorization is not
authorization.

## 5. Data classification

| Data | Class | Where | Notes |
|---|---|---|---|
| Repository source | Confidential (customer's) | Worker disk, model provider during a run | Never copied into Firestore |
| Task titles, acceptance criteria, gate evidence | Internal | Firestore `dam` | Contains no source, by design |
| Event log | Internal | Firestore `dam` | No secrets, no file contents |
| Project credentials | Secret | Secret Manager | Never logged |
| Agent prompts and outputs | Internal | Artifacts | Treated as source-adjacent; same bucket rules |
| Model API keys | Secret | Secret Manager | — |

Nothing above is stored in the site's `(default)` Firestore database, and nothing is stored in the
repository. Event documents carry identifiers, verdicts and exit codes — never source, never file
contents, never a secret.

**Event log integrity is a security property, not a convenience.** An event append carries an
idempotency key chosen once per logical write and reused across retries, so an ambiguous write cannot
become two events. A key reused for a *different* event is rejected (`IDEMPOTENCY_KEY_REUSED`) rather
than silently resolved to the wrong one — the failure mode that corrupted a projection in the test
double during M1 and would have been invisible in production.

## 6. Logging

Logged: task id, project id, phase, gate kind, status, exit code, command name, actor id, denial
reason, duration.
Not logged: secret values, environment contents, full file contents, prompt bodies in production
verbosity, model API keys, tokens.

Gate evidence records a command *name* and an exit code. Captured stdout is written to an artifact,
not to the log, because a test failure can print anything — including whatever a `postinstall` script
decided to print.

## 7. Supply chain

- The platform pins its dependencies and commits `package-lock.json`.
- CI runs a dependency audit (high and above for runtime dependencies, critical for development
  dependencies) and a secret scan over every tracked file under `platform/`. The secret scan is
  self-tested: a planted AWS key makes it fail, which is how it is known not to be a no-op.
- Managed projects install their own dependencies inside their own sandbox. That is the threat in T3,
  and it is confined rather than prevented.
- The platform's own runtime images are built from a pinned base, rebuilt on a schedule, and scanned
  before deploy (M6).
- No agent may add a production dependency to *this* platform. Its own changes come from a human with
  a review gate.

## 8. Incident response

1. **Contain.** Quarantine the application. This is implemented: a cross-application job quarantines
   the offending application and emits an alert, and a quarantined application receives no further
   work. A manual quarantine is the same transition.
2. **Stop the worker.** Stop the VM; do not merely kill the agent process.
3. **Rotate.** This project's secrets, its GitHub installation, its worker service account.
4. **Collect.** Export the project's event log. `security.denied` events name the principal, the
   resource and the reason.
5. **Assess scope.** Search the log for other projects' identifiers appearing in this project's events.
   If any appear, treat them as breached and repeat for each.
6. **Report.** If customer data was involved, the operator decides on notification; the platform
   cannot make that call.
7. **Record.** Write the incident into `.ai/decisions.md` if it changes a design, and into the project's
   backlog if it changes a procedure.

## 9. What is not protected, stated plainly

- **Nothing is deployed.** There is no running system to attack today. What exists is a local
  adapter suite: real processes, real git, real files, and the Firestore emulator. `ROADMAP.md`
  records which controls exist and `PROJECT_ISOLATION.md` §5 gives each one a status.
- **A project's own code is trusted inside its own sandbox.** Its `postinstall` can read that
  project's injected credentials. The invariant protects other projects.
- **Hosted model providers see the code they are asked to work on.** That is a disclosure to a vendor,
  mitigated by provider selection and retention settings, not eliminated.
- **The control plane shares a GCP project with production Hosting.** Four mitigations and one residual
  risk are documented in `ARCHITECTURE.md` §2. A second GCP project is the clean fix and is a revisit
  trigger in `ROADMAP.md`.
- **Model output is not trustworthy.** Every decision the platform makes is from a gate result, not
  from prose. A model cannot mark work complete by asserting it.
- **This platform has not been penetration-tested.** It has 723 local tests plus 12 emulator tests,
  including a 441-case isolation matrix and a set of identity and dispatch negatives, and zero hours
  of adversarial testing against a running system. A test that the dispatcher refuses a foreign task
  is not the same as a firewall that drops a packet, and the documents distinguish the two.
- **The HMAC worker token is still the default in code.** Google identity token verification is
  implemented and tested (17 tests, a real RSA key pair, `alg: none` and HS256 confusion refused), but
  nothing is wired to it because no GCE worker exists. Until M3-B, a leaked signing key mints tokens
  for any worker; the operator binding still refuses the ones naming another application.
- **Budgets cannot bound a provider that reports no usage.** A cost ceiling over unreported usage is
  refused rather than silently unenforced, which means the practical control for CLI agents is the
  duration ceiling, not the cost ceiling.

## 10. Disclosure

This is a private platform for one operator. Security reports go to the operator directly; there is no
bug bounty and no public disclosure process, because there is no public surface beyond the gated
dashboard.

## 11. The supervisor / agent boundary (ADR-001)

The trusted/untrusted split is explicit and enforced per process:

| Asset | Supervisor (trusted) | Agent (untrusted) |
|---|---|---|
| Identity token | Fetched once at boot, held in memory | **Blocked from the metadata server** by `iptables -m owner --uid-owner dam-agent -d 169.254.169.254 -j REJECT` |
| Model keys | Injected per invocation into the child's environment | Sees only the invocation it was given |
| GitHub token | Minted by the control plane, injected via a temporary credential helper | Cannot read the helper file of another run |
| Host filesystem | Root-owned configuration outside the workspace | Workspace only; `HOME` is the workspace |
| Other processes | Owns them | Restricted by `systemd-run` unit: `MemoryMax`, `CPUQuota`, `TasksMax`, `RuntimeMax` |
| Container runtime | Not used | **No Docker socket is mounted.** No host daemon access. |

**Why the metadata block matters.** Without it, an agent that can make an HTTP request can fetch its own
worker's identity token and use it against the control plane. The token is scoped to one application by
the operator binding, so the blast radius is one application — but a token an agent can hold is a token
an agent can leak into a commit, and blocking it removes a whole class of incident.

**The block is a single firewall rule, and that is a risk.** If it fails to apply, the guarantee is
absent. The supervisor must verify it at boot and refuse to start work when it is missing; that check is
part of M3-B2's acceptance criteria, not an assumption.

**Not claimed:** none of the rows above is verified against a real VM yet. They are the design, and
`PROJECT_ISOLATION.md` §5 keeps the cloud-required checks marked as such.
