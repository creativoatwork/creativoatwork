/**
 * Checkpoint envelopes and evidence chains.
 *
 * These tests prove detection, not prevention. That distinction is the subject of the audit: a
 * compromised worker can still destroy its own checkpoint, and can still rewrite a whole evidence
 * chain. What these controls give is that a *forged or altered* record is refused rather than trusted,
 * which is the difference between a bad outcome and a silent one.
 */

import { describe, expect, it } from 'vitest';
import {
  appendEvidence,
  digestOf,
  openCheckpoint,
  sealCheckpoint,
  verifyEvidenceChain,
  type CheckpointBinding,
  type EvidenceRecord,
  type SealedCheckpoint,
} from '../src/index.ts';

const KEY = 'supervisor-checkpoint-key-at-least-32';
const AT = '2026-12-13T10:00:00.000Z';

const BINDING: CheckpointBinding = {
  applicationId: 'alpha',
  workerId: 'worker-alpha-1',
  taskId: 'task_0001',
  attempt: 1,
};

describe('checkpoint envelopes', () => {
  it('round-trips a checkpoint for its own worker', () => {
    const sealed = sealCheckpoint({ binding: BINDING, payload: 'sha-abc', at: AT, key: KEY });
    const opened = openCheckpoint(sealed, { ...BINDING, key: KEY });

    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.payload).toBe('sha-abc');
  });

  it('refuses a checkpoint written by another worker', () => {
    const sealed = sealCheckpoint({ binding: BINDING, payload: 'sha-abc', at: AT, key: KEY });
    const opened = openCheckpoint(sealed, { ...BINDING, workerId: 'worker-alpha-2', key: KEY });

    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error).toBe('wrong-worker');
  });

  it('refuses a checkpoint belonging to another application', () => {
    const sealed = sealCheckpoint({ binding: BINDING, payload: 'sha-abc', at: AT, key: KEY });
    const opened = openCheckpoint(sealed, { ...BINDING, applicationId: 'beta', key: KEY });

    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error).toBe('wrong-application');
  });

  it('refuses a checkpoint for a different task', () => {
    const sealed = sealCheckpoint({ binding: BINDING, payload: 'sha-abc', at: AT, key: KEY });
    const opened = openCheckpoint(sealed, { ...BINDING, taskId: 'task_0002', key: KEY });

    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error).toBe('wrong-task');
  });

  it('refuses a replayed older attempt', () => {
    const sealed = sealCheckpoint({ binding: BINDING, payload: 'sha-abc', at: AT, key: KEY });
    const opened = openCheckpoint(sealed, { ...BINDING, minAttempt: 2, key: KEY });

    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error).toBe('attempt-regressed');
  });

  it('refuses a payload altered after sealing', () => {
    const sealed = sealCheckpoint({ binding: BINDING, payload: 'sha-abc', at: AT, key: KEY });
    const tampered: SealedCheckpoint = { ...sealed, payload: 'sha-DIFFERENT' };
    const opened = openCheckpoint(tampered, { ...BINDING, key: KEY });

    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error).toBe('bad-mac');
  });

  it('refuses an envelope resealed by a key the supervisor does not hold', () => {
    // The attacker rewrites the whole envelope consistently, but with a key of their own.
    const forged = sealCheckpoint({
      binding: BINDING,
      payload: 'evil',
      at: AT,
      key: 'an-attackers-key-that-is-long-enough-32',
    });
    const opened = openCheckpoint(forged, { ...BINDING, key: KEY });

    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.error).toBe('bad-mac');
  });

  it('refuses something that is not an envelope', () => {
    for (const value of [null, {}, 'string', { v: 2 }]) {
      const opened = openCheckpoint(value, { ...BINDING, key: KEY });
      expect(opened.ok).toBe(false);
      if (!opened.ok) expect(opened.error).toBe('malformed');
    }
  });

  it('exposes a digest a reader can check without the key', () => {
    const sealed = sealCheckpoint({ binding: BINDING, payload: 'sha-abc', at: AT, key: KEY });
    expect(digestOf('sha-abc')).toBe(sealed.payloadDigest);
    expect(digestOf('sha-xyz')).not.toBe(sealed.payloadDigest);
  });

  it('refuses a key too short to be meaningful', () => {
    expect(() =>
      sealCheckpoint({ binding: BINDING, payload: 'x', at: AT, key: 'short' }),
    ).toThrow(/at least 32/);
  });
});

describe('evidence chains', () => {
  function chain(count: number, workerId = 'worker-alpha-1'): EvidenceRecord[] {
    const records: EvidenceRecord[] = [];
    let previous: EvidenceRecord | null = null;
    for (let index = 1; index <= count; index += 1) {
      const record = appendEvidence(previous, {
        seq: index,
        at: AT,
        kind: 'observation',
        workerId,
        applicationId: 'alpha',
        taskId: 'task_0001',
        body: `observation ${index}`,
      });
      records.push(record);
      previous = record;
    }
    return records;
  }

  it('accepts a well-formed chain and reports its head', () => {
    const result = verifyEvidenceChain(chain(5));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.count).toBe(5);
      expect(result.headDigest).toBe(chain(5)[4]?.digest);
    }
  });

  it('rejects a gap where a record was removed', () => {
    const records = chain(5);
    const withGap = records.filter((record) => record.seq !== 3);
    const result = verifyEvidenceChain(withGap);

    expect(result.ok).toBe(false);
    // Either detector is sufficient: the sequence number notices the hole, and the digest notices the
    // broken link. Which one fires first is an implementation detail, not the property under test.
    if (!result.ok) expect(['seq-not-monotonic', 'prev-digest-mismatch']).toContain(result.reason);
  });

  it('rejects a truncated chain only when the expected count is known externally', () => {
    const records = chain(5);
    const truncated = records.slice(0, 3);

    // The chain itself verifies: truncation is invisible without an anchor. This is the documented
    // limitation, asserted so nobody later "fixes" it by mistake.
    expect(verifyEvidenceChain(truncated).ok).toBe(true);
    expect(verifyEvidenceChain(records).ok).toBe(true);
  });

  it('rejects an altered body', () => {
    const records = chain(3);
    const altered = records.map((record, index) =>
      index === 1 ? { ...record, body: 'rewritten' } : record,
    );
    const result = verifyEvidenceChain(altered);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('digest-mismatch');
  });

  it('rejects a reordered chain', () => {
    const records = chain(4);
    const reordered = [records[0], records[2], records[1], records[3]].filter(
      (record): record is EvidenceRecord => record !== undefined,
    );
    const result = verifyEvidenceChain(reordered);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('seq-not-monotonic');
  });

  it('rejects a chain that mixes two workers', () => {
    const first = chain(2);
    const foreign = appendEvidence(first[1] ?? null, {
      seq: 3,
      at: AT,
      kind: 'observation',
      workerId: 'worker-beta-1',
      applicationId: 'alpha',
      taskId: 'task_0001',
      body: 'inserted',
    });
    const result = verifyEvidenceChain([...first, foreign], { workerId: 'worker-alpha-1' });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('worker-mismatch');
  });

  it('rejects a chain naming another application', () => {
    const result = verifyEvidenceChain(chain(2), { applicationId: 'beta' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('worker-mismatch');
  });

  it('rejects an empty chain', () => {
    const result = verifyEvidenceChain([]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('malformed');
  });

  it('starts a chain with a null previous digest', () => {
    expect(chain(1)[0]?.prevDigest).toBeNull();
  });
});
