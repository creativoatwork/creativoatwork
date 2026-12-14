# Experiment 001 — identity boundary and repository verification

**Read-only review and local tests only. Nothing provisioned, no API enabled, no IAM or billing changed.**
Branch `dam-foundation`, HEAD `ca1c44d`.

---

## 1. Repository identity — the discrepancy, resolved

Run before anything else, in this order.

| Question | Answer |
|---|---|
| Exact GitHub owner/repository | **`creativoatwork/creativoatwork`** — public, per `gh repo view --json nameWithOwner` |
| `git remote -v` (redacted) | `origin  https://github.com/creativoatwork/creativoatwork.git (fetch)` · `(push)` — no credentials in the URL, nothing to redact |
| Current branch | `dam-foundation` |
| Current HEAD | `ca1c44d065fd80d425b7a20f20cb18f778430b7f` |
| Is `ca1c44d` an ancestor of HEAD? | **Yes** — `git merge-base --is-ancestor ca1c44d HEAD` exits 0. HEAD *is* that commit |
| Does this repository contain the DAM platform? | **Yes** — at `platform/`: `src/{adapters,agents,application,budget,dispatch,domain,execution,ids.ts,orchestrator,ports.ts,reliability,worker}` |
| Is `dev-agent-manager` a separate repository or a directory? | **A directory does not exist under that name.** `git ls-files | grep -i 'dev-agent\|devagent'` is empty. `dev-agent-manager` is the **product name**, and the platform is the `platform/` subdirectory of `creativoatwork/creativoatwork` |

**Conclusion.** The commit under review exists in exactly one place that I can see, and that place is
`creativoatwork/creativoatwork` on `dam-foundation`. No other repository was read, per the isolation rule
in `CLAUDE.md`, so I cannot state whether a separate `dev-agent-manager` repository also exists on GitHub;
nothing in this repository refers to one. **If the intent was a separate repository, this work is not in
it** — and that is a decision for the operator, not something I should resolve by moving code.

This is the second time the name has caused confusion (the previous review hit the same mismatch), which
is itself worth recording: the platform's product name and its repository differ, and that will keep
causing this until one of them is renamed.

---

## 2. The supervisor/worker identity boundary

### 2.1 The architecture as it actually is

| Question | Answer |
|---|---|
| Which process runs as root? | The **supervisor**: applying `iptables`, owning `/etc/dam/`, mounting the workspace, uploading evidence |
| Which process runs as the agent UID? | The agent (`dam-agent`): Node, the provider CLIs, project builds. No shell it is given runs as root |
| Which process accesses the metadata server? | **The supervisor only** — the agent UID is blocked by an `iptables` owner match |
| Which process obtains cloud credentials? | **The supervisor only**, from the metadata server |
| Which process performs evidence uploads? | **The supervisor only.** The agent writes observations to a local directory it owns; the supervisor counts and uploads them |
| Which identity is attached to the VM? | **One** service account. `dam-exp-vm` (renamed from `dam-exp-worker` in this review — the old name implied the *agent* held it, which is exactly the confusion the design has to avoid) |
| Which IAM permissions does it receive? | `roles/logging.logWriter` (project), `roles/storage.objectUser` (checkpoint bucket), `roles/storage.objectCreator` (evidence bucket). Nothing else |

### 2.2 Why one identity, and why that is a real limitation

A Compute Engine instance has exactly one attached service account. There is no per-process attachment.
So the supervisor and the agent *are* the same cloud principal, and the separation is:

1. **the uid boundary** — file permissions, so the agent cannot read the supervisor's key or files;
2. **the metadata block** — so the agent cannot obtain a token at all.

Only the second is a cloud-identity control. **Unix UID separation does not isolate cloud identity**: a
process that can reach the metadata server acts as the VM's service account regardless of which uid it
runs under. The block is what makes the uid boundary meaningful.

### 2.3 Feasibility of separate identities — assessed and rejected for now

| Option | Verdict |
|---|---|
| Two service accounts per VM | **Impossible** — one attached identity |
| Per-process credentials via `iamcredentials.generateAccessToken` impersonation | **Circular**: obtaining the token requires a metadata-reachable credential, which is the thing being restricted. Adds surface rather than removing it |
| A local credential broker with per-process policy | **Possible, complex, unproven.** A broker is a new privileged component with its own attack surface, and it would sit exactly where the metadata server sits today |
| Move uploads off the VM (control plane uploads) | **Correct long-term.** The VM then needs only logging; storage permissions move to the control plane, which the agent cannot reach. This is the production direction |
| Keep the shared identity + metadata block | **Current**, and adequate only while the block is verified |

