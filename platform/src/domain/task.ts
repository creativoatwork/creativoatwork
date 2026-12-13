/**
 * The task lifecycle.
 *
 * A task is an immutable value. Every function here returns a new task or throws a `DomainError`;
 * nothing mutates. That is what makes the event log the only source of truth and a restart
 * recoverable — reconstructing state is replaying events through these same functions.
 *
 * The state machine is closed on purpose. If a transition is not in TRANSITIONS it does not exist,
 * and the compiler plus that table are the whole specification. Adding a state means deciding what
 * may enter and leave it, once, in one place.
 */

import type { ActorId, ProjectId, TaskId, WorkerId } from '../ids.ts';
import { EXECUTION_GATES, type GateKind, type GateResult } from './gates.ts';

export const TASK_STATES = [
  'pending',
  'ready',
  'implementing',
  'testing',
  'reviewing',
  'verifying',
  'gating',
  'succeeded',
  'suspended',
  'cancelled',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export type AgentRole = 'architect' | 'developer' | 'reviewer' | 'verifier' | 'qa' | 'security';

export interface Lease {
  readonly workerId: WorkerId;
  readonly acquiredAt: string;
  readonly expiresAt: string;
}

/** Why the last cycle failed. A correction resumes work; it does not end the task. */
export interface FailureNote {
  readonly gates: readonly GateKind[];
  readonly detail: string;
  readonly at: string;
}

/** Why the task stopped needing attention. A suspended task holds its budget and its history. */
export interface BlockerNote {
  readonly reason: string;
  readonly detail: string;
  readonly at: string;
}

export interface Task {
  readonly id: TaskId;
  readonly projectId: ProjectId;
  readonly milestone: string;
  readonly title: string;
  readonly acceptanceCriteria: readonly string[];
  readonly dependsOn: readonly TaskId[];
  readonly requiredGates: readonly GateKind[];
  readonly maxAttempts: number;
  readonly state: TaskState;
  /** Implementation attempts consumed. Incremented on entry to `implementing`, not on success. */
  readonly attempt: number;
  readonly gates: readonly GateResult[];
  readonly implementer: ActorId | null;
  readonly lease: Lease | null;
  readonly lastFailure: FailureNote | null;
  readonly blocker: BlockerNote | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * A failure that must suspend the task rather than earn another attempt.
 *
 * Provider outages and exhausted budgets are not defects in the work; retrying them spends money and
 * attempts to discover something already known. Adapters throw this, the engine suspends, and the
 * operator sees a blocker with a reason instead of three identical failures.
 */
export class SuspendingError extends Error {
  constructor(
    readonly reason: string,
    readonly detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = 'SuspendingError';
  }
}

export class DomainError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
  }
}

/**
 * The complete transition table.
 *
 * Note what is absent: there is no path from `pending` straight to `succeeded`, no path backwards
 * out of `succeeded`, and no self-loop anywhere. A task that must be redone goes through `ready`,
 * which is what increments the attempt counter and therefore what spends budget.
 */
const TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  pending: ['ready', 'cancelled', 'suspended'],
  ready: ['implementing', 'cancelled', 'suspended'],
  implementing: ['testing', 'ready', 'cancelled', 'suspended'],
  testing: ['reviewing', 'gating', 'ready', 'cancelled', 'suspended'],
  reviewing: ['verifying', 'gating', 'ready', 'cancelled', 'suspended'],
  verifying: ['gating', 'ready', 'cancelled', 'suspended'],
  gating: ['succeeded', 'ready', 'cancelled', 'suspended'],
  succeeded: [],
  suspended: ['ready', 'cancelled'],
  cancelled: [],
};

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(state: TaskState): boolean {
  return state === 'succeeded' || state === 'cancelled';
}

/** A task is in flight while the orchestrator owns it. These are resumed, not restarted. */
export function isInFlight(state: TaskState): boolean {
  return (
    state === 'implementing' ||
    state === 'testing' ||
    state === 'reviewing' ||
    state === 'verifying' ||
    state === 'gating'
  );
}

function move(task: Task, to: TaskState, at: string, patch: Partial<Task>): Task {
  if (task.state === to) {
    throw new DomainError('ILLEGAL_TRANSITION', `Task ${task.id} is already in state "${to}".`);
  }
  if (!canTransition(task.state, to)) {
    throw new DomainError(
      'ILLEGAL_TRANSITION',
      `Task ${task.id} may not move from "${task.state}" to "${to}".`,
    );
  }
  return { ...task, ...patch, state: to, updatedAt: at };
}

/**
 * Whether another implementation attempt may be started.
 *
 * The budget is checked before the attempt is spent, so `maxAttempts: 2` permits two
 * implementations and suspends on the third failure rather than running a third time and
 * discovering afterwards that it was not allowed.
 */
export function hasBudget(task: Task): boolean {
  return task.attempt < task.maxAttempts;
}

export function canAttempt(task: Task): boolean {
  return task.state === 'ready' && hasBudget(task);
}

export function remainingAttempts(task: Task): number {
  return Math.max(0, task.maxAttempts - task.attempt);
}

export function markReady(task: Task, at: string): Task {
  return move(task, 'ready', at, {});
}

