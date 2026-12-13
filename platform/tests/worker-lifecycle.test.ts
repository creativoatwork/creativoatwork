/**
 * The lifecycle state machine.
 *
 * The test that carries the requirement is "a manual stop is never undone automatically". Everything
 * else is policy around it.
 */

import { describe, expect, it } from 'vitest';
import {
  DomainError,
  applyLifecycleEvent,
  canTransitionWorker,
  describeWorkerState,
  evaluateLifecycle,
  initialLifecycle,
  isPowered,
  mayAutoStart,
  projectId,
  refusalForStart,
  taskId,
  WORKER_STATES,
  type WorkerLifecycle,
} from '../src/index.ts';

const APP = projectId('alpha');
const AT = '2026-12-13T10:00:00.000Z';

function provisioned(overrides: Partial<WorkerLifecycle> = {}): WorkerLifecycle {
  return {
    ...applyLifecycleEvent(initialLifecycle(APP), { type: 'provisioned', at: AT }),
    ...overrides,
  };
}

function running(overrides: Partial<WorkerLifecycle> = {}): WorkerLifecycle {
  const started = applyLifecycleEvent(provisioned(), {
    type: 'start-requested',
    source: 'manual',
    at: AT,
  });
  return {
    ...applyLifecycleEvent(started, { type: 'started', at: AT }),
    ...overrides,
  };
}

describe('transitions', () => {
  it('starts in provisioning and becomes idle-stopped', () => {
    const worker = provisioned();
    expect(worker.state).toBe('idle-stopped');
    expect(describeWorkerState(worker)).toBe('Automatically stopped');
  });

  it('does not allow skipping straight to running', () => {
    expect(canTransitionWorker('idle-stopped', 'running')).toBe(false);
    expect(canTransitionWorker('stopped', 'running')).toBe(false);
  });

  it('refuses an illegal transition loudly', () => {
    expect(() =>
      applyLifecycleEvent(provisioned(), { type: 'started', at: AT }),
    ).toThrow(DomainError);
  });

  it('never leaves quarantine automatically', () => {
    const quarantined = applyLifecycleEvent(running(), {
      type: 'quarantined',
      detail: 'isolation failure',
      at: AT,
    });
    expect(quarantined.state).toBe('quarantined');
    expect(refusalForStart(quarantined, 'automatic')).toBe('quarantined');
    expect(refusalForStart(quarantined, 'manual')).toBe('quarantined');
  });

  it('releases quarantine to a stopped worker, not a running one', () => {
    const quarantined = applyLifecycleEvent(running(), {
      type: 'quarantined',
      detail: 'x',
      at: AT,
    });
    const released = applyLifecycleEvent(quarantined, { type: 'released', at: AT });
    expect(released.state).toBe('stopped');
    expect(mayAutoStart(released)).toBe(false);
  });
});

describe('a manual stop is never undone automatically', () => {
  it('moves a running worker through stopping to stopped', () => {
    const stopping = applyLifecycleEvent(running(), {
      type: 'stop-requested',
      reason: 'manual',
      at: AT,
    });
    expect(stopping.state).toBe('stopping');
    const stopped = applyLifecycleEvent(stopping, { type: 'stopped', at: AT });
    expect(stopped.state).toBe('stopped');
    expect(describeWorkerState(stopped)).toBe('Manually stopped');
  });

  it('refuses an automatic start after a manual stop', () => {
    const stopping = applyLifecycleEvent(running(), {
      type: 'stop-requested',
      reason: 'manual',
      at: AT,
    });
    const stopped = applyLifecycleEvent(stopping, { type: 'stopped', at: AT });

    expect(mayAutoStart(stopped)).toBe(false);
    expect(refusalForStart(stopped, 'automatic')).toBe('manual-stop');
    expect(() =>
      applyLifecycleEvent(stopped, { type: 'start-requested', source: 'automatic', at: AT }),
    ).toThrow(/manual-stop/);
  });

  it('still permits an operator to start it again', () => {
    const stopped = applyLifecycleEvent(
      applyLifecycleEvent(running(), { type: 'stop-requested', reason: 'manual', at: AT }),
      { type: 'stopped', at: AT },
    );
    const starting = applyLifecycleEvent(stopped, {
      type: 'start-requested',
      source: 'manual',
      at: AT,
    });
    expect(starting.state).toBe('starting');
  });

  it('returns an idle-stopped worker to idle-stopped, not stopped', () => {
    const stopping = applyLifecycleEvent(running(), {
      type: 'stop-requested',
      reason: 'idle-timeout',
      at: AT,
    });
    const stopped = applyLifecycleEvent(stopping, { type: 'stopped', at: AT });
    expect(stopped.state).toBe('idle-stopped');
    expect(mayAutoStart(stopped)).toBe(true);
  });
});

