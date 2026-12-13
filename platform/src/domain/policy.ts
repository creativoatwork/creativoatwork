/**
 * Authorization — the isolation primitive.
 *
 * Every action an agent, worker or operator takes on a resource goes through `authorize()`. There
 * is no second path: adapters receive an already-authorized decision or nothing at all.
 *
 * Two rules are absolute and are checked before any capability matrix is consulted:
 *
 *   1. Cross-project access is denied for every principal, including the runtime and including an
 *      operator. There is no "admin can see everything" role, because that role would be the
 *      single most valuable thing to compromise in this system.
 *   2. Capabilities are deny-by-default. A role that is not named in the matrix has no access to
 *      that resource kind, and adding a role means writing down what it may do.
 *
 * Note what no role can reach: `database`. Neither an agent nor a runtime identity may act on a
 * database resource, so the platform's own orchestration data and the managed project's data are
 * not reachable from agent-driven code even if that code is fully compromised.
 */

import type { ActorId, ProjectId, WorkerId } from '../ids.ts';
import type { AgentRole } from './task.ts';

export const RESOURCE_KINDS = [
  'workspace',
  'repository',
  'artifact',
  'secret',
  'network-host',
  'database',
  'deployment',
] as const;

export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export const ACTIONS = [
  'read',
  'write',
  'create',
  'delete',
  'push-branch',
  'open-pull-request',
  'inject',
  'list',
  'deploy',
] as const;

export type Action = (typeof ACTIONS)[number];

/**
 * Who is asking.
 *
 * Agents are model-driven and therefore treated as hostile once compromised. The runtime is the
 * worker supervisor: it may materialise secrets into a sandbox, but only its own project's, and it
 * has no capability an agent could use to escalate.
 */
export type Principal =
  | {
      readonly kind: 'agent';
      readonly role: AgentRole;
      readonly actorId: ActorId;
      readonly projectId: ProjectId;
    }
  | { readonly kind: 'runtime'; readonly workerId: WorkerId; readonly projectId: ProjectId };

export interface ResourceRef {
  readonly kind: ResourceKind;
  /** The project that owns the resource. Compare with the principal's project, never assume. */
  readonly projectId: ProjectId;
  readonly name: string;
}

export interface Approval {
  readonly approvedBy: ActorId;
  readonly at: string;
}

export interface AccessRequest {
  readonly principal: Principal;
  readonly resource: ResourceRef;
  readonly action: Action;
  /** Required for production-impacting actions. Absent or self-approved is a denial. */
  readonly approval?: Approval | null;
}

export type DenyReason =
  | 'cross-project'
  | 'role-lacks-action'
  | 'approval-required'
  | 'self-approval'
  | 'database-not-agent-reachable'
  | 'egress-host-not-allowlisted'
  | 'workspace-outside-root'
  | 'workspace-not-writable';

export type AccessDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: DenyReason; readonly detail: string };

const allow: AccessDecision = { allowed: true };

function deny(reason: DenyReason, detail: string): AccessDecision {
  return { allowed: false, reason, detail };
}

type CapabilityTable = {
  readonly [K in ResourceKind]?: readonly Action[];
};

/**
 * The capability matrix.
 *
 * Read the `secret` column carefully: no agent role may read a secret value. `developer` cannot
 * `inject` either — injection is a runtime operation, so a compiled-in prompt cannot exfiltrate a
 * key by asking for it. `security` may only `list` names, which is enough to audit that the right
 * secrets exist without handling any value.
 */
const AGENT_CAPABILITIES: Readonly<Record<AgentRole, CapabilityTable>> = {
  architect: {
    workspace: ['read'],
    repository: ['read'],
    artifact: ['read', 'write'],
  },
  developer: {
    workspace: ['read', 'write', 'create', 'delete'],
    repository: ['read', 'push-branch', 'open-pull-request'],
    artifact: ['read', 'write'],
    'network-host': ['read'],
  },
  reviewer: {
    workspace: ['read'],
    repository: ['read'],
    artifact: ['read', 'write'],
  },
  verifier: {
    workspace: ['read'],
    repository: ['read'],
    artifact: ['read', 'write'],
  },
  qa: {
    workspace: ['read', 'write'],
    repository: ['read'],
    artifact: ['read', 'write'],
    'network-host': ['read'],
  },
  security: {
    workspace: ['read'],
    repository: ['read'],
    artifact: ['read', 'write'],
    secret: ['list'],
  },
};

