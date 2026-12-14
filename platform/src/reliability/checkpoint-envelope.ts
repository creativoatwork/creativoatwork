/**
 * Checkpoint envelopes — attribution and tamper detection.
 *
 * The audit question is precise: *can one worker delete, overwrite or modify another worker's
 * checkpoints?* The answer has two halves, and they are enforced by different things:
 *
 * - **Deletion.** IAM. `roles/storage.objectUser` on a bucket is object-wide, so with more than one
 *   worker bound to that bucket, one worker can delete another's checkpoint. That is a cloud-level
 *   property and this module cannot fix it. See `docs/experiment-001-storage-audit.md` §1.
 * - **Overwrite and modification.** Detectable here, provided the *supervisor* holds the key and the
 *   agent does not. A worker that overwrites a checkpoint with something else produces an object the
 *   control plane will refuse to resume from, instead of one it silently trusts.
 *
 * The distinction matters and is stated in the code rather than implied: this detects tampering, it
 * does not prevent destruction. A compromised worker can still cost its own application an attempt.
 *
 * **If the agent holds the key, the MAC proves nothing.** That is why sealing is a supervisor
 * operation and why `docs/m3b-security-acceptance.md` S6 keeps the key unreadable to the agent uid.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export interface CheckpointBinding {
  readonly applicationId: string;
  readonly workerId: string;
  readonly taskId: string;
  readonly attempt: number;
}

export interface SealedCheckpoint {
  readonly v: 1;
  readonly binding: CheckpointBinding;
  readonly at: string;
  /** Digest of the payload alone, so a reader can verify without holding the MAC key. */
  readonly payloadDigest: string;
  /** HMAC over the envelope minus itself. Only a holder of the key can produce this. */
  readonly mac: string;
  readonly payload: string;
}

export type CheckpointRejection =
  | 'malformed'
  | 'bad-mac'
  | 'wrong-application'
  | 'wrong-worker'
  | 'wrong-task'
  | 'attempt-regressed';

export type OpenResult =
  | { readonly ok: true; readonly payload: string; readonly binding: CheckpointBinding }
  | { readonly ok: false; readonly error: CheckpointRejection; readonly detail: string };

const canonical = (value: Omit<SealedCheckpoint, 'mac'>): string =>
  JSON.stringify([
    value.v,
    value.binding.applicationId,
    value.binding.workerId,
    value.binding.taskId,
    value.binding.attempt,
    value.at,
    value.payloadDigest,
    value.payload,
  ]);

export function digestOf(payload: string): string {
  // Unkeyed on purpose: the MAC covers this digest, and an unkeyed hash lets a reader verify the
  // payload without holding the signing key.
  return createHash('sha256').update(payload).digest('base64url');
}

function macOf(envelope: Omit<SealedCheckpoint, 'mac'>, key: string): string {
  return createHmac('sha256', key).update(canonical(envelope)).digest('base64url');
}

export function sealCheckpoint(input: {
  readonly binding: CheckpointBinding;
  readonly payload: string;
  readonly at: string;
  readonly key: string;
}): SealedCheckpoint {
  if (input.key.length < 32) {
    throw new Error('Checkpoint key must be at least 32 characters.');
  }
  const unsigned: Omit<SealedCheckpoint, 'mac'> = {
    v: 1,
    binding: input.binding,
    at: input.at,
    payloadDigest: digestOf(input.payload),
    payload: input.payload,
  };
  return { ...unsigned, mac: macOf(unsigned, input.key) };
}

export interface OpenExpectation {
  /** Whose checkpoint this is meant to be. A mismatch means it is not usable. */
  readonly applicationId: string;
  readonly workerId: string;
  /** Optional: a worker resuming its own task still must not resume a different task's state. */
  readonly taskId?: string;
  /** Attempts only move forward; an older envelope is a replay. */
  readonly minAttempt?: number;
  readonly key: string;
}

/**
 * Verifies and unpacks. Rejections are typed so a caller can distinguish "not mine" from "forged".
 *
 * Order matters: the MAC first, because attribution of an unauthenticated envelope is meaningless.
 */
export function openCheckpoint(sealed: unknown, expect: OpenExpectation): OpenResult {
  if (!isSealed(sealed)) {
    return { ok: false, error: 'malformed', detail: 'Not a checkpoint envelope.' };
  }

  const { mac, ...unsigned } = sealed;
  const expectedMac = macOf(unsigned, expect.key);
  const provided = Buffer.from(mac, 'utf8');
  const wanted = Buffer.from(expectedMac, 'utf8');
  if (provided.length !== wanted.length || !timingSafeEqual(provided, wanted)) {
    return { ok: false, error: 'bad-mac', detail: 'Checkpoint was not sealed by the supervisor.' };
  }

  if (digestOf(sealed.payload) !== sealed.payloadDigest) {
    return { ok: false, error: 'bad-mac', detail: 'Payload does not match its digest.' };
  }

  if (sealed.binding.applicationId !== expect.applicationId) {
    return {
      ok: false,
      error: 'wrong-application',
      detail: `Checkpoint belongs to ${sealed.binding.applicationId}, not ${expect.applicationId}.`,
    };
  }
  if (sealed.binding.workerId !== expect.workerId) {
    return {
      ok: false,
      error: 'wrong-worker',
      detail: `Checkpoint was written by ${sealed.binding.workerId}, not ${expect.workerId}.`,
    };
  }
  if (expect.taskId !== undefined && sealed.binding.taskId !== expect.taskId) {
    return {
      ok: false,
      error: 'wrong-task',
      detail: `Checkpoint belongs to task ${sealed.binding.taskId}, not ${expect.taskId}.`,
    };
  }
  if (expect.minAttempt !== undefined && sealed.binding.attempt < expect.minAttempt) {
    return {
      ok: false,
      error: 'attempt-regressed',
      detail: `Checkpoint is from attempt ${sealed.binding.attempt}, older than ${expect.minAttempt}.`,
    };
  }

  return { ok: true, payload: sealed.payload, binding: sealed.binding };
}

function isSealed(value: unknown): value is SealedCheckpoint {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<SealedCheckpoint>;
  return (
    candidate.v === 1 &&
    typeof candidate.mac === 'string' &&
    typeof candidate.payload === 'string' &&
    typeof candidate.payloadDigest === 'string' &&
    typeof candidate.at === 'string' &&
    typeof candidate.binding === 'object' &&
    candidate.binding !== null &&
    typeof candidate.binding.applicationId === 'string' &&
    typeof candidate.binding.workerId === 'string' &&
    typeof candidate.binding.taskId === 'string' &&
    typeof candidate.binding.attempt === 'number'
  );
}
