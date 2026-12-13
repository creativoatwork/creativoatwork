/**
 * The budget guard.
 *
 * Answers one question before and after every invocation: may this work continue?
 *
 * The awkward case is a configured **cost** ceiling with providers that do not report usage. The
 * platform cannot know what those calls cost, so it cannot honour the ceiling. Three options:
 * ignore the ceiling (false assurance), treat unknown as zero (worse), or refuse to proceed until the
 * configuration is coherent. This refuses, with `cost-unverifiable`, because a cost ceiling that is
 * silently not enforced is the exact failure mode a budget exists to prevent.
 *
 * Token and duration ceilings are always exact for usage that was reported, and duration is
 * observable for every call, so a policy without a cost ceiling remains enforceable.
 */

import type { ProjectId, TaskId } from '../ids.ts';
import type { AgentRole } from '../domain/task.ts';
import { formatMicros } from './pricing.ts';
import type { BudgetLimits, BudgetPolicy } from './policy.ts';
import { totalOf, type UsageLedger, type UsageScope, type UsageTotals } from './ledger.ts';

export type BudgetScope = 'global' | 'project' | 'task' | 'agent';

export type BudgetDenyReason =
  | 'cost-exceeded'
  | 'cost-unverifiable'
  | 'tokens-exceeded'
  | 'duration-exceeded';

export type BudgetDecision =
  | { readonly allowed: true; readonly totals: Readonly<Record<BudgetScope, UsageTotals>> }
  | {
      readonly allowed: false;
      readonly scope: BudgetScope;
      readonly reason: BudgetDenyReason;
      readonly detail: string;
      readonly totals: Readonly<Record<BudgetScope, UsageTotals>>;
    };

export interface BudgetCheckInput {
  readonly policy: BudgetPolicy;
  readonly ledger: UsageLedger;
  readonly applicationId: ProjectId;
  /** Omit to check only the global and project scopes — the pre-dispatch check. */
  readonly taskId?: TaskId;
  readonly role?: AgentRole;
}

const SCOPES: readonly BudgetScope[] = ['global', 'project', 'task', 'agent'];

function scopesFor(input: BudgetCheckInput): Readonly<Partial<Record<BudgetScope, UsageScope>>> {
  const scopes: Partial<Record<BudgetScope, UsageScope>> = {
    global: {},
    project: { applicationId: input.applicationId },
  };
  if (input.taskId) {
    scopes.task = { taskId: input.taskId, applicationId: input.applicationId };
  }
  if (input.taskId && input.role) {
    scopes.agent = { applicationId: input.applicationId, taskId: input.taskId, role: input.role };
  }
  return scopes;
}

function limitsFor(policy: BudgetPolicy, scope: BudgetScope): BudgetLimits {
  switch (scope) {
    case 'global':
      return policy.global;
    case 'project':
      return policy.perProject;
    case 'task':
      return policy.perTask;
    case 'agent':
      return policy.perAgent;
  }
}

export async function checkBudget(input: BudgetCheckInput): Promise<BudgetDecision> {
  const scopes = scopesFor(input);
  const totals = {} as Record<BudgetScope, UsageTotals>;
  for (const scope of SCOPES) {
    const query = scopes[scope];
    totals[scope] = query ? await input.ledger.totals(query) : totalOf([]);
  }

  for (const scope of SCOPES) {
    if (!scopes[scope]) continue;
    const limits = limitsFor(input.policy, scope);
    const used = totals[scope];

    if (limits.maxDurationMs !== null && used.durationMs >= limits.maxDurationMs) {
      return {
        allowed: false,
        scope,
        reason: 'duration-exceeded',
        detail: `${scope} duration ${used.durationMs}ms has reached its ${limits.maxDurationMs}ms ceiling.`,
        totals,
      };
    }

    if (limits.maxTokens !== null && used.inputTokens + used.outputTokens >= limits.maxTokens) {
      return {
        allowed: false,
        scope,
        reason: 'tokens-exceeded',
        detail:
          `${scope} tokens ${used.inputTokens + used.outputTokens} have reached the ` +
          `${limits.maxTokens} ceiling.`,
        totals,
      };
    }

    if (limits.maxCostMicros !== null) {
      if (used.unpricedCalls > 0) {
        return {
          allowed: false,
          scope,
          reason: 'cost-unverifiable',
          detail:
            `${scope} has ${used.unpricedCalls} call(s) with unreported or unpriced usage, so the ` +
            `${formatMicros(limits.maxCostMicros)} ceiling cannot be enforced. Configure provider ` +
            'pricing and a provider that reports usage, or remove the cost ceiling and rely on ' +
            'token and duration limits.',
          totals,
        };
      }
      if (used.costMicros >= limits.maxCostMicros) {
        return {
          allowed: false,
          scope,
          reason: 'cost-exceeded',
          detail: `${scope} cost ${formatMicros(used.costMicros)} has reached its ${formatMicros(limits.maxCostMicros)} ceiling.`,
          totals,
        };
      }
    }
  }

  return { allowed: true, totals };
}

/**
 * The timeout an invocation should use: the smaller of what the caller asked for and what the
 * narrowest configured duration ceiling leaves.
 */
export function invocationTimeoutMs(
  requested: number,
  limits: BudgetLimits[],
  alreadyUsedMs: number,
): number {
  let timeout = requested;
  for (const limit of limits) {
    if (limit.maxDurationMs === null) continue;
    const remaining = limit.maxDurationMs - alreadyUsedMs;
    if (remaining <= 0) return 0;
    timeout = Math.min(timeout, remaining);
  }
  return Math.max(0, timeout);
}
