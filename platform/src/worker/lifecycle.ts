/**
 * Worker VM lifecycle.
 *
 * One dedicated VM per application, off by default, started when there is authorized work and stopped
 * when there is not — without ever letting automation override a human.
 *
 * The invariant that carries the weight is small and checkable:
 *
 *   **Automatic start is permitted only from `idle-stopped`.**
 *
 * A manual stop moves the VM to `stopped`, which no automatic transition may leave. Everything else —
 * modes, idle timeouts, maximum runtimes — is policy on top of that one rule, which is why the rule is
 * stated as a state distinction rather than a boolean flag that a second code path could forget to
 * check.
 *
 * Two other properties matter:
 *
 * - **A maximum runtime drains, it does not kill.** If an execution is active the VM is asked to stop
 *   after the current phase, so a long agent run is interrupted at a boundary rather than mid-write.
 * - **A stopped VM is not a deleted VM.** Disks, workspaces and checkpoints survive; nothing in this
 *   module deletes data.
 */

import type { ProjectId, TaskId } from '../ids.ts';
import { DomainError } from '../domain/task.ts';

export const WORKER_STATES = [
  'provisioning',
  /** Stopped by the platform because there was no work. Auto-start may leave this state. */
  'idle-stopped',
  'starting',
  'running',
  'stopping',
  /** Stopped by a human. Auto-start may **not** leave this state. */
  'stopped',
  'failed',
  'quarantined',
] as const;

export type WorkerState = (typeof WORKER_STATES)[number];

/** Whether the platform may start this worker on its own. */
export type WorkerMode = 'automatic' | 'manual';

export type StopReason = 'manual' | 'idle-timeout' | 'max-runtime' | 'failure' | null;

export interface ActiveExecution {
  readonly taskId: TaskId;
  readonly startedAt: string;
}

export interface WorkerLifecycle {
  readonly applicationId: ProjectId;
  readonly state: WorkerState;
  readonly mode: WorkerMode;
  readonly idleTimeoutMs: number;
  readonly maxRuntimeMs: number;
  readonly runningSince: string | null;
  readonly lastStartedAt: string | null;
  readonly lastStoppedAt: string | null;
  /**
   * When work last happened — an execution starting or finishing, or the VM starting. Idle time is
   * measured from here, not from `runningSince`, so a worker that finished a task two minutes ago is
   * not immediately idle-stopped.
   */
  readonly lastActivityAt: string | null;
  readonly stopReason: StopReason;
  readonly activeExecution: ActiveExecution | null;
  readonly health: 'unknown' | 'healthy' | 'unreachable';
  readonly failure: string | null;
  /**
   * True when a stop was attempted and failed, so the VM may still be running and may still be
   * billing. A quarantine with this set is the only state a stop failure may produce: the operator
   * must look before anything else happens, and no automatic transition may leave it.
   */
  readonly unsafeRunning: boolean;
  /**
   * Consecutive start failures. Bounded by `maxStartAttempts`, and the reason it exists is the
   * requirement that a failed start cannot cause uncontrolled retries: two attempts with backoff,
   * then the worker stops and waits for a human.
   */
  readonly startFailures: number;
  /** Automatic start is refused before this instant. Null when not in backoff. */
  readonly retryAfter: string | null;
  readonly maxStartAttempts: number;
  readonly startBackoffMs: number;
}

export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_RUNTIME_MS = 4 * 60 * 60 * 1000;

export function initialLifecycle(
  applicationId: ProjectId,
  options: {
    readonly mode?: WorkerMode;
    readonly idleTimeoutMs?: number;
    readonly maxRuntimeMs?: number;
    readonly maxStartAttempts?: number;
    readonly startBackoffMs?: number;
  } = {},
): WorkerLifecycle {
  return {
    applicationId,
    state: 'provisioning',
    mode: options.mode ?? 'automatic',
    idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    maxRuntimeMs: options.maxRuntimeMs ?? DEFAULT_MAX_RUNTIME_MS,
    runningSince: null,
    lastStartedAt: null,
    lastStoppedAt: null,
    lastActivityAt: null,
    stopReason: null,
    activeExecution: null,
    health: 'unknown',
    failure: null,
    unsafeRunning: false,
    startFailures: 0,
    retryAfter: null,
    maxStartAttempts: options.maxStartAttempts ?? 2,
    startBackoffMs: options.startBackoffMs ?? 60_000,
  };
}

