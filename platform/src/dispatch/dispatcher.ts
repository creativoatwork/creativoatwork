/**
 * The dispatcher — the control-plane surface a worker talks to.
 *
 * Every method takes an `AuthenticatedWorker`. None takes a project id. That is the whole security
 * model of this file: a worker cannot ask for another application's work because there is no
 * argument in which to say so. The application is read from the worker's token, reconciled with the
 * operator binding, and used to filter the projection.
 *
 * Jobs are derived from task state rather than stored, so a claim is idempotent by construction: the
 * same task in the same attempt yields the same `jobId`. A `requestId` is additionally remembered so
 * that a worker retrying a claim after a lost response receives the same job rather than a
 * different one — the duplicate-dispatch case.
 */

import type { CloudProjectId, ProjectId, TaskId } from '../ids.ts';
import type { Task } from '../domain/task.ts';
import { DomainError, SuspendingError, selectNextTask } from '../domain/task.ts';
import type { GateResult } from '../domain/gates.ts';
import type { Clock } from '../ports.ts';
import type { ApplicationRegistry } from '../application/registry.ts';
import { isDispatchable } from '../application/registration.ts';
import type { AuthenticatedWorker } from '../worker/identity.ts';
import type { Orchestrator } from '../orchestrator/engine.ts';
import { AgentFailure, classifyError } from '../agents/errors.ts';
import { checkBudget } from '../budget/guard.ts';
import type { BudgetPolicy } from '../budget/policy.ts';
import type { UsageLedger } from '../budget/ledger.ts';
import {
  jobIdFor,
  type ClaimOutcome,
  type ClaimRequest,
  type DispatchDenyCode,
  type ExecutionJob,
  type JobDispatcher,
  type JobOutcome,
} from './contracts.ts';

export class DispatchError extends Error {
  constructor(
    readonly code: DispatchDenyCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'DispatchError';
  }
}

/**
 * A confirmed isolation failure.
 *
 * The *offending* application is quarantined rather than the target: the target was not affected,
 * and letting any worker suspend any task would make every task a denial-of-service target. A
 * quarantined application stops receiving work, which suspends every execution it had in flight.
 */
export interface SecurityAlert {
  readonly at: string;
  readonly code: 'cross-application-job';
  readonly applicationId: ProjectId;
  readonly workerId: string;
  readonly detail: string;
}

export interface DispatcherOptions {
  readonly engine: Orchestrator;
  readonly applications: ApplicationRegistry;
  readonly clock: Clock;
  readonly budget: BudgetPolicy;
  readonly ledger: UsageLedger;
  readonly workspaceRootFor: (applicationId: ProjectId) => string;
  readonly egressAllowlist: readonly string[];
  /** Where a confirmed isolation failure is sent. A log sink today, an alerting policy in M6. */
  readonly onSecurityAlert?: (alert: SecurityAlert) => Promise<void> | void;
  /**
   * Optional VM lifecycle control. When present, a claim is refused unless the worker is powered on
   * — and the start is attempted only after a task has been found, so an idle fleet does not wake up
   * to discover there was no work.
   */
  readonly workers?: WorkerPowerControl;
}

export type WorkerPowerResult =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: string; readonly detail: string };

export interface WorkerPowerControl {
  ensureRunning(applicationId: ProjectId, source: 'automatic'): Promise<WorkerPowerResult>;
}

interface RememberedClaim {
  readonly job: ExecutionJob;
  readonly workerId: string;
}

export class OrchestratingDispatcher implements JobDispatcher {
  private readonly claims = new Map<string, RememberedClaim>();

  constructor(private readonly options: DispatcherOptions) {}

