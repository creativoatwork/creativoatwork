/**
 * Checkpoints — a bounded replay.
 *
 * The event log is the only truth, and replaying it is how state is rebuilt. That is correct and it
 * is also linear: a project with a year of history would replay a year of events on every start. A
 * checkpoint is a projection plus the sequence number it was taken at, so recovery replays only the
 * events after it.
 *
 * A checkpoint is a cache. It can be deleted at any time and rebuilt from the log, which is what
 * makes it safe to store casually — and what makes the correctness test obvious: replay from a
 * checkpoint must equal replay from the beginning.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Task } from '../domain/task.ts';
import type { DomainEvent } from '../orchestrator/events.ts';
import { projectEventInto } from '../orchestrator/replay.ts';

export interface Checkpoint {
  /** The last `seq` included in this snapshot. Events after it still need replaying. */
  readonly seq: number;
  readonly at: string;
  readonly tasks: readonly Task[];
}

export interface CheckpointStore {
  save(checkpoint: Checkpoint): Promise<void>;
  latest(): Promise<Checkpoint | null>;
}

export function snapshot(
  tasks: Iterable<Task>,
  seq: number,
  at: string,
): Checkpoint {
  return { seq, at, tasks: [...tasks] };
}

/**
 * Rebuilds the projection from a checkpoint plus the events it does not already contain.
 *
 * The checkpoint's sequence number is authoritative: an event with `seq <= checkpoint.seq` is
 * already reflected and applying it twice would be a state violation, which the reducer would
 * rightly refuse.
 */
export function resumeFromCheckpoint(
  checkpoint: Checkpoint | null,
  events: readonly DomainEvent[],
): Map<string, Task> {
  const tasks = new Map<string, Task>();
  let threshold = 0;

  if (checkpoint) {
    for (const task of checkpoint.tasks) tasks.set(String(task.id), task);
    threshold = checkpoint.seq;
  }

  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.seq <= threshold) continue;
    projectEventInto(tasks, event);
  }

  return tasks;
}

export class FileCheckpointStore implements CheckpointStore {
  constructor(private readonly path: string) {}

  async save(checkpoint: Checkpoint): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    await writeFile(temporary, `${JSON.stringify(checkpoint)}\n`, 'utf8');
    // Rename is atomic on the same filesystem: a crash leaves either the old file or the new one.
    await rename(temporary, this.path);
  }

  async latest(): Promise<Checkpoint | null> {
    try {
      const raw = await readFile(this.path, 'utf8');
      const parsed = JSON.parse(raw) as Checkpoint;
      if (typeof parsed.seq !== 'number' || !Array.isArray(parsed.tasks)) {
        throw new Error(`Checkpoint at ${this.path} is not a snapshot.`);
      }
      return parsed;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