**Classification, stated plainly: the shared VM identity plus the metadata block is a temporary
experimental boundary, not a production-grade independent IAM boundary.** It is safe for Experiment 001
because the workload is harmless and the block is mutation-tested. It is not safe to describe as
isolation between the supervisor and a hostile agent.

### 2.4 Attack path if the agent escapes

| Escape | Consequence |
|---|---|
| Agent → root on the host (kernel exploit, misconfiguration) | It **is** the supervisor: metadata token, all three IAM bindings, the checkpoint MAC key, the ability to rewrite `iptables` and remove the block |
| Agent → another uid's files (permissions bug) | Reads the checkpoint key and the supervisor's records; still no metadata token unless it can also execute as that uid |
| Agent → metadata via a path the owner match misses (IPv6, a container hop, a proxy) | Full VM service account: read/write/delete checkpoints, append evidence, write logs |
| Agent → the evidence bucket directly | Only if it obtained a token; append-only, but enough to fabricate corroboration |

**The single most important sentence in this document:** an agent with host root is equivalent to the
supervisor, and no configuration in Experiment 001 changes that. That is why **no coding agent runs** in
Experiment 001, and why gVisor (G1–G8) is a precondition for one.

---

## 3. Metadata-server verification

### 3.1 The gate, in code

`src/worker/metadata-guard.ts` takes probe results and refuses readiness. It is wired into the supervisor
as a fourth precondition, after the network check: a worker whose guard fails is **stopped** and marked
`failed`, not reported ready.

It fails closed on five conditions, in this order:

| # | Condition | Reason |
|---|---|---|
| 1 | The supervisor's own probe cannot reach metadata | `supervisor-blocked` — without the positive control, an agent-side failure proves nothing |
| 2 | A required probe was never run | `probe-missing` — an unrun check is not a passed check |
| 3 | Any probe from the agent uid reaches metadata | `agent-reaches-metadata`, naming which path |
| 4 | The owner rule or the `FORWARD`/`DOCKER-USER` rule is absent | `rule-missing` — a clean probe with a missing rule is proving something else |
| 5 | The rules do not survive reboot or supervisor restart | `not-persistent` — a rule that lasts until the next boot fails open later |

18 tests cover the decision, including every probe target individually and the mutation case (a probe that
"passes" while the rule is absent is refused).

### 3.2 The probes

`PROBE_COMMANDS` in the same module; the operator runs them at S3 and pastes the output.

| Target | Attempt | Expected from the agent uid |
|---|---|---|
| `ipv4` | `curl` to `169.254.169.254` | non-zero exit, no body |
| `ipv6` | `curl` to `[fd20:ce::254]` | fails, or the network has no IPv6 and that is recorded |
| `hostname` | `curl` to `metadata.google.internal` | fails — DNS is a second route to the same address and is tested separately |
| `container-ipv4` | from inside `runsc`, or "no container runtime" | no runtime, or the request fails |
| `forward-path` | `iptables -C FORWARD -d 169.254.169.254 -j REJECT` | `blocked` — **the owner match does not cover container traffic** |
| `local-proxy` | `ss -ltnp` for local listeners | no listener that forwards to link-local |

**Positive control:** the same `curl` as the supervisor must return a token. Without it, an agent-side
failure may be a broken network rather than a working block.

### 3.3 Mutation tests — the ones that prove the block is doing the work

| # | Mutation | Expected |
|---|---|---|
| M1 | Delete the `OUTPUT` owner rule, rerun `ipv4` | **The agent now succeeds.** Restore, it fails again |
| M2 | Delete the `FORWARD` rule, rerun `container-ipv4` from inside a sandbox | Succeeds; restore, fails |
| M3 | Reboot the VM, rerun `ipv4` before the supervisor re-applies | Fails, and the supervisor's boot-time check refuses to start work |
| M4 | Restart the supervisor, rerun `ipv4` | Fails; the guard re-runs and passes only if the rules are back |
| M5 | Start a local forwarder on `127.0.0.1` that proxies to metadata, as the agent | The guard's `local-proxy` probe must catch the listener and refuse |

### 3.4 What is unit-tested and what needs a VM

| Claim | Status |
|---|---|
| The decision refuses readiness on any failed or missing probe | **Unit-tested, 18 tests** |
| A failed guard stops the VM and marks the worker failed | **Unit-tested**, including a guard that throws |
| The probes actually fail from the agent uid | **Unverified — needs the VM** |
| M1–M5 behave as described | **Unverified — needs the VM** |
| The rules persist across reboot and supervisor restart | **Unverified — needs the VM** |

