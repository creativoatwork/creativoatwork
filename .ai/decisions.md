# Decisions

Durable architectural and process decisions. Newest first. Record the decision, the reasoning, and what it rules out.

Entries below marked _(reconstructed)_ were inferred from repository state and commit history during the 2026-08-05 bootstrap, not recorded at the time they were made. Correct them if the reasoning was different.

---

## 2026-12-13 — Identity is asserted from one line, not a JSON object

**Decision.** N1.3 reads the documented plain-text endpoint
`/instance/service-accounts/default/email` instead of the JSON account list, and treats ambiguity as a
rejection rather than an interpretation.

**Reasoning.** `?recursive=true` returns an object keyed by email, which can contain one account, several,
or a differently-shaped payload. Every caller then decides what "the" identity is — and a check whose
answer depends on the caller's reading is not an assertion. The email endpoint answers exactly one question
with exactly one line, so the parser can be strict: **two lines is `malformed`, not "take the first"**, and
an empty body is `empty`, not "assume the expected account".

**Scope handling.** Scopes come from `…/default/scopes`, one per line. An empty list passes — no scopes is
the most restricted state, not a missing answer — and any scope outside the design fails, which is how a
`cloud-platform` VM would be caught.

**Infrastructure boundary, restated for Stage 1.** The billing-account owner creates and links the project;
the operator holds no org-level creation and no billing role. This is not a formality: the operator with
`billing.resourceAssociations.create` could authorise spend on any project it was handed, which is a
broader capability than everything else in the plan combined.

**The step that decides Stage 1.** Stripping `roles/editor` from the default compute service account
(S1.4). If it cannot be removed, the correct action is to delete the project — a project in that state
cannot be described as isolated, and continuing would make every later isolation claim conditional on a
permission that was never fixed.

**Verification.** `npm run verify` → 28 files, 910 tests, 31 of them on the metadata guard and 13 on the
identity path. Nothing provisioned; Stage 1 not authorized.

---

## 2026-12-13 — A failed stop quarantines; identity is asserted before readiness

**Decision.** Three changes to the guard path, and authorization is split into three stages.

**A failed VM stop must not look like a failure.** Previously a readiness failure attempted a stop and
then marked the worker `failed` regardless of whether the stop worked. But `failed` is a state automatic
work may leave after a repair — so a VM that might still be running would be treated as available. Now:
stop succeeds → `failed`; **stop fails → `quarantined` with `unsafeRunning: true`**, an operator alert, and
both automatic *and* manual starts refused until `release()`. `failed` and `quarantined` are different
answers to "is anything still running", and the code now distinguishes them.

**The identity of the VM is part of the guard, not adjacent to it.** The guard proved the firewall rules
but not *whose* credentials they protect. A VM attached to the default compute account — which usually
carries `roles/editor` — would pass every other check. `verifyAttachedIdentity()` now parses both
documented metadata response shapes, refuses an unexpected, missing, multiple or malformed identity, and
refuses any OAuth scope outside the design. It is a **required** input: an optional identity check is one
that will eventually be omitted.

**`monitoring.write` removed.** It served `roles/monitoring.metricWriter`, which was removed two reviews
ago; the metrics this experiment reads are collected by the platform, not published by the guest. A scope
kept "because it was in the list" is a permission with no purpose. Scopes and IAM are both gates: a scope
restricts and never grants, but a broad scope removes the second gate.

**Authorization is staged.** Stage 1 provisions stopped resources; Stage 2 verifies the security controls
with no workload; Stage 3 runs the harmless workload and measures. Each requires its own explicit decision,
because each adds a class of risk the previous stage cannot test.

**On the mutation tests, stated because it is easy to get backwards:** deleting the metadata rule and
observing that the agent can reach the server is a **vulnerability demonstration**, not a passing security
result. The security result is always that the guard refuses and no workload starts.

**Verification.** `npm run verify` → 28 files, 905 tests: 10 for the identity parser, 4 for stop-failure
containment and quarantine. Nothing provisioned; A1–A15 pending; the live metadata response has not been
seen yet, which the backlog records.

---

## 2026-12-13 — The metadata block is the identity boundary, and it fails closed

**Decision.** The metadata block becomes a **fail-closed readiness gate in code**, not a checklist item.
The shared VM identity is explicitly classified as a temporary experimental boundary. The VM's service
account is renamed `dam-exp-vm`, because `dam-exp-worker` implied the agent held it.

**Why it needed to be code.** A Compute Engine VM has exactly one attached service account, so the
supervisor and the agent are the same cloud principal. The only thing separating them is the `iptables`
owner match plus the uid. A rule that is documented but not enforced at readiness is a rule that fails
open the first time it is not applied — and the failure is silent, because everything else keeps working.

`metadata-guard.ts` now refuses readiness on five conditions, in order: the supervisor's positive control
fails; a required probe was never run; any path from the agent reaches metadata; the `OUTPUT` or `FORWARD`
rule is absent; or the rules do not survive a reboot. Eighteen tests cover the decision, including a test
that a *clean-looking probe with the rule missing is still refused* — the mutation case, because a pass
without the rule is proving something else.

**The classification, recorded so nobody upgrades it by accident.** Shared identity plus a metadata block
is adequate for a harmless workload and is **not** a production-grade independent IAM boundary. Separate
identities are not feasible within one VM: impersonation reintroduces the metadata path it was meant to
remove, and a local credential broker is a new privileged component sitting exactly where the problem was.
The production direction is to move evidence uploads off the VM to the control plane, which the agent
cannot reach.

**What Unix UID separation is, stated once.** It is file permissions. It does not isolate cloud identity: a
process that can reach the metadata server acts as the VM's service account whatever uid it runs under.

**A defect the tests found.** The first version of the supervisor called the guard without a `try`, so a
guard that *threw* left the VM running and the worker stuck in `starting` — the exact silent-failure shape
the guard exists to prevent. Now a thrown guard is a refusal, the VM is stopped and the worker marked
failed.

**Verification.** `npm run verify` → 28 files, 893 tests. Nothing provisioned; A1–A15 all pending.

---

## 2026-12-13 — Effective access is not a bucket binding; the supervisor uploads evidence

**Decision.** Four corrections before Experiment 001: strip `roles/editor` from the default Compute Engine
service account and assert the VM uses the dedicated one; stop having the agent upload evidence, so the
supervisor enforces the write budgets; treat the metadata block as the load-bearing separation between
agent and VM identity; and add a bucket-growth alert alongside the byte caps.

