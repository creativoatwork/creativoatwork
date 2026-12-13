# Cost model — verified rates, itemized scenarios

Supersedes the estimates in this file's previous revision. Two numbers in that revision were wrong;
they are corrected in §1 rather than quietly replaced.

Prices below were read from the official pricing pages on **2026-12-13** and are quoted with their
units. They are still estimates: regional variation, sustained-use discounts applied as monthly
credits, and currency all move the final bill. **Nothing is provisioned.**

| Source | What was taken |
|---|---|
| [Cloud NAT pricing](https://cloud.google.com/nat/pricing) | Gateway per-VM hourly, NAT IP hourly, data processing |
| [Compute Engine VM instance pricing](https://cloud.google.com/compute/vm-instance-pricing) | E2 machine types |
| [Disk and image pricing](https://cloud.google.com/compute/disks-image-pricing) | pd-balanced, pd-standard, snapshots |
| [Network pricing](https://cloud.google.com/vpc/network-pricing) | External IPs, internet egress, intra-cloud transfer |
| Firestore, Cloud Run, Secret Manager, Cloud Storage, Logging | rates used below; re-verify before committing spend |

## 1. Corrections to the previous revision

| Item | Was | Is | Why it matters |
|---|---|---|---|
| Standard snapshot storage | $0.026/GiB-month | **$0.05/GiB-month** | $0.026 is the *archive* snapshot rate, which has a 90-day minimum and retrieval charges |
| Idle disk | 80 GiB → $8.00/month | **40 GiB → $4.00/month** (recommended config) | 20 GiB boot was generous; 10 GiB holds the OS and three agent CLIs |
| Static external IP on a stopped VM | not considered | **$0.005/hour = $3.65/month** | Google counts a static IP attached to a stopped instance as *in use*, so it keeps billing |
| Cloud NAT on a stopped VM | assumed absent | **conservatively assumed present** | The pricing model is per VM "using the gateway"; a stopped VM's status is ambiguous, so the design removes the ambiguity (§2) |

The NAT hourly rate correction from the previous revision stands: `$0.0014` per VM per hour, not
`$0.044` (that is the rate above 32 VMs).

## 2. Verified: what a stopped VM still costs

A stopped Compute Engine instance is not a deleted one. The distinction matters because the idle
floor — the number to approve — is exactly this list.

| Resource | Charged while the VM is stopped? | Rate | Verified from |
|---|---|---|---|
| Boot and data persistent disks | **Yes** — provisioned space is billed until the disk is deleted | pd-balanced $0.10/GiB-month | Disk pricing: "Provisioned disk space includes all used and unused space… you are billed for that entire disk space… until you relinquish it" |
| Standard snapshots | **Yes** | $0.05/GiB-month, compressed and incremental | Snapshot pricing; only changed data is charged |
| **Static** external IPv4 attached to the VM | **Yes** — $3.65/month | $0.005/hour | Network pricing: a static IP is "in use if it is associated with a VM instance whether the instance is running or stopped" |
| **Ephemeral** external IPv4 | **No** — released on stop | — | Network pricing: "released… when the instance is stopped or deleted" |
| Cloud NAT gateway | **Assumed yes; ambiguous** | $0.0014/hour per assigned VM | See below |
| Cloud NAT external IP | **Assumed yes while the gateway exists** | $0.005/hour | NAT pricing lists the IP as part of the gateway's cost |
| Internet egress | No, because no traffic | $0.12/GiB | Network pricing |
| vCPU and memory | **No** | — | Compute pricing: "if an instance is idle but still RUNNING, it will be charged for uptime" — stopped means no uptime |
| Secret Manager versions | Yes, independent of the VM | $0.06/version-month | Secret Manager pricing |
| Firestore storage and operations | Yes, independent of the VM | free tier per project, then per-operation | Firestore pricing |
| Logs already ingested | Yes, retained logs are storage | 50 GiB/month free per account, then $0.50/GiB | Cloud Logging pricing |
| Artifacts in Cloud Storage | Yes | $0.020/GiB-month | Cloud Storage pricing |
| Monitoring and alerting | No charge at this volume | free tier | — |

### 2.1 The Cloud NAT question

The pricing page bills a gateway at "$0.0014 × the number of VM instances that are using the gateway"
and counts "VM instances that get a NAT assignment". A stopped VM generates no traffic, but the NAT
configuration is declarative over the subnet, so whether the assignment persists is not stated on the
page.

**The architecture resolves this by construction rather than by assumption: the NAT gateway is part of
the VM lifecycle — created when the worker starts and deleted when it stops.** Then the question
cannot arise, the NAT IP charge disappears too, and the only cost of a stopped worker is disk and
snapshot.

The cost is operational: a few seconds added to startup, and a new failure mode where the VM is up but
has no egress. That failure is visible — every gate that needs the network fails with a clear error —
and it is cheaper than paying ≈ $4.67/month per idle application forever on an assumption.

If lifecycle-managed NAT proves unreliable in M3-B, the fallback is to keep the gateway and pay the
per-VM rate; the estimate in §4 assumes lifecycle management and §4.1 shows the difference.

### 2.2 Can a worker operate securely without a persistent external IP?

Yes, and it should:

- **No external IP at all** (`--no-address`), with egress through NAT. Inbound is impossible because
  there is no address to route to.
- **An ephemeral IP would also be acceptable** security-wise if the firewall denies all ingress, and it
  is free while the VM is stopped. It is not recommended: it makes the instance addressable, and the
  only benefit is avoiding Cloud NAT, which costs cents at this scale.
- **A static IP is actively bad here**: it costs $3.65/month while the worker is stopped, and it
  creates a stable address for an attacker to probe. Nothing in the design needs one.

**Cheapest configuration that preserves security: no external IP, lifecycle-managed NAT, allowlisted
egress, deny-all ingress.** That is what §4 prices.

## 3. Rates used

| Resource | Rate | Unit |
|---|---|---|
| `e2-standard-2` (2 vCPU, 8 GiB) | $0.0670 | per hour, while running |
| `e2-standard-4` (4 vCPU, 16 GiB) | $0.134 | per hour, while running |
| `e2-highcpu-2` (2 vCPU, 2 GiB) | $0.0495 | per hour — cheaper, too little memory for builds |
| pd-balanced | $0.10 | GiB-month |
| pd-standard | $0.04 | GiB-month (30 GiB-month free per **account**) |
| Standard snapshot | $0.05 | GiB-month, compressed, incremental |
| Cloud NAT gateway | $0.0014 | per VM per hour |
| Cloud NAT IP | $0.005 | per hour |
| NAT data processing | $0.045 | per GiB |
| Internet egress, North America | $0.12 | per GiB after 1 GiB/account free |
| Cloud Run | $0.000024 / $0.0000025 | per vCPU-second / GiB-second |
| Cloud Scheduler | $0.10 | per job-month |
| Secret Manager | $0.06 | per version-month (6 free per account) |

**Recommended per-application configuration:** `e2-standard-2`, 10 GiB boot + 30 GiB data
(pd-balanced, 40 GiB total), one weekly standard snapshot (≈ 12 GiB compressed), no external IP,
lifecycle-managed NAT.

## 4. Itemized infrastructure cost

Hours per month: **low 30 h** (1 h/day), **moderate 120 h** (4 h/day), **high 480 h** (16 h/day).
All costs are per application unless stated.

### 4.1 One application

| Line | Calculation | Low | Moderate | High |
|---|---|---|---|---|
| VM `e2-standard-2` | $0.0670 × 30 / 120 / 480 h | $2.01 | $8.04 | $32.16 |
| Boot disk 10 GiB pd-balanced | 10 × $0.10 | $1.00 | $1.00 | $1.00 |
| Data disk 30 GiB pd-balanced | 30 × $0.10 | $3.00 | $3.00 | $3.00 |
| Standard snapshot, 12 GiB compressed, 1 retained | 12 × $0.05 | $0.60 | $0.60 | $0.60 |
| External IP | none allocated | $0.00 | $0.00 | $0.00 |
| Cloud NAT gateway | $0.0014 × 30 / 120 / 480 h | $0.04 | $0.17 | $0.67 |
| Cloud NAT IP | $0.005 × 30 / 120 / 480 h | $0.15 | $0.60 | $2.40 |
| NAT data processing | 3 / 15 / 60 GiB × $0.045 | $0.14 | $0.68 | $2.70 |
| Internet egress | 0 / 2 / 11 billable GiB × $0.12 | $0.00 | $0.24 | $1.32 |
| Cloud Storage artifacts | 2 GiB × $0.02 | $0.04 | $0.04 | $0.04 |
| Secret Manager | 5 versions × $0.06 (free tier may zero this) | $0.30 | $0.30 | $0.30 |
| Firestore (application project) | inside the free tier | $0.00 | $0.00 | $0.00 |
| Logging and monitoring | inside the 50 GiB shared free tier | $0.00 | $0.00 | $0.00 |
| **Application subtotal** | | **$7.28** | **$14.67** | **$44.19** |
| DAM control plane (shared, counted once) | Cloud Run $0.21 + Scheduler $0.10 + Secrets $0.12 | $0.43 | $0.43 | $0.43 |
| **Infrastructure total** | | **$7.71** | **$15.10** | **$44.62** |

### 4.2 Five applications

| Line | Calculation | Low | Moderate | High |
|---|---|---|---|---|
| VM | $0.0670 × h × 5 | $10.05 | $40.20 | $160.80 |
| Boot disks | 10 GiB × $0.10 × 5 | $5.00 | $5.00 | $5.00 |
| Data disks | 30 GiB × $0.10 × 5 | $15.00 | $15.00 | $15.00 |
| Snapshots | 12 GiB × $0.05 × 5 | $3.00 | $3.00 | $3.00 |
| External IP | none | $0.00 | $0.00 | $0.00 |
| NAT gateways | $0.0014 × h × 5 | $0.21 | $0.84 | $3.36 |
| NAT IPs | $0.005 × h × 5 | $0.75 | $3.00 | $12.00 |
| NAT processing | GiB × $0.045 × 5 | $0.68 | $3.38 | $13.50 |
| Internet egress | billable GiB × $0.12 × 5 | $0.00 | $1.20 | $6.60 |
| Artifacts | 2 GiB × $0.02 × 5 | $0.20 | $0.20 | $0.20 |
| Secret Manager | 25 versions × $0.06 (6 free) | $1.50 | $1.50 | $1.50 |
| Firestore | 5 projects, free tier each | $0.00 | $0.00 | $0.00 |
| Logging | shared free tier | $0.00 | $0.00 | $0.00 |
| **Applications subtotal** | | **$36.39** | **$73.32** | **$220.96** |
| DAM control plane | | $0.43 | $0.43 | $0.43 |
| **Infrastructure total** | | **$36.82** | **$73.75** | **$221.39** |

### 4.3 Ten applications

| Line | Calculation | Low | Moderate | High |
|---|---|---|---|---|
| VM | $0.0670 × h × 10 | $20.10 | $80.40 | $321.60 |
| Boot disks | 10 GiB × $0.10 × 10 | $10.00 | $10.00 | $10.00 |
| Data disks | 30 GiB × $0.10 × 10 | $30.00 | $30.00 | $30.00 |
| Snapshots | 12 GiB × $0.05 × 10 | $6.00 | $6.00 | $6.00 |
| External IP | none | $0.00 | $0.00 | $0.00 |
| NAT gateways | $0.0014 × h × 10 | $0.42 | $1.68 | $6.72 |
| NAT IPs | $0.005 × h × 10 | $1.50 | $6.00 | $24.00 |
| NAT processing | GiB × $0.045 × 10 | $1.35 | $6.75 | $27.00 |
| Internet egress | billable GiB × $0.12 × 10 | $0.00 | $2.40 | $13.20 |
| Artifacts | 2 GiB × $0.02 × 10 | $0.40 | $0.40 | $0.40 |
| Secret Manager | 50 versions × $0.06 (6 free) | $3.00 | $3.00 | $3.00 |
| Firestore | 10 projects, free tier each | $0.00 | $0.00 | $0.00 |
| Logging | shared free tier | $0.00 | $0.00 | $0.00 |
| **Applications subtotal** | | **$72.77** | **$146.63** | **$441.92** |
| DAM control plane | | $0.43 | $0.43 | $0.43 |
| **Infrastructure total** | | **$73.20** | **$147.06** | **$442.35** |

### 4.4 Idle floor — every VM stopped

| Line | 1 app | 5 apps | 10 apps |
|---|---|---|---|
| Disks, 40 GiB pd-balanced | $4.00 | $20.00 | $40.00 |
| Snapshots, 12 GiB | $0.60 | $3.00 | $6.00 |
| Secret versions | $0.30 | $1.50 | $3.00 |
| NAT | $0.00 (lifecycle-managed) | $0.00 | $0.00 |
| Artifacts | $0.04 | $0.20 | $0.40 |
| Control plane | $0.43 | $0.43 | $0.43 |
| **Total** | **$5.37** | **$25.13** | **$49.83** |

**This is the number to approve.** It is what the platform costs when nobody is working, and it is
almost entirely disk.

If NAT is left permanently provisioned instead of lifecycle-managed, add ≈ $4.48/month per application
at low usage (gateway $0.04 + IP $0.15 becomes $4.67), which raises the idle floor by $4.67 per
application — the single largest difference between the two NAT designs.

## 5. AI model and API cost — itemized separately

Infrastructure is not where the money is. Model spend is modelled on **tokens per task**, priced at
rates **the operator must supply**: the platform's pricing table starts empty precisely so nobody
inherits an invented number.

### 5.1 Assumed rates and token counts

Rates are placeholders, not vendor quotes. They exist to make the arithmetic inspectable.

| Step | Model | Input tokens | Output tokens | Rate in / out (per million) | Cost per call |
|---|---|---|---|---|---|
| Implement | DeepSeek | 45,000 | 9,000 | $0.28 / $1.10 | $0.0225 |
| Review | Codex | 35,000 | 3,000 | $1.25 / $10.00 | $0.0738 |
| Verify (half the tasks) | Claude | 28,000 | 4,000 | $3.00 / $15.00 | $0.1440 → **$0.0720** amortised |
| **First attempt** | | | | | **$0.1683** |
| **With a 1.8× correction loop** | | | | | **$0.3029** |

Rounded to **$0.30 per task**. The 1.8× multiplier reflects that roughly 40% of tasks in a real
repository need one correction cycle; it is an assumption, and the ledger will replace it with
measured values as soon as real work runs.

### 5.2 Model spend by scenario

| Applications | Tasks/month | Low (90/app) | Moderate (300/app) | High (900/app) |
|---|---|---|---|---|
| 1 | 90 / 300 / 900 | $27 | $91 | $273 |
| 5 | 450 / 1,500 / 4,500 | $136 | $454 | $1,363 |
| 10 | 900 / 3,000 / 9,000 | $273 | $908 | $2,726 |

### 5.3 Why these numbers should be treated as a ceiling, not a forecast

The routing table deliberately skips models where they add nothing:

| Task risk | Implement | Review | Verify |
|---|---|---|---|
| Trivial (docs, typo, config value) | DeepSeek | none | deterministic gates only |
| Standard | DeepSeek | Codex | optional |
| High (auth, money, migrations) | DeepSeek | Codex | Claude, always |

A fleet that reviews every documentation change would spend roughly 2.4× the figure above for no
improvement in quality. The lever is routing, not price negotiation.

## 6. Total cost — infrastructure plus models

| Scenario | Infra | Models | **Total** |
|---|---|---|---|
| 1 app, low | $7.71 | $27 | **$35** |
| 1 app, moderate | $15.10 | $91 | **$106** |
| 1 app, high | $44.62 | $273 | **$318** |
| 5 apps, low | $36.82 | $136 | **$173** |
| 5 apps, moderate | $73.75 | $454 | **$528** |
| 5 apps, high | $221.39 | $1,363 | **$1,584** |
| 10 apps, low | $73.20 | $273 | **$346** |
| 10 apps, moderate | $147.06 | $908 | **$1,055** |
| 10 apps, high | $442.35 | $2,726 | **$3,168** |

Model spend is **78–96%** of the total in every scenario. Infrastructure optimisation is real and
small; routing discipline is the only lever that matters at scale.

## 7. Free tier — what multiplies across projects and what does not

| Allowance | Scope | Multiplies per project? |
|---|---|---|
| Firestore 50k reads / 20k writes / 20k deletes per day | **per project** | **Yes** |
| 1 e2-micro instance | per **billing account** | No |
| 30 GiB-month pd-standard | per **billing account** | No |
| Cloud Run vCPU- and GiB-seconds, 2M requests | per **billing account** | No |
| 3 Cloud Scheduler jobs | per **billing account** | No |
| 6 Secret Manager versions, 10k accesses | per **billing account** | No |
| 50 GiB logging | per **billing account** | No |
| 1 GiB internet egress | per **billing account** | No |

Only Firestore multiplies. Treating every line as per-project would understate cost by roughly the
fleet size.

## 8. Review of the $8 idle estimate and what replaced it

The $8 came from **80 GiB pd-balanced**: a 20 GiB boot disk and a 60 GiB data disk. The arithmetic was
right; the sizing was not examined.

| Configuration | Idle/month | Assessment |
|---|---|---|
| 20 GiB boot + 60 GiB data, pd-balanced (previous) | $8.00 | More headroom than the workload needs |
| **10 GiB boot + 30 GiB data, pd-balanced (recommended)** | **$4.00** | OS + three agent CLIs on boot; repo, `node_modules` and caches on data |
| 10 GiB boot pd-balanced + 30 GiB data pd-standard | $2.20 | Halves it again, but 30 GiB of pd-standard gives ≈ 45 write IOPS — painful for `npm install` |
| 10 GiB boot + 30 GiB data, pd-balanced, snapshotted and deleted after 30 days idle | ≈ $0.90 | Snapshot of ≈ 12 GiB compressed × $0.05, plus $0.019/GiB retrieval on restore |

**Recommendation.** Adopt the 40 GiB configuration now: it halves the floor with no functional change.
Treat snapshot-and-delete as an *archive* policy for applications idle for weeks, not a default —
restoring costs 2–5 minutes and adds a failure mode, and the saving is $3.10/month per dormant
application.

40 GiB is workable but not generous. A Playwright-heavy stack (Chromium plus its dependencies) should
use 10 + 50 GiB, adding $2.00/month. That is a per-application setting, not a platform default.

## 9. Recommendations that follow from this model

1. **Adopt 40 GiB disks** (10 boot + 30 data, pd-balanced). Halves the idle floor.
2. **Never allocate an external IP.** A static one costs $3.65/month while the worker is stopped and
   buys nothing; an ephemeral one contradicts "no inbound surface".
3. **Make NAT part of the VM lifecycle.** It removes the stopped-VM ambiguity, saves ≈ $4.5/month per
   idle application, and its failure mode is visible.
4. **Keep one weekly snapshot, seven retained.** ≈ $0.60/month buys recovery from a corrupted
   workspace, which is cheaper than a lost day of agent work.
5. **Tune the idle timeout before tuning anything else.** At 30 h/month the VM is only 27% of the
   application's cost; at 120 h it is 55%. The timeout decides which row you are in.
6. **Do not buy commitments yet.** Sustained-use discounts are applied as credits automatically; a
   one-year commitment on an architecture still being measured is a bet, not a saving.
7. **Set the monthly ceiling at twice the moderate estimate** for the first month — enough headroom for
   a genuine workload, tight enough that a runaway loop is caught by the fleet guard rather than by
   surprise.

## 10. How to verify these numbers before spending

1. Create one project, one VM, one disk of 40 GiB. Stop the VM. Read the bill after 24 hours: the disk
   line must appear and the vCPU line must not.
2. Start it for two hours; confirm the `e2-standard-2` line at $0.0670/hour and the NAT per-VM line.
3. Delete the NAT and stop the VM; confirm the NAT lines disappear. If they do not, the gateway was
   counting a stopped VM, which is exactly the ambiguity §2.1 removes.
4. Add a static IP to a stopped VM for an hour and confirm the $0.005/hour charge — this is the
   mistake the recommendation exists to prevent.
5. Take one snapshot and compare its billed size against the disk's used bytes: compression is why the
   snapshot line is smaller than 40 GiB × $0.05.
6. Configure real model rates, run one task, and compare the ledger's `costMicros` with the provider's
   invoice line.
