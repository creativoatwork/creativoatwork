# Cost model — one stopped-by-default VM per application

Every number here is an estimate with stated assumptions. **Nothing is provisioned.** Prices change,
discounts are applied as credits after the fact, and a figure that looks precise is still an estimate.

Sources and dates:

| Source | Read |
|---|---|
| [Cloud NAT pricing](https://cloud.google.com/nat/pricing) | 2026-12-13 |
| [Compute Engine VM instance pricing](https://cloud.google.com/compute/vm-instance-pricing) | 2026-12-13 |
| Firestore, Cloud Run, Secret Manager, Cloud Storage pricing pages | rates used below; verify before committing spend |

`REFERENCE_VM_PRICING` in `src/budget/fleet.ts` carries the VM rates with a version and the date they
were read, so the document and the code cannot drift apart silently.

## 1. Correction: Cloud NAT is far cheaper than earlier documents claimed

The M3-A estimate used **$0.044/hour** for a NAT gateway. That is the rate for gateways serving **more
than 32 VMs**. For up to 32:

| Component | Rate |
|---|---|
| NAT gateway | **$0.0014 per hour per VM using it** |
| NAT external IP | $0.005 per hour per address |
| Data processing | $0.045 per GiB, inbound and outbound |
| Internet egress | $0.12/GiB (separate, after the free allowance) |

So one NAT gateway serving one VM costs about **$4.67/month** at 24/7, not $32. Two consequences:

1. **NAT is no longer the dominant fixed cost. Persistent disk is.**
2. NAT can reasonably stay provisioned for simplicity; lifecycle-managing it saves ≈ $4.5/month per
   idle application, which only matters at ten applications.

Earlier documents said NAT dominated. They were wrong, and this is the correction.

## 2. Assumptions

| Assumption | Value |
|---|---|
| Month | 730 hours |
| Region | `us-central1` |
| Worker machine | `e2-standard-2` (2 vCPU, 8 GiB) |
| Worker disk | 20 GiB boot + 60 GiB data, `pd-balanced` = 80 GiB |
| Idle state | VM stopped, disk retained, NAT provisioned |
| NAT | lifecycle-managed: exists only while the VM runs |
| Artifacts | 2 GiB per application |
| App secrets | 5 versions per application |
| Model spend | **excluded from infrastructure tables**, estimated separately in §6 |
| Usage tiers | low = 1 h/day (30 h/mo), moderate = 4 h/day (120 h/mo), high = 16 h/day (480 h/mo) |

Rates used (on-demand list, `us-central1`):

| Resource | Rate |
|---|---|
| `e2-standard-2` | $0.0671/h |
| `e2-standard-4` | $0.1342/h |
| `e2-medium` | $0.0335/h |
| `pd-balanced` | $0.10/GiB-month |
| Snapshot (standard) | $0.026/GiB-month |
| Cloud Storage (regional) | $0.020/GiB-month |
| Secret Manager | $0.06 per version-month, $0.06 per 10k accesses |
| Cloud Run | $0.000024 per vCPU-second, $0.0000025 per GiB-second |
| Cloud Scheduler | $0.10 per job-month |
| Logging | 50 GiB/month free, then $0.50/GiB |

## 3. Per-application cost

| Line | Low (30 h) | Moderate (120 h) | High (480 h) |
|---|---|---|---|
| VM `e2-standard-2` | $2.01 | $8.05 | $32.21 |
| Disk 80 GiB `pd-balanced` | $8.00 | $8.00 | $8.00 |
| NAT gateway + IP | $0.19 | $0.77 | $3.07 |
| NAT data processing (3/15/60 GiB) | $0.14 | $0.68 | $2.70 |
| Artifacts 2 GiB | $0.04 | $0.04 | $0.04 |
| Secret versions | $0.30 | $0.30 | $0.30 |
| **Per application** | **$10.68** | **$17.84** | **$46.32** |

The disk is 75% of a low-usage application's cost. Stopping the VM does not stop the disk.

If NAT is left provisioned 24/7 instead of lifecycle-managed, add ≈ $4.48/month per application at low
usage, ≈ $3.90 at moderate, ≈ $1.60 at high.

## 4. DAM control plane

Shared across every application, and small:

| Line | Monthly |
|---|---|
| Cloud Run (≈ 43,200 ticks, each ~0.2 vCPU-s) | $0.21 (inside the free vCPU-second allowance) |
| Cloud Scheduler (one job) | $0.10 |
| Secret versions (2) | $0.12 |
| Firestore (well inside 50k reads / 20k writes per day) | $0 |
| Logging, monitoring, alerts | $0 (free tiers) |
| **Total** | **≈ $0.45** |

Even at ten applications the control plane stays under a dollar: it schedules, it does not execute.

## 5. Scenarios — 1, 5 and 10 applications

### Infrastructure only

| Applications | Low | Moderate | High |
|---|---|---|---|
| 1 | $11 | $18 | $47 |
| 5 | $54 | $89 | $232 |
| 10 | $108 | $179 | $464 |

### Idle floor (every VM stopped, disks retained)

| Applications | Monthly |
|---|---|
| 1 | $8.30 |
| 5 | $41.50 |
| 10 | $83.00 |

This is the number to approve as the "we are not doing anything" baseline. It is dominated by disks at
$8 per application.

### With AI model spend (§6)

| Applications | Low | Moderate | High |
|---|---|---|---|
| 1 | **$33** | **$93** | **$272** |
| 5 | **$164** | **$464** | **$1,357** |
| 10 | **$333** | **$929** | **$2,714** |

**Model spend is 60–90% of the total at every tier.** Infrastructure optimization is worth doing, but it
is not where the money is.

## 6. AI model spend

Per-task estimate, with the shape of a real task:

| Step | Model | Tokens in/out | Rate assumption | Cost |
|---|---|---|---|---|
| Implement | DeepSeek | 40k / 8k | $0.27 / $1.10 per million | $0.020 |
| Review | Codex | 30k / 2k | $1.25 / $10.00 per million | $0.058 |
| Verify (≈ half of tasks) | Claude | 25k / 3k | $3.00 / $15.00 per million | $0.060 |
| **Per task, first attempt** | | | | **≈ $0.14** |
| With a correction loop (×1.8) | | | | **≈ $0.25** |

Rates are placeholders. **The platform does not invent prices**: the pricing table starts empty, an
unpriced provider records `costMicros: null`, and a cost ceiling over unpriced usage is refused rather
than silently unenforced. An operator supplies real rates with a source before any ceiling means
anything.

Task volume per application:

| Tier | Tasks/day | Tasks/month | Model spend |
|---|---|---|---|
| Low | 3 | 90 | $22 |
| Moderate | 10 | 300 | $75 |
| High | 30 | 900 | $225 |

The lever that matters is **not calling models that are not needed**. The routing already supports it:

| Task risk | Implement | Review | Verify |
|---|---|---|---|
| Trivial (docs, typo, config) | DeepSeek | — | deterministic gates |
| Standard | DeepSeek | Codex | optional |
| High (auth, money, migrations) | DeepSeek | Codex | Claude, always |

Dropping the review on trivial tasks and the verification on standard ones is worth more than every
infrastructure saving in this document combined.

## 7. Machine sizing

| Machine | vCPU / GiB | Verdict |
|---|---|---|
| `e2-micro` | 2 shared / 1 | **No.** Free tier, but cannot run a Node install. A connectivity probe at best. |
| `e2-small` | 2 shared / 2 | Marginal. TypeScript builds on a shared core are slow and variable. |
| `e2-medium` | 2 shared / 4 | Cheap, but shared-core bursting makes build times unpredictable. Acceptable for docs-only repositories. |
| **`e2-standard-2`** | **2 dedicated / 8** | **Default.** Handles TS builds, linting, unit tests and one agent run comfortably. |
| `e2-standard-4` | 4 dedicated / 16 | Needed for Playwright suites: each Chromium instance is ~1–2 GiB and the runner wants headroom. |

Recommendation: `e2-standard-2` per application, `e2-standard-4` for applications whose stack includes
browser tests. Both are stopped when idle, so the difference at low usage is ~$1/month.

## 8. Stopped, deleted or recreated?

| Approach | Idle cost/mo | Resume time | Risks | Complexity |
|---|---|---|---|---|
| **Stop, retain disk** (recommended default) | **$8.00** | 30–60 s | disk grows unbounded if unwatched | lowest |
| Snapshot, then delete | $2.08 (snapshot of 80 GiB) | 2–5 min | restore failure; snapshot drift; a lost in-flight attempt | medium |
| Delete, recreate from image each task | $2.08 + image maintenance | 3–6 min, plus a cold `node_modules` | slowest agent runs; every task pays download cost | medium |

**Recommendation.** Stop and retain by default: the workspace cache is what makes an agent fast, and
30–60 s beats 5 minutes on every task. Add one policy on top — *an application idle for 30 days is
snapshotted and its disk deleted* — which turns the floor from $8 to $2.08 for dormant applications
while keeping active ones fast.

Do not delete a disk at shutdown. Deletion is an explicit operator action, and the shutdown sequence in
`worker/shutdown.ts` has no path to it.

## 9. Free tier — what multiplies and what does not

| Allowance | Scope | Multiplies per project? |
|---|---|---|
| Firestore 50k reads / 20k writes / 20k deletes per day | **per project** | Yes |
| 1 e2-micro instance | per **billing account** | **No** |
| Cloud Run vCPU-seconds, GiB-seconds, 2M requests | per **billing account** | **No** |
| 3 Cloud Scheduler jobs | per **billing account** | **No** |
| 6 Secret Manager active versions, 10k accesses | per **billing account** | **No** |
| 50 GiB logging | per **billing account** | **No** |

So the Firestore line is genuinely free per application, and everything else is a single shared
allowance. A model that assumed free tiers multiply would understate cost by roughly the size of the
fleet.

## 10. What would change these numbers

| Change | Effect |
|---|---|
| Spot VMs | Up to 91% off compute; preemption can waste a phase. Only after checkpointing is proven under real preemption. |
| Idle timeout tuning | Longer timeouts batch work into fewer boots; shorter timeouts cut idle minutes. Measure boot time before choosing. |
| Snapshot-and-delete after 30 days | Cuts the idle floor from $8 to $2.08 per dormant application. |
| Lifecycle-managed NAT | Saves ≈ $4.5/month per application at low usage; adds a delete/create step that can fail. |
| Cheaper models for trivial tasks | The largest single lever available, and free of cloud complexity. |

## 11. How to verify before committing

1. Create one project and one VM; run one task; read the actual bill for 24 hours.
2. Compare the NAT line against §1 — the per-VM rate is the one that surprises people in both
   directions.
3. Confirm the disk line: 80 GiB `pd-balanced` should appear at ≈ $0.27/day whether or not the VM ran.
4. Configure real model prices in the budget policy and confirm `costMicros` is non-null on a usage row.
5. Only then set a monthly ceiling, and watch it refuse a VM start on purpose.