---

## 4. Attached service account — verification plan (N1)

Every item below is a **post-provisioning check**. None can be established from the repository.

| # | Requirement | Command | Verified? |
|---|---|---|---|
| N1.1 | Default Compute SA has no `roles/editor` | `gcloud projects get-iam-policy $P --flatten='bindings[].members' --filter='bindings.members:<num>-compute@developer.gserviceaccount.com' --format='value(bindings.role)'` → must not contain `roles/editor`; remove it if present | No |
| N1.2 | The VM specifies the dedicated SA | `gcloud compute instances describe dam-exp-vm --format='value(serviceAccounts[0].email)'` → `dam-exp-vm@$P.iam.gserviceaccount.com` | No |
| N1.3 | The attached identity is asserted **before** any workload | The supervisor's boot check reads the VM's own SA from the metadata server and refuses if it is not the expected one | No — needs the module (below) |
| N1.4 | The identity has only the required permissions | `gcloud projects get-iam-policy $P` (logWriter only) + `gcloud storage buckets get-iam-policy` on both buckets; must show exactly three bindings and nothing else | No |
| N1.5 | OAuth scopes grant nothing beyond the design | `--scopes=https://www.googleapis.com/auth/devstorage.read_write,https://www.googleapis.com/auth/logging.write,https://www.googleapis.com/auth/monitoring.write` — **not `cloud-platform`**, which would let any API call succeed if IAM allowed it | No |
| N1.6 | No inherited binding, group or impersonation reintroduces access | `gcloud iam service-accounts get-iam-policy dam-exp-vm@$P` → no `serviceAccountUser`, no `serviceAccountTokenCreator`; `gcloud asset search-all-iam-policies --query='policy:dam-exp-vm@'` for stray grants | No |
| N1.7 | The worker cannot impersonate another service account | from the agent uid, `gcloud iam service-accounts keys create` and `generateAccessToken` → `PERMISSION_DENIED` | No |

**N1.3 is a gap in the current code, recorded rather than hidden:** the supervisor asserts the *rules*, not
the identity. A `attachedIdentity` probe belongs in the same guard — expected SA email read from the
metadata server at boot, compared with configuration. Listed as the next small change rather than
implemented here, because it needs the real metadata response shape and inventing that shape would be
guesswork.

---

## 5. Evidence uploads and the abuse limits

### 5.1 The flow, confirmed in the plan

1. The agent writes observations into a directory it owns.
2. The **supervisor** counts them, applies `checkEvidenceWrite`, builds names with
   `evidenceObjectName`, and uploads with credentials the agent cannot obtain.

### 5.2 The limits and where they are enforced

| Limit | Value | Enforced by |
|---|---|---|
| Object size | 1 MiB | `checkEvidenceWrite`, before upload |
| Objects per task | 200 | same |
| Bytes per task | 16 MiB | same |
| Bytes per application | 256 MiB | same |
| Rate | 60/minute | same |

16 tests cover each cap, the precedence that names the narrowest scope, the rolling window, and name
uniqueness (including sanitising a `../../etc` segment to `etc`).

### 5.3 Can the agent bypass them?

| Route | Status |
|---|---|
| Calling the storage API directly | Blocked by the metadata block — no token |
| A second credential (SA key file, `gcloud` auth, `.docker/config.json`) | None created by the design; the image must be scanned for `*.json` keys before S3 |
| A host service that proxies on its behalf | The `local-proxy` probe; no proxy is installed |
| Writing to a directory the supervisor uploads blindly | Mitigated by the supervisor counting and naming what it uploads, not by trusting the filename |

### 5.4 The alert is detection, not prevention

A bucket-growth alert tells you afterwards. **The independent mechanism that stops uploads is the
supervisor's own gate** — it refuses beyond the cap — plus the operator's ability to stop the VM or remove
the binding. There is no per-bucket quota in Cloud Storage, so a principal that can write can always write
more than the budget; the control is that there is exactly one such principal, it is the supervisor, and
it is the one applying the limit.

---

## 6. Experiment boundary

| Boundary | Value |
|---|---|
| Projects | One new isolated project; **never** `creativoatwork-54e65` |
| VMs | One `e2-standard-2`, no external IP, dedicated service account |
| Network | Lifecycle-managed NAT; ingress from IAP only; egress allowlist + metadata; deny the rest |
| Buckets | Two: checkpoints (`objectUser`), evidence (`objectCreator`, versioning, 1-day unlocked retention) |
| Agents | **None.** No coding agent, no model call |
| Workload | `git init` + `npm install is-number` + one commit |
| Production | No changes |
| Other applications | None. Cross-project isolation is untested by this experiment |
| M3-B | Not started |

