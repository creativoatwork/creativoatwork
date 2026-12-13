/**
 * The boundary between the engine and whatever the runtime claims about a workspace.
 *
 * `WorkspaceRef` is a self-report. A runtime adapter that resolves the wrong project — through a
 * cache key bug, a stale container, or a lookup that fell through to a default — would hand an agent
 * a shell in another project's tree, and nothing about the type system prevents a lie.
 *
 * So the engine checks the claim against something the runtime does not control: the operator's
 * configured root for the project, and the platform's egress allowlist. Every check here has a deny
 * path that can be reached by a misbehaving adapter, which is why these are enforced boundaries
 * rather than documentation.
 */

import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { ProjectId } from '../ids.ts';
import { authorizeEgress, type DenyReason, type Principal } from '../domain/policy.ts';
import type { WorkspaceRef } from '../ports.ts';

/**
 * True when `child` is `parent` or inside it.
 *
 * Uses `path.relative` rather than a string prefix, because `/srv/dam/proj-alpha-evil` starts with
 * `/srv/dam/proj-alpha` and a prefix check would accept it. A relative path that begins with `..`
 * or is absolute means containment failed.
 */
export function isPathInside(parent: string, child: string): boolean {
  const from = resolve(parent);
  const to = resolve(child);
  const rel = relative(from, to);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${sep}`);
}

export interface SandboxViolation {
  readonly reason: DenyReason;
  readonly detail: string;
}

export interface SandboxCheck {
  readonly projectId: ProjectId;
  readonly principal: Principal;
  readonly workspace: WorkspaceRef;
  /** The operator's root for this project. Absolute. The runtime does not get to choose it. */
  readonly expectedRoot: string;
  readonly requiresWrite: boolean;
  readonly egressAllowlist: readonly string[];
}

/**
 * Returns the first violation, or null when the sandbox may be used.
 *
 * Ordered cheapest-and-most-fundamental first: whose project is this, then where is it, then what
 * may be done with it, then what it may reach.
 */
export function checkSandbox(input: SandboxCheck): SandboxViolation | null {
  const { workspace, projectId, expectedRoot } = input;

  if (workspace.projectId !== projectId) {
    return {
      reason: 'cross-project',
      detail:
        `Runtime returned a workspace owned by ${String(workspace.projectId)} while acting for ` +
        `${String(projectId)}.`,
    };
  }

  if (!isPathInside(expectedRoot, workspace.path)) {
    return {
      reason: 'workspace-outside-root',
      detail:
        `Workspace path ${workspace.path} is not inside the configured root ${expectedRoot} ` +
        `for project ${String(projectId)}.`,
    };
  }

  if (input.requiresWrite && !workspace.writable) {
    return {
      reason: 'workspace-not-writable',
      detail: `The invoking role needs write access; the workspace at ${workspace.path} is read-only.`,
    };
  }

  const egress = authorizeEgress({
    principal: input.principal,
    projectId,
    hosts: workspace.allowedHosts,
    allowlist: input.egressAllowlist,
  });
  if (!egress.allowed) {
    return { reason: egress.reason, detail: egress.detail };
  }

  return null;
}
