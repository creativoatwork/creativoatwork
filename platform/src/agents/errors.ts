/**
 * Failure classification.
 *
 * Retries are dangerous without a reason: retrying a permission error wastes an attempt, and not
 * retrying a transient provider outage throws away work that would have succeeded. So every failure
 * carries a code from a closed set, and `retryable` is derived from the code rather than guessed at
 * each call site.
 *
 * The set is deliberately small. A taxonomy nobody can hold in their head becomes a string field.
 */

export const FAILURE_CODES = [
  'provider-unavailable',
  'provider-timeout',
  'provider-error',
  'provider-contract-violation',
  'runtime-error',
  'gate-failed',
  'budget-exhausted',
  'isolation-violation',
  'context-mismatch',
  'application-not-dispatchable',
] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];

/** Transient failures are worth another attempt within the same task; the others are not. */
const RETRYABLE: ReadonlySet<FailureCode> = new Set<FailureCode>([
  'provider-timeout',
  'provider-error',
  'runtime-error',
]);

export function isRetryable(code: FailureCode): boolean {
  return RETRYABLE.has(code);
}

export class AgentFailure extends Error {
  readonly code: FailureCode;
  readonly detail: string;

  constructor(code: FailureCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'AgentFailure';
    this.code = code;
    this.detail = detail;
  }

  get retryable(): boolean {
    return isRetryable(this.code);
  }
}

export function isAgentFailure(error: unknown): error is AgentFailure {
  return error instanceof AgentFailure;
}

/**
 * Maps whatever a subprocess or SDK threw onto the taxonomy.
 *
 * Abort and kill are distinguished from a plain non-zero exit because a timeout is retryable and a
 * malformed answer is not — retrying a model that keeps returning unparseable output just spends
 * money.
 */
export function classifyError(error: unknown): AgentFailure {
  if (isAgentFailure(error)) return error;

  const record = (error ?? {}) as {
    name?: unknown;
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
    message?: unknown;
  };

  const message = typeof record.message === 'string' ? record.message : String(error);

  if (record.name === 'AbortError' || record.code === 'ABORT_ERR') {
    return new AgentFailure('provider-timeout', 'Invocation was aborted.');
  }
  if (record.killed === true || record.signal === 'SIGTERM' || record.code === 'ETIMEDOUT') {
    return new AgentFailure('provider-timeout', 'Invocation exceeded its timeout.');
  }
  if (record.code === 'ENOENT') {
    return new AgentFailure('provider-unavailable', 'The provider binary is not installed.');
  }
  return new AgentFailure('provider-error', message);
}

/** Builds the failure for a non-zero exit status, keeping stderr but bounded. */
export function failureFromExit(code: number | null, stderr: string, limit = 2_000): AgentFailure {
  const trimmed = stderr.trim();
  const detail = trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
  return new AgentFailure(
    'provider-error',
    `Provider exited with ${code === null ? 'a signal' : code}${detail ? `: ${detail}` : '.'}`,
  );
}