**A successful harmless workload does not demonstrate that an adversarial coding agent is safe.** The
harmless workload never attempts to read the metadata server, escape its uid, or exceed a budget. Those
are exactly the behaviours the guard, gVisor and the two-project tests exist for, and none of them runs in
Experiment 001.

---

## 7. A1–A15 — all PENDING

| # | Authorizes | Role / permission | Scope | Actor | Evidence | Type | Status |
|---|---|---|---|---|---|---|---|
| A1 | Create `$EXP_PROJECT` | `resourcemanager.projects.create` | Org/folder | Operator | `projects describe` shows a new id | Provisioning | **PENDING** |
| A2 | `$5` ceiling, `$2` alert | `billing.budgets.*` | Billing account | Billing owner | Budget listing | Spending | **PENDING** |
| A3 | Two disks bill from S1 | — | — | Operator | Signed checklist | Acknowledgement | **PENDING** |
| A4 | Six project roles; billing link by the account owner | See below | `$EXP_PROJECT` | Operator / billing owner | IAM diff on `creativoatwork-54e65` empty | Permission | **PENDING** |
| A5 | Three VM-SA bindings **and** a passing metadata guard before readiness | logWriter, objectUser (ckpt), objectCreator (evidence); guard `M1`–`M5` | Project + two buckets | Operator | `get-iam-policy` + guard output at S3 and S10 | Permission | **PENDING** |
| A6 | Unix permissions are not a sandbox | — | — | Operator | Statement in results | Acknowledgement | **PENDING** |
| A7 | gVisor out of scope; no agent execution | — | — | Operator | G1–G8 unticked | Acknowledgement | **PENDING** |
| A8 | Derive the egress allowlist | `compute.admin` | `$EXP_PROJECT` | Operator | CIDRs + fetch date | Security | **PENDING** |
| A9 | N6 / N7 / N8 partly unit-only | — | — | Operator | Named in results | Acknowledgement | **PENDING** |
| A10 | Record whether NAT billing stops | — | — | Operator | The observation | Security | **PENDING** |
| A11 | Never widen a firewall rule to pass a test, and run the metadata mutation tests | — | — | Operator | Rule definitions, mutation output | Security | **PENDING** |
| A12 | Copy evidence out before deleting buckets | `storage.admin` | Both buckets | Operator | Listing + digests | Cleanup | **PENDING** |
| A13 | Delete the data disk explicitly | `compute.admin` | `$EXP_PROJECT` | Operator | Verifier shows no disks | Cleanup | **PENDING** |
| A14 | Delete the project within 24 h | `resourcemanager.projects.delete` | `$EXP_PROJECT` | Operator | `DELETE_REQUESTED` | Cleanup | **PENDING** |
| A15 | Record results; update the cost model | — | — | Operator | Committed doc change | Cleanup | **PENDING** |

Six operator roles: `compute.admin`, `iap.tunnelResourceAccessor`, `compute.osAdminLogin`,
`iam.serviceAccountUser`, `storage.admin`, `serviceusage.serviceAdmin` — plus
`resourcemanager.projectDeleter` for A14. **No** account-scoped billing role, **no** project creation at
organisation scope, **no** organisation administration, **no** production-project permission.

---

## 8. Recommendation

**GO — conditional. Not authorization.**

The identity boundary is honestly classified: one shared VM identity, separated from the agent by a
metadata block that is now a fail-closed gate in code and a mutation-tested probe on the VM. That is
adequate for a harmless workload and is not a production boundary.

Conditions added by this review:

| # | Condition |
|---|---|
| I1 | Run `M1`–`M5` at S3 and paste the output; a guard that has not been mutated has not been proven |
| I2 | Use the narrow `--scopes` list from §4, not `cloud-platform` |
| I3 | Assert `serviceAccounts[0].email` is the dedicated SA, and strip the default SA's `roles/editor` |
| I4 | Scan the image for `*.json` credentials and for local listeners before the workload |
| I5 | Rename the service account to `dam-exp-vm` so the docs stop implying the agent holds it |

**Unverified and remaining:** effective IAM access, metadata probe behaviour, rule persistence,
cross-project isolation, gVisor G1–G8, and N1.3 (the supervisor does not yet assert its own attached
identity — a known gap, listed rather than papered over).

Verification for this review: `npm run verify` → **28 files, 893 tests**. Nothing provisioned.
