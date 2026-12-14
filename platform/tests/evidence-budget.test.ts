/**
 * Evidence write budgets and naming.
 *
 * The property: a principal that can only append still cannot append forever, and a name it writes
 * once cannot be written again by accident.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EVIDENCE_LIMITS,
  checkEvidenceWrite,
  evidenceObjectName,
  isUniqueEvidenceName,
  type EvidenceLimits,
  type EvidenceUsage,
} from '../src/index.ts';

const NOW = '2026-12-13T12:00:00.000Z';

const LIMITS: EvidenceLimits = {
  maxObjectBytes: 1_000,
  maxObjectsPerTask: 3,
  maxBytesPerTask: 2_000,
  maxBytesPerApplication: 5_000,
  maxObjectsPerMinute: 2,
};

function usage(overrides: Partial<EvidenceUsage> = {}): EvidenceUsage {
  return {
    taskObjectCount: 0,
    taskBytes: 0,
    applicationBytes: 0,
    recentWrites: [],
    ...overrides,
  };
}

describe('per-write limits', () => {
  it('allows a modest write', () => {
    expect(checkEvidenceWrite({ limits: LIMITS, usage: usage(), objectBytes: 100, now: NOW }).allowed).toBe(true);
  });

  it('rejects an object larger than the per-object limit', () => {
    const decision = checkEvidenceWrite({ limits: LIMITS, usage: usage(), objectBytes: 1_001, now: NOW });
    expect(decision).toMatchObject({ allowed: false, denial: 'object-too-large' });
  });

  it('admits exactly the limit and rejects one byte more', () => {
    expect(checkEvidenceWrite({ limits: LIMITS, usage: usage(), objectBytes: 1_000, now: NOW }).allowed).toBe(true);
    expect(
      checkEvidenceWrite({ limits: LIMITS, usage: usage(), objectBytes: 1_001, now: NOW }).allowed,
    ).toBe(false);
  });

  it('rejects a negative or fractional size', () => {
    for (const size of [-1, 1.5]) {
      expect(checkEvidenceWrite({ limits: LIMITS, usage: usage(), objectBytes: size, now: NOW }).allowed).toBe(
        false,
      );
    }
  });

  it('rejects beyond the per-task object count', () => {
    const decision = checkEvidenceWrite({
      limits: LIMITS,
      usage: usage({ taskObjectCount: 3 }),
      objectBytes: 10,
      now: NOW,
    });
    expect(decision).toMatchObject({ allowed: false, denial: 'task-object-limit' });
  });

  it('rejects beyond the per-task byte budget', () => {
    const decision = checkEvidenceWrite({
      limits: LIMITS,
      usage: usage({ taskBytes: 1_950 }),
      objectBytes: 100,
      now: NOW,
    });
    expect(decision).toMatchObject({ allowed: false, denial: 'task-byte-limit' });
  });

  it('rejects beyond the per-application budget even when the task is small', () => {
    const decision = checkEvidenceWrite({
      limits: LIMITS,
      usage: usage({ applicationBytes: 4_950 }),
      objectBytes: 100,
      now: NOW,
    });
    expect(decision).toMatchObject({ allowed: false, denial: 'application-byte-limit' });
  });

  it('names the narrowest scope that failed, so an operator knows what to raise', () => {
    // Task count, task bytes and application bytes are all exhausted; the task count is reported.
    const decision = checkEvidenceWrite({
      limits: LIMITS,
      usage: usage({ taskObjectCount: 3, taskBytes: 2_000, applicationBytes: 5_000 }),
      objectBytes: 100,
      now: NOW,
    });
    expect(decision).toMatchObject({ denial: 'task-object-limit' });
  });
});

describe('rate limiting', () => {
  it('rejects a third write inside the minute', () => {
    const decision = checkEvidenceWrite({
      limits: LIMITS,
      usage: usage({
        recentWrites: ['2026-12-13T11:59:30.000Z', '2026-12-13T11:59:55.000Z'],
      }),
      objectBytes: 10,
      now: NOW,
    });
    expect(decision).toMatchObject({ allowed: false, denial: 'rate-limit' });
  });

  it('ignores writes older than the window', () => {
    const decision = checkEvidenceWrite({
      limits: LIMITS,
      usage: usage({ recentWrites: ['2026-12-13T11:58:00.000Z'] }),
      objectBytes: 10,
      now: NOW,
    });
    expect(decision.allowed).toBe(true);
  });

  it('works with the shipped defaults', () => {
    const decision = checkEvidenceWrite({
      limits: DEFAULT_EVIDENCE_LIMITS,
      usage: usage(),
      objectBytes: 1024,
      now: NOW,
    });
    expect(decision.allowed).toBe(true);
    expect(DEFAULT_EVIDENCE_LIMITS.maxObjectsPerTask).toBeGreaterThan(0);
  });
});

describe('unique object names', () => {
  const base = {
    applicationId: 'alpha',
    workerId: 'worker-alpha-1',
    taskId: 'task_0001',
    attempt: 1,
    seq: 1,
    kind: 'preflight',
    nonce: 'abc123',
  };

  it('produces a name the uniqueness check accepts', () => {
    const name = evidenceObjectName(base);
    expect(name).toBe('evidence/alpha/worker-alpha-1/task_0001/a1/000001/preflight/abc123');
    expect(isUniqueEvidenceName(name)).toBe(true);
  });

  it('changes when any input changes, so a second write cannot collide by construction', () => {
    const first = evidenceObjectName(base);
    expect(evidenceObjectName({ ...base, seq: 2 })).not.toBe(first);
    expect(evidenceObjectName({ ...base, attempt: 2 })).not.toBe(first);
    expect(evidenceObjectName({ ...base, nonce: 'def456' })).not.toBe(first);
  });

  it('refuses to build a name from an empty segment', () => {
    expect(() => evidenceObjectName({ ...base, kind: '   ' })).toThrow(/must not be empty/);
  });

  it('strips characters that could escape the prefix', () => {
    const name = evidenceObjectName({ ...base, taskId: '../../etc' });
    expect(name).not.toContain('..');
    expect(name.startsWith('evidence/alpha/worker-alpha-1/')).toBe(true);
  });

  it('rejects a name without the full structure', () => {
    for (const bad of ['evidence/a/b/c', 'checkpoint.sha', 'evidence/a/b/c/a1/1/k/n', '']) {
      expect(isUniqueEvidenceName(bad)).toBe(false);
    }
  });
});
