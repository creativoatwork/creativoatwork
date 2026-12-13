/**
 * Retry policy for writes whose outcome is ambiguous.
 *
 * The case this exists for is not "the store is down" but "the store may have succeeded and the
 * answer was lost". A network timeout after a commit is indistinguishable, from the caller's side,
 * from a timeout before it. Retrying is only safe because appends carry an idempotency key: the
 * second attempt either creates the event or returns the one already stored.
 *
 * Retrying a non-idempotent write is how duplicate work happens. Every call site here retries an
 * append, and appends are the only thing that is retried.
 */

export interface RetryOptions {
  /** Total attempts including the first. Values below 1 are treated as 1. */
  readonly attempts: number;
  /** Base delay between attempts. Doubles each time. Zero by default, for deterministic tests. */
  readonly backoffMs?: number;
  /** Injected so tests do not sleep. */
  readonly delay?: (ms: number) => Promise<void>;
  readonly isRetryable?: (error: unknown) => boolean;
}

/** gRPC status codes that mean "the request may or may not have been applied". */
const TRANSIENT_CODES = new Set([
  'UNAVAILABLE',
  'DEADLINE_EXCEEDED',
  'ABORTED',
  'INTERNAL',
  'RESOURCE_EXHAUSTED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
  // Numeric gRPC equivalents, as the Firestore client sometimes surfaces them.
  '4',
  '8',
  '10',
  '13',
  '14',
]);

export function isTransient(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const record = error as { code?: unknown; status?: unknown };
  const candidates = [record.code, record.status];
  return candidates.some(
    (candidate) =>
      (typeof candidate === 'string' && TRANSIENT_CODES.has(candidate)) ||
      (typeof candidate === 'number' && TRANSIENT_CODES.has(String(candidate))),
  );
}

const sleep = (ms: number): Promise<void> =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

export class RetryExhaustedError extends Error {
  readonly code = 'RETRY_EXHAUSTED';
  constructor(
    readonly attempts: number,
    readonly lastError: unknown,
  ) {
    super(`Operation failed after ${attempts} attempt(s): ${describe(lastError)}`);
    this.name = 'RetryExhaustedError';
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function withRetry<T>(operation: () => Promise<T>, options: RetryOptions): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts));
  const delay = options.delay ?? sleep;
  const isRetryable = options.isRetryable ?? isTransient;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !isRetryable(error)) break;
      await delay((options.backoffMs ?? 0) * 2 ** (attempt - 1));
    }
  }

  throw new RetryExhaustedError(attempts, lastError);
}