**The high-severity find.** Enabling the Compute API creates a default service account that usually holds
`roles/editor`, and editor includes `storage.objects.*` on every bucket in the project. So the claim
"exactly one principal can modify checkpoints" was false as long as that account existed with editor — and
if the VM were ever created without `--service-account`, the guest itself would run as a project editor.
Bucket-level bindings are one of five things that decide access; the other four are project IAM, group
membership, impersonation grants, and the absence of `allUsers`.

**The design consequence.** The supervisor and the worker share one service account, because a VM has one.
The separation is not IAM at all: it is the uid boundary plus the `iptables` block on the metadata server.
That makes the mutation test — remove the rule, the agent must then succeed, restore it, it must fail — a
precondition rather than a nice-to-have, and the documents now say so.

**Evidence abuse.** Append-only is not abuse-proof: a principal with `storage.objects.create` can add
objects until the bucket, the bill or the listing is the problem. Limits are therefore enforced by the
uploader, not the writer, and the procedure changed so the **agent never uploads**: it writes observations
locally, root uploads through `checkEvidenceWrite` and `evidenceObjectName`. A limit a compromised process
enforces for itself is theatre; the only real one is a limit it has no path to reach.

**Names and versioning, stated precisely.** Unique per-write names stop *accidental* replacement by our own
code. Versioning makes a *deliberate* replacement visible as a second generation. Retention is what
prevents deletion and replacement, and only inside its window. None of the three is immutability on its
own, and the document now separates them rather than implying one does the work of all.

**What the supervisor cannot do, kept deliberately.** It cannot revoke IAM. Bindings are an operator
action, requiring an elevation (`iam.serviceAccountAdmin`) that is not in the six roles. A supervisor that
could rewrite IAM would be a bigger target than the sandbox it supervises.

**Verification.** `npm run verify` → 27 files, 872 tests, including 16 for evidence budgets and naming.
Nothing provisioned; A1–A15 all pending.

---

## 2026-12-13 — Storage claims corrected: single-tenancy is not ownership

**Decision.** Correct two claims in the Experiment 001 storage design that described boundaries the
configuration does not enforce, and add the mechanisms that do: checkpoint envelopes for attribution and
tamper detection, evidence versioning for overwrite detection. Nothing provisioned.

**Finding 1 — `objectUser` is object-wide.** The design said "the worker may delete its own checkpoints".
`roles/storage.objectUser` grants CRUD on every object in the bucket, so that sentence was true only
because there is exactly one worker. The corrected statement: *one application, one checkpoint bucket,
one binding — the bucket is single-tenant by construction.* Single-tenancy is now an asserted
precondition (`buckets get-iam-policy` at S3 and S10) rather than an assumption, and the upgrade path
when a second worker appears is a managed folder or a name-prefix IAM condition, not a naming convention.

**Finding 2 — `ifGenerationMatch=0` is not a control.** It is a precondition the client chooses. A
compromised worker issues its own request without it and replaces the evidence. The previous design
claimed create-only writes as a guarantee, which was wrong. Reversed the earlier "versioning off"
decision: versioning off means a writer can replace evidence and leave nothing to compare against;
versioning on means a replacement is a second generation the operator can see at export.

**Why these two mattered.** Both were the same class of error — a permission or a flag described as
enforcing something it does not — and both were in a document whose purpose is to be precise about
exactly this.

**What the controls can and cannot do, stated once.** The checkpoint envelope detects forgery,
misattribution and replay; it cannot prevent deletion. The evidence chain detects a removed, altered or
reordered record; it cannot detect truncation or full replacement without an external anchor. Both
limitations are asserted in tests so a later reader cannot mistake detection for prevention.

**Billing.** `roles/billing.user` is account-scoped and cannot be made project-scoped. It is avoidable
only by having the billing-account owner perform the link; the fallback is a grant revoked before S2
rather than after S10.

**Verification.** `npm run verify` → 26 files, 856 tests, including 19 for checkpoint envelopes and
evidence chains. A1–A15 remain unticked and provisioning remains unauthorized.

---

## 2026-12-13 — Evidence must be undeletable by the worker being measured

**Decision.** The experiment splits its storage in two: a checkpoint bucket the worker may delete from,
and an evidence bucket it may only append to. The worker's grants become three bindings instead of two,
and `roles/billing.user` is added to the operator's prerequisites as an account-scoped exception.

**The defect this fixes was in my own plan.** A single bucket with `roles/storage.objectAdmin` let the
worker delete the evidence it was being evaluated against — and "the worker was compromised" is precisely
the scenario where evidence matters. Splitting the bucket makes the boundary structural rather than a
naming convention: the binding that can write evidence has no delete permission anywhere.

| Repository | Worker grant | Can delete? |
|---|---|---|
| Checkpoints | `roles/storage.objectUser` on that bucket | Yes — rotation genuinely needs it |
| Evidence | `roles/storage.objectCreator` on that bucket | **No** — append only, not even list |

Three further locks on the evidence: a 1-day **retention policy** (so even a misconfigured binding cannot
delete early), **create-only writes** (`ifGenerationMatch=0`), and no versioning (which would let a
writer manufacture confusing history). Retention **lock** is deliberately not used: it is irreversible and
would block the project deletion that A14 requires.

**Logging cannot be narrowed without cost to the operator.** `roles/logging.logWriter` includes
`logging.logEntries.create` and not reads or deletes. A custom role with only that permission is
strictly narrower and is recommended for production; for the experiment it would require
`roles/iam.roleAdmin` on the operator, which is a broader grant than the narrowing is worth for two
hours. The honest mitigation for the residual risk (log spoofing) is that the evidence bucket, not the
logs, is the record of record.

**The billing-account permission was missing from the earlier spec.** Linking a project to billing needs
`roles/billing.user` on the *billing account*; there is no project-scoped equivalent. It is the broadest
permission in the plan because it can authorise spend on any project it is handed, so it is called out
rather than folded into "six roles".

**Verification.** `npm run verify` → 25 files, 837 tests. Documentation only in this change; the
IAM analysis is prose because no infrastructure exists to test it against. A1–A15 remain unticked and
provisioning remains unauthorized.

---

## 2026-12-13 — Experiment 001 pre-authorization review

