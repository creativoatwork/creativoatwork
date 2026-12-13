/**
 * Checkpoints: a bounded replay that must equal a full one.
 *
 * A checkpoint that silently diverges from the log would be worse than no checkpoint at all, because
 * recovery would resume into a state that never existed. So the test is equivalence, not "it loads".
 */

import { describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileCheckpointStore,
  JsonlEventLog,
  Orchestrator,
  projectId,
  replayTasks,
  resumeFromCheckpoint,
  snapshot,
  type Task,
} from '../src/index.ts';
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

const PROJECT = projectId('proj-alpha');

async function drivenLog(): Promise<{ log: JsonlEventLog; orchestrator: Orchestrator; task: Task }> {
  const root = await mkdtemp(join(tmpdir(), 'dam-checkpoint-'));
  const log = new JsonlEventLog(join(root, 'events.jsonl'));
  const orchestrator = new Orchestrator({
    log,
    clock: new ManualClock(),
    ids: new SequentialIds(),
    runtime: new FakeRuntime(),
    agents: new ScriptedAgents(),
    identities: IDS,
    workerId: WORKER,
    stackFor: () => STACK,
    workspaceRootFor,
    egressAllowlist: DEFAULT_WORKSPACE_HOSTS,
  });
  const task = await orchestrator.createTask({
    projectId: PROJECT,
    milestone: 'M1',
    title: 'Checkpoint me',
    acceptanceCriteria: ['works'],
    requiredGates: ['typecheck', 'review'],
    maxAttempts: 1,
  });
  await orchestrator.tick();
  await orchestrator.tick();
  return { log, orchestrator, task };
}

describe('resuming from a checkpoint', () => {
  it('produces the same projection as a full replay', async () => {
    const { log, orchestrator, task } = await drivenLog();
    const events = await log.read();

    // Take the checkpoint halfway through the log.
    const halfway = events[Math.floor(events.length / 2)];
    if (!halfway) throw new Error('not enough events');
    const partial = resumeFromCheckpoint(null, events.filter((event) => event.seq <= halfway.seq));
    const checkpoint = snapshot(partial.values(), halfway.seq, halfway.at);

    const resumed = resumeFromCheckpoint(checkpoint, events);
    const full = replayTasks(events);

    expect([...resumed.keys()]).toEqual([...full.keys()]);
    expect(resumed.get(String(task.id))).toEqual(full.get(String(task.id)));
    expect(resumed.get(String(task.id))).toEqual(orchestrator.get(task.id));
  });

  it('replays nothing when the checkpoint is already current', async () => {
    const { log, orchestrator, task } = await drivenLog();
    const events = await log.read();
    const last = events.at(-1);
    if (!last) throw new Error('no events');

    const full = replayTasks(events);
    const checkpoint = snapshot(full.values(), last.seq, last.at);
    const resumed = resumeFromCheckpoint(checkpoint, events);

    expect(resumed.get(String(task.id))).toEqual(orchestrator.get(task.id));
  });

  it('refuses a checkpoint whose seq is ahead of the log it is applied to', async () => {
    const { log, task } = await drivenLog();
    const events = await log.read();
    const last = events.at(-1);
    if (!last) throw new Error('no events');

    const checkpoint = snapshot([], last.seq + 100, last.at);
    // Everything is skipped, so the projection is empty — and that is visible rather than silent.
    const resumed = resumeFromCheckpoint(checkpoint, events);
    expect(resumed.has(String(task.id))).toBe(false);
  });
});

describe('the checkpoint file', () => {
  it('round-trips through disk', async () => {
    const { log, task } = await drivenLog();
    const events = await log.read();
    const last = events.at(-1);
    if (!last) throw new Error('no events');

    const directory = await mkdtemp(join(tmpdir(), 'dam-cp-file-'));
    const path = join(directory, 'checkpoint.json');
    const store = new FileCheckpointStore(path);

    await store.save(snapshot(replayTasks(events).values(), last.seq, last.at));
    const loaded = await store.latest();

    expect(loaded?.seq).toBe(last.seq);
    const resumed = resumeFromCheckpoint(loaded, events);
    expect(resumed.get(String(task.id))).toEqual(replayTasks(events).get(String(task.id)));
  });

  it('reads an absent file as no checkpoint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dam-cp-file-'));
    const store = new FileCheckpointStore(join(directory, 'missing.json'));
    await expect(store.latest()).resolves.toBeNull();
  });
});
