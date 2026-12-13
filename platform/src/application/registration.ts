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
  | 'invalid-repository'
  | 'invalid-stack';

/**
 * Product policy, kept explicitly separate from the security invariant.
 *
 * The one-application-one-Firebase-project rule is a security boundary and is not negotiable. The
 * one-repository-per-application rule is a *product* policy: two applications sharing a checkout
 * was judged confusing and hard to reason about, not unsafe. Keeping the two in different variables
 * means a future decision about repositories cannot be mistaken for a decision about projects.
 */
export interface RegistrationPolicy {
  /**
   * Allow two applications to point at the same GitHub repository.
   *
   * Default `false`. When enabled, each application must still have its own Firebase project, its
   * own worker, its own secrets and its own branches — the repository is shared source, nothing
   * else. See `docs/repository-policy.md`.
   */
  readonly allowSharedRepository?: boolean;
}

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
  readonly policy?: RegistrationPolicy;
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

const STACK_VALUES = {
  frontend: ['react', 'next', 'vue', 'svelte', 'astro', 'static', 'unknown'],
  language: ['typescript', 'javascript', 'python', 'other', 'unknown'],
  packageManager: ['npm', 'pnpm', 'yarn', 'none', 'unknown'],
  hosting: ['firebase', 'vercel', 'cloudflare', 'netlify', 'unknown'],
  database: ['firestore', 'postgres', 'supabase', 'mongo', 'sqlite', 'none', 'unknown'],
  testRunners: ['vitest', 'playwright', 'jest', 'pytest', 'none', 'unknown'],
} as const;

/** Returns a description of the first problem, or null. */
export function validateStack(stack: unknown): string | null {
  if (typeof stack !== 'object' || stack === null) return 'Stack profile must be an object.';
  const record = stack as Record<string, unknown>;
  for (const [field, allowed] of Object.entries(STACK_VALUES)) {
    if (field === 'testRunners') {
      if (!Array.isArray(record.testRunners)) return 'stack.testRunners must be an array.';
      for (const runner of record.testRunners) {
        if (!(allowed as readonly unknown[]).includes(runner)) {
          return `stack.testRunners contains "${String(runner)}".`;
        }
      }
      continue;
    }
    if (!(allowed as readonly unknown[]).includes(record[field])) {
      return `stack.${field} is "${String(record[field])}", which is not a known value.`;
    }
  }
  if (record.confidence !== 'high' && record.confidence !== 'low') {
    return 'stack.confidence must be "high" or "low".';
  }
  if (!Array.isArray(record.signals)) return 'stack.signals must be an array.';
  return null;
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

  // The type says `StackProfile`, but a registry fed from an HTTP body has no such guarantee, and a
  // bogus language would later produce gate commands nothing can run.
  const stackIssue = validateStack(input.stack);
  if (stackIssue) {
    return { ok: false, code: 'invalid-stack', detail: stackIssue };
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
    if (
      context.policy?.allowSharedRepository !== true &&
      repositoryKey(existing.repository) === repositoryKey({ owner, name })
    ) {
      return {
        ok: false,
        code: 'duplicate-repository',
        detail:
          `${owner}/${name} is already registered to application ${String(existing.id)}. ` +
          'One repository per application is a product policy; set ' +
          'policy.allowSharedRepository to permit it. The Firebase project rule is unaffected.',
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