**Decision.** Experiment 001 is recommended **GO, conditional on six conditions**, with the worker service
account corrected from three IAM roles to two. NAT orphan recovery is designed as a pure, tested
reconciler rather than a runbook paragraph.

**The correction.** `roles/monitoring.metricWriter` was never needed: the uptime metric the experiment
reads is collected by the platform, not published by the guest. A role added "because it was in the list"
is how service accounts accumulate privilege, so it is removed and the plan updated.

**Why the reconciler is code.** A supervisor cannot reliably audit its own omissions — the whole point of
a cleanup mechanism is that it is independent of the component that failed to clean up. The rules that
matter are negative: unlabelled resources are alerted, never deleted; an application not in the registry
is alerted, never deleted; a scope-mismatched resource is skipped silently. A false keep costs a few
dollars; a false delete costs an outage. Twenty tests pin that asymmetry.

**Billing budgets are not caps, and the document now says so in those words.** The $5 is enforced by a
two-hour scripted lifetime, a verifier that fails on leftover NAT, and project deletion — not by the
budget alert, which is a tripwire. The cap is set at the *abandonment* figure (~$3.91 for 48 h) rather
than the expected one (~$0.09), so forgetting cannot exceed it.

**Scope, stated where the numbers are.** One project proves mechanisms in one project. It does not prove
cross-application isolation, which needs two projects and T3–T7, and it does not prove the agent sandbox,
which needs G1–G8. Both sentences sit next to the cost table so a reader cannot take the numbers without
them.

**Chromium.** Under gVisor, Playwright must pass `--no-sandbox`, which removes Chromium's own renderer
containment. The consequence is a policy, not a footnote: **a DAM worker should not browse untrusted web
content**, and an application that does requires an explicit operator acknowledgement recorded against it.

**Verification.** `npm run verify` → 25 files, 837 tests, including twenty for the reconciler. Nothing
provisioned; A1–A15, G1–G8, S1–S20 and T1–T10 all remain unticked.

---

## 2026-12-13 — Network readiness is enforced in code; Unix permissions are not a sandbox

**Decision.** Two things before any cloud spend. First, the supervisor refuses to report a worker ready
until its outbound path exists, and a shutdown that cannot remove that path is reported as failed rather
than clean. Second, Unix permissions are downgraded from "agent isolation" to "defence in depth", and
gVisor (`runsc`) is recommended as the actual sandbox boundary. Experiment 001 is specified but not
started.

**Why the network gate is code, not process.** "A VM cannot execute agent work before secure outbound
networking is ready" is an ordering property, and ordering properties fail silently when they live in a
runbook. `NetworkController` now sits between the VM start and readiness: if `prepare` fails or reports
not ready, the VM is stopped and the worker goes to `failed`, because a VM that cannot reach the
registry would fail every network-dependent gate and the failure would look like a defect in the
application. Symmetrically, a stop whose NAT teardown fails is reported with `network-teardown` and the
worker is marked failed, because an orphaned gateway bills silently.

**Why Unix permissions had to be demoted.** ADR-001 separated the supervisor and the agent by uid and
blocked the metadata server with an `iptables` owner match. That stops accidents. It does not stop
hostile code: the kernel is shared, `/proc` is shared, and anything world-readable is readable. The
review was right that this is insufficient for untrusted execution.

**gVisor, and why not Firecracker.** Firecracker and Kata both give a separate kernel, which is
stronger, but both need hardware virtualisation inside the VM and Compute Engine permits nested
virtualisation only on particular machine families and images — a larger, special-cased VM plus KVM
tooling. For a single-tenant worker whose only untrusted workload is an agent process, gVisor's
user-space kernel is the right trade. The costs are honest: 10–20% CPU on syscall-heavy work, and
Chromium must run with `--no-sandbox`, which removes one layer and leaves the sandbox as the boundary.

**The subtlety worth recording.** A process inside a container reaches `169.254.169.254` through
`FORWARD`, not `OUTPUT`, so the existing owner-match rule would not cover it. The containerized agent
would fetch its own worker's identity token and every other control would still appear to pass.
`FORWARD`/`DOCKER-USER` rules are required, and the mutation test must remove *those* rules to prove
which one is doing the work.

**Experiment 001 is scoped to one project and one VM**, and deliberately does not measure the control
plane or model spend. Hard cap $5, expected ≈ $0.09, with a cleanup verifier rather than a checklist
item, because the expensive mistakes (a NAT left behind, a data disk that does not auto-delete) are
exactly the ones a person forgets.

**Verification.** `npm run verify` → 24 files, 817 tests, including six new supervisor tests for the
network lifecycle. Nothing provisioned; G1–G8 and S1–S20 remain unverified against real infrastructure.

---

## 2026-12-13 — Post-ADR review: cost model corrected, start retries bounded

**Decision.** ADR-001 stands — one VM per application, stopped by default. Three things change: two
cost figures are corrected, the disk is halved to 40 GiB, and start failures become bounded retries with
backoff instead of an immediate `failed` state. Cloud NAT becomes part of the VM lifecycle.

**Cost corrections, verified against the official pages on 2026-12-13.**

1. **Standard snapshot storage is $0.05/GiB-month.** The $0.026 used earlier is the *archive* rate,
   which carries a 90-day minimum and retrieval charges. The recommended retention is one weekly
   snapshot at ≈ 12 GiB compressed → $0.60/month, not $0.31.
2. **The idle disk was over-provisioned.** 80 GiB (20 boot + 60 data) at $8.00/month became 40 GiB
   (10 boot + 30 data) at $4.00/month. Nothing needed the extra 40 GiB; the number had never been
   examined against the workload.
3. **A static external IP on a stopped VM costs $3.65/month**, because Google counts it as in use
   whether or not the instance runs. The design allocates no external IP at all — cheaper and smaller
   in attack surface — so this is a trap recorded against future "simplification".

**The Cloud NAT ambiguity was removed rather than guessed at.** The published model bills per VM
"using the gateway" and does not say whether a stopped VM still holds an assignment. Instead of
assuming, the gateway is created with the VM and deleted with it. The idle floor then cannot include
NAT by construction, and the question stops mattering.

**Start failures are bounded.** Previously a failed start went straight to `failed`, which put the
worker in a state only a human could leave — so a transient boot failure cost an operator's attention.
Now: one automatic retry after a 60-second backoff (doubling), then `failed`. A **manual** start that
fails goes straight to `failed`, because an operator is watching and a silent retry would hide the
error. `maxStartAttempts` and `startBackoffMs` are per-worker configuration.

