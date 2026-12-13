/**
 * Application registration — the one-to-one invariant.
 *
 * **One managed application owns exactly one Firebase project, and one Firebase project belongs to
 * exactly one application.** Not a folder, not a database, not a collection, not a service account
 * inside a shared project. The project itself is the unit.
 *
 * Everything in this file exists to make the violation unrepresentable rather than merely
 * discouraged:
 *
 * - registration compares the cloud project id case-insensitively against every existing record;
 * - registration refuses the platform's own project, so DAM cannot end up managing itself;
 * - registration refuses a second application for the same repository, because a repository is what
 *   a worker checks out and two applications on one checkout is the same mistake in another form;
 * - registration requires a named operator authorization, so an application cannot appear because
 *   an agent created it.
 *
 * There is deliberately no "update" that can change a `cloudProjectId`. Moving an application to a
 * different project is registering a new one and archiving the old one, which is a visible act.
 */

import {
  cloudProjectId as asCloudProjectId,
  projectId as asProjectId,
  type ActorId,
  type CloudProjectId,
  type ProjectId,
} from '../ids.ts';
import { InvalidIdentifierError } from '../ids.ts';
import type { StackProfile } from '../domain/stack.ts';
import type { RepositoryHandle } from '../ports.ts';

export interface OperatorAuthorization {
  /** The operator who authorized this application. Never an agent identity. */
  readonly approvedBy: ActorId;
  readonly approvedAt: string;
  /** Where the authorization is recorded — a ticket, an email, an operator note. */
  readonly evidence: string;
}

export type ApplicationStatus = 'onboarding' | 'active' | 'paused' | 'quarantined' | 'archived';

export interface ApplicationRecord {
  readonly id: ProjectId;
  readonly name: string;
  /**
   * The Firebase project, which is also the Google Cloud project. One application, one of these.
   */
  readonly cloudProjectId: CloudProjectId;
  readonly repository: RepositoryHandle;
  readonly stack: StackProfile;
  readonly authorization: OperatorAuthorization;
  readonly status: ApplicationStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Optimistic concurrency for the durable store. */
  readonly revision: number;
}

export interface RegistrationInput {
  readonly id: string;
  readonly name: string;
  readonly cloudProjectId: string;
  readonly repository: { readonly owner: string; readonly name: string };
  readonly stack: StackProfile;
  readonly authorization: { readonly approvedBy: string; readonly approvedAt: string; readonly evidence: string };
}

export type RegistrationRejection =
  | 'duplicate-application'
  | 'duplicate-cloud-project'
  | 'duplicate-repository'
  | 'reserved-cloud-project'
  | 'authorization-invalid'
  | 'invalid-identifier'
  | 'invalid-repository';

export interface RegistrationContext {
  readonly existing: readonly ApplicationRecord[];
  /** DAM's own cloud project. An application may never share it. */
  readonly platformCloudProjectId: CloudProjectId;
  readonly now: string;
  /**
   * Identities allowed to authorize. Agents are not operators, and a registration whose approver is
   * an agent identity is rejected: an agent must not be able to widen the platform's scope.
   */
  readonly operatorActors: readonly ActorId[];
}

export type RegistrationResult =
  | { readonly ok: true; readonly application: ApplicationRecord }
  | { readonly ok: false; readonly code: RegistrationRejection; readonly detail: string };

const REPO_OWNER = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** Case-insensitive key for "the same project", since GCP project ids are case-insensitive. */
export function cloudProjectKey(id: CloudProjectId | string): string {
  return String(id).trim().toLowerCase();
}

export function repositoryKey(repository: { owner: string; name: string }): string {
  return `${repository.owner.trim().toLowerCase()}/${repository.name.trim().toLowerCase()}`;
}

