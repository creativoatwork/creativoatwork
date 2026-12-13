/**
 * Dispatch and execution contracts.
 *
 * A **job** is what a worker is told to do: one task, one phase, one workspace, one budget, derived
 * from registered state. It contains no path the worker chose and no project id the worker supplied.
 *
 * Jobs are not stored. A job is a projection of the task's current state, so it is durable exactly
 * because the task is: restart the platform, ask again, and you get an equivalent job with the same
 * attempt number. That is the idempotent-dispatch property, and it needs no queue table to hold it.
 *
 * Every method takes an `AuthenticatedWorker`, never a project id. The project is derived from the
 * worker's token and its operator binding, which is why none of these calls can be aimed at another
 * application even by a caller that tries.
 */

import type { CloudProjectId, ProjectId, TaskId } from '../ids.ts';
import type { TaskState } from '../domain/task.ts';
import type { GateKind, GateResult } from '../domain/gates.ts';
import type { BudgetLimits } from '../budget/policy.ts';
import type { FailureCode } from '../agents/errors.ts';
import type { AuthenticatedWorker } from '../worker/identity.ts';

export interface ExecutionJob {
  /** Deterministic: `${applicationId}:${taskId}:${attempt}:${phase}`. Re-claiming yields the same one. */
  readonly jobId: string;
  readonly applicationId: ProjectId;
  readonly cloudProjectId: CloudProjectId;
  readonly taskId: TaskId;
  readonly phase: TaskState;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly requiredGates: readonly GateKind[];
  readonly acceptanceCriteria: readonly string[];
  readonly workspaceRoot: string;
  readonly egressAllowlist: readonly string[];
  readonly budget: BudgetLimits;
  readonly leaseExpiresAt: string | null;
}

export type DispatchDenyCode =
  | 'application-not-found'
  | 'application-not-dispatchable'
  | 'budget-exhausted'
  | 'task-not-found'
  | 'task-not-in-application'
  | 'lease-held-elsewhere'
  /** The worker's authenticated cloud project disagrees with the application record. */
  | 'identity-binding-mismatch'
  /** The worker's VM is not running and may not be started automatically. */
  | 'worker-not-ready';

export type ClaimOutcome =
  | { readonly kind: 'claimed'; readonly job: ExecutionJob; readonly duplicate: boolean }
  | { readonly kind: 'no-work'; readonly detail: string }
  | { readonly kind: 'denied'; readonly code: DispatchDenyCode; readonly detail: string };

export type JobOutcome =
  | {
      readonly kind: 'advanced';
      readonly taskId: TaskId;
      readonly from: TaskState;
      readonly to: TaskState;
      readonly detail: string;
    }
  | { readonly kind: 'idle'; readonly detail: string }
  | { readonly kind: 'failed'; readonly code: FailureCode; readonly detail: string };

export interface ClaimRequest {
  /**
   * Supplied by the worker so a retried claim returns the same job rather than a different one. Two
   * claims with different request ids are two different asks; the same id is the same ask.
   */
  readonly requestId: string;
}

export interface JobDispatcher {
  claim(worker: AuthenticatedWorker, request: ClaimRequest): Promise<ClaimOutcome>;
  run(worker: AuthenticatedWorker, jobId: string): Promise<JobOutcome>;
  heartbeat(
    worker: AuthenticatedWorker,
    taskId: TaskId,
    extendMs: number,
  ): Promise<{ readonly expiresAt: string }>;
  reportGate(worker: AuthenticatedWorker, taskId: TaskId, result: GateResult): Promise<void>;
  release(worker: AuthenticatedWorker, taskId: TaskId, reason: string): Promise<void>;
}

/** Deterministic job identity. Restarting the platform cannot produce a different job for a phase. */
export function jobIdFor(
  applicationId: ProjectId,
  taskId: TaskId,
  attempt: number,
  phase: TaskState,
): string {
  return `${String(applicationId)}:${String(taskId)}:${attempt}:${phase}`;
}
