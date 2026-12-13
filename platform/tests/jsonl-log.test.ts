import { mkdtemp, appendFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CorruptEventLogError,
  JsonlEventLog,
  projectId,
  taskId,
  type NewEvent,
} from '../src/index.ts';

const PROJECT = projectId('proj-alpha');
const TASK = taskId('task_0001');
const AT = '2026-01-01T09:00:00.000Z';

function created(): NewEvent {
  return {
    type: 'task.created',
    at: AT,
    projectId: PROJECT,
    taskId: TASK,
    init: {
      id: TASK,
      projectId: PROJECT,
      milestone: 'M1',
      title: 'Do the thing',
      acceptanceCriteria: ['it works'],
      dependsOn: [],
      requiredGates: ['build'],
      maxAttempts: 2,
      createdAt: AT,
    },
  };
}

async function tempLog(): Promise<{ path: string; log: JsonlEventLog }> {
  const directory = await mkdtemp(join(tmpdir(), 'dam-log-'));
  const path = join(directory, 'events.jsonl');
  return { path, log: new JsonlEventLog(path) };
}

describe('file-backed event log', () => {
  it('reads an absent file as an empty log rather than failing', async () => {
    const { log } = await tempLog();
    await expect(log.read()).resolves.toEqual([]);
  });

  it('assigns a monotonic sequence and reads back what it wrote', async () => {
    const { log } = await tempLog();
    const first = await log.append(created());
    const second = await log.append({ type: 'task.advanced', at: AT, projectId: PROJECT, taskId: TASK, to: 'ready', detail: 'deps met' });
    expect([first.seq, second.seq]).toEqual([1, 2]);

    const events = await log.read();
    expect(events.map((event) => event.type)).toEqual(['task.created', 'task.advanced']);
  });

  it('continues the sequence after a restart', async () => {
    const { path, log } = await tempLog();
    await log.append(created());
    await log.append({ type: 'task.advanced', at: AT, projectId: PROJECT, taskId: TASK, to: 'ready', detail: 'deps met' });

    // A new process opens the same file: the sequence must continue, not restart at 1.
    const restarted = new JsonlEventLog(path);
    const third = await restarted.append({ type: 'task.cancelled', at: AT, projectId: PROJECT, taskId: TASK, detail: 'no longer wanted' });
    expect(third.seq).toBe(3);
    expect(await restarted.read()).toHaveLength(3);
  });

  it('survives a concurrent writer without duplicating a sequence number', async () => {
    const { path, log } = await tempLog();
    await log.append(created());

    const appends = Array.from({ length: 10 }, (_unused, index) =>
      log.append({
        type: 'task.advanced',
        at: AT,
        projectId: PROJECT,
        taskId: TASK,
        to: 'ready',
        detail: `attempt ${index}`,
      }),
    );
    const stored = await Promise.all(appends);
    const sequence = stored.map((event) => event.seq).sort((a, b) => a - b);
    expect(sequence).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

    const raw = await readFile(path, 'utf8');
    expect(raw.trim().split('\n')).toHaveLength(11);
  });

  it('refuses to skip a corrupt line', async () => {
    const { path, log } = await tempLog();
    await log.append(created());
    await appendFile(path, '{ this is not json }\n', 'utf8');

    const reopened = new JsonlEventLog(path);
    await expect(reopened.read()).rejects.toBeInstanceOf(CorruptEventLogError);
  });
});