**Switching back to automatic mode is a permission, not an action.** It does not start the worker and
does not clear a manual stop. The mode says the platform *may* start it; the state says a human stopped
it; both must agree. This is now documented and tested, because "automatic mode resumes automatic
behaviour" is a reasonable expectation that the UI must therefore state.

**Verification.** `npm run verify` → 24 files, 811 tests, including a transition-matrix test that
compares the code's table against an independent copy and the ADR's. Still nothing provisioned: the
metadata block, the NAT lifecycle, the egress allowlist and the IAM independence remain
`cloud-required`, and `docs/m3b-security-acceptance.md` adds the mutation test that proves the metadata
block is what does the work.

---

## 2026-12-13 — ADR-001: one VM per application, stopped by default

**Decision.** Each managed application gets its own Compute Engine VM, which exists but is powered off
unless there is authorized work. Automatic start is permitted only from `idle-stopped`; a manual stop
moves the worker to `stopped`, which no automatic transition may leave. Also correcting the Cloud NAT
price used in the M3-A cost table.

**Reasoning.** A continuously running worker costs ≈ $49/month in compute before disk, NAT or tokens,
for a workload that is idle most of the day. Deleting workers aggressively solves the cost and breaks
the thing that makes an agent useful — a warm `node_modules` and git store. Stopping the VM keeps the
disk and drops the compute, so a resume is 30–60 seconds and the idle cost is the disk alone.

**The invariant is a state, not a flag.** `stopped` and `idle-stopped` are different states, so "who
stopped this" cannot disagree with the state, and `mayAutoStart()` is three lines no second code path
can forget to consult. A boolean `manualStop` field would have been one more thing to keep in sync.

**A maximum runtime drains rather than kills.** Interrupting an agent mid-write wastes the tokens
already spent and can leave a half-applied change; a phase boundary is the safe point. The same
principle governs cost limits: a ceiling refuses the next phase and never kills the current one.

**A shutdown that cannot verify persistence does not power off.** Nine ordered steps, and verification
is a decision rather than a step: a worker that reports "safely stopped" after losing a checkpoint is
worse than one that stayed up, because the platform would schedule the next task onto a machine that
lied about its state.

**The correction, stated plainly.** The M3-A documents said Cloud NAT cost $0.044/hour and dominated the
bill. That is the rate above 32 VMs. At this scale it is $0.0014 per VM per hour plus $0.005 per address,
≈ $4.7/month, so **persistent disk is the dominant idle cost** at ≈ $8/month per application. The
earlier figure was wrong; `platform/docs/cost-model.md` replaces it, and the correction is recorded
rather than quietly edited.

**What this rules out.** No shared VM, workspace, credentials or logs between applications. No
auto-start after a manual stop, ever, by any configuration. No deletion of persistent data during
shutdown. No privileged Docker socket inside a worker.

**Verification.** Lifecycle, shutdown, supervisor and fleet behaviour are implemented and tested
locally: `tests/worker-lifecycle.test.ts`, `worker-shutdown.test.ts`, `worker-supervisor.test.ts`,
`fleet-cost.test.ts`, plus dispatcher integration. `npm run verify` → 24 files, 789 tests. The VM half
is design only: no resource exists, and the metadata block, egress allowlist and IAM independence remain
`cloud-required` in the isolation manifest until T1–T10 are recorded.

---

## 2026-12-13 — M2 review: four defects fixed, identity replaced, repository rule becomes policy

**Decision.** Independent review of M2 found four genuine defects and two documentation
inconsistencies; all are fixed with regression tests. The HMAC worker token is replaced by Google
identity token verification. The one-repository-per-application rule is reclassified from an
unstated invariant to an explicit product policy, default off. M3-A is a provisioning specification
only.

**The defects, and why they mattered.**

1. **A quarantine did not stop work already in flight.** `claim` checked application status; `run` did
   not re-check. A job claimed a moment before an operator quarantined the application still executed.
   A quarantine that only affects the next claim is a delay, not a containment. `run` now re-reads the
   registration and refuses.
2. **A stale binding could dispatch with the wrong cloud project.** `claim` trusted the application
   record and the worker's authenticated cloud project independently. After a project migration — or a
   hand-edited registry — work could be dispatched with a context that disagreed with the binding. Now
   `identity-binding-mismatch`.
3. **Registration trusted the `StackProfile` type.** A registry fed from an HTTP body could record a
   language no gate command can run, and the first task would then suspend for a reason nobody could
   act on. Now `validateStack` → `invalid-stack`.
4. **The executor killed only the direct child.** An agent CLI that shells out leaves grandchildren; a
   timeout killed the parent and orphaned the rest. An orphaned build watcher outlives the task, is
   invisible to the attempt counter, and is exactly the kind of leak that makes an "idle" VM expensive.
   The executor now spawns `detached` and signals the process group, with a test that spawns a real
   grandchild and asserts it dies.

The two documentation defects: `SECURITY.md` announced "four independent checks" and then listed five,
and `PROJECT_ISOLATION.md` described a suspension reason (`workspace-scope-violation`) that M1 had
already renamed.

**Identity.** The HMAC token is a bearer credential: whoever holds the signing key mints a token for
any worker, and nothing binds a token to a machine. The replacement verifies a Google-signed identity
token — RS256 only (`none` and HS256 refused by name), signature against the key named by `kid`,
issuer, audience, expiry with a maximum lifetime, and then the `sub` against the operator binding. The
application comes **from the binding**, never from the token, so there is no application claim to
spoof; a test asserts that one is ignored. Implemented and tested (`src/worker/gcp-identity.ts`,
`tests/workload-identity.test.ts`, 17 tests against a locally generated RSA key). The HMAC path stays
until M3-B migrates workers one at a time.

**Repository policy.** One repository per application was enforced as though it were part of the
project invariant. It is not: two applications sharing a checkout still have separate Firebase
projects, IAM, secrets, workers and histories. What they share is source, which widens the blast
radius of a repository compromise — a reason to default to one each, not a boundary. It is now
`policy.allowSharedRepository`, default `false`, per registration. The project rule is unchanged and
a test asserts it still refuses a shared project when the policy is on.

**Provisioning is not granted, and not started.** `docs/m3a-provisioning.md` specifies every resource
and IAM binding; nothing was created. The platform holds no `projectCreator`, no billing authority and
no organization administration, and the plan keeps it that way.

