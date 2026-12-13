# Repository policy vs. project invariance

Two rules exist in `registerApplication`. They look similar and are not.

| Rule | Kind | Negotiable | Enforced |
|---|---|---|---|
| One application ↔ one Firebase project | **Security invariant** | No | `duplicate-cloud-project`, `reserved-cloud-project`; also checked when a registry file is loaded |
| One repository per application | **Product policy** | Yes, explicitly | `duplicate-repository`, unless `policy.allowSharedRepository` is set |

## Why the project rule is not negotiable

A Firebase project is the smallest unit Google enforces independently. Separating databases,
collections, service accounts, buckets or VMs *inside* one project does not separate IAM: a
project-level role covers all of it, and the Admin SDK bypasses Security Rules entirely. Two
applications in one project is one compromise away from being two applications with one owner. There
is no configuration in which sharing a project is safe, so there is no option to enable.

## Why the repository rule is a policy

Nothing about Firebase project isolation depends on where the source lives. If two applications point
at the same repository, they still have:

- separate Firebase projects, with separate IAM, secrets, databases, buckets and backups;
- separate workers, with separate disks and service accounts;
- separate secret namespaces and GitHub installations-per-repository tokens;
- separate task histories, event logs, artifacts and budgets.

What they would share is *source code* — and that is a product question, not a security boundary:

- **The case for one repository per application.** A repository is what a worker checks out and what a
  deployment is built from. Two applications building different targets from one tree is how a
  front-end and a backend end up coupled: a change for one is a change for the other, and the review
  gate of one application now gates the other. It is also confusing to operate: two task histories
  reference the same files with no indication of which application owns them.
- **The case against.** A monorepo is a normal and often correct layout. An application that is a
  website plus a worker service in one repository is a single deployment unit in most teams' minds.
  Refusing that forces a split nobody wanted, for a reason that is about bookkeeping rather than
  safety.

The platform's answer is to keep the rule but make it an explicit, documented switch:

```ts
applications.register(input, { policy: { allowSharedRepository: true } });
```

The setting is per registration call, not a global flag, so enabling it is a decision recorded in code
rather than a default that quietly changes. It is `false` by default because the coupling above is
real and the platform should not assume a monorepo is intended.

## What does not change when repositories are shared

| Property | Still true |
|---|---|
| Each application has its own Firebase project | Yes — the invariant is checked before the policy |
| Each application has its own worker and disk | Yes |
| Each application has its own secrets | Yes |
| A task is scoped to one application | Yes — dispatch filters by authenticated identity |
| Branches are still `dam/…` and per-task | Yes, but two applications can now create branches in one repository |
| A compromised worker can only push to its own branch | Weaker: the *repository* is shared, so the blast radius of a repository-level compromise is both applications. This is the cost of the policy, and it is why it is off by default. |

The last row is the honest trade. A shared repository does not break project isolation; it widens the
source-level blast radius, which is a product decision with a security consequence the operator should
make deliberately rather than by accident.

## Decision

Recorded in `.ai/decisions.md`, 2026-12-13: the repository rule is policy, default off, explicitly
enabled per registration, and cannot affect the project invariant. `docs/repository-policy.md` is the
reference; `tests/application.test.ts` covers both paths and asserts that enabling the policy still
refuses a shared project.
