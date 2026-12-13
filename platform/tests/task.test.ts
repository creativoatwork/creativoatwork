import { describe, expect, it } from 'vitest';
import {
  acquireLease,
  advanceTo,
  beginImplementation,
  canAttempt,
  canTransition,
  markReady,
  remainingAttempts,
  requestCorrection,
  selectNextTask,
  succeed,
  suspend,
  tasksBlockedByDependencies,
  taskId,
  actorId,
  projectId,
  workerId,
  type Task,
  type TaskState,
} from '../src/index.ts';
import { taskFromInit } from '../src/index.ts';

const NOW = '2026-01-01T09:00:00.000Z';
const LATER = '2026-01-01T09:05:00.000Z';
const PROJECT = projectId('proj-alpha');
const DEVELOPER = actorId('actor-developer');

function task(overrides: Partial<Parameters<typeof taskFromInit>[0]> = {}): Task {
  return taskFromInit({
    id: taskId('task_0001'),
    projectId: PROJECT,
    milestone: 'M1',
    title: 'Do the thing',
    acceptanceCriteria: ['it works'],
    dependsOn: [],
    requiredGates: ['build', 'review'],
    maxAttempts: 2,
    createdAt: NOW,
    ...overrides,
  });
}

function lease() {
  return { workerId: workerId('worker-1'), acquiredAt: NOW, expiresAt: '2026-01-01T09:15:00.000Z' };
}

/** A task that has been promoted by the scheduler and may now be implemented. */
function ready(overrides: Partial<Parameters<typeof taskFromInit>[0]> = {}): Task {
  return markReady(task(overrides), NOW);
}

describe('the transition table', () => {
  const illegal: [TaskState, TaskState][] = [
    ['pending', 'succeeded'],
    ['pending', 'testing'],
    ['ready', 'reviewing'],
    ['testing', 'succeeded'],
    ['succeeded', 'ready'],
    ['cancelled', 'ready'],
  ];

  it.each(illegal)('refuses %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
  });

  const legal: [TaskState, TaskState][] = [
    ['pending', 'ready'],
    ['ready', 'implementing'],
    ['implementing', 'testing'],
    ['testing', 'reviewing'],
    ['reviewing', 'verifying'],
    ['verifying', 'gating'],
    ['gating', 'succeeded'],
    ['testing', 'ready'],
    ['suspended', 'ready'],
  ];

  it.each(legal)('permits %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
  });
});

describe('attempt budget', () => {
  it('increments on entry to implementation, not on success', () => {
    const result = beginImplementation(ready(), { implementer: DEVELOPER, lease: lease(), at: NOW });
    expect(result.state).toBe('implementing');
    expect(result.attempt).toBe(1);
  });

  it('refuses a further attempt once the budget is spent', () => {
    const spent = beginImplementation(ready({ maxAttempts: 1 }), {
      implementer: DEVELOPER,
      lease: lease(),
      at: NOW,
    });
    const corrected = requestCorrection(spent, { gates: ['build'], detail: 'build failed' }, LATER);
    expect(canAttempt(corrected)).toBe(false);
    expect(remainingAttempts(corrected)).toBe(0);
    expect(() =>
      beginImplementation(corrected, { implementer: DEVELOPER, lease: lease(), at: LATER }),
    ).toThrow(/ATTEMPT_BUDGET_EXHAUSTED|attempts/);
  });

  it('keeps the failure that caused the correction', () => {
    const implemented = beginImplementation(ready(), {
      implementer: DEVELOPER,
      lease: lease(),
      at: NOW,
    });
    const testing = advanceTo(implemented, 'testing', NOW);
    const corrected = requestCorrection(
      testing,
      { gates: ['review'], detail: 'reviewer rejected' },
      LATER,
    );
    expect(corrected.state).toBe('ready');
    expect(corrected.lastFailure).toMatchObject({ gates: ['review'], detail: 'reviewer rejected' });
  });
});

describe('immutability of history', () => {
  it('does not mutate the previous value', () => {
    const before = ready();
    const after = beginImplementation(before, { implementer: DEVELOPER, lease: lease(), at: NOW });
    expect(before.state).toBe('ready');
    expect(before.attempt).toBe(0);
    expect(after).not.toBe(before);
  });

  it('refuses to move into the state it is already in', () => {
    expect(() => advanceTo(task(), 'pending', NOW)).toThrow(/already in state/);
  });
});

describe('suspension', () => {
  it('records why and clears the lease', () => {
    const implemented = beginImplementation(ready(), {
      implementer: DEVELOPER,
      lease: lease(),
      at: NOW,
    });
    const blocked = suspend(implemented, { reason: 'gates-not-satisfied', detail: 'build failed' }, LATER);
    expect(blocked.state).toBe('suspended');
    expect(blocked.lease).toBeNull();
    expect(blocked.blocker).toMatchObject({ reason: 'gates-not-satisfied' });
  });

  it('cannot succeed from a suspended state', () => {
    const blocked = suspend(task(), { reason: 'x', detail: 'y' }, NOW);
    expect(() => succeed(blocked, LATER)).toThrow(/ILLEGAL_TRANSITION|may not move/);
  });
});

describe('lease acquisition', () => {
  it('refuses a second lease while one is held', () => {
    const leased = acquireLease(task(), { workerId: workerId('worker-1'), at: NOW, ttlMs: 60_000 });
    expect(() =>
      acquireLease(leased, { workerId: workerId('worker-2'), at: NOW, ttlMs: 60_000 }),
    ).toThrow(/LEASE_HELD|already leased/);
  });
});

describe('selection', () => {
  function withState(state: TaskState, id: string, overrides: Partial<Parameters<typeof taskFromInit>[0]> = {}) {
    const base = task({ id: taskId(id), ...overrides });
    return { ...base, state };
  }

  it('prefers a task already in flight over starting a new one', () => {
    const inFlight = withState('gating', 'task_0002');
    const ready = markReady(withState('pending', 'task_0001'), NOW);
    expect(selectNextTask([ready, inFlight])?.id).toBe(inFlight.id);
  });

  it('does not schedule a task whose dependency has not succeeded', () => {
    const dependency = markReady(withState('pending', 'task_0001'), NOW);
    const dependent = withState('pending', 'task_0002', { dependsOn: [taskId('task_0001')] });
    const chosen = selectNextTask([dependency, dependent]);
    expect(chosen?.id).toBe(dependency.id);

    const afterDependency = { ...dependency, state: 'succeeded' as TaskState };
    expect(selectNextTask([afterDependency, dependent])?.id).toBe(dependent.id);
  });

  it('does not treat a suspended task as satisfied', () => {
    const dependency = withState('suspended', 'task_0001');
    const dependent = withState('pending', 'task_0002', { dependsOn: [taskId('task_0001')] });
    expect(selectNextTask([dependency, dependent])).toBeNull();
    expect(tasksBlockedByDependencies([dependency, dependent])).toEqual([dependent]);
  });

  it('reports a dependency that does not exist as unmet', () => {
    const orphan = withState('pending', 'task_0002', { dependsOn: [taskId('task_9999')] });
    expect(tasksBlockedByDependencies([orphan])).toEqual([orphan]);
  });

  it('returns null when everything is terminal', () => {
    expect(selectNextTask([withState('succeeded', 'task_0001')])).toBeNull();
  });
});