**Verification.** `cd platform && npm run verify` (typecheck + 723 tests), `npm run test:emulator`
(12), `npm run scan:secrets` (every tracked file, no findings). Root `npm run build` still prints
`prerender: injected 27,915 bytes`. Nothing provisioned, nothing deployed.

---

## 2026-12-13 — One application, one Firebase project; the platform builds the orchestration engine

**Decision.** Every managed application gets its own Firebase project, which is also its Google Cloud
project, and two applications never share one — not with separate databases, collections, service
accounts, buckets, VMs or credentials inside a shared project. DEV AGENT MANAGER has its own project.
The operator provisions and authorizes projects; the platform holds no `resourcemanager.projectCreator`
and no organization administration. M2 implements the orchestration layer on top of the M1 core.

**Reasoning.** The previous design treated a separate Firestore database as an isolation boundary.
It is not one: Firestore IAM is project-scoped, the Admin SDK bypasses Security Rules, and
project-level roles such as `roles/iam.serviceAccountUser` and `roles/storage.admin` reach the other
surfaces in a shared project. A boundary that exists because nobody has typed the wrong `gcloud`
command is a policy, not a boundary. The project is the smallest unit Google enforces independently,
so the project is the unit.

**Provisioning is verification, not creation.** A platform that can create the boundaries it is
contained by does not have boundaries. The operator creates the project, enables what it needs, creates
the worker service account and binds it to that application's secrets; the platform *verifies* the
result. `ARCHITECTURE.md` §10.3 describes the mechanism. No permission for it exists in this
repository.

**What M2 added, and the three decisions inside it.**

1. **Identity is a token *plus* an operator binding.** Neither is sufficient alone: a leaked signing
   key lets an attacker mint a token, but the binding still names the application that worker serves;
   a hand-edited binding lets an operator point a worker elsewhere, but the token no longer verifies.
   The dispatch surface takes no project id, so there is no parameter to abuse.
2. **Containment targets the offender.** A cross-application job quarantines the *offending*
   application and raises an alert. Suspending the target would let any worker deny service to any
   task, which is a worse failure than the one being contained.
3. **Budget ceilings that cannot be computed are refused.** A configured cost ceiling over
   providers that report no usage is not silently unenforced; `guard.ts` denies with
   `cost-unverifiable` and says what to configure instead. Prices are configuration with a version and
   a source, and the default table is empty.

**What this rules out.** No agent, adapter or worker may hold a project-creation credential. No
document may describe cloud isolation as verified until it has been tested against two real,
independently provisioned projects and workers. A shared Firebase project between two applications is
refused in code, so it cannot be reached by configuration drift.

**Verification.** `cd platform && npm run verify` (typecheck + 723 tests), `npm run test:emulator`
(12 tests), `npm run scan:secrets` (55 files, no findings; self-tested with a planted key). Root
`npm run build` still prints `prerender: injected 27,915 bytes`. Nothing provisioned, nothing deployed.

---

## 2026-12-13 — The shared-project topology is reopened; M1 proves the ports locally

**Decision.** Undo the assumption that one GCP project with a separate Firestore database is a
security boundary. Record a comparison of three topologies and recommend a dedicated GCP project.
Implement M1 as topology-neutral: Firestore adapter against the emulator, runtime against real
processes and a real git repository, isolation suite against local adapters. Provision nothing.

**Reasoning.** The earlier entry (below) treated the separate `dam` database as one of four
mitigations. It is not a mitigation at all: Firestore IAM is project-scoped, there is no per-database
IAM resource, and the Admin SDK bypasses Security Rules. Worse, project-level roles that any
sufficiently broad binding would grant — `roles/iam.serviceAccountUser`, `roles/storage.admin`,
`roles/firebaserules.admin` — reach the studio's Hosting surface and its `/admindash` data. The
prohibition on those bindings was a policy document, not a mechanism. A boundary that exists only
because nobody has typed the wrong `gcloud` command is not a boundary.

The comparison is in `platform/docs/security-architecture-review-2026-12-13.md`: the shared project
(rejected), a dedicated project for the platform (recommended), and a project per managed application
(not now — it requires giving the platform project-creation authority, which means the platform holds
the keys to every boundary it creates).

**Three implementation decisions inside M1, each of which replaced something weaker.**

1. **The developer capability guard was deleted, not preserved.** It asked the policy matrix whether a
   developer may write its own workspace, which is always true, so it could never deny anything. It is
   replaced by `checkSandbox()`, which compares the runtime's claim against values the runtime does not
   control: the operator's root for the project, whether the workspace is writable, and the platform's
   egress allowlist. Four deny paths, each exercised by a test, each suspending the task and recording
   `security.denied` before any agent runs.
2. **Idempotency keys are per logical write, and key reuse is an error.** M1's first integration run
   failed because two engines each started their id counters at 1, so an idempotent store handed back a
   `task.created` event to an append that meant `gate.recorded` and silently reset a projection to
   `pending`. The store now refuses a key reused for a different event
   (`IDEMPOTENCY_KEY_REUSED`). The test double was fixed too, but the production-relevant fix is the
   guard: a collision must be a stack trace, not a quiet state change.
3. **The sandbox guard is tested at the boundary, not as a function.** `tests/engine.test.ts` asserts
   the agent is never invoked and `security.denied` carries the right reason; the local adapters are
   tested for their own refusals (unknown project, repository outside sandbox, foreign credential,
   protected branch, cross-project artifact reference, cross-project secret namespace).

**What this rules out.** No document may describe cloud-level isolation as working. The statuses in
`platform/PROJECT_ISOLATION.md` §5 and `platform/tests/isolation/manifest.ts` are the authority, and a
test fails if a `cloud-required` check is ever described as enforced. Moving to a dedicated project is
a precondition for M3, not a nice-to-have — migrating a running platform between projects is an
incident, not a refactor.

**Verification.** `cd platform && npm run verify` (typecheck + 599 tests) and `npm run test:emulator`
(12 tests). Root `npm run build` still prints `prerender: injected 27,915 bytes`. Nothing was deployed.

---

## 2026-12-13 — DEV AGENT MANAGER lives in `platform/`, in the same GCP project

