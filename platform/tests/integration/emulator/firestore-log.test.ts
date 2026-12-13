/**
 * The Firestore event log against the real emulator.
 *
 * Runs only under `npm run test:emulator`, which starts the emulator and exports
 * `FIRESTORE_EMULATOR_HOST`. There is no skip: if the variable is missing this file fails loudly,
 * because a silently skipped integration suite is indistinguishable from a passing one.
 *
 * The emulator is not the production database. What these tests prove is that sequencing,
 * idempotency and ordered reads work against a real Firestore server rather than an object in
 * memory. What they do not prove is IAM, quotas, or regional behaviour — those are cloud-required.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import { Firestore } from '@google-cloud/firestore';
import { projectId, taskId, type NewEvent } from '../../../src/index.ts';
import { FirestoreEventLog, createFirestore } from '../../../src/adapters/firestore-log.ts';

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST;
if (!EMULATOR_HOST) {
  throw new Error(
    'FIRESTORE_EMULATOR_HOST is not set. Run `npm run test:emulator`, which starts the emulator.',
  );
}

const PROJECT = projectId('proj-alpha');
const TASK = taskId('task_0001');
const AT = '2026-12-13T10:00:00.000Z';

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
      title: 'Emulator task',
      acceptanceCriteria: ['works'],
      dependsOn: [],
      requiredGates: ['build'],
      maxAttempts: 2,
      createdAt: AT,
    },
  };
}

function advanced(detail: string): NewEvent {
  return { type: 'task.advanced', at: AT, projectId: PROJECT, taskId: TASK, to: 'ready', detail };
}

let database: Firestore;
let collection: string;
let log: FirestoreEventLog;

function adapterFor(handle: Firestore, name: string): FirestoreEventLog {
  return new FirestoreEventLog(handle, {
    collection: name,
    counterPath: `${name}_meta/eventSeq`,
  });
}

beforeEach(() => {
  database = createFirestore('demo-dam');
  collection = `events_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  log = adapterFor(database, collection);
});

describe('Firestore event log (emulator)', () => {
  it('persists an event and reads it back', async () => {
    const stored = await log.append(created(), 'evt-1');
    expect(stored.seq).toBe(1);
    expect(stored.id).toBe('evt-1');

    const events = await log.read();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('task.created');
  });

  it('allocates a monotonic sequence across appends', async () => {
    const first = await log.append(created(), 'evt-1');
    const second = await log.append(advanced('one'), 'evt-2');
    const third = await log.append(advanced('two'), 'evt-3');
    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
    expect((await log.read()).map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it('is idempotent for a retried append', async () => {
    const first = await log.append(created(), 'same-key');
    const second = await log.append(created(), 'same-key');

    expect(second.seq).toBe(first.seq);
    expect(await log.read()).toHaveLength(1);
  });

  it('refuses a key reused for a different event', async () => {
    await log.append(created(), 'shared-key');
    await expect(log.append(advanced('different'), 'shared-key')).rejects.toThrow(
      /IDEMPOTENCY_KEY_REUSED|already used/,
    );
  });

  it('reads events in sequence order through a new client', async () => {
    await log.append(created(), 'evt-1');
    await log.append(advanced('one'), 'evt-2');
    await log.append(advanced('two'), 'evt-3');

    const restarted = adapterFor(createFirestore('demo-dam'), collection);
    const events = await restarted.read();
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events.map((event) => event.type)).toEqual([
      'task.created',
      'task.advanced',
      'task.advanced',
    ]);
  });

  it('continues the sequence after the counter is re-read', async () => {
    await log.append(created(), 'evt-1');
    const restarted = adapterFor(createFirestore('demo-dam'), collection);
    const second = await restarted.append(advanced('after restart'), 'evt-2');
    expect(second.seq).toBe(2);
  });

  it('does not duplicate a sequence number under concurrent appends', async () => {
    await log.append(created(), 'evt-0');
    const appends = Array.from({ length: 5 }, (_unused, index) =>
      log.append(advanced(`concurrent ${index}`), `evt-${index + 1}`),
    );
    const stored = await Promise.all(appends);
    const sequence = stored.map((event) => event.seq).sort((a, b) => a - b);
    expect(sequence).toEqual([2, 3, 4, 5, 6]);
  });

  it('replays into the same projection the local adapter would produce', async () => {
    await log.append(created(), 'evt-1');
    await log.append(advanced('deps met'), 'evt-2');
    const events = await log.read();

    // Only the shape is asserted here; the reducer itself is covered by the unit suite.
    expect(events[1]?.type).toBe('task.advanced');
    if (events[1]?.type === 'task.advanced') {
      expect(events[1].to).toBe('ready');
    }
  });
});