const RUNTIME_CAPABILITIES: CapabilityTable = {
  workspace: ['read', 'write', 'create', 'delete'],
  repository: ['read'],
  artifact: ['read', 'write'],
  secret: ['inject'],
  'network-host': ['read'],
  deployment: ['deploy'],
};

/** Actions that are always production-impacting, whatever the resource name says. */
const APPROVAL_REQUIRED_ACTIONS: readonly Action[] = ['deploy'];

function principalLabel(principal: Principal): string {
  return principal.kind === 'agent'
    ? `agent:${principal.role}:${String(principal.actorId)}`
    : `runtime:${String(principal.workerId)}`;
}

export function authorize(request: AccessRequest): AccessDecision {
  const { principal, resource, action } = request;

  // Rule 1 — before capabilities, before anything. A resource belonging to another project is not
  // reachable by this principal at any privilege level.
  if (resource.projectId !== principal.projectId) {
    return deny(
      'cross-project',
      `${principalLabel(principal)} on project ${String(principal.projectId)} requested ` +
        `${resource.kind}:${resource.name} owned by ${String(resource.projectId)}.`,
    );
  }

  // The platform's orchestration database is not an agent-reachable resource for any role.
  if (resource.kind === 'database') {
    return deny(
      'database-not-agent-reachable',
      'Database resources are reachable only through the control plane’s own IAM identity.',
    );
  }

  const table = principal.kind === 'agent' ? AGENT_CAPABILITIES[principal.role] : RUNTIME_CAPABILITIES;
  const granted = table[resource.kind] ?? [];

  if (!granted.includes(action)) {
    return deny(
      'role-lacks-action',
      `${principalLabel(principal)} is not granted "${action}" on ${resource.kind}.`,
    );
  }

  // Rule 2 — irreversible or production-facing actions need a named second party.
  if (APPROVAL_REQUIRED_ACTIONS.includes(action)) {
    if (!request.approval) {
      return deny(
        'approval-required',
        `"${action}" on ${resource.kind}:${resource.name} requires an explicit approval record.`,
      );
    }
    if (principal.kind === 'agent' && request.approval.approvedBy === principal.actorId) {
      return deny(
        'self-approval',
        `${principalLabel(principal)} supplied its own approval for "${action}".`,
      );
    }
  }

  return allow;
}

export function isAllowed(request: AccessRequest): boolean {
  return authorize(request).allowed;
}

/**
 * Host matching for egress allowlists.
 *
 * Exact match only, plus a leading `*.` wildcard that matches subdomains — and deliberately not the
 * bare domain, because `*.googleapis.com` must not authorise `googleapis.com` itself.
 */
export function isHostAllowed(host: string, allowlist: readonly string[]): boolean {
  const candidate = host.trim().toLowerCase();
  if (candidate === '') return false;
  return allowlist.some((entry) => {
    const pattern = entry.trim().toLowerCase();
    if (pattern === '') return false;
    if (pattern.startsWith('*.')) {
      return candidate.endsWith(pattern.slice(1));
    }
    return candidate === pattern;
  });
}

export interface EgressRequest {
  readonly principal: Principal;
  readonly projectId: ProjectId;
  readonly hosts: readonly string[];
  /** The platform's allowlist, not the runtime's claim about itself. */
  readonly allowlist: readonly string[];
}

/**
 * Authorises the hosts a sandbox may reach.
 *
 * A runtime declares what it permits; the platform decides what is permitted. This checks the
 * declaration against the platform's own list, so a runtime cannot widen egress by declaring more
 * hosts than the operator allows — and an unknown host is a denial, not a warning.
 */
export function authorizeEgress(request: EgressRequest): AccessDecision {
  if (request.projectId !== request.principal.projectId) {
    return deny(
      'cross-project',
      `${principalLabel(request.principal)} requested egress for project ` +
        `${String(request.projectId)}, which is not its own.`,
    );
  }
  const forbidden = request.hosts.filter((host) => !isHostAllowed(host, request.allowlist));
  if (forbidden.length > 0) {
    return deny(
      'egress-host-not-allowlisted',
      `Sandbox declared egress to ${forbidden.join(', ')}, which the platform allowlist does not permit.`,
    );
  }
  return allow;
}

/** Exposed so tests and the dashboard can render the matrix without duplicating it. */
export function capabilitiesFor(principal: Principal): CapabilityTable {
  return principal.kind === 'agent' ? AGENT_CAPABILITIES[principal.role] : RUNTIME_CAPABILITIES;
}