  async claim(worker: AuthenticatedWorker, request: ClaimRequest): Promise<ClaimOutcome> {
    if (request.requestId.trim() === '') {
      throw new DispatchError('task-not-found', 'A claim requires a requestId.');
    }

    // Retry of the same ask: same job, flagged so the worker can tell it was not new work.
    const remembered = this.claims.get(request.requestId);
    if (remembered) {
      if (remembered.workerId !== String(worker.workerId)) {
        throw new DispatchError(
          'task-not-in-application',
          `requestId ${request.requestId} belongs to another worker.`,
        );
      }
      return { kind: 'claimed', job: remembered.job, duplicate: true };
    }

    const application = await this.options.applications.get(worker.applicationId);
    if (!application) {
      return {
        kind: 'denied',
        code: 'application-not-found',
        detail: `No application is registered for ${String(worker.applicationId)}.`,
      };
    }
    if (String(application.cloudProjectId) !== String(worker.cloudProjectId)) {
      return {
        kind: 'denied',
        code: 'identity-binding-mismatch',
        detail:
          `Worker ${String(worker.workerId)} is authenticated for cloud project ` +
          `${String(worker.cloudProjectId)} but application ${String(application.id)} is ` +
          `registered on ${String(application.cloudProjectId)}.`,
      };
    }
    if (!isDispatchable(application)) {
      return {
        kind: 'denied',
        code: 'application-not-dispatchable',
        detail: `Application ${String(application.id)} is "${application.status}".`,
      };
    }

    const budget = await checkBudget({
      policy: this.options.budget,
      ledger: this.options.ledger,
      applicationId: application.id,
    });
    if (!budget.allowed) {
      return { kind: 'denied', code: 'budget-exhausted', detail: budget.detail };
    }

    // Scoped at the source: the projection is filtered before selection, so no amount of
    // request manipulation can surface another application's task.
    const task = selectNextTask(this.options.engine.tasksFor(application.id));
    if (!task) {
      return {
        kind: 'no-work',
        detail: `No eligible task for ${String(application.id)}.`,
      };
    }

    if (task.lease !== null && task.lease.workerId !== worker.workerId) {
      return {
        kind: 'denied',
        code: 'lease-held-elsewhere',
        detail: `Task ${String(task.id)} is leased to ${String(task.lease.workerId)}.`,
      };
    }

    // A task exists, so waking the worker is worth the money. This is deliberately after selection:
    // starting a VM and then finding nothing to do is the most avoidable cost in the system.
    if (this.options.workers) {
      const power = await this.options.workers.ensureRunning(application.id, 'automatic');
      if (!power.ready) {
        return {
          kind: 'denied',
          code: 'worker-not-ready',
          detail: `${power.reason}: ${power.detail}`,
        };
      }
    }

    const job = this.jobFor(application.id, application.cloudProjectId, task);
    this.claims.set(request.requestId, { job, workerId: String(worker.workerId) });
    return { kind: 'claimed', job, duplicate: false };
  }

  async run(worker: AuthenticatedWorker, jobId: string): Promise<JobOutcome> {
    const remembered = this.claims.get(jobId) ?? this.findByJobId(jobId);
    if (!remembered) {
      return { kind: 'failed', code: 'context-mismatch', detail: `Unknown job ${jobId}.` };
    }
    if (remembered.job.applicationId !== worker.applicationId) {
      const detail =
        `Job ${jobId} belongs to ${String(remembered.job.applicationId)}, not ` +
        `${String(worker.applicationId)}.`;
      await this.containIsolationFailure(worker, detail);
      return { kind: 'failed', code: 'isolation-violation', detail };
    }

    /**
     * A claim is not an authorization to keep going.
     *
     * State can change between claiming and running — an operator quarantines an application,
     * which is exactly when work must stop, not when the next claim is denied. Re-reading here is
     * what makes quarantine take effect on executions already in flight.
     */
    const application = await this.options.applications.get(worker.applicationId);
    if (!application) {
      return {
        kind: 'failed',
        code: 'context-mismatch',
        detail: `Application ${String(worker.applicationId)} is no longer registered.`,
      };
    }
    if (String(application.cloudProjectId) !== String(worker.cloudProjectId)) {
      return {
        kind: 'failed',
        code: 'context-mismatch',
        detail:
          `Worker ${String(worker.workerId)} is authenticated for ` +
          `${String(worker.cloudProjectId)} but the application is registered on ` +
          `${String(application.cloudProjectId)}.`,
      };
    }
    if (!isDispatchable(application)) {
      return {
        kind: 'failed',
        code: 'application-not-dispatchable',
        detail: `Application ${String(application.id)} is "${application.status}".`,
      };
    }

    try {
      // The acting worker is the authenticated one, so the lease this phase acquires belongs to it.
      const outcome = await this.options.engine.tickScoped(worker.applicationId, worker.workerId);
      if (outcome.kind === 'idle') {
        return { kind: 'idle', detail: 'Nothing eligible to advance.' };
      }
      return {
        kind: 'advanced',
        taskId: outcome.taskId,
        from: outcome.from,
        to: outcome.to,
        detail: outcome.detail,
      };
    } catch (error) {
      if (error instanceof SuspendingError) {
        return { kind: 'failed', code: 'budget-exhausted', detail: error.detail };
      }
      if (error instanceof AgentFailure) {
        return { kind: 'failed', code: error.code, detail: error.detail };
      }
      const classified = classifyError(error);
      return { kind: 'failed', code: classified.code, detail: classified.detail };
    }
  }