export type LifecycleEvent =
  | { readonly type: 'provisioned'; readonly at: string }
  | { readonly type: 'start-requested'; readonly source: 'automatic' | 'manual'; readonly at: string }
  | { readonly type: 'started'; readonly at: string }
  | {
      readonly type: 'stop-requested';
      readonly reason: 'manual' | 'idle-timeout' | 'max-runtime';
      readonly at: string;
    }
  | {
      readonly type: 'start-failed';
      readonly source: 'automatic' | 'manual';
      readonly detail: string;
      readonly at: string;
    }
  | { readonly type: 'stopped'; readonly at: string }
  | { readonly type: 'execution-started'; readonly taskId: TaskId; readonly at: string }
  | { readonly type: 'execution-finished'; readonly at: string }
  | {
      readonly type: 'failed';
      readonly detail: string;
      readonly at: string;
      /** Set when a stop was attempted and failed: the VM may still be running. */
      readonly unsafeRunning?: boolean;
    }
  | {
      readonly type: 'quarantined';
      readonly detail: string;
      readonly at: string;
      readonly unsafeRunning?: boolean;
    }
  | { readonly type: 'released'; readonly at: string }
  | { readonly type: 'set-mode'; readonly mode: WorkerMode }
  | {
      readonly type: 'configured';
      readonly idleTimeoutMs?: number;
      readonly maxRuntimeMs?: number;
    };

const TRANSITIONS: Readonly<Record<WorkerState, readonly WorkerState[]>> = {
  provisioning: ['idle-stopped', 'failed', 'quarantined'],
  'idle-stopped': ['starting', 'stopped', 'failed', 'quarantined'],
  // Back to `idle-stopped` on a recoverable start failure, so a bounded retry can be scheduled.
  starting: ['running', 'stopping', 'idle-stopped', 'failed', 'quarantined'],
  running: ['stopping', 'failed', 'quarantined'],
  stopping: ['idle-stopped', 'stopped', 'failed', 'quarantined'],
  stopped: ['starting', 'failed', 'quarantined'],
  failed: ['starting', 'idle-stopped', 'stopped', 'quarantined'],
  quarantined: ['stopped'],
};

