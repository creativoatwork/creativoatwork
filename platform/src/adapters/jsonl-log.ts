/**
 * A durable event log on the local filesystem.
 *
 * Newline-delimited JSON, one event per line, appended and fsynced before the write is reported as
 * successful. This is the reference implementation of the `EventLog` port: the production adapter
 * writes to Firestore instead, and both must satisfy the same contract, which the shared tests in
 * `tests/` pin down.
 *
 * Choices that matter:
 *
 * - **fsync before returning.** `appendFile` alone survives a JavaScript exception but not a
 *   process or machine kill, and this log is the only state there is.
 * - **Appends are serialised per instance.** Two concurrent ticks would otherwise interleave a
 *   sequence number and a line; the mutex is a promise chain, which is enough for one scheduler.
 * - **A corrupt line is fatal, not skipped.** Skipping would silently lose an event and desync the
 *   projection from reality. The error names the line so an operator can inspect it.
 */

import { open, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { EventLog } from '../ports.ts';
import type { DomainEvent, NewEvent } from '../orchestrator/events.ts';

export class CorruptEventLogError extends Error {
  readonly code = 'CORRUPT_EVENT_LOG';
  constructor(readonly filePath: string, readonly line: number, detail: string) {
    super(`${filePath}:${line} is not a valid event: ${detail}`);
    this.name = 'CorruptEventLogError';
  }
}

export class JsonlEventLog implements EventLog {
  private seq = 0;
  private loaded = false;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async read(): Promise<readonly DomainEvent[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isNotFound(error)) {
        this.seq = 0;
        this.loaded = true;
        return [];
      }
      throw error;
    }

    const events: DomainEvent[] = [];
    const lines = raw.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line === undefined || line.trim() === '') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw new CorruptEventLogError(
          this.filePath,
          index + 1,
          error instanceof Error ? error.message : String(error),
        );
      }
      const event = parsed as DomainEvent;
      if (typeof event.seq !== 'number' || typeof event.type !== 'string') {
        throw new CorruptEventLogError(this.filePath, index + 1, 'missing seq or type');
      }
      events.push(event);
    }

    this.seq = events.reduce((highest, event) => Math.max(highest, event.seq), 0);
    this.loaded = true;
    return events;
  }

  async append(event: NewEvent): Promise<DomainEvent> {
    const run = this.tail.then(async () => {
      if (!this.loaded) await this.read();
      const stored = { ...event, seq: this.seq + 1 } as DomainEvent;
      await mkdir(dirname(this.filePath), { recursive: true });
      const handle = await open(this.filePath, 'a');
      try {
        await handle.write(`${JSON.stringify(stored)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.seq = stored.seq;
      return stored;
    });
    // Keep the chain alive even if this append rejects, so one failure does not poison the queue.
    this.tail = run.catch(() => undefined);
    return run;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