  async heartbeat(
    worker: AuthenticatedWorker,
    taskId: TaskId,
    extendMs: number,
  ): Promise<{ readonly expiresAt: string }> {
    const task = this.taskOf(worker, taskId);
    const renewed = await this.options.engine.heartbeat(task.id, worker.workerId, extendMs);
    if (!renewed.lease) {
      throw new DispatchError('lease-held-elsewhere', `Task ${String(taskId)} lost its lease.`);
    }
    return { expiresAt: renewed.lease.expiresAt };
  }

  async reportGate(
    worker: AuthenticatedWorker,
    taskId: TaskId,
    result: GateResult,
  ): Promise<void> {
    const task = this.taskOf(worker, taskId);
    await this.options.engine.recordGateResult(task.id, result);
  }

  async release(worker: AuthenticatedWorker, taskId: TaskId, reason: string): Promise<void> {
    const task = this.taskOf(worker, taskId);
    await this.options.engine.release(task.id, worker.workerId);
    // The reason is not persisted as an event: releasing is operational, not part of the task's
    // history. Expiry and failure are the events that matter.
    void reason;
  }

  // ---------------------------------------------------------------------------------------------

  /**
   * Resolves a task and proves it belongs to the worker's application before anything happens to it.
   * This is the check that a forged task id runs into.
   */
  private taskOf(worker: AuthenticatedWorker, taskId: TaskId): Task {
    let task: Task;
    try {
      task = this.options.engine.get(taskId);
    } catch {
      // An unknown id is a refusal, not a server error: the caller supplied it.
      throw new DispatchError('task-not-found', `Task ${String(taskId)} is not known to the engine.`);
    }
    if (task.projectId !== worker.applicationId) {
      throw new DispatchError(
        'task-not-in-application',
        `Task ${String(taskId)} belongs to ${String(task.projectId)}, not ` +
          `${String(worker.applicationId)}.`,
      );
    }
    return task;
  }

  /**
   * Quarantines the offending application and raises an alert.
   *
   * Quarantine is durable and stops the next claim, so every execution the application had in flight
   * comes to rest without a second decision. Nothing touches the other application's state.
   */
  private async containIsolationFailure(
    worker: AuthenticatedWorker,
    detail: string,
  ): Promise<void> {
    const at = this.options.clock.now();
    try {
      const application = await this.options.applications.get(worker.applicationId);
      if (application && application.status !== 'quarantined' && application.status !== 'archived') {
        await this.options.applications.transition(application.id, 'quarantine');
      }
    } catch {
      // A failure to quarantine must not hide the original violation; the alert still goes out.
    }
    await this.options.onSecurityAlert?.({
      at,
      code: 'cross-application-job',
      applicationId: worker.applicationId,
      workerId: String(worker.workerId),
      detail,
    });
  }

  private findByJobId(jobId: string): RememberedClaim | undefined {
    for (const claim of this.claims.values()) {
      if (claim.job.jobId === jobId) return claim;
    }
    return undefined;
  }

  private jobFor(
    applicationId: ProjectId,
    cloudProjectId: CloudProjectId,
    task: Task,
  ): ExecutionJob {
    return {
      jobId: jobIdFor(applicationId, task.id, task.attempt, task.state),
      applicationId,
      cloudProjectId,
      taskId: task.id,
      phase: task.state,
      attempt: task.attempt,
      maxAttempts: task.maxAttempts,
      requiredGates: task.requiredGates,
      acceptanceCriteria: task.acceptanceCriteria,
      workspaceRoot: this.options.workspaceRootFor(applicationId),
      egressAllowlist: [...this.options.egressAllowlist],
      budget: this.options.budget.perTask,
      leaseExpiresAt: task.lease?.expiresAt ?? null,
    };
  }
}

export { DomainError };