**Decision.** Build the autonomous multi-project development platform in this repository, as a
separate package at `platform/`, and run it in the existing `creativoatwork-54e65` project rather than
a second GCP project. Phase 1 delivers only the orchestration core and its documentation; no cloud
resource is provisioned.

**Reasoning.** The repository is the unit of work here — the operator asked for one repository and one
project, and the dashboard is specified at `creativoatwork.com/devagentmanager`, which only makes sense
if the platform ships from this deploy unit. A separate package rather than a Vite surface keeps the
site's build graph untouched: `tsconfig.app.json` includes `src` only, so `npm run build` cannot see
`platform/`, and the marketing bundle is unaffected. The `/admindash` precedent (2026-08-16) is
followed exactly: separate entry point, isolated dependency closure, tests that exist for the new
surface and not for the old one.

**Using one GCP project is a deliberate trade, not an oversight.** It buys one billing relationship,
one Firebase Auth tenant, and no cross-project IAM. It costs blast radius: platform service accounts
sit in the same project as production Hosting. Four mitigations are therefore requirements:
a dedicated Firestore database named `dam` (the site keeps `(default)`, and rules are per-database);
no Hosting authority for any platform identity, so no platform compromise can deploy or delete the
website; Firestore access for the control plane only, with workers holding **none**; and one secret per
credential with a single IAM binding. The residual risk — `roles/datastore.user` is project-wide, so
the control plane's account can technically read the studio's `(default)` project list — is stated in
`platform/ARCHITECTURE.md` §2 rather than hidden.

**What this rules out.** No agent, adapter or worker may hold Hosting credentials, a service-account
key file, or a GitHub token broader than one repository. No platform code may be imported by `src/`.
The marketing site stays a marketing site: `/admindash` remains the site's only Firebase surface, and
`/devagentmanager` will be its own entry with its own CSP block. A second GCP project is not
forbidden — it is recorded in `platform/ROADMAP.md` as a revisit trigger.

**Chosen by default, not by answer.** The worker isolation boundary (one Compute Engine VM per project,
on demand) and the GitHub credential model (GitHub App installation tokens, one repository each) were
put to the operator as questions and the question was dismissed. Both were built into the design as
the recommended option, and both are cheap to change at M2/M3 — before anything is provisioned.

**Superseded in part, same day.** The IAM reasoning above does not survive review: see the entry
"2026-12-13 — The shared-project topology is reopened". The repository/package layout decisions in this
entry stand; the project-topology decision does not.

**Verification.** `cd platform && npm run verify` runs `tsc` and 551 tests. The root `npm run build`
still prints `prerender: injected 27,915 bytes`. Both were executed, not inferred.

---

## 2026-08-16 — No GitHub token in the browser; the CLI reads private repos

**Decision.** The in-page Gather button reads DNS and public repos only. Private repos are read
by `npm run enrich:projects`, which takes a token from `gh auth token` at runtime. No GitHub
credential is stored in the bundle, in Firestore, or in the repository.

**Reasoning.** GitHub returns 404 rather than 403 for private repos to an anonymous caller, so
owning them does not help a browser that has no credentials. The alternatives were: a token in
the bundle, which is a leaked token the moment it ships, since `admindash-*.js` is public; or a
token in a Firestore document behind the UID allowlist, which works but creates a long-lived
secret to hold and rotate, in Firestore and in browser memory, in exchange for saving one
Terminal command. The operator chose the CLI.

**Consequences.** After adding projects, run `npm run enrich:projects -- --all`. The browser no
longer re-requests a repo already known to be private — it cannot succeed and would spend one of
GitHub's 60 unauthenticated requests per hour to be told 404 again. The panel reports "private"
as a note rather than an error, because it is the expected outcome and not a failure.

---

## 2026-08-16 — /admindash: a second entry point, not a route

**Decision.** The private project dashboard is a separate Vite entry (`admindash.html` →
`src/admin/main.tsx`), not a route inside the marketing app. Firebase Auth and Firestore are now
used; Storage and Cloud Functions remain forbidden. `react-router-dom` is added, scoped to
`src/admin/` only. Vitest is added, scoped to Firestore rules only.

**Reasoning.** A router in the marketing app would have served prerendered marketing HTML at
`/admindash` and hydrated the admin app into it — a mismatch and a visible flash of the wrong
page. Separate entries also keep the ~745KB Firebase SDK out of the bundle every marketing
visitor downloads. Both properties are verified at build time, not assumed: the marketing
dependency closure contains no Firebase, and the two stylesheets are disjoint.

**The security position.** `firestore.rules` is the access control. The email allowlist in
`src/admin/config.ts` only hides the UI — anyone signed in to any Google account could call the
Firestore REST API with the public project ID. The rules pin a UID allowlist and validate every
field, enum, length and timestamp. 47 emulator-backed tests exercise the production rule text.

**What this rules out.** The marketing site stays a marketing site: no admin concern may enter
`src/components/` or `src/App.tsx`. `projects` is not wired to the public Work grid — that stays a
hand-curated array, because putting marketing content behind a database would undo the prerender
guarantee.

---

## 2026-08-16 — Timestamp rules accept the past so restore needs no rule relaxation

**Decision.** `create` accepts `createdAt <= request.time` and `updatedAt <= request.time` rather
than pinning both to `request.time`. `update` still freezes `createdAt` and pins `updatedAt` to
now.

**Reasoning.** Restoring a backup means writing historical timestamps. With both pinned, the only
way to restore was to deploy weakened rules for the duration of the run and trust the operator to
put the strict ones back — a window during which production validation is off, with no check
capable of detecting a relaxation left behind. Three rounds of review kept hardening that
procedure before the real answer surfaced: the rule was over-strict, not the procedure
under-defended.

A second, non-obvious consequence: because `update` still requires `updatedAt == request.time`, an
existing document *cannot* be overwritten with a historical `updatedAt`. `setDoc` on an existing
document is an update, not a create. That is why `scripts/restore-projects.mjs` validates, then
clears the collection, then creates — and why a re-run converges.

**Cost, accepted explicitly.** An owner account can backdate a timestamp. Cosmetic on a private
single-user tool, and a far better trade than a window with validation disabled.

---

## 2026-08-16 — Adopt CCOS 2.4, and keep the existing memory system as the authority

