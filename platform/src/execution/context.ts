/**
 * The execution context — one application, one worker, one task, nothing else.
 *
 * An agent invocation is bound to exactly one operator-authorized application. This object is that
 * binding in data form: it is built from the *registry record* and the *authenticated worker
 * identity*, never from anything an agent or a request body says. Everything an agent can reach —
 * the workspace root, the egress allowlist, the budget — comes from here, so widening any of them
 * requires changing registered state rather than writing a different prompt.
 */

import type { CloudProjectId, ProjectId, WorkerId } from '../ids.ts';
import type { StackProfile } from '../domain/stack.ts';
import type { BudgetLimits } from '../budget/policy.ts';
import type { ApplicationRecord } from '../application/registration.ts';
import type { AuthenticatedWorker } from '../worker/identity.ts';

export interface ExecutionContext {
  readonly applicationId: ProjectId;
  readonly cloudProjectId: CloudProjectId;
  readonly repository: { readonly owner: string; readonly name: string };
  readonly stack: StackProfile;
  readonly workerId: WorkerId;
  /** Absolute root for this application's workspaces, from platform configuration. */
  readonly workspaceRoot: string;
  readonly egressAllowlist: readonly string[];
  readonly budget: BudgetLimits;
}

export class ContextMismatchError extends Error {
  readonly code = 'CTX_MISMATCH';
  constructor(detail: string) {
    super(detail);
    this.name = 'ContextMismatchError';
  }
}

export interface BuildContextInput {
  readonly application: ApplicationRecord;
  /** Only the identity fields are needed here; authentication happened at the dispatch boundary. */
  readonly worker: Pick<AuthenticatedWorker, 'workerId' | 'applicationId' | 'cloudProjectId'>;
  readonly workspaceRootFor: (applicationId: ProjectId) => string;
  readonly egressAllowlist: readonly string[];
  readonly budget: BudgetLimits;
}

/**
 * Builds the context, and refuses to build one that spans two applications.
 *
 * The worker's application comes from `WorkerAuthenticator`, which reconciles a signed claim with an
 * operator binding. This function then asserts that the application record agrees with it — so a
 * registry inconsistency fails loudly here instead of becoming a task executed in the wrong sandbox.
 */
export function buildExecutionContext(input: BuildContextInput): ExecutionContext {
  const { application, worker } = input;

  if (String(application.id) !== String(worker.applicationId)) {
    throw new ContextMismatchError(
      `Worker ${String(worker.workerId)} is authorized for ${String(worker.applicationId)} but ` +
        `the application record being built is ${String(application.id)}.`,
    );
  }
  if (String(application.cloudProjectId) !== String(worker.cloudProjectId)) {
    throw new ContextMismatchError(
      `Cloud project mismatch: record says ${String(application.cloudProjectId)}, worker is ` +
        `authorized for ${String(worker.cloudProjectId)}.`,
    );
  }

  return {
    applicationId: application.id,
    cloudProjectId: application.cloudProjectId,
    repository: { owner: application.repository.owner, name: application.repository.name },
    stack: application.stack,
    workerId: worker.workerId,
    workspaceRoot: input.workspaceRootFor(application.id),
    egressAllowlist: [...input.egressAllowlist],
    budget: input.budget,
  };
}

/** A short, loggable summary. Contains no paths, no credentials and no prompt text. */
export function describeContext(context: ExecutionContext): string {
  return (
    `${String(context.applicationId)}@${String(context.cloudProjectId)} ` +
    `worker=${String(context.workerId)} repo=${context.repository.owner}/${context.repository.name}`
  );
}