describe('modes', () => {
  it('refuses automatic starts in manual mode, and allows them again after switching', () => {
    const manual = applyLifecycleEvent(provisioned(), { type: 'set-mode', mode: 'manual' });
    expect(refusalForStart(manual, 'automatic')).toBe('manual-mode');
    expect(refusalForStart(manual, 'manual')).toBeNull();

    const automatic = applyLifecycleEvent(manual, { type: 'set-mode', mode: 'automatic' });
    expect(mayAutoStart(automatic)).toBe(true);
  });

  it('does not power anything on when the mode changes', () => {
    const changed = applyLifecycleEvent(provisioned(), { type: 'set-mode', mode: 'automatic' });
    expect(changed.state).toBe('idle-stopped');
    expect(isPowered(changed.state)).toBe(false);
  });
});

describe('executions', () => {
  it('records an execution only on a running worker', () => {
    const worker = applyLifecycleEvent(running(), {
      type: 'execution-started',
      taskId: taskId('task_0001'),
      at: AT,
    });
    expect(worker.activeExecution?.taskId).toBe(taskId('task_0001'));

    expect(() =>
      applyLifecycleEvent(provisioned(), {
        type: 'execution-started',
        taskId: taskId('task_0002'),
        at: AT,
      }),
    ).toThrow(/cannot take a task/);
  });

  it('clears the execution and updates activity when it finishes', () => {
    const busy = applyLifecycleEvent(running(), {
      type: 'execution-started',
      taskId: taskId('task_0001'),
      at: AT,
    });
    const done = applyLifecycleEvent(busy, {
      type: 'execution-finished',
      at: '2026-12-13T10:05:00.000Z',
    });
    expect(done.activeExecution).toBeNull();
    expect(done.lastActivityAt).toBe('2026-12-13T10:05:00.000Z');
  });
});

describe('time-based evaluation', () => {
  const base = { idleTimeoutMs: 60_000, maxRuntimeMs: 600_000 };

  it('does nothing while there is activity', () => {
    const worker = running({ ...base, lastActivityAt: AT, runningSince: AT });
    expect(evaluateLifecycle(worker, '2026-12-13T10:00:30.000Z').kind).toBe('none');
  });

  it('stops an idle worker once the idle timeout passes', () => {
    const worker = running({ ...base, lastActivityAt: AT, runningSince: AT });
    const action = evaluateLifecycle(worker, '2026-12-13T10:02:00.000Z');
    expect(action.kind).toBe('stop');
    if (action.kind === 'stop') expect(action.reason).toBe('idle-timeout');
  });

  it('never stops a worker with an active execution for idleness', () => {
    const worker = running({
      ...base,
      runningSince: AT,
      lastActivityAt: AT,
      activeExecution: { taskId: taskId('task_0001'), startedAt: AT },
    });
    expect(evaluateLifecycle(worker, '2026-12-13T10:02:00.000Z').kind).toBe('none');
  });

  it('drains rather than killing when the maximum runtime passes mid-execution', () => {
    const worker = running({
      ...base,
      runningSince: AT,
      lastActivityAt: AT,
      activeExecution: { taskId: taskId('task_0001'), startedAt: AT },
    });
    const action = evaluateLifecycle(worker, '2026-12-13T10:20:00.000Z');
    expect(action.kind).toBe('drain');
    if (action.kind === 'drain') expect(action.reason).toBe('max-runtime');
  });

  it('stops when the maximum runtime passes with nothing running', () => {
    const worker = running({ ...base, runningSince: AT, lastActivityAt: AT });
    const action = evaluateLifecycle(worker, '2026-12-13T10:20:00.000Z');
    expect(action.kind).toBe('stop');
    if (action.kind === 'stop') expect(action.reason).toBe('max-runtime');
  });

  it('evaluates nothing for a worker that is not running', () => {
    expect(evaluateLifecycle(provisioned(), '2026-12-13T23:00:00.000Z').kind).toBe('none');
  });
});

describe('configuration', () => {
  it('changes timeouts without changing state', () => {
    const configured = applyLifecycleEvent(provisioned(), {
      type: 'configured',
      idleTimeoutMs: 120_000,
      maxRuntimeMs: 3_600_000,
    });
    expect(configured.idleTimeoutMs).toBe(120_000);
    expect(configured.maxRuntimeMs).toBe(3_600_000);
    expect(configured.state).toBe('idle-stopped');
  });

  it('accepts partial configuration', () => {
    const configured = applyLifecycleEvent(provisioned(), { type: 'configured', idleTimeoutMs: 1_000 });
    expect(configured.idleTimeoutMs).toBe(1_000);
    expect(configured.maxRuntimeMs).toBeGreaterThan(1_000);
  });
});

describe('the state list', () => {
  it('covers exactly the statuses the dashboard must distinguish', () => {
    expect([...WORKER_STATES]).toEqual([
      'provisioning',
      'idle-stopped',
      'starting',
      'running',
      'stopping',
      'stopped',
      'failed',
      'quarantined',
    ]);
  });
});
