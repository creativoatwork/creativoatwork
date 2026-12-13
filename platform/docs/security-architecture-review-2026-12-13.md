# Security architecture review — GCP project topology

**Date:** 2026-12-13
**Status:** recommendation, awaiting operator decision. Nothing has been provisioned.
**Supersedes:** the assumption in `ARCHITECTURE.md` §2 that one GCP project with a separate
Firestore database is an acceptable boundary.

## 1. The finding

A separate Firestore database is **not** an IAM security boundary. The 2026-12-13 decision recorded
it as one of four mitigations; on review that mitigation does not hold, and the other three do not
compensate for it.

Why it fails, concretely:

1. **Firestore IAM is project-scoped.** There is no per-database IAM resource. `roles/datastore.user`,
   `roles/datastore.owner` and `roles/datastore.viewer` apply to every database in the project. Granting
   the control plane access to `dam` grants it `(default)` as well.
2. **The Admin SDK bypasses Security Rules entirely.** Rules govern client SDK and REST access. They
   are irrelevant to any principal holding a project-level datastore role. The `dam` database's rules
   could be perfect and still not constrain the control plane.
3. **Project-level roles reach further than Firestore.** In one project, a single over-broad binding
   is a path to the site itself. The dangerous ones are not exotic:

   | Role | Consequence if held by a platform identity in the site's project |
   |---|---|
   | `roles/iam.serviceAccountUser` | Impersonate any service account in the project, including one that can deploy Hosting — the escalation that makes every other control irrelevant |
   | `roles/storage.admin` | Delete or replace the Hosting site's stored content |
   | `roles/firebaserules.admin` | Rewrite `firestore.rules`, opening `/admindash`'s data |
   | `roles/firebasehosting.admin` | Publish over the live studio site |
   | `roles/owner` / `roles/editor` | All of the above |

   The current design forbids these bindings, and that prohibition is only a policy document. In a
   shared project, nothing technical prevents a future `gcloud` command from granting one, and no test
   detects it.
4. **Service accounts are project resources.** A worker VM in the site's project can be given any
   service account in that project, subject only to `iam.serviceAccountUser`. That is one binding away
   from the Hosting deployer.

The consequence is blunt: under the current design, a compromised platform component is one IAM
mistake away from the live website, and "we would not make that mistake" is a personnel control, not a
security control. The brief is explicit that naming and folders are not boundaries; proximity in an IAM
universe is the same category of argument.

## 2. Options

Three topologies, compared on security, operational complexity and cost.

### Option A — one project, separate Firestore database (current)

| Dimension | Assessment |
|---|---|
| Security | **Fails the requirement.** Project-level IAM is shared; Admin SDK bypasses rules; existing SAs are impersonable; the Hosting surface is reachable by any sufficiently broad binding. Compensating controls are all policy, not mechanism. |
| Operational complexity | Lowest: one project, one billing relationship, one Auth tenant, one `firebase deploy`, no cross-origin auth problem, and a Hosting rewrite could later reach Cloud Run directly. |
| Cost | Baseline. One project, one free tier. |
| Verdict | Rejected. It cannot be made to meet the isolation requirement by adding rules or by discipline. |

### Option B — dedicated GCP project for DEV AGENT MANAGER (recommended)

`dam-prod` (or similar), with `creativoatwork-54e65` remaining the studio's project.

