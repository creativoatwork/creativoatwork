/**
 * A durable event log on the local filesystem.
 *
 * Newline-delimited JSON, one event per line, appended and fsynced before the write is reported as
 * successful. This is the reference implementation of the `EventLog` port and the one used by the
 * local integration tests; the Firestore adapter must satisfy the same contract, which
 * `tests/integration/log-contract.test.ts` pins down for both.
 *
 * Choices that matter:
 *
 * - **fsync before returning.** `appendFile` survives a JavaScript exception but not a process or
 *   machine kill, and this log is the only state there is.
 * - **Appends are serialised per instance.** Two concurrent ticks would otherwise interleave a
 *   sequence number and a line; the mutex is a promise chain, which is enough for one scheduler.
 * - **The idempotency key is the event id.** A retried append returns the stored event rather than
 *   writing a second one, which is what makes an ambiguous write safe.
 * - **A corrupt line is fatal, not skipped.** Skipping would silently lose an event and desync the
 *   projection from reality. The error names the line so an operator can inspect it.
 */

import { open, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { EventLog } from '../ports.ts';
import type { DomainEvent, NewEvent } from '../orchestrator/events.ts';
import { existingOrReject } from '../orchestrator/idempotency.ts';

export class CorruptEventLogError extends Error {
  readonly code = 'CORRUPT_EVENT_LOG';
  constructor(
    readonly filePath: string,
    readonly line: number,
    detail: string,
  ) {
    super(`${filePath}:${line} is not a valid event: ${detail}`);
    this.name = 'CorruptEventLogError';
  }
}

export class JsonlEventLog implements EventLog {
  private seq = 0;
  private loaded = false;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly byId = new Map<string, DomainEvent>();

  constructor(private readonly filePath: string) {}

  async read(): Promise<readonly DomainEvent[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isNotFound(error)) {
        this.seq = 0;
        this.loaded = true;
        this.byId.clear();
        return [];
      }
      throw error;
    }

    const events: DomainEvent[] = [];
    const seen = new Set<string>();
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
      if (typeof event.seq !== 'number' || typeof event.type !== 'string' || typeof event.id !== 'string') {
        throw new CorruptEventLogError(this.filePath, index + 1, 'missing id, seq or type');
      }
      if (seen.has(event.id)) {
        // A duplicate id means the same event was written twice, which should be impossible while
        // idempotency holds. Treat it as corruption rather than silently folding it away.
        throw new CorruptEventLogError(this.filePath, index + 1, `duplicate event id ${event.id}`);
      }
      seen.add(event.id);
      events.push(event);
    }

    this.seq = events.reduce((highest, event) => Math.max(highest, event.seq), 0);
    this.byId.clear();
    for (const event of events) this.byId.set(event.id, event);
    this.loaded = true;
    return events;
  }

  async append(event: NewEvent, idempotencyKey: string): Promise<DomainEvent> {
    const run = this.tail.then(async () => {
      if (!this.loaded) await this.read();

      const existing = this.byId.get(idempotencyKey);
      if (existing) return existingOrReject(existing, event, idempotencyKey);

      this.seq += 1;
      const stored = { ...event, id: idempotencyKey, seq: this.seq };
      await mkdir(dirname(this.filePath), { recursive: true });
      const handle = await open(this.filePath, 'a');
      try {
        await handle.write(`${JSON.stringify(stored)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.byId.set(idempotencyKey, stored);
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