export function canTransitionWorker(from: WorkerState, to: WorkerState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** States in which the VM is (or may be) powered on. */
export function isPowered(state: WorkerState): boolean {
  return state === 'starting' || state === 'running' || state === 'stopping';
}

export function isStopped(state: WorkerState): boolean {
  return state === 'idle-stopped' || state === 'stopped' || state === 'provisioning';
}

function move(worker: WorkerLifecycle, to: WorkerState, patch: Partial<WorkerLifecycle>): WorkerLifecycle {
  if (!canTransitionWorker(worker.state, to)) {
    throw new DomainError(
      'ILLEGAL_WORKER_TRANSITION',
      `Worker for ${String(worker.applicationId)} may not move from "${worker.state}" to "${to}".`,
    );
  }
  return { ...worker, ...patch, state: to };
}

/**
 * The rule the whole design rests on.
 *
 * Automatic work may only wake a worker the platform itself put to sleep. A worker in `stopped` is
 * there because a human said so, and no configuration makes that reversible without a human.
 */
export function mayAutoStart(worker: WorkerLifecycle): boolean {
  return worker.state === 'idle-stopped' && worker.mode === 'automatic';
}

export type StartRefusal =
  | 'manual-mode'
  | 'manual-stop'
  | 'quarantined'
  | 'not-ready'
  | 'already-running'
  | 'in-flight'
  | 'backoff';

export function refusalForStart(
  worker: WorkerLifecycle,
  source: 'automatic' | 'manual',
  now?: string,
): StartRefusal | null {
  if (worker.state === 'quarantined') return 'quarantined';
  if (worker.state === 'provisioning') return 'not-ready';
  if (isPowered(worker.state)) return 'already-running';
  if (worker.state === 'stopping') return 'in-flight';
  if (source === 'automatic') {
    if (worker.mode !== 'automatic') return 'manual-mode';
    if (worker.state === 'stopped') return 'manual-stop';
    if (worker.state === 'failed') return 'in-flight';
    // Bounded retries: after a failed start the worker waits before the next automatic attempt.
    if (now !== undefined && worker.retryAfter !== null && Date.parse(worker.retryAfter) > Date.parse(now)) {
      return 'backoff';
    }
  }
  return null;
}

/** True while an automatic start would be refused purely for backoff. */
export function isInStartBackoff(worker: WorkerLifecycle, now: string): boolean {
  return worker.retryAfter !== null && Date.parse(worker.retryAfter) > Date.parse(now);
}

export function applyLifecycleEvent(worker: WorkerLifecycle, event: LifecycleEvent): WorkerLifecycle {
  switch (event.type) {
    case 'provisioned':
      return move(worker, 'idle-stopped', { health: 'unknown', failure: null });

    case 'start-requested': {
      const refusal = refusalForStart(worker, event.source, event.at);
      if (refusal !== null) {
        throw new DomainError(
          'WORKER_START_REFUSED',
          `Worker for ${String(worker.applicationId)} cannot start (${event.source}): ${refusal}.`,
        );
      }
      return move(worker, 'starting', {
        stopReason: null,
        failure: null,
        // An explicit manual start clears any pending backoff: the operator has decided.
        ...(event.source === 'manual' ? { retryAfter: null } : {}),
      });
    }

    case 'started':
      return move(worker, 'running', {
        runningSince: event.at,
        lastStartedAt: event.at,
        lastActivityAt: event.at,
        health: 'healthy',
        failure: null,
        // A fresh start means the VM is known to be up and, if this state was reached at all, past
        // its guards. The uncertainty from an earlier failed stop is resolved.
        unsafeRunning: false,
        startFailures: 0,
        retryAfter: null,
      });

    case 'start-failed': {
      if (worker.state !== 'starting') {
        throw new DomainError(
          'WORKER_NOT_STARTING',
          `Worker for ${String(worker.applicationId)} is "${worker.state}" and cannot fail a start.`,
        );
      }
      const failures = worker.startFailures + 1;
      // A manual start that fails is reported immediately: an operator is watching, and a silent
      // retry would hide the error behind a spinner.
      if (event.source === 'manual' || failures >= worker.maxStartAttempts) {
        return move(worker, 'failed', {
          failure: event.detail,
          health: 'unreachable',
          runningSince: null,
          startFailures: failures,
          retryAfter: null,
          stopReason: 'failure',
        });
      }
      const backoff = worker.startBackoffMs * 2 ** (failures - 1);
      return move(worker, 'idle-stopped', {
        failure: event.detail,
        health: 'unknown',
        startFailures: failures,
        retryAfter: new Date(Date.parse(event.at) + backoff).toISOString(),
      });
    }

    case 'stop-requested':
      return move(worker, 'stopping', { stopReason: event.reason });

    case 'stopped':
      return move(worker, worker.stopReason === 'manual' ? 'stopped' : 'idle-stopped', {
        runningSince: null,
        lastStoppedAt: event.at,
        activeExecution: null,
        health: 'unknown',
        // The provider reported the instance stopped, which is what clears the earlier doubt.
        unsafeRunning: false,
      });

    case 'execution-started':
      // An execution may only begin on a running worker: record-keeping must not imply liveness.
      if (worker.state !== 'running') {
        throw new DomainError(
          'WORKER_NOT_RUNNING',
          `Worker for ${String(worker.applicationId)} is "${worker.state}" and cannot take a task.`,
        );
      }
      return {
        ...worker,
        activeExecution: { taskId: event.taskId, startedAt: event.at },
        lastActivityAt: event.at,
      };

    case 'execution-finished':
      return { ...worker, activeExecution: null, lastActivityAt: event.at };

    case 'failed':
      return move(worker, 'failed', {
        failure: event.detail,
        health: 'unreachable',
        activeExecution: null,
        runningSince: null,
        stopReason: 'failure',
        unsafeRunning: event.unsafeRunning ?? false,
      });

    case 'quarantined':
      return move(worker, 'quarantined', {
        failure: event.detail,
        activeExecution: null,
        unsafeRunning: event.unsafeRunning ?? worker.unsafeRunning,
      });

    case 'released':
      // An operator has confirmed the instance is stopped; that is what clears the doubt.
      return move(worker, 'stopped', { failure: null, stopReason: 'manual', unsafeRunning: false });

    case 'set-mode':
      // Changing the mode never moves the VM. Switching to automatic does not start anything; the
      // next dispatch decides, and a `stopped` worker still refuses.
      return { ...worker, mode: event.mode };

    case 'configured':
      return {
        ...worker,
        ...(event.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: event.idleTimeoutMs }),
        ...(event.maxRuntimeMs === undefined ? {} : { maxRuntimeMs: event.maxRuntimeMs }),
      };
  }
}

