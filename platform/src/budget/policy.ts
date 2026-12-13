/**
 * Budgets — the stop condition for an agent that would otherwise keep going.
 *
 * Four scopes (global, per-application, per-task, per-agent) and three kinds of limit (cost, tokens,
 * duration), plus a retry ceiling that already lives in the task. Everything is optional except the
 * attempt ceiling, and `null` means "not configured" rather than `0`.
 *
 * **Money is integer micro-USD** (1e-6 USD). Floating-point dollars accumulate error, and a budget
 * that is wrong by a fraction of a cent per call is a budget that cannot be relied on at the edge.
 *
 * **Prices are never invented.** The price table starts empty and carries a version and a source;
 * an unpriced call is recorded as unpriced, not as free. `guard.ts` explains what that means for a
 * configured cost ceiling.
 */

import type { PricingTable } from './pricing.ts';

export interface BudgetLimits {
  /** Micro-USD. `null` disables the cost ceiling. */
  readonly maxCostMicros: number | null;
  /** Total input + output tokens. `null` disables the token ceiling. */
  readonly maxTokens: number | null;
  /** Wall-clock execution time across the scope. `null` disables the duration ceiling. */
  readonly maxDurationMs: number | null;
  /** Implementation attempts. This one is always present; it bounds the loop shape itself. */
  readonly maxAttempts: number;
}

export const DEFAULT_MAX_ATTEMPTS = 3;

/** No ceilings except the attempt limit. The starting point, not a safe configuration. */
export const UNLIMITED: BudgetLimits = {
  maxCostMicros: null,
  maxTokens: null,
  maxDurationMs: null,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
};

export interface BudgetPolicy {
  readonly global: BudgetLimits;
  readonly perProject: BudgetLimits;
  readonly perTask: BudgetLimits;
  readonly perAgent: BudgetLimits;
  readonly pricing: PricingTable;
}

export interface BudgetPolicyInput {
  readonly global?: Partial<BudgetLimits>;
  readonly perProject?: Partial<BudgetLimits>;
  readonly perTask?: Partial<BudgetLimits>;
  readonly perAgent?: Partial<BudgetLimits>;
  readonly pricing: PricingTable;
}

export function budgetPolicy(input: BudgetPolicyInput): BudgetPolicy {
  const merge = (partial: Partial<BudgetLimits> | undefined): BudgetLimits => ({
    ...UNLIMITED,
    ...(partial ?? {}),
  });
  return {
    global: merge(input.global),
    perProject: merge(input.perProject),
    perTask: merge(input.perTask),
    perAgent: merge(input.perAgent),
    pricing: input.pricing,
  };
}

/** Problems with a policy, for a startup check rather than a runtime surprise. */
export function validateBudgetPolicy(policy: BudgetPolicy): readonly string[] {
  const issues: string[] = [];
  const scopes: readonly (readonly [string, BudgetLimits])[] = [
    ['global', policy.global],
    ['perProject', policy.perProject],
    ['perTask', policy.perTask],
    ['perAgent', policy.perAgent],
  ];
  for (const [name, limits] of scopes) {
    if (limits.maxCostMicros !== null && (!Number.isInteger(limits.maxCostMicros) || limits.maxCostMicros < 0)) {
      issues.push(`${name}.maxCostMicros must be a non-negative integer of micro-USD.`);
    }
    if (limits.maxTokens !== null && (!Number.isInteger(limits.maxTokens) || limits.maxTokens < 0)) {
      issues.push(`${name}.maxTokens must be a non-negative integer.`);
    }
    if (limits.maxDurationMs !== null && (!Number.isInteger(limits.maxDurationMs) || limits.maxDurationMs < 0)) {
      issues.push(`${name}.maxDurationMs must be a non-negative integer of milliseconds.`);
    }
    if (!Number.isInteger(limits.maxAttempts) || limits.maxAttempts < 1) {
      issues.push(`${name}.maxAttempts must be an integer of at least 1.`);
    }
  }
  if (policy.pricing.prices.length === 0 && anyCostCeiling(policy)) {
    issues.push(
      'A cost ceiling is configured but the price table is empty, so no cost can be computed. ' +
        'Either supply prices (with their source) or remove the cost ceiling and rely on token and ' +
        'duration limits.',
    );
  }
  return issues;
}

function anyCostCeiling(policy: BudgetPolicy): boolean {
  return [policy.global, policy.perProject, policy.perTask, policy.perAgent].some(
    (limits) => limits.maxCostMicros !== null,
  );
}