**Decision.** Install the CCOS 2.4 operating standard at `.ai/CCOS.md` and add a root
`CLAUDE.md` that imports it alongside `.ai/CLAUDE.md`. The existing `.ai/` files —
`CLAUDE.md`, `CONTEXT.md`, `decisions.md`, `backlog.md`, `sessions/` — are preserved unchanged
in substance. Where CCOS's generic defaults and this repository's rules disagree, the
repository's rules win.

**Reasoning.** This repo already had a working memory system using the same `.ai/` layout, but
hand-written rather than derived from any CCOS version. CCOS 2.4 §4 covers exactly this case
and says to merge rather than overwrite: preserve project-specific instructions that remain
valid, add only what is missing.

The naming collision was the one real problem. CCOS's tree wants `.ai/CLAUDE.md` for the
standard itself, but that path was already the project rules — the more valuable file. Putting
the standard at `.ai/CCOS.md` keeps both, and the separation is honest: standard versus
specifics.

**What this rules out.** CCOS does not authorize architecture changes. It is an operating
protocol, not a license to migrate the stack, add Firebase services, or reshape conventions
toward generic defaults.

**A process failure worth recording.** The upgrade was first attempted against a working copy
22 commits behind `origin/main`. Everything upstream — prerendering, the legal pages, the
crawler files, the consent banner, rate limiting, the rebuilt Work grid — was invisible, so
the session concluded "no CCOS present" and wrote a `CONTEXT.md` describing a site that no
longer existed. The push was rejected, which is the only reason it was caught. **Confirm
`git fetch` and branch position before reading repository state as current** — a clean
`git status` says nothing about whether the branch is behind. CCOS §8 "Confirm repository root
and Git state" means fetch, not just status.

---

## 2026-08-16 — Codex as the independent reviewer

**Decision.** Use Codex in the role CCOS §13 defines: independent reviewer and adversarial
challenger, not co-implementer. Claude stays the primary engineer and final decision-maker.
`codex-cli 0.147.0` was already installed system-wide and authenticated; the
`codex@openai-codex` plugin is enabled for this project.

**Reasoning.** The review gates in §14–§19 were unsatisfiable without it. This repo has a small
but genuinely security-relevant surface — a public unauthenticated endpoint, a rate limiter
that fails open, secrets that must never cross into the client bundle — and one reviewer who
did not write the code is worth more here than broader test coverage would be at this size.

**What this rules out.** Codex findings are recommendations, classified FIX / NO-CHANGE /
DEFER / DUPLICATE / FALSE POSITIVE, not authority. Claude and Codex must never edit this
working tree concurrently. Never claim Codex reviewed something it did not.

**The stop-time review gate is off.** Enabling it would force a fresh review before any session
can stop, taxing copy edits as heavily as Worker changes, which §14 explicitly exempts. Left
as a judgment call; see `backlog.md`.

---

## 2026-08-05 — Publish Terms of Service and Privacy Policy

**Decision.** Replace the seven-section placeholder at `/terms` with a 33-section document, and add a 21-section Privacy Policy at `/privacy`. Both are standalone HTML in `public/`, linked from the site footer and from each other, indexed, and listed in the sitemap.

**Reasoning.** The operator asked for terms that protect the company. Three clauses do most of the real work for this specific business: Terms Section 4 separates the site terms from client engagement agreements; Section 8 disclaims the third-party client marks the portfolio necessarily displays; Section 9 makes contact-form submissions expressly non-confidential, which is the protection that matters when a prospect emails an idea and later claims it was taken.

The Privacy Policy exists because the Terms could not close that gap. The contact form collects personal data, the Worker keys a rate limiter on IP, and there is at least one EU client, so GDPR is plausibly in scope.

**Position worth protecting.** The site sets no cookies, runs no analytics, and does no tracking, and the Policy says so plainly. Adding any analytics package makes Section 4 false and creates a consent-banner obligation.

**Stated plainly, not hedged:** neither document has been reviewed by counsel, and "ironclad" was not achievable. Liability caps cannot exclude fraud and, in most jurisdictions, gross negligence; the Terms concede this explicitly rather than overreaching, because a clause pretending to exclude everything is likelier to be struck. Outstanding legal items are in `backlog.md`.

---

## 2026-08-05 — Rotate the work grid instead of curating a fixed eight

**Decision.** `Work.tsx` draws 8 of 16 projects at random per page load, weighted so at least 6 are high-resolution and the double-width slot always is.

**Reasoning.** The operator wanted more work visible without lengthening the section, and wanted newly added clients to surface without re-curating. Rotation does that; the previously retired projects returned to the pool rather than being deleted.

**The non-obvious constraint** is that the site prerenders. Randomising during render would make the server and client markup disagree and break hydration, so the first render is deterministic and the shuffle runs after mount. Anyone editing this component needs to understand that before touching the render path.

**Weighting was added after observing the failure.** An unweighted draw put five 400×250 images on screen at once, which read worse than the curated set it replaced. `MIN_SHARP = 6` bounds it.

**Rules out** storing `span` per project. Span is positional, which is what keeps the three-row tiling intact for any draw.

---

## 2026-08-05 — Prerender the site at build time for search and AI discoverability

**Decision.** `npm run build` now runs a client build, an SSR build of `src/entry-server.tsx`, and `scripts/prerender.mjs`, which injects the rendered markup into `dist/index.html`. The client hydrates instead of mounting from scratch.

**Reasoning.** The built page shipped `<body><div id="root"></div></body>`. Google generally executes JavaScript, but the AI crawlers — GPTBot, ClaudeBot, PerplexityBot, CCBot — largely do not. The site was effectively invisible to them, which directly contradicted the goal of being findable through assistants. No amount of meta-tag work fixes an empty body.

**Why not a plugin.** `react-dom/server` is already present via `react-dom`, so this needs no new dependency, no headless browser, and no framework migration. The whole mechanism is one 40-line script.

**Consequences and hazards.**

- `src/main.tsx` calls `hydrateRoot` when the root already has children and `createRoot` otherwise. The fallback matters: `vite dev` serves an empty root.
- Anything rendered during the build must be SSR-safe. No `window` or `document` access during render — effects are fine, since they don't run server-side. `Footer` calls `new Date().getFullYear()`, which is evaluated at build time.
- `scripts/prerender.mjs` **throws** if the root div is missing or the render is under 1000 bytes, rather than silently shipping a blank page. Do not soften that.
- `npm run build:client` still exists for a client-only build.