export function registerApplication(
  input: RegistrationInput,
  context: RegistrationContext,
): RegistrationResult {
  let id: ProjectId;
  let cloud: CloudProjectId;
  try {
    id = asProjectId(input.id);
    cloud = asCloudProjectId(input.cloudProjectId);
  } catch (error) {
    return {
      ok: false,
      code: 'invalid-identifier',
      detail: error instanceof InvalidIdentifierError ? error.message : String(error),
    };
  }

  if (input.name.trim().length === 0 || input.name.length > 200) {
    return { ok: false, code: 'invalid-identifier', detail: 'Name must be 1–200 characters.' };
  }

  const owner = input.repository.owner.trim();
  const name = input.repository.name.trim();
  if (!REPO_OWNER.test(owner) || !REPO_NAME.test(name)) {
    return {
      ok: false,
      code: 'invalid-repository',
      detail: `"${owner}/${name}" is not a GitHub owner/repository pair.`,
    };
  }

  const approvedBy = input.authorization.approvedBy.trim();
  const isOperator = context.operatorActors.some((actor) => String(actor) === approvedBy);
  if (!isOperator || input.authorization.evidence.trim().length === 0) {
    return {
      ok: false,
      code: 'authorization-invalid',
      detail:
        'An application must be authorized by a named operator with a recorded reference. ' +
        'Agent identities are not operators.',
    };
  }

  // The invariant, first: DAM may not manage its own project.
  if (cloudProjectKey(cloud) === cloudProjectKey(context.platformCloudProjectId)) {
    return {
      ok: false,
      code: 'reserved-cloud-project',
      detail: `${String(cloud)} is the platform's own project and cannot be a managed application.`,
    };
  }

  for (const existing of context.existing) {
    if (String(existing.id) === String(id)) {
      return {
        ok: false,
        code: 'duplicate-application',
        detail: `Application ${String(id)} is already registered.`,
      };
    }
    if (cloudProjectKey(existing.cloudProjectId) === cloudProjectKey(cloud)) {
      return {
        ok: false,
        code: 'duplicate-cloud-project',
        detail:
          `${String(cloud)} is already registered to application ${String(existing.id)}. ` +
          'One application per Firebase project, without exception — separate databases, ' +
          'collections or service accounts inside one project are not acceptable.',
      };
    }
    if (repositoryKey(existing.repository) === repositoryKey({ owner, name })) {
      return {
        ok: false,
        code: 'duplicate-repository',
        detail:
          `${owner}/${name} is already registered to application ${String(existing.id)}. ` +
          'Two applications sharing a checkout is the same isolation failure in another form.',
      };
    }
  }

  return {
    ok: true,
    application: {
      id,
      name: input.name.trim(),
      cloudProjectId: cloud,
      repository: { projectId: id, owner, name },
      stack: input.stack,
      authorization: {
        approvedBy: approvedBy as ActorId,
        approvedAt: input.authorization.approvedAt,
        evidence: input.authorization.evidence.trim(),
      },
      status: 'onboarding',
      createdAt: context.now,
      updatedAt: context.now,
      revision: 1,
    },
  };
}

export type StatusTransition = 'activate' | 'pause' | 'quarantine' | 'archive';

const TRANSITIONS: Readonly<Record<StatusTransition, readonly ApplicationStatus[]>> = {
  activate: ['onboarding', 'paused'],
  pause: ['active', 'onboarding'],
  quarantine: ['active', 'paused', 'onboarding'],
  archive: ['active', 'paused', 'quarantined', 'onboarding'],
};

const NEXT: Readonly<Record<StatusTransition, ApplicationStatus>> = {
  activate: 'active',
  pause: 'paused',
  quarantine: 'quarantined',
  archive: 'archived',
};

/** A quarantined application never resumes autonomously; only an operator activates it again. */
export function transitionStatus(
  application: ApplicationRecord,
  transition: StatusTransition,
  at: string,
): ApplicationRecord {
  const allowed = TRANSITIONS[transition];
  if (!allowed.includes(application.status)) {
    throw new Error(
      `Application ${String(application.id)} cannot move from "${application.status}" by ` +
        `"${transition}".`,
    );
  }
  return { ...application, status: NEXT[transition], updatedAt: at, revision: application.revision + 1 };
}

/** Only an active application may be dispatched work. */
export function isDispatchable(application: ApplicationRecord): boolean {
  return application.status === 'active';
}
