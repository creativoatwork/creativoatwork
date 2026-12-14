/**
 * Evidence write budgets.
 *
 * A principal that can only *append* can still append until the bucket, the bill or the listing
 * becomes the problem. "Cannot delete" is not "cannot abuse": a compromised worker with
 * `storage.objects.create` could write a terabyte and never delete one object.
 *
 * Two things make these limits real rather than advisory:
 *
 * 1. **They are enforced by the uploader, not the writer.** The agent does not hold the storage
 *    identity; the supervisor does, and it uploads a fixed manifest it has already counted. A limit
 *    enforced inside the same untrusted process that produces the bytes is a suggestion.
 * 2. **They are pure functions**, so every boundary is tested and the decision is auditable before any
 *    byte is written.
 *
 * What this cannot do: cap the bucket if some *other* principal writes to it. That is an IAM question
 * (who may write at all) and a monitoring question (bucket growth), both recorded in
 * `docs/experiment-001-preflight-audit.md` §4.
 */

export interface EvidenceLimits {
  /** Largest single object, in bytes. */
  readonly maxObjectBytes: number;
  readonly maxObjectsPerTask: number;
  readonly maxBytesPerTask: number;
  /** Across every task of one application. The backstop against many small tasks. */
  readonly maxBytesPerApplication: number;
  /** Writes allowed inside a rolling minute. Stops a loop that stays under the byte caps. */
  readonly maxObjectsPerMinute: number;
}

export const DEFAULT_EVIDENCE_LIMITS: EvidenceLimits = {
  maxObjectBytes: 1024 * 1024, // 1 MiB: evidence is counts, digests and short logs
  maxObjectsPerTask: 200,
  maxBytesPerTask: 16 * 1024 * 1024, // 16 MiB
  maxBytesPerApplication: 256 * 1024 * 1024, // 256 MiB
  maxObjectsPerMinute: 60,
};

export interface EvidenceUsage {
  readonly taskObjectCount: number;
  readonly taskBytes: number;
  readonly applicationBytes: number;
  /** Timestamps of writes inside the last minute. The caller supplies the window, so it is testable. */
  readonly recentWrites: readonly string[];
}

export type EvidenceDenial =
  | 'object-too-large'
  | 'task-object-limit'
  | 'task-byte-limit'
  | 'application-byte-limit'
  | 'rate-limit';

export type EvidenceDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly denial: EvidenceDenial; readonly detail: string };

const ALLOW: EvidenceDecision = { allowed: true };

export interface EvidenceWriteCheck {
  readonly limits: EvidenceLimits;
  readonly usage: EvidenceUsage;
  readonly objectBytes: number;
  readonly now: string;
}

/**
 * Decides whether one more object may be written.
 *
 * Cheapest and most specific first: an oversized object is rejected without arithmetic on totals, and
 * the per-task limits are checked before the application-wide backstop so the denial names the scope
 * an operator can act on.
 */
export function checkEvidenceWrite(check: EvidenceWriteCheck): EvidenceDecision {
  const { limits, usage, objectBytes } = check;

  if (!Number.isInteger(objectBytes) || objectBytes < 0) {
    return { allowed: false, denial: 'object-too-large', detail: 'Object size must be a non-negative integer.' };
  }

  if (objectBytes > limits.maxObjectBytes) {
    return {
      allowed: false,
      denial: 'object-too-large',
      detail: `Object is ${objectBytes} bytes; the limit is ${limits.maxObjectBytes}.`,
    };
  }

  if (usage.taskObjectCount + 1 > limits.maxObjectsPerTask) {
    return {
      allowed: false,
      denial: 'task-object-limit',
      detail: `Task already has ${usage.taskObjectCount} objects; the limit is ${limits.maxObjectsPerTask}.`,
    };
  }

  if (usage.taskBytes + objectBytes > limits.maxBytesPerTask) {
    return {
      allowed: false,
      denial: 'task-byte-limit',
      detail:
        `Task would reach ${usage.taskBytes + objectBytes} bytes; the limit is ` +
        `${limits.maxBytesPerTask}.`,
    };
  }

  if (usage.applicationBytes + objectBytes > limits.maxBytesPerApplication) {
    return {
      allowed: false,
      denial: 'application-byte-limit',
      detail:
        `Application would reach ${usage.applicationBytes + objectBytes} bytes; the limit is ` +
        `${limits.maxBytesPerApplication}.`,
    };
  }

  const now = Date.parse(check.now);
  const windowStart = now - 60_000;
  const recent = usage.recentWrites.filter((at) => {
    const parsed = Date.parse(at);
    return Number.isFinite(parsed) && parsed > windowStart;
  });
  if (recent.length + 1 > limits.maxObjectsPerMinute) {
    return {
      allowed: false,
      denial: 'rate-limit',
      detail: `${recent.length} writes in the last minute; the limit is ${limits.maxObjectsPerMinute}.`,
    };
  }

  return ALLOW;
}

/**
 * Evidence object names must be unique per write, or "append" becomes "replace".
 *
 * Deterministic names are what make a silent overwrite possible: `checkpoint.sha` is the same name
 * every time. Including the attempt, the sequence and a per-write nonce removes the opportunity rather
 * than relying on a client-side precondition an adversary can omit.
 */
export interface EvidenceNameInput {
  readonly applicationId: string;
  readonly workerId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly seq: number;
  readonly kind: string;
  readonly nonce: string;
}

export function evidenceObjectName(input: EvidenceNameInput): string {
  const segment = (value: string): string => {
    const cleaned = value
      .toLowerCase()
      // Anything outside a conservative set becomes a separator.
      .replace(/[^a-z0-9._-]+/g, '-')
      // Dot runs are collapsed: GCS keys are flat, so `..` cannot traverse, but a name that looks
      // like a relative path is confusing to every tool that reads it later.
      .replace(/\.{2,}/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '');
    if (cleaned === '') throw new Error('Evidence name segments must not be empty.');
    return cleaned.slice(0, 64);
  };
  return [
    'evidence',
    segment(input.applicationId),
    segment(input.workerId),
    segment(input.taskId),
    `a${input.attempt}`,
    String(input.seq).padStart(6, '0'),
    segment(input.kind),
    segment(input.nonce),
  ].join('/');
}

/** A name that already exists cannot have been produced by this function with the same inputs. */
export function isUniqueEvidenceName(name: string): boolean {
  return /^evidence\/[^/]+\/[^/]+\/[^/]+\/a\d+\/\d{6,}\/[^/]+\/[^/]+$/.test(name);
}
