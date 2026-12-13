/**
 * The agent runner that the engine actually uses.
 *
 * It sits between the engine's `AgentRunner` port and the concrete executors, and it is where four
 * things that must not be optional happen exactly once:
 *
 * 1. **Resolution** — which executor serves this role, and is it reachable *now*.
 * 2. **Budget** — checked before the call, and again after it, so a call that pushed the task over
 *    its ceiling stops the next one instead of discovering the overrun later.
 * 3. **Timeout** — every invocation is bounded, by the caller and by the narrowest remaining duration
 *    ceiling, whichever is smaller.
 * 4. **Accounting** — exactly one ledger row per invocation, written even when the call failed,
 *    because failed attempts are the ones that make a correction loop expensive.
 *
 * Nothing here knows about tasks or phases. It receives a request, spends money, records what it
 * spent, and answers.
 */

import type { AgentRequest, AgentResponse, AgentRunner, Clock, IdGenerator } from '../ports.ts';
import type { ApplicationRecord } from '../application/registration.ts';
import { buildExecutionContext } from '../execution/context.ts';
import type { AgentRouter } from './router.ts';
import { AgentFailure, classifyError, isAgentFailure } from './errors.ts';
import type { AgentExecutor, AgentResult } from './contracts.ts';
import {
  checkBudget,
  invocationTimeoutMs,
  type BudgetDecision,
} from '../budget/guard.ts';
import type { BudgetPolicy } from '../budget/policy.ts';
import { costOf } from '../budget/pricing.ts';
import type { UsageLedger, UsageOutcome } from '../budget/ledger.ts';
import { SuspendingError } from '../domain/task.ts';

export interface RoutedAgentRunnerOptions {
  readonly router: AgentRouter;
  readonly ledger: UsageLedger;
  readonly policy: BudgetPolicy;
  readonly applications: { get(id: AgentRequest['projectId']): Promise<ApplicationRecord | null> };
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly defaultTimeoutMs: number;
  readonly workspaceRootFor: (applicationId: AgentRequest['projectId']) => string;
  readonly egressAllowlist: readonly string[];
}

export class RoutedAgentRunner implements AgentRunner {
  constructor(private readonly options: RoutedAgentRunnerOptions) {}

  async invoke(request: AgentRequest): Promise<AgentResponse> {
    const application = await this.options.applications.get(request.projectId);
    if (!application) {
      throw new SuspendingError(
        'application-not-found',
        `No application is registered for ${String(request.projectId)}.`,
      );
    }

    const executor = await this.resolve(request);

    const before = await this.checkBudget(request);
    if (!before.allowed) {
      throw new SuspendingError('budget-exhausted', before.detail);
    }

    const timeoutMs = invocationTimeoutMs(
      this.options.defaultTimeoutMs,
      [
        this.options.policy.global,
        this.options.policy.perProject,
        this.options.policy.perTask,
        this.options.policy.perAgent,
      ],
      before.totals.task.durationMs,
    );
    if (timeoutMs <= 0) {
      throw new SuspendingError(
        'budget-exhausted',
        `No execution time remains within the configured duration ceilings for task ${String(request.taskId)}.`,
      );
    }

    const context = buildExecutionContext({
      application,
      worker: {
        workerId: request.workerId,
        applicationId: application.id,
        cloudProjectId: application.cloudProjectId,
      },
      workspaceRootFor: this.options.workspaceRootFor,
      egressAllowlist: this.options.egressAllowlist,
      budget: this.options.policy.perTask,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    let result: AgentResult | null = null;
    let failure: AgentFailure | null = null;

    try {
      result = await executor.invoke(
        {
          role: request.role,
          applicationId: application.id,
          cloudProjectId: application.cloudProjectId,
          taskId: request.taskId,
          attempt: request.attempt,
          prompt: request.prompt,
          workspacePath: request.workspace.path,
          timeoutMs,
          context,
        },
        controller.signal,
      );
    } catch (error) {
      failure = classifyError(error);
    } finally {
      clearTimeout(timer);
    }

    const durationMs = result?.durationMs ?? Date.now() - started;
    await this.recordUsage(request, application, executor, result, failure, durationMs);

    if (failure) {
      throw this.asSuspendingOrFailure(failure);
    }
    if (!result) {
      throw new AgentFailure('provider-error', 'The executor returned no result and no error.');
    }

    const after = await this.checkBudget(request);
    if (!after.allowed) {
      // The call already happened. It is recorded, and the task stops before spending more.
      throw new SuspendingError('budget-exhausted', after.detail);
    }

    return {
      output: result.output,
      verdict: result.verdict,
      findings: result.findings,
      changedFiles: result.changedFiles,
      artifactRef: result.artifactRef,
    };
  }

  private async resolve(request: AgentRequest): Promise<AgentExecutor> {
    try {
      return await this.options.router.resolve(request.role);
    } catch (error) {
      const failure = classifyError(error);
      // An unavailable provider is an outage, not a defect in the work.
      throw new SuspendingError('provider-unavailable', failure.detail);
    }
  }

  private async checkBudget(request: AgentRequest): Promise<BudgetDecision> {
    return checkBudget({
      policy: this.options.policy,
      ledger: this.options.ledger,
      applicationId: request.projectId,
      taskId: request.taskId,
      role: request.role,
    });
  }

  private async recordUsage(
    request: AgentRequest,
    application: ApplicationRecord,
    executor: AgentExecutor,
    result: AgentResult | null,
    failure: AgentFailure | null,
    durationMs: number,
  ): Promise<void> {
    const usage = result?.usage ?? { inputTokens: 0, outputTokens: 0, source: 'unreported' as const };
    const priced = costOf(this.options.policy.pricing, {
      provider: executor.provider,
      model: result?.model ?? executor.provider,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
    });
    const costMicros = usage.source === 'provider-reported' ? priced.costMicros : null;

    const outcome: UsageOutcome = result
      ? 'ok'
      : failure?.code === 'provider-timeout'
        ? 'timeout'
        : failure?.code === 'provider-unavailable'
          ? 'unavailable'
          : 'failed';

    await this.options.ledger.record({
      id: this.options.ids.next('usage'),
      at: this.options.clock.now(),
      applicationId: application.id,
      taskId: request.taskId,
      role: request.role,
      provider: executor.provider,
      model: result?.model ?? executor.provider,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      durationMs,
      costMicros,
      pricingVersion: priced.pricingVersion,
      usageSource: usage.source,
      outcome,
    });
  }

  private asSuspendingOrFailure(failure: AgentFailure): Error {
    if (failure.code === 'provider-unavailable') {
      return new SuspendingError('provider-unavailable', failure.detail);
    }
    if (failure.code === 'budget-exhausted') {
      return new SuspendingError('budget-exhausted', failure.detail);
    }
    return failure;
  }
}

export { isAgentFailure };
