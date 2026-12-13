/**
 * Retry and ambiguous-write handling.
 *
 * The hard case is not a store that refuses. It is a store that *succeeds and then fails to answer*:
 * a network timeout after a commit is indistinguishable, from the caller's side, from a timeout
 * before one. Retrying is only safe because appends are idempotent, and this file proves the pair
 * works together instead of asserting either half in isolation.
 */

import { describe, expect, it } from 'vitest';
import {
  JsonlEventLog,
  Orchestrator,
  RetryExhaustedError,
  isTransient,
  projectId,
  taskId,
  withRetry,
  type DomainEvent,
  type EventLog,
  type NewEvent,
} from '../src/index.ts';
import { MemoryEventLog } from './support/doubles.ts';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_WORKSPACE_HOSTS,
  FakeRuntime,
  IDS,
  ManualClock,
  STACK,
  ScriptedAgents,
  SequentialIds,
  WORKER,
  workspaceRootFor,
} from './support/doubles.ts';

function transientError(code = 'UNAVAILABLE'): Error {
  return Object.assign(new Error('the store did not answer'), { code });
}

describe('withRetry', () => {
  it('returns the first successful result without retrying', async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls += 1;
        return 'ok';
      },
      { attempts: 3 },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(1);
  });

  it('retries a transient failure', async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw transientError();
        return 'recovered';
      },
      { attempts: 3, delay: async () => undefined },
    );
    expect(result).toBe('recovered');
    expect(calls).toBe(3);
  });

  it('does not retry a non-transient failure', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw Object.assign(new Error('bad request'), { code: 'INVALID_ARGUMENT' });
        },
        { attempts: 5, delay: async () => undefined },
      ),
    ).rejects.toBeInstanceOf(RetryExhaustedError);
    expect(calls).toBe(1);
  });

  it('gives up after the configured attempts and keeps the cause', async () => {
    let calls = 0;
    const error = await withRetry(
      async () => {
        calls += 1;
        throw transientError('DEADLINE_EXCEEDED');
      },
      { attempts: 3, delay: async () => undefined },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RetryExhaustedError);
    expect((error as RetryExhaustedError).attempts).toBe(3);
    expect(calls).toBe(3);
  });

  it('classifies the codes that mean "outcome unknown"', () => {
    expect(isTransient(transientError('UNAVAILABLE'))).toBe(true);
    expect(isTransient(transientError('ABORTED'))).toBe(true);
    expect(isTransient({ code: 14 })).toBe(true);
    expect(isTransient({ code: 'PERMISSION_DENIED' })).toBe(false);
    expect(isTransient(null)).toBe(false);
    expect(isTransient('nope')).toBe(false);
  });
});

/**
 * A log that persists the event and then fails to report success, exactly once per key.
 *
 * This is the ambiguous write. Anything that retries without an idempotency key writes the event
 * twice here, and anything that does not retry loses it.
 */
class AmbiguousLog implements EventLog {
  private readonly failed = new Set<string>();
  readonly inner: EventLog;

  constructor(inner: EventLog) {
    this.inner = inner;
  }

  async append(event: NewEvent, idempotencyKey: string): Promise<DomainEvent> {
    const stored = await this.inner.append(event, idempotencyKey);
    if (!this.failed.has(idempotencyKey)) {
      this.failed.add(idempotencyKey);
      throw transientError();
    }
    return stored;
  }

  async read(): Promise<readonly DomainEvent[]> {
    return this.inner.read();
  }
}

function engineWith(log: EventLog) {
  return new Orchestrator({
    log,
    clock: new ManualClock(),
    ids: new SequentialIds(),
    runtime: new FakeRuntime(),
    agents: new ScriptedAgents(),
    identities: IDS,
    workerId: WORKER,
    leaseTtlMs: 60_000,
    stackFor: () => STACK,
    workspaceRootFor,
    egressAllowlist: DEFAULT_WORKSPACE_HOSTS,
    appendAttempts: 3,
    retryDelay: async () => undefined,
  });
}

describe('ambiguous writes', () => {
  it('produces exactly one event when the store commits and then fails to answer', async () => {
    const inner = new MemoryEventLog();
    const orchestrator = engineWith(new AmbiguousLog(inner));

    const task = await orchestrator.createTask({
      projectId: projectId('proj-alpha'),
      milestone: 'M1',
      title: 'Survives an ambiguous write',
      acceptanceCriteria: ['works'],
    });

    const events = await inner.read();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('task.created');
    expect(orchestrator.get(taskId(String(task.id))).state).toBe('pending');
  });

  it('does not corrupt the projection when a later append is retried', async () => {
    const inner = new MemoryEventLog();
    const orchestrator = engineWith(new AmbiguousLog(inner));
    const task = await orchestrator.createTask({
      projectId: projectId('proj-alpha'),
      milestone: 'M1',
      title: 'Advances through ambiguity',
      acceptanceCriteria: ['works'],
    });

    await orchestrator.runUntilIdle();

    expect(orchestrator.get(task.id).state).toBe('succeeded');
    const events = await inner.read();
    const ids = events.map((event) => event.id);
    expect(new Set(ids).size).toBe(ids.length);
    // One created event and one transition per phase; no duplicates from the retried appends.
    expect(events.filter((event) => event.type === 'task.created')).toHaveLength(1);
  });
});

describe('idempotency key reuse', () => {
  it('is refused rather than silently returning another event', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dam-idem-'));
    const log = new JsonlEventLog(join(directory, 'events.jsonl'));
    const project = projectId('proj-alpha');
    const task = taskId('task_0001');
    const at = '2026-12-13T10:00:00.000Z';

    await log.append(
      {
        type: 'task.created',
        at,
        projectId: project,
        taskId: task,
        init: {
          id: task,
          projectId: project,
          milestone: 'M1',
          title: 'One',
          acceptanceCriteria: ['a'],
          dependsOn: [],
          requiredGates: ['build'],
          maxAttempts: 1,
          createdAt: at,
        },
      },
      'reused',
    );

    await expect(
      log.append({ type: 'task.advanced', at, projectId: project, taskId: task, to: 'ready', detail: 'd' }, 'reused'),
    ).rejects.toThrow(/IDEMPOTENCY_KEY_REUSED|already used/);
  });
});