export type LifecycleAction =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'stop';
      readonly reason: 'idle-timeout' | 'max-runtime';
      readonly detail: string;
    }
  | {
      readonly kind: 'drain';
      readonly reason: 'max-runtime';
      readonly detail: string;
    };

/**
 * What the supervisor should do, based purely on time and state.
 *
 * Three cases, in order of urgency: a maximum runtime with work in flight drains (so the phase can
 * finish), a maximum runtime with nothing in flight stops, and idle time stops a worker that is doing
 * nothing. A worker with an active execution is never stopped for idleness.
 */
export function evaluateLifecycle(worker: WorkerLifecycle, now: string): LifecycleAction {
  if (worker.state !== 'running') return { kind: 'none' };

  const current = Date.parse(now);
  const startedAt = worker.runningSince === null ? null : Date.parse(worker.runningSince);

  if (startedAt !== null && current - startedAt >= worker.maxRuntimeMs) {
    if (worker.activeExecution !== null) {
      return {
        kind: 'drain',
        reason: 'max-runtime',
        detail:
          `Worker has run for ${current - startedAt}ms, exceeding its ${worker.maxRuntimeMs}ms ` +
          'maximum; draining after the current phase.',
      };
    }
    return {
      kind: 'stop',
      reason: 'max-runtime',
      detail: `Worker reached its ${worker.maxRuntimeMs}ms maximum runtime with no active execution.`,
    };
  }

  if (worker.activeExecution !== null) return { kind: 'none' };

  const lastActivity = worker.lastActivityAt === null ? startedAt : Date.parse(worker.lastActivityAt);
  if (lastActivity !== null && current - lastActivity >= worker.idleTimeoutMs) {
    return {
      kind: 'stop',
      reason: 'idle-timeout',
      detail:
        `Worker has been idle for ${current - lastActivity}ms, exceeding its ` +
        `${worker.idleTimeoutMs}ms idle timeout.`,
    };
  }

  return { kind: 'none' };
}

/** A one-line status for the dashboard, matching the states the operator asked to distinguish. */
export function describeWorkerState(worker: WorkerLifecycle): string {
  switch (worker.state) {
    case 'idle-stopped':
      return 'Automatically stopped';
    case 'stopped':
      return 'Manually stopped';
    case 'running':
      return worker.activeExecution === null ? 'Running (idle)' : 'Running (executing)';
    case 'starting':
      return 'Starting';
    case 'stopping':
      return 'Stopping';
    case 'failed':
      return 'Failed';
    case 'quarantined':
      return 'Quarantined';
    case 'provisioning':
      return 'Provisioning';
  }
}