**Also added:** canonical URL, Open Graph and Twitter cards with a 1200×630 `og-card.jpg`, schema.org `ProfessionalService` and `WebSite` JSON-LD including the full service catalog, `robots.txt` explicitly allowing AI crawlers, `sitemap.xml`, and `llms.txt`.

---

## 2026-08-05 — Reposition the site for technical evaluators

**Decision.** Rewrite the hero capability strip, hero lede, `01 / Services`, `03 / About` prose, and the `02 / Selected work` project set to lead with engineering rather than CMS product names.

**Reasoning.** The operator's stated goal was to convince technical evaluators (CTOs, technical founders) in the buying group. The site anchored on "WordPress · WooCommerce · LMS · Web apps," which prices the studio as an implementation shop, while Services simultaneously claimed "every layer of the stack" — a claim the capability strip undercut.

**Capabilities confirmed by the operator as genuinely deliverable**, and therefore safe to claim: headless / modern JS front-ends (React, TypeScript), custom application engineering, cloud infrastructure and CI/CD, AI/LLM feature work, and legacy application transformation. Nothing beyond this list may be claimed without checking first.

**Changes.**

- Hero strip: `TypeScript · React · Headless CMS · WooCommerce` / `Legacy modernization · AI integration · CI/CD`. The old "Goal oriented · Performance focused" was generic enough to appear on any agency site.
- Hero lede: leads with custom applications and names modernization; keeps the operator's own "Strategy first / No fluff" cadence.
- Services: 8 items became 9, reordered engineering-first, adding legacy modernization, headless front-ends, and AI integration. WordPress demoted into the headless entry.
- About: three paragraphs of agency boilerplate replaced. Retains three operator-approved claims — no account-manager layer, few concurrent projects, modernization as the common entry point.
- Work: curated from 6 to 8, leading with six platform projects.

**Headlines were deliberately left alone** in both About and Work. The operator kept the About headline when offered a rewrite; treat headlines as theirs unless they ask.

**Standing constraint.** `PRODUCT.md` principle #1 is "show, don't claim." Services now claims AI and modernization work, so `02 / Selected work` must carry visual evidence of it. Adding a capability claim without a matching project is a regression.

---

## 2026-08-05 — Rate limit the contact endpoint with Cloudflare's native binding

**Decision.** 3 submissions per minute per IP, enforced by the Workers rate-limiting binding declared in `worker/wrangler.toml`. Rejections return HTTP 429 with `Retry-After` and the error code `rate_limited`. No KV, no Turnstile.

**Reasoning.** Design exploration first landed on a layered scheme — 3/min burst, 10/hour sustained cap, and invisible Turnstile. The operator then constrained the work to "free, no added headaches, no complexity," which rules out anything needing provisioning: a KV namespace, a Turnstile site and key pair, or a new secret. The native binding requires none of those; it is declared entirely in config and costs nothing.

**Accepted trade-offs, explicitly.**

- **No sustained cap.** A bot pacing itself under 3/min can still drip mail into `hello@` indefinitely. This is the known hole.
- **No bot-quality control** beyond the existing honeypot. Turnstile was dropped, so a well-built bot that leaves the honeypot blank still gets through.
- **Per-colo counting.** The limit is enforced per Cloudflare edge location, not globally, so a geographically distributed attacker gets a higher effective ceiling.
- **Experimental binding.** It lives under `[[unsafe.bindings]]`; wrangler prints a warning on every run and the shape could change.

**Fail-open by design.** A limiter error is logged via `console.error` and the submission proceeds. Rationale: the failure cost is asymmetric — losing a real prospect costs far more than accepting a spam email during a rare outage.

**Placement.** The check sits after honeypot and field validation, so a visitor correcting a typo doesn't burn their budget on rejected attempts.

**Not ruled out permanently.** If spam materializes, the layered design is recorded in `backlog.md` and can be revisited.

---

## 2026-08-05 — Adopt `.ai/` structured memory and a README

**Decision.** Bootstrap `.ai/` (`CLAUDE.md`, `CONTEXT.md`, `decisions.md`, `backlog.md`, `sessions/`) and add a human-facing `README.md`.

**Reasoning.** The repository had no README and no working context. Product intent lived in `PRODUCT.md`, but the operational picture — how the contact form works end to end, where secrets live, what the deploy steps are, what is actually verified — existed only in the code.

**Split.** `README.md` is for humans and covers setup, build, deploy, and structure. `.ai/` holds working context, project-specific rules, decisions, and session history. Decisions and session logs do not go in the README.

---

## Contact form on a Cloudflare Worker + Resend, not Firebase _(reconstructed)_

**Decision.** The contact form posts to a standalone Cloudflare Worker (`creativoatwork-contact`) that calls the Resend REST API. Commit `879f567`.

**Reasoning (inferred).** The site is otherwise fully static and needs no Firebase runtime. A single Worker keeps the one dynamic endpoint off the Firebase billing surface and avoids pulling the Firebase SDK, a Functions runtime, and a Blaze-plan dependency into a static marketing site.

**Consequences.** Two deploy targets and two toolchains (`firebase-tools`, `wrangler`). The frontend and the endpoint are coupled only through the build-time `VITE_CONTACT_URL` — a Worker URL change requires a frontend rebuild and redeploy, not just a config edit.

**Rules out.** Adding Cloud Functions for the contact path. If a second dynamic endpoint appears, revisit deliberately rather than accreting endpoints in one Worker file.

---

## Firebase Hosting as a pure static host _(reconstructed)_

**Decision.** Deploy `dist/` to Firebase Hosting with an SPA rewrite, clean URLs, immutable asset caching, and baseline security headers. Commits `a6d595d`, `a1a5165`.

**Reasoning (inferred).** The site is a static bundle; Hosting provides CDN, TLS, and header control with no runtime.

**Consequences.** `cleanUrls` is what makes `public/terms.html` reachable at `/terms` — the Terms link depends on it. No Firebase project services are provisioned or expected.

---

## Tailwind 4, configured CSS-first _(reconstructed)_

**Decision.** Tailwind 4 via `@tailwindcss/vite`, with all design tokens in an `@theme` block in `src/index.css`. No `tailwind.config.js`. Commit `93af150`.

**Reasoning (inferred).** Tailwind 4's CSS-first configuration keeps tokens and the styles that consume them in one file, which suits a site whose design system is a small token set plus five typographic helpers.

**Consequences.** Tokens are consumed as `var(--color-*)`. Adding a JS config would split the source of truth and should be avoided.
