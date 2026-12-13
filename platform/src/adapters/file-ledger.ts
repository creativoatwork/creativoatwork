/**
 * A durable usage ledger.
 *
 * Append-only JSONL: one row per invocation, flushed before the write is reported. Rows are never
 * rewritten, so a cost report can always be recomputed from the file, and a ledger that disagrees
 * with itself is impossible by construction rather than by discipline.
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  InMemoryUsageLedger,
  matchesScope,
  totalOf,
  type UsageLedger,
  type UsageRecord,
  type UsageScope,
  type UsageTotals,
} from '../budget/ledger.ts';

export class FileUsageLedger implements UsageLedger {
  private readonly memory = new InMemoryUsageLedger();
  private loaded = false;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (error) {
      if (isNotFound(error)) {
        this.loaded = true;
        return;
      }
      throw error;
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      await this.memory.record(JSON.parse(trimmed) as UsageRecord);
    }
    this.loaded = true;
  }

  async record(usage: UsageRecord): Promise<void> {
    await this.ensureLoaded();
    const run = this.tail.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, `${JSON.stringify(usage)}\n`, 'utf8');
    });
    this.tail = run.catch(() => undefined);
    // Disk first, memory second: a failed write must not leave a row in memory that no file
    // contains, because totals computed from memory would then exceed anything recoverable.
    await run;
    await this.memory.record(usage);
  }

  async totals(scope: UsageScope): Promise<UsageTotals> {
    await this.ensureLoaded();
    return this.memory.totals(scope);
  }

  async rows(scope: UsageScope): Promise<readonly UsageRecord[]> {
    await this.ensureLoaded();
    return this.memory.rows(scope);
  }

  /** Totals from an already-loaded set of rows, for reports that must not re-read the file. */
  static totalsOf(rows: readonly UsageRecord[], scope: UsageScope): UsageTotals {
    return totalOf(rows.filter((row) => matchesScope(row, scope)));
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