| Dimension | Assessment |
|---|---|
| Security | **Independent IAM.** No principal in `dam-prod` has any role in `creativoatwork-54e65`, so the escalation routes in §1.3 do not exist rather than being prohibited. Own service accounts: a worker SA cannot be impersonated from, or impersonate into, the site project. Own `(default)` Firestore database: no ambiguity about which database a datastore role covers. Own Secret Manager: a secret cannot be bound to a principal from another project without an explicit cross-project grant, which is never made. Own Cloud Storage, own VPC, own quota. A compromise is contained to the platform's own data and its managed projects. |
| Operational complexity | **Moderate.** Second project; API enablement; its own service accounts, secrets, VPC, IAM; billing linked to the same account (no new financial relationship, just a new cost centre). One real design question, §3. |
| Cost | **Near zero incremental.** A project itself is free; usage bills identically. Two projects can mean *more* free tier (Firestore reads/writes, Cloud Run monthly allowance, Cloud Scheduler's three free jobs) rather than less. The only added cost is the operator's time: roughly an hour of one-time setup. |
| Verdict | Recommended. |

### Option C — a GCP project per managed application

| Dimension | Assessment |
|---|---|
| Security | Strongest blast-radius separation between managed apps *and* from the platform — but only if the platform does not create the projects. If it does, it must hold `resourcemanager.projectCreator`, `billing.resourceAssociations.create`, and enough IAM in each new project to bootstrap it, which means the platform holds the authority to create and then own every boundary. That is a worse position than Option B: the boundary is real but the keys to all of them sit in one compromised-capable identity. |
| Operational complexity | **High.** Per app: project, billing link, API enablement, service accounts, secrets, VPC or firewall, quota, deletion policy, and a cost-allocation story. Also every managed app needs its own log sink, its own budget alert, and an owner when the operator is unavailable. Projects-per-billing-account limits enter the picture at a few dozen apps. |
| Cost | Fixed cost ~$0, but management overhead scales linearly and the free-tier duplication is a rounding error against the operator time. Review, deletion and orphaned-resource risk are real: beta projects with billing never enabled are deleted after 30 days, which is a data-loss mode that does not exist in Option B. |
| Verdict | **Not now.** The requirement is isolation *between managed projects*, and Option B achieves it with per-project VMs, per-project service accounts, per-project secrets and no intra-project networking. Option C adds protection against one specific scenario — platform fully compromised — and that scenario is better handled by the operator creating projects out of band, if a client ever contracts for it. Recorded as a revisit trigger. |

## 3. The one design question Option B introduces

Firebase Auth is per project. The dashboard at `creativoatwork.com/devagentmanager` is served from the
site's Hosting project, but its API would live in `dam-prod`.

Two ways to cross that line:

| Approach | Mechanism | Trade |
|---|---|---|
| **B1 — second Firebase Auth in `dam-prod`** (simplest, recommended) | Enable Firebase in `dam-prod`, same Google sign-in, separate UID allowlist in the control plane | One more project to configure; the operator signs in separately for the dashboard. No cross-project trust at all. |
| **B2 — verify the site project's tokens** | Control plane verifies ID tokens whose audience is `creativoatwork-54e65`, against Google's public signing keys | Fewer moving parts for the operator, but creates a deliberate trust link: a compromise of the site's Firebase project could mint tokens the platform accepts. Also requires a cross-project credential to read Auth configuration. |

B1 is recommended for the same reason Option B is: the boundary should be an absence of configuration,
not a correctly configured exception.

The dashboard's access control is unaffected either way: the control plane verifies the token
server-side and checks a UID allowlist it owns, and the client-side check remains a convenience.

## 4. Recommendation

1. **Move DEV AGENT MANAGER to its own GCP project** before M3 (the first milestone that provisions
   anything). M1 and M2 are unaffected: they use the Firestore emulator and a local git repository,
   and the adapter is written against a database handle, not a project.
2. **Do not give a managed app its own GCP project** in this phase. Revisit if a client requires a
   contractual blast-radius boundary, in which case the operator creates the project out of band and
   the platform receives scoped access — never project-creation authority.
3. **Record the shared-project design as superseded**, not as a fallback. If it is ever revisited, the
   IAM bindings listed in §1.3 must be treated as forbidden in code, not only in prose — and there is
   currently no mechanism that could enforce that.

Until the decision is made, no platform component acquires any project-scoped credential, and the
architecture documents describe the topology as pending rather than settled.

## 5. What would change in the repository

Nothing in `platform/src/` — the code is topology-neutral by construction. The changes are
documentation and, later, infrastructure:

| File | Change on approval |
|---|---|
| `ARCHITECTURE.md` §2 | Replace the four mitigations with "independent project"; delete the residual-risk paragraph |
| `SECURITY.md` §1, §3 | Trust boundaries and secret table reference `dam-prod` |
| `PROJECT_ISOLATION.md` §3, §7 | Layers 4, 7, 8 become "own project" rather than "own database in a shared project" |
| `ROADMAP.md` | M3 gains a step 0: project bootstrap; revisit trigger for Option C retained |
| `.ai/decisions.md` | The 2026-12-13 entry is amended: same-project is superseded by this review |
| `platform/adapters/firestore-log.ts` | None. It takes a `Firestore` handle; the project is the caller's problem |

## 6. Cost comparison, in numbers

Approximations, `us-central1` list prices, to show orders of magnitude only. Usage — model calls, VM
hours — dominates every option and is identical across them.

| Item | A (shared project) | B (dedicated project) | C (project per app) |
|---|---|---|---|
| Fixed platform cost | $0 | ~$0 | ~$0 |
| Firestore | shared free tier | **own** free tier (50k reads/20k writes per day) | own per app |
| Cloud Run | shared monthly allowance | **own** monthly allowance | own per app |
| Cloud NAT | one | one | one per app (~$32/mo each) — the real cost of C |
| Worker VM | $25–50/mo per active project | same | same, plus per-project networking |
| Operator time | ~0 | ~1 h one-off | ~10 min per app + ongoing |
| IAM surface to audit | 1 project | 2 projects | 2 + N projects |
| Blast radius of a compromise | the studio website | the platform | one managed app |

The Cloud NAT line is why Option C is not merely inconvenient: a NAT gateway per project is ~$32/month
whether or not any work runs.

## 7. What this review does not decide

- Whether to enable a second billing account or reuse the existing one. Reuse is expected.
- Which region. `nam5` for Firestore today; a dedicated project could choose `europe-west` given the
  studio's Italian client base.
- Whether the dashboard keeps its own Auth or shares the site's. See §3.
- Anything about provisioning. No project, service account, dataset, bucket, VPC or secret has been
  created by this review or by M1.
