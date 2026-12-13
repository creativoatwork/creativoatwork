/**
 * Production-shaped primitives: a real clock and random identifiers.
 *
 * Small enough to look unnecessary, and load-bearing all the same. Injecting time is what makes
 * lease expiry, retry windows and "is this timestamp in the future" testable without sleeping, and
 * identifiers that are random rather than sequential prevent one project from inferring another's
 * volume from a task id.
 */

import { randomUUID } from 'node:crypto';
import type { Clock, IdGenerator } from '../ports.ts';

export class SystemClock implements Clock {
  now(): string {
    return new Date().toISOString();
  }
}

const SAFE_PREFIX = /^[a-z][a-z0-9]{0,15}$/;

export class RandomIdGenerator implements IdGenerator {
  next(prefix: string): string {
    if (!SAFE_PREFIX.test(prefix)) {
      throw new Error(`Id prefix "${prefix}" must be lowercase alphanumeric, max 16 characters.`);
    }
    return `${prefix}_${randomUUID().replace(/-/g, '')}`;
  }
}
