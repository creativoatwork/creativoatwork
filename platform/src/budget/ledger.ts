/**
 * The usage ledger.
 *
 * Every agent invocation writes exactly one row, whether it succeeded, timed out or never reached a
 * model. A ledger that only records successes cannot answer "what did the failed attempts cost",
 * which is the question that matters when a correction loop runs five times.
 *
 * Rows are append-only. Totals are computed by scope rather than stored, so there is no counter to
 * drift out of step with the rows it summarises.
 */

import type { ProjectId, TaskId } from '../ids.ts';
import type { AgentRole } from '../domain/task.ts';

export type UsageOutcome = 'ok' | 'failed' | 'timeout' | 'unavailable';

export interface UsageRecord {
  readonly id: string;
  readonly at: string;
  readonly applicationId: ProjectId;
  readonly taskId: TaskId;
  readonly role: AgentRole;
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
  /** Micro-USD, or null when the provider's usage was unreported or unpriced. */
  readonly costMicros: number | null;
  readonly pricingVersion: string;
  readonly usageSource: 'provider-reported' | 'unreported';
  readonly outcome: UsageOutcome;
}

export interface UsageScope {
  readonly applicationId?: ProjectId;
  readonly taskId?: TaskId;
  readonly role?: AgentRole;
}

export interface UsageTotals {
  readonly calls: number;
  readonly pricedCalls: number;
  readonly unpricedCalls: number;
  /** Sum of priced rows only. Unpriced rows contribute nothing, which is why the count matters. */
  readonly costMicros: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
}

export interface UsageLedger {
  record(usage: UsageRecord): Promise<void>;
  totals(scope: UsageScope): Promise<UsageTotals>;
  rows(scope: UsageScope): Promise<readonly UsageRecord[]>;
}

export function matchesScope(record: UsageRecord, scope: UsageScope): boolean {
  if (scope.applicationId && String(record.applicationId) !== String(scope.applicationId)) return false;
  if (scope.taskId && String(record.taskId) !== String(scope.taskId)) return false;
  if (scope.role && record.role !== scope.role) return false;
  return true;
}

export function totalOf(records: readonly UsageRecord[]): UsageTotals {
  let costMicros = 0;
  let pricedCalls = 0;
  let unpricedCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let durationMs = 0;

  for (const record of records) {
    inputTokens += record.inputTokens;
    outputTokens += record.outputTokens;
    durationMs += record.durationMs;
    if (record.costMicros === null) {
      unpricedCalls += 1;
    } else {
      costMicros += record.costMicros;
      pricedCalls += 1;
    }
  }

  return {
    calls: records.length,
    pricedCalls,
    unpricedCalls,
    costMicros,
    inputTokens,
    outputTokens,
    durationMs,
  };
}

export class InMemoryUsageLedger implements UsageLedger {
  private readonly records: UsageRecord[] = [];

  async record(usage: UsageRecord): Promise<void> {
    this.records.push(usage);
  }

  async totals(scope: UsageScope): Promise<UsageTotals> {
    return totalOf(this.records.filter((record) => matchesScope(record, scope)));
  }

  async rows(scope: UsageScope): Promise<readonly UsageRecord[]> {
    return this.records.filter((record) => matchesScope(record, scope));
  }
}
