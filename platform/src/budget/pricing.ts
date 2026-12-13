/**
 * Provider pricing.
 *
 * The platform does not know what a token costs, and it must not guess. Prices are configuration:
 * an operator writes them down, with a version and a source, and every usage record carries the
 * version it was computed under. When the table changes, historical cost does not silently change
 * meaning — the old records still name the version that priced them.
 *
 * An empty table is the default, and an empty table means "unpriced", not "free".
 */

export interface ModelPrice {
  readonly provider: string;
  /** Exact model id, or `*` to price every model for that provider at the same rate. */
  readonly model: string;
  /** Micro-USD per one million input tokens. Integer. */
  readonly inputMicrosPerMillionTokens: number;
  /** Micro-USD per one million output tokens. Integer. */
  readonly outputMicrosPerMillionTokens: number;
}

export interface PricingTable {
  /** Recorded on every usage row, so a cost can always be traced to the rates that produced it. */
  readonly version: string;
  /** Where the numbers came from. Required to be non-empty when prices exist. */
  readonly source: string;
  readonly prices: readonly ModelPrice[];
}

export const UNPRICED: PricingTable = {
  version: 'unpriced-0',
  source: 'no prices configured; provider cost is recorded as unpriced',
  prices: [],
};

export interface PricedUsage {
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface CostResult {
  /** Micro-USD, or null when no price matched. */
  readonly costMicros: number | null;
  readonly priced: boolean;
  readonly pricingVersion: string;
}

export function costOf(pricing: PricingTable, usage: PricedUsage): CostResult {
  const candidates = pricing.prices.filter((price) => price.provider === usage.provider);
  const exact = candidates.find((price) => price.model === usage.model);
  const wildcard = candidates.find((price) => price.model === '*');
  const price = exact ?? wildcard;

  if (!price) {
    return { costMicros: null, priced: false, pricingVersion: pricing.version };
  }

  // Integer arithmetic throughout: tokens × rate / 1e6, rounded once at the end.
  const input = Math.round((usage.inputTokens * price.inputMicrosPerMillionTokens) / 1_000_000);
  const output = Math.round((usage.outputTokens * price.outputMicrosPerMillionTokens) / 1_000_000);
  return { costMicros: input + output, priced: true, pricingVersion: pricing.version };
}

/** Validates a table the operator supplies. Never repairs it silently. */
export function validatePricing(pricing: PricingTable): readonly string[] {
  const issues: string[] = [];
  if (pricing.prices.length > 0) {
    if (pricing.version.trim() === '') issues.push('pricing.version must be non-empty.');
    if (pricing.source.trim() === '') {
      issues.push('pricing.source must record where the rates came from.');
    }
  }
  for (const price of pricing.prices) {
    if (price.provider.trim() === '') issues.push('A price has an empty provider.');
    if (price.model.trim() === '') issues.push(`A price for ${price.provider} has an empty model.`);
    if (!Number.isInteger(price.inputMicrosPerMillionTokens) || price.inputMicrosPerMillionTokens < 0) {
      issues.push(`Input rate for ${price.provider}/${price.model} must be a non-negative integer.`);
    }
    if (!Number.isInteger(price.outputMicrosPerMillionTokens) || price.outputMicrosPerMillionTokens < 0) {
      issues.push(`Output rate for ${price.provider}/${price.model} must be a non-negative integer.`);
    }
  }
  return issues;
}

/** Micro-USD to a display string, for logs and the dashboard. */
export function formatMicros(micros: number): string {
  const sign = micros < 0 ? '-' : '';
  const absolute = Math.abs(micros);
  return `${sign}$${Math.floor(absolute / 1_000_000)}.${String(absolute % 1_000_000).padStart(6, '0')}`;
}
