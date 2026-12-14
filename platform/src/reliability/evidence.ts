/**
 * Evidence chains — detecting a hole in the record.
 *
 * Evidence is written by the worker, so it is *corroboration*, not authority: the authoritative
 * record is the DAM event log and the supervisor's own observations, neither of which the worker can
 * write. This module makes the corroboration checkable.
 *
 * What it detects, given the records:
 *
 * - a record removed from the middle of the chain;
 * - a record's body altered after the fact;
 * - records reordered or duplicated;
 * - a chain claimed by a different worker than the one that produced it.
 *
 * What it **cannot** detect, and the documentation must not imply otherwise:
 *
 * - **Full replacement.** A worker that rewrites the entire chain from scratch produces a chain that
 *   verifies perfectly. Defeating that requires an anchor the worker cannot write: the expected
 *   record count and head digest, captured by the supervisor or the control plane at dispatch time.
 * - **Deletion of the last record** (truncation), for the same reason.
 *
 * That is why `docs/experiment-001-storage-audit.md` §2 records the object count and per-object
 * digests at export time, outside the experiment project.
 */

import { createHash } from 'node:crypto';

export interface EvidenceRecord {
  readonly seq: number;
  readonly at: string;
  readonly kind: string;
  readonly workerId: string;
  readonly applicationId: string;
  readonly taskId: string;
  readonly body: string;
  /** Digest of the previous record, or null for the first. */
  readonly prevDigest: string | null;
  /** Digest over this record's own content plus `prevDigest`. */
  readonly digest: string;
}

export type ChainBreak =
  | 'malformed'
  | 'seq-not-monotonic'
  | 'prev-digest-mismatch'
  | 'digest-mismatch'
  | 'worker-mismatch';

export type ChainResult =
  | { readonly ok: true; readonly count: number; readonly headDigest: string }
  | { readonly ok: false; readonly breakAt: number; readonly reason: ChainBreak; readonly detail: string };

function recordDigest(record: Omit<EvidenceRecord, 'digest'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        record.seq,
        record.at,
        record.kind,
        record.workerId,
        record.applicationId,
        record.taskId,
        record.body,
        record.prevDigest,
      ]),
    )
    .digest('base64url');
}

export function appendEvidence(
  previous: EvidenceRecord | null,
  input: {
    readonly seq: number;
    readonly at: string;
    readonly kind: string;
    readonly workerId: string;
    readonly applicationId: string;
    readonly taskId: string;
    readonly body: string;
  },
): EvidenceRecord {
  const unsigned = { ...input, prevDigest: previous?.digest ?? null };
  return { ...unsigned, digest: recordDigest(unsigned) };
}

/**
 * Verifies a chain in order.
 *
 * `expectWorker` is checked on every record: a chain that mixes workers is a chain that was assembled
 * from more than one source, which is exactly what an attempt to hide a gap would look like.
 */
export function verifyEvidenceChain(
  records: readonly EvidenceRecord[],
  expect: { readonly workerId?: string; readonly applicationId?: string } = {},
): ChainResult {
  if (records.length === 0) {
    return { ok: false, breakAt: 0, reason: 'malformed', detail: 'No records.' };
  }

  let previousDigest: string | null = null;
  let expectedSeq = records[0]?.seq ?? 1;

  for (const [index, record] of records.entries()) {
    if (
      typeof record.seq !== 'number' ||
      typeof record.digest !== 'string' ||
      typeof record.body !== 'string'
    ) {
      return { ok: false, breakAt: index, reason: 'malformed', detail: 'Record is not well formed.' };
    }

    if (record.seq !== expectedSeq) {
      return {
        ok: false,
        breakAt: index,
        reason: 'seq-not-monotonic',
        detail: `Expected seq ${expectedSeq}, found ${record.seq} — a record is missing or repeated.`,
      };
    }

    if (record.prevDigest !== previousDigest) {
      return {
        ok: false,
        breakAt: index,
        reason: 'prev-digest-mismatch',
        detail: 'Previous digest does not match, so the chain was altered or reassembled.',
      };
    }

    if (expect.workerId !== undefined && record.workerId !== expect.workerId) {
      return {
        ok: false,
        breakAt: index,
        reason: 'worker-mismatch',
        detail: `Record ${record.seq} was written by ${record.workerId}, not ${expect.workerId}.`,
      };
    }

    if (expect.applicationId !== undefined && record.applicationId !== expect.applicationId) {
      return {
        ok: false,
        breakAt: index,
        reason: 'worker-mismatch',
        detail: `Record ${record.seq} names application ${record.applicationId}.`,
      };
    }

    const { digest, ...unsigned } = record;
    if (recordDigest(unsigned) !== digest) {
      return {
        ok: false,
        breakAt: index,
        reason: 'digest-mismatch',
        detail: `Record ${record.seq} does not match its digest.`,
      };
    }

    previousDigest = digest;
    expectedSeq += 1;
  }

  return { ok: true, count: records.length, headDigest: previousDigest ?? '' };
}