export function beginImplementation(
  task: Task,
  input: { readonly implementer: ActorId; readonly lease: Lease; readonly at: string },
): Task {
  if (!canAttempt(task)) {
    throw new DomainError(
      'ATTEMPT_BUDGET_EXHAUSTED',
      `Task ${task.id} has used ${task.attempt} of ${task.maxAttempts} attempts.`,
    );
  }
  return move(task, 'implementing', input.at, {
    implementer: input.implementer,
    lease: input.lease,
    attempt: task.attempt + 1,
  });
}

export function submitImplementation(task: Task, at: string): Task {
  return move(task, 'testing', at, {});
}

/** Advances through the post-implementation phases, validating the transition table. */
export function advanceTo(task: Task, to: TaskState, at: string): Task {
  return move(task, to, at, {});
}

/** Records a result without changing state. The gate table is append-only within a task. */
export function recordGate(task: Task, result: GateResult): Task {
  return { ...task, gates: [...task.gates, result], updatedAt: result.at };
}

/** Sends the task back for another attempt, keeping everything learned so far. */
export function requestCorrection(task: Task, note: Omit<FailureNote, 'at'>, at: string): Task {
  return move(task, 'ready', at, { lastFailure: { ...note, at } });
}

export function suspend(task: Task, note: Omit<BlockerNote, 'at'>, at: string): Task {
  return move(task, 'suspended', at, { blocker: { ...note, at }, lease: null });
}

export function succeed(task: Task, at: string): Task {
  return move(task, 'succeeded', at, { lease: null });
}

export function cancel(task: Task, detail: string, at: string): Task {
  return move(task, 'cancelled', at, { lease: null, blocker: { reason: 'cancelled', detail, at } });
}

/** Reopens a suspended task for an operator who has fixed whatever blocked it. */
export function resume(task: Task, at: string): Task {
  return move(task, 'ready', at, { blocker: null });
}

export function acquireLease(
  task: Task,
  input: { readonly workerId: WorkerId; readonly at: string; readonly ttlMs: number },
): Task {
  if (task.lease !== null) {
    throw new DomainError(
      'LEASE_HELD',
      `Task ${task.id} is already leased to worker ${task.lease.workerId} until ${task.lease.expiresAt}.`,
    );
  }
  const lease: Lease = {
    workerId: input.workerId,
    acquiredAt: input.at,
    expiresAt: new Date(Date.parse(input.at) + input.ttlMs).toISOString(),
  };
  return { ...task, lease, updatedAt: input.at };
}

/**
 * Extends a lease. Only the worker holding it may renew it, so two workers cannot both believe they
 * own the same task, and a stale worker cannot revive a lease someone else has taken.
 */
export function renewLease(
  task: Task,
  input: { readonly workerId: WorkerId; readonly at: string; readonly ttlMs: number },
): Task {
  if (task.lease === null || task.lease.workerId !== input.workerId) {
    throw new DomainError(
      'LEASE_NOT_HELD',
      `Task ${task.id} is not leased to worker ${String(input.workerId)}.`,
    );
  }
  const lease: Lease = {
    ...task.lease,
    expiresAt: new Date(Date.parse(input.at) + input.ttlMs).toISOString(),
  };
  return { ...task, lease, updatedAt: input.at };
}

export function releaseLease(task: Task, at: string): Task {
  return { ...task, lease: null, updatedAt: at };
}

/**
 * Chooses the next task to advance.
 *
 * Order: work already in flight first, so a task is never abandoned halfway through its cycle in
 * favour of starting another; then ready, then pending. Dependencies must have *succeeded* — a
 * suspended or cancelled task does not unblock its dependents, because that is precisely the
 * failure mode where unfinished work quietly becomes foundational.
 */
export function selectNextTask(tasks: readonly Task[]): Task | null {
  const satisfied = new Set<string>();
  for (const task of tasks) if (task.state === 'succeeded') satisfied.add(String(task.id));

  const rank = (state: TaskState): number => {
    if (isInFlight(state)) return 0;
    if (state === 'ready') return 1;
    if (state === 'pending') return 2;
    return 3;
  };

  const candidates = tasks
    .filter((task) => rank(task.state) < 3)
    .filter((task) => task.dependsOn.every((dependency) => satisfied.has(String(dependency))))
    .sort((a, b) => {
      const byRank = rank(a.state) - rank(b.state);
      if (byRank !== 0) return byRank;
      const byAge = Date.parse(a.createdAt) - Date.parse(b.createdAt);
      if (byAge !== 0) return byAge;
      return String(a.id) < String(b.id) ? -1 : 1;
    });

  return candidates[0] ?? null;
}

/** Tasks whose dependencies can never be met, reported rather than silently skipped. */
export function tasksBlockedByDependencies(tasks: readonly Task[]): readonly Task[] {
  const byId = new Map(tasks.map((task) => [String(task.id), task]));
  return tasks.filter((task) => {
    if (task.state === 'succeeded' || task.state === 'cancelled') return false;
    return task.dependsOn.some((dependency) => {
      const target = byId.get(String(dependency));
      if (!target) return true; // a dependency that does not exist is an unmet dependency
      return target.state === 'suspended' || target.state === 'cancelled';
    });
  });
}

/** Default gate set for a task whose stack is unknown: everything cheap and deterministic. */
export function defaultRequiredGates(): readonly GateKind[] {
  return [...EXECUTION_GATES.filter((gate) => gate !== 'e2e' && gate !== 'rules-tests'), 'review', 'verification'];
}
