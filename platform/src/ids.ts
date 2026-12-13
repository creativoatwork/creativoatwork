/**
 * Nominal identifiers.
 *
 * Every identifier in this platform is a branded string so that a `ProjectId` cannot be passed
 * where a `TaskId` is expected. That is the cheapest available defence against the failure this
 * platform cares most about: a record from one project reaching a code path that acts on another.
 *
 * Constructors validate. There is no `asProjectId(raw)` escape hatch, because an unchecked cast
 * would be used in exactly the place it is most dangerous — deserialising state from storage.
 */

export type Brand<T, B extends string> = T & { readonly __brand: B };

export type ProjectId = Brand<string, 'ProjectId'>;
export type TaskId = Brand<string, 'TaskId'>;
export type ActorId = Brand<string, 'ActorId'>;
export type WorkerId = Brand<string, 'WorkerId'>;
export type BranchName = Brand<string, 'BranchName'>;

/** Ids appear in filesystem paths, queue keys and secret names, so the charset is closed. */
const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export class InvalidIdentifierError extends Error {
  readonly code = 'INVALID_IDENTIFIER';
  constructor(readonly label: string, readonly raw: string, detail: string) {
    super(`Invalid ${label} "${raw}": ${detail}`);
    this.name = 'InvalidIdentifierError';
  }
}

function checked(label: string, raw: string): string {
  if (typeof raw !== 'string' || !SAFE_ID.test(raw)) {
    throw new InvalidIdentifierError(
      label,
      String(raw),
      'must match ^[a-z0-9][a-z0-9._-]{0,62}$ (lowercase, no path separators, no whitespace)',
    );
  }
  return raw;
}

export function projectId(raw: string): ProjectId {
  return checked('projectId', raw) as ProjectId;
}

export function taskId(raw: string): TaskId {
  return checked('taskId', raw) as TaskId;
}

export function actorId(raw: string): ActorId {
  return checked('actorId', raw) as ActorId;
}

export function workerId(raw: string): WorkerId {
  return checked('workerId', raw) as WorkerId;
}

/**
 * Branches an autonomous agent is allowed to write to.
 *
 * Only `dam/` prefixed branches. The protected branches are not merely discouraged here, they are
 * unrepresentable: `main`, `master` and `production` do not match this pattern, and neither does
 * anything without the prefix. An agent that decides to commit to `main` fails at type-check time,
 * not in production.
 */
const AUTHORIZED_BRANCH = /^dam\/[a-z0-9][a-z0-9._/-]{0,110}$/;

export function branchName(raw: string): BranchName {
  if (!AUTHORIZED_BRANCH.test(raw)) {
    throw new InvalidIdentifierError(
      'branchName',
      raw,
      'must be a dam/… branch; protected branches are not writable by agents',
    );
  }
  return raw as BranchName;
}

/** The branch a managed task works on. One task, one branch, so a rollback is one ref. */
export function branchForTask(task: TaskId): BranchName {
  return branchName(`dam/${String(task)}`);
}
