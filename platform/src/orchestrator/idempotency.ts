/**
 * Idempotency for event appends.
 *
 * Idempotency is not "same key, same answer". It is "same key, same event". This distinction has
 * teeth: two engines whose id generators both start at 1 will collide on a key, and an
 * implementation that treats the collision as a successful retry will hand back an event belonging
 * to a different task — which then gets applied to a projection and corrupts it silently.
 *
 * So a repeated key returns the stored event only when the write really is the same write, and
 * throws otherwise. Failing loudly on key reuse turns a corrupted projection into a stack trace.
 */

import type { DomainEvent, NewEvent } from './events.ts';

export class IdempotencyKeyReuseError extends Error {
  readonly code = 'IDEMPOTENCY_KEY_REUSED';
  constructor(
    readonly key: string,
    readonly existingType: string,
    readonly attemptedType: string,
  ) {
    super(
      `Idempotency key "${key}" was already used for a "${existingType}" event and cannot be ` +
        `reused for "${attemptedType}".`,
    );
    this.name = 'IdempotencyKeyReuseError';
  }
}

export function existingOrReject(
  existing: DomainEvent,
  attempted: NewEvent,
  idempotencyKey: string,
): DomainEvent {
  const sameWrite =
    existing.type === attempted.type &&
    existing.projectId === attempted.projectId &&
    existing.taskId === attempted.taskId &&
    existing.at === attempted.at;
  if (!sameWrite) {
    throw new IdempotencyKeyReuseError(idempotencyKey, existing.type, attempted.type);
  }
  return existing;
}
