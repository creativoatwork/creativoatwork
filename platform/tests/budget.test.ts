/**
 * Budgets and pricing.
 *
 * The two rules under test: money is integer arithmetic, and an unknown price is unknown — never
 * zero. Everything else follows from those.
 */

import { describe, expect, it } from 'vitest';
import {
  InMemoryUsageLedger,
  UNPRICED,
  budgetPolicy,
  checkBudget,
  costOf,
  formatMicros,
  invocationTimeoutMs,
  projectId,
  taskId,
  validateBudgetPolicy,
  validatePricing,
  type PricingTable,
  type UsageRecord,
} from '../src/index.ts';

const PRICING: PricingTable = {
  version: 'test-1',
  source: 'fixture rates for arithmetic tests only',
  prices: [
    { provider: 'opencode-deepseek', model: 'deepseek-chat', inputMicrosPerMillionTokens: 300_000, outputMicrosPerMillionTokens: 1_200_000 },
    { provider: 'codex', model: '*', inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 4_000_000 },
  ],
};

describe('pricing', () => {
  it('computes cost in micro-USD with integer arithmetic', () => {
    const result = costOf(PRICING, {
      provider: 'opencode-deepseek',
      model: 'deepseek-chat',
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    // 300_000 + 1_200_000 micros = $1.50
    expect(result.costMicros).toBe(1_500_000);
    expect(result.priced).toBe(true);
    expect(result.pricingVersion).toBe('test-1');
  });

  it('prices a fraction of a million tokens proportionally', () => {
    const result = costOf(PRICING, {
      provider: 'opencode-deepseek',
      model: 'deepseek-chat',
      inputTokens: 500_000,
      outputTokens: 0,
    });
    expect(result.costMicros).toBe(150_000);
  });

  it('uses a wildcard price for an unlisted model of a known provider', () => {
    const result = costOf(PRICING, { provider: 'codex', model: 'some-new-model', inputTokens: 1_000, outputTokens: 1_000 });
    expect(result.priced).toBe(true);
    expect(result.costMicros).toBe(5_000);
  });

  it('reports an unknown provider as unpriced rather than free', () => {
    const result = costOf(PRICING, { provider: 'mystery', model: 'x', inputTokens: 1_000_000, outputTokens: 1_000_000 });
    expect(result.priced).toBe(false);
    expect(result.costMicros).toBeNull();
  });

  it('has no prices by default', () => {
    expect(UNPRICED.prices).toEqual([]);
    expect(costOf(UNPRICED, { provider: 'anything', model: 'anything', inputTokens: 1, outputTokens: 1 }).priced).toBe(false);
  });

  it('requires a source and a version when prices exist', () => {
    expect(
      validatePricing({ version: '', source: 'somewhere', prices: PRICING.prices }),
    ).toContain('pricing.version must be non-empty.');
    expect(
      validatePricing({ version: 'v1', source: '', prices: PRICING.prices }),
    ).toContain('pricing.source must record where the rates came from.');
  });

  it('rejects non-integer or negative rates', () => {
    const issues = validatePricing({
      version: 'v1',
      source: 'x',
      prices: [
        { provider: 'p', model: 'm', inputMicrosPerMillionTokens: -1, outputMicrosPerMillionTokens: 1.5 },
      ],
    });
    expect(issues.length).toBe(2);
  });

  it('formats micros without floating-point dollars', () => {
    expect(formatMicros(1_500_000)).toBe('$1.500000');
    expect(formatMicros(1)).toBe('$0.000001');
    expect(formatMicros(0)).toBe('$0.000000');
  });
});

describe('policy validation', () => {
  it('refuses a cost ceiling with no prices, because it could not be enforced', () => {
    const issues = validateBudgetPolicy(
      budgetPolicy({ pricing: UNPRICED, perProject: { maxCostMicros: 5_000_000 } }),
    );
    expect(issues.join(' ')).toMatch(/price table is empty/);
  });

  it('accepts token and duration ceilings without prices', () => {
    const issues = validateBudgetPolicy(
      budgetPolicy({ pricing: UNPRICED, perTask: { maxTokens: 100_000, maxDurationMs: 600_000 } }),
    );
    expect(issues).toEqual([]);
  });

  it('rejects a zero attempt budget', () => {
    const issues = validateBudgetPolicy(
      budgetPolicy({ pricing: UNPRICED, perTask: { maxAttempts: 0 } }),
    );
    expect(issues.join(' ')).toMatch(/maxAttempts/);
  });
});

function usage(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id: `u-${Math.random().toString(36).slice(2, 8)}`,
    at: '2026-12-13T10:00:00.000Z',
    applicationId: projectId('alpha'),
    taskId: taskId('task_0001'),
    role: 'developer',
    provider: 'opencode-deepseek',
    model: 'deepseek-chat',
    inputTokens: 100,
    outputTokens: 100,
    durationMs: 1_000,
    costMicros: 500,
    pricingVersion: 'test-1',
    usageSource: 'provider-reported',
    outcome: 'ok',
    ...overrides,
  };
}

describe('the budget guard', () => {
  it('allows work when nothing is configured', async () => {
    const ledger = new InMemoryUsageLedger();
    const decision = await checkBudget({
      policy: budgetPolicy({ pricing: PRICING }),
      ledger,
      applicationId: projectId('alpha'),
      taskId: taskId('task_0001'),
      role: 'developer',
    });
    expect(decision.allowed).toBe(true);
  });

  it('stops at the global cost ceiling', async () => {
    const ledger = new InMemoryUsageLedger();
    await ledger.record(usage({ costMicros: 1_000 }));
    const decision = await checkBudget({
      policy: budgetPolicy({ pricing: PRICING, global: { maxCostMicros: 1_000 } }),
      ledger,
      applicationId: projectId('alpha'),
      taskId: taskId('task_0001'),
      role: 'developer',
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.scope).toBe('global');
      expect(decision.reason).toBe('cost-exceeded');
    }
  });

  it('stops at the per-task token ceiling', async () => {
    const ledger = new InMemoryUsageLedger();
    await ledger.record(usage({ inputTokens: 60, outputTokens: 60 }));
    const decision = await checkBudget({
      policy: budgetPolicy({ pricing: PRICING, perTask: { maxTokens: 100 } }),
      ledger,
      applicationId: projectId('alpha'),
      taskId: taskId('task_0001'),
      role: 'developer',
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toBe('tokens-exceeded');
  });

  it('stops at the per-agent duration ceiling', async () => {
    const ledger = new InMemoryUsageLedger();
    await ledger.record(usage({ durationMs: 5_000 }));
    const decision = await checkBudget({
      policy: budgetPolicy({ pricing: PRICING, perAgent: { maxDurationMs: 5_000 } }),
      ledger,
      applicationId: projectId('alpha'),
      taskId: taskId('task_0001'),
      role: 'developer',
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toBe('duration-exceeded');
  });

  it('refuses to pretend it can enforce a cost ceiling over unpriced usage', async () => {
    const ledger = new InMemoryUsageLedger();
    await ledger.record(usage({ costMicros: null, usageSource: 'unreported' }));
    const decision = await checkBudget({
      policy: budgetPolicy({ pricing: PRICING, perProject: { maxCostMicros: 10_000_000 } }),
      ledger,
      applicationId: projectId('alpha'),
      taskId: taskId('task_0001'),
      role: 'developer',
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.reason).toBe('cost-unverifiable');
      expect(decision.detail).toContain('cannot be enforced');
    }
  });

  it('checks only global and project scopes when no task is named', async () => {
    const ledger = new InMemoryUsageLedger();
    await ledger.record(usage({ inputTokens: 10_000, outputTokens: 10_000 }));
    const decision = await checkBudget({
      policy: budgetPolicy({ pricing: PRICING, perTask: { maxTokens: 1 } }),
      ledger,
      applicationId: projectId('alpha'),
    });
    expect(decision.allowed).toBe(true);
  });

  it('does not count another application’s spend against this one', async () => {
    const ledger = new InMemoryUsageLedger();
    await ledger.record(usage({ applicationId: projectId('beta'), costMicros: 9_000 }));
    const decision = await checkBudget({
      policy: budgetPolicy({ pricing: PRICING, perProject: { maxCostMicros: 1_000 } }),
      ledger,
      applicationId: projectId('alpha'),
      taskId: taskId('task_0001'),
      role: 'developer',
    });
    expect(decision.allowed).toBe(true);
  });
});

describe('invocation timeouts', () => {
  it('takes the smallest remaining ceiling', () => {
    expect(
      invocationTimeoutMs(
        60_000,
        [
          { maxCostMicros: null, maxTokens: null, maxDurationMs: 30_000, maxAttempts: 1 },
          { maxCostMicros: null, maxTokens: null, maxDurationMs: 10_000, maxAttempts: 1 },
        ],
        0,
      ),
    ).toBe(10_000);
  });

  it('returns zero when the ceiling is already reached', () => {
    expect(
      invocationTimeoutMs(
        60_000,
        [{ maxCostMicros: null, maxTokens: null, maxDurationMs: 5_000, maxAttempts: 1 }],
        5_000,
      ),
    ).toBe(0);
  });

  it('leaves the requested timeout alone when nothing is configured', () => {
    expect(invocationTimeoutMs(60_000, [], 99_999)).toBe(60_000);
  });
});
