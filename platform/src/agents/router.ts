/**
 * The agent router.
 *
 * Two jobs: pick an executor that is *actually reachable* for a role, and refuse to let an
 * implementer review its own work.
 *
 * Availability is asked of each candidate executor rather than assumed from configuration, because
 * "the provider is in the config file" and "the provider answers" are different facts and only the
 * second one produces a review. A role with no available executor is a hard failure with
 * `provider-unavailable` — never a silent downgrade to a weaker or same-vendor model.
 */

import type { AgentRole } from '../domain/task.ts';
import { AgentFailure, classifyError, type FailureCode } from './errors.ts';
import {
  isIndependentOf,
  type AgentExecutor,
  type AgentProviderId,
  type ProviderStatus,
} from './contracts.ts';
import type { Clock } from '../ports.ts';

export interface AgentAvailability {
  readonly role: AgentRole;
  readonly provider: AgentProviderId;
  readonly status: ProviderStatus;
}

export interface AgentRouterOptions {
  readonly clock: Clock;
  /** How long an availability answer is reused. Zero by default: always ask. */
  readonly availabilityTtlMs?: number;
}

interface CacheEntry {
  readonly status: ProviderStatus;
  readonly at: number;
}

export class AgentRouter {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly executors: readonly AgentExecutor[],
    private readonly options: AgentRouterOptions,
  ) {
    const seen = new Set<string>();
    for (const executor of executors) {
      if (seen.has(executor.provider)) {
        throw new Error(`Duplicate executor for provider ${executor.provider}.`);
      }
      seen.add(executor.provider);
      if (executor.roles.length === 0) {
        throw new Error(`Executor ${executor.provider} declares no roles.`);
      }
    }
  }

  /** Every executor that may serve a role, in declaration order. */
  candidatesFor(role: AgentRole): readonly AgentExecutor[] {
    return this.executors.filter((executor) => executor.roles.includes(role));
  }

  async statusOf(provider: AgentProviderId): Promise<ProviderStatus> {
    const executor = this.executors.find((candidate) => candidate.provider === provider);
    if (!executor) {
      return {
        available: false,
        detail: `No executor is registered for ${provider}.`,
        checkedAt: this.options.clock.now(),
      };
    }
    const ttl = this.options.availabilityTtlMs ?? 0;
    const cached = this.cache.get(provider);
    if (cached && ttl > 0 && Date.parse(this.options.clock.now()) - cached.at < ttl) {
      return cached.status;
    }
    let status: ProviderStatus;
    try {
      status = await executor.checkAvailability();
    } catch (error) {
      status = {
        available: false,
        detail: classifyError(error).detail,
        checkedAt: this.options.clock.now(),
      };
    }
    this.cache.set(provider, { status, at: Date.parse(this.options.clock.now()) });
    return status;
  }

  /**
   * The executor for a role, or a `provider-unavailable` failure naming every candidate tried.
   *
   * Deliberately no fallback across roles: an unavailable reviewer does not become a verifier, and
   * an unavailable implementer does not become the reviewer's problem.
   */
  async resolve(role: AgentRole): Promise<AgentExecutor> {
    const candidates = this.candidatesFor(role);
    if (candidates.length === 0) {
      throw new AgentFailure('provider-unavailable', `No executor is registered for role "${role}".`);
    }
    const reasons: string[] = [];
    for (const candidate of candidates) {
      const status = await this.statusOf(candidate.provider);
      if (status.available) return candidate;
      reasons.push(`${candidate.provider}: ${status.detail}`);
    }
    throw new AgentFailure(
      'provider-unavailable',
      `No available executor for role "${role}". ${reasons.join('; ')}`,
    );
  }

  /** Snapshot for the dashboard and for pre-flight checks. */
  async availability(): Promise<readonly AgentAvailability[]> {
    const roles: readonly AgentRole[] = ['architect', 'developer', 'reviewer', 'verifier', 'qa', 'security'];
    const result: AgentAvailability[] = [];
    for (const role of roles) {
      for (const executor of this.candidatesFor(role)) {
        result.push({
          role,
          provider: executor.provider,
          status: await this.statusOf(executor.provider),
        });
      }
    }
    return result;
  }

  /**
   * The independence rule, on concrete executors rather than on a routing table.
   *
   * Same provider fails, and so does a reviewer served by QA tooling: running the test suite and
   * calling the result a review is exactly the self-approval the platform exists to prevent.
   */
  assertIndependentReview(implementer: AgentProviderId, reviewer: AgentProviderId): void {
    if (!isIndependentOf(implementer, reviewer)) {
      throw new AgentFailure(
        'provider-contract-violation',
        `Reviewer ${reviewer} is not independent of implementer ${implementer}.`,
      );
    }
  }
}

export function failureCodeFor(error: unknown): FailureCode {
  return classifyError(error).code;
}
