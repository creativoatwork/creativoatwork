/**
 * Fleet cost controls.
 *
 * Budgets already bound an *application's* spend. This bounds the *fleet*: how many VMs may run at
 * once, and how much the whole platform may spend in a month.
 *
 * Two facts shape the design:
 *
 * - **Google Cloud budgets are alerts, not caps.** A billing budget notifies; it does not stop
 *   anything. Enforcement therefore has to live here, before a VM is started, because starting a VM
 *   is the moment money begins to accrue.
 * - **Prices are configuration.** The default price table is empty, and an unpriced machine type
 *   yields `null`, not zero — the same rule as model pricing, for the same reason.
 */

export interface VmPrice {
  /** Machine type as Compute Engine names it, e.g. `e2-standard-2`. */
  readonly machineType: string;
  /** Micro-USD per hour, integer. */
  readonly hourlyMicros: number;
}

export interface VmPricing {
  readonly version: string;
  readonly source: string;
  /** ISO date the rates were read from the pricing page. */
  readonly verifiedOn: string;
  readonly prices: readonly VmPrice[];
}

/**
 * Reference on-demand rates, `us-central1`.
 *
 * These exist so the cost document and the code agree, not so they can be trusted silently. Verify
 * with the pricing calculator before committing spend: rates change, regions differ, and sustained-use
 * discounts are applied as credits after the fact rather than at list price.
 */
export const REFERENCE_VM_PRICING: VmPricing = {
  version: 'gcp-uscentral1-2026-12-13',
  source: 'Compute Engine VM instance pricing page; E2 on-demand, us-central1',
  verifiedOn: '2026-12-13',
  prices: [
    { machineType: 'e2-micro', hourlyMicros: 8_400 },
    { machineType: 'e2-small', hourlyMicros: 16_800 },
    { machineType: 'e2-medium', hourlyMicros: 33_500 },
    { machineType: 'e2-standard-2', hourlyMicros: 67_100 },
    { machineType: 'e2-standard-4', hourlyMicros: 134_200 },
  ],
};

export const UNPRICED_VMS: VmPricing = {
  version: 'unpriced-0',
  source: 'no VM prices configured; VM cost is recorded as unpriced',
  verifiedOn: '1970-01-01',
  prices: [],
};

export interface VmCostResult {
  readonly costMicros: number | null;
  readonly priced: boolean;
  readonly pricingVersion: string;
}

/** Cost of one worker's powered-on time. Integer arithmetic throughout. */
export function vmCostMicros(
  pricing: VmPricing,
  machineType: string,
  poweredSeconds: number,
): VmCostResult {
  const price = pricing.prices.find((candidate) => candidate.machineType === machineType);
  if (!price) return { costMicros: null, priced: false, pricingVersion: pricing.version };
  if (poweredSeconds <= 0) return { costMicros: 0, priced: true, pricingVersion: pricing.version };

  // `hourlyMicros` is an integer, so the product is exact before the single division.
  return {
    costMicros: Math.round((price.hourlyMicros * poweredSeconds) / 3_600),
    priced: true,
    pricingVersion: pricing.version,
  };
}

export interface FleetPolicy {
  /** Micro-USD for the whole platform per calendar month. `null` disables the ceiling. */
  readonly monthlyCeilingMicros: number | null;
  /** Micro-USD per application per month. `null` disables the ceiling. */
  readonly perApplicationCeilingMicros: number | null;
  /** How many VMs may be powered on simultaneously across all applications. */
  readonly maxConcurrentWorkers: number;
}

export const DEFAULT_FLEET_POLICY: FleetPolicy = {
  monthlyCeilingMicros: null,
  perApplicationCeilingMicros: null,
  maxConcurrentWorkers: 3,
};

export interface FleetUsage {
  readonly runningWorkers: number;
  readonly monthSpendMicros: number;
  readonly applicationSpendMicros: number;
}

export type FleetDenyReason = 'monthly-ceiling' | 'application-ceiling' | 'concurrency-limit';

export type FleetDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: FleetDenyReason;
      readonly detail: string;
    };

/**
 * Checked before starting a VM, which is the only moment a new cost can begin.
 *
 * Order matters: the concurrency limit is a capacity fact and is reported first, so an operator
 * seeing "concurrency limit" does not go looking for a billing problem.
 */
export function evaluateFleet(policy: FleetPolicy, usage: FleetUsage): FleetDecision {
  if (usage.runningWorkers >= policy.maxConcurrentWorkers) {
    return {
      allowed: false,
      reason: 'concurrency-limit',
      detail:
        `${usage.runningWorkers} worker(s) are already powered on and the limit is ` +
        `${policy.maxConcurrentWorkers}.`,
    };
  }

  if (
    policy.monthlyCeilingMicros !== null &&
    usage.monthSpendMicros >= policy.monthlyCeilingMicros
  ) {
    return {
      allowed: false,
      reason: 'monthly-ceiling',
      detail:
        `Month-to-date platform spend ${formatMicrosPlain(usage.monthSpendMicros)} has reached ` +
        `the ${formatMicrosPlain(policy.monthlyCeilingMicros)} ceiling.`,
    };
  }

  if (
    policy.perApplicationCeilingMicros !== null &&
    usage.applicationSpendMicros >= policy.perApplicationCeilingMicros
  ) {
    return {
      allowed: false,
      reason: 'application-ceiling',
      detail:
        `This application's month-to-date spend ` +
        `${formatMicrosPlain(usage.applicationSpendMicros)} has reached its ` +
        `${formatMicrosPlain(policy.perApplicationCeilingMicros)} ceiling.`,
    };
  }

  return { allowed: true };
}

function formatMicrosPlain(micros: number): string {
  return `$${Math.floor(micros / 1_000_000)}.${String(Math.abs(micros % 1_000_000)).padStart(6, '0')}`;
}

/**
 * What happens to work already running when a limit is hit.
 *
 * A limit is not a kill switch. A running agent is mid-write; interrupting it costs the tokens spent
 * so far and can leave a half-applied change. So the default is to let the current phase finish and
 * refuse the next one — and only a *hard* operator stop interrupts immediately.
 */
export type RunningTaskPolicy = 'continue-current-phase' | 'interrupt-now';

export function runningTaskPolicy(decision: FleetDecision): RunningTaskPolicy {
  // Even a ceiling breach lets the current phase finish. The alternative is losing work that has
  // already been paid for, and the next phase is refused anyway.
  void decision;
  return 'continue-current-phase';
}
