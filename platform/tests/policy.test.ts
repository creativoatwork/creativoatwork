import { describe, expect, it } from 'vitest';
import {
  ACTIONS,
  RESOURCE_KINDS,
  authorize,
  capabilitiesFor,
  projectId,
  actorId,
  workerId,
  type Action,
  type AgentRole,
  type Principal,
  type ResourceKind,
} from '../src/index.ts';

const OWN = projectId('proj-alpha');
const OTHER = projectId('proj-beta');

const ROLES: readonly AgentRole[] = [
  'architect',
  'developer',
  'reviewer',
  'verifier',
  'qa',
  'security',
];

const RUNTIME: Principal = { kind: 'runtime', workerId: workerId('worker-1'), projectId: OWN };

function agent(role: AgentRole): Principal {
  return { kind: 'agent', role, actorId: actorId(`actor-${role}`), projectId: OWN };
}

function request(
  principal: Principal,
  resourceKind: ResourceKind,
  action: Action,
  resourceProject = OWN,
  approval: { approvedBy: ReturnType<typeof actorId>; at: string } | null = null,
) {
  return {
    principal,
    resource: { kind: resourceKind, projectId: resourceProject, name: 'thing' },
    action,
    approval,
  };
}

describe('cross-project isolation', () => {
  // The full matrix: every principal kind × every resource kind × every action, aimed at a
  // project that is not the principal's own. One exemption would be one hole.
  const principals: readonly { label: string; principal: Principal }[] = [
    ...ROLES.map((role) => ({ label: `agent:${role}`, principal: agent(role) })),
    { label: 'runtime', principal: RUNTIME },
  ];

  for (const { label, principal } of principals) {
    for (const resourceKind of RESOURCE_KINDS) {
      for (const action of ACTIONS) {
        it(`denies ${label} ${action} on another project's ${resourceKind}`, () => {
          const decision = authorize(request(principal, resourceKind, action, OTHER));
          expect(decision.allowed, `${label} ${action} ${resourceKind}`).toBe(false);
          if (!decision.allowed) {
            // Always cross-project, never a role-capability answer: the resource belongs to
            // someone else, and no capability makes that reachable.
            expect(decision.reason).toBe('cross-project');
          }
        });
      }
    }
  }
});

describe('capability matrix', () => {
  it('lets the developer write its own workspace', () => {
    expect(authorize(request(agent('developer'), 'workspace', 'write')).allowed).toBe(true);
  });

  it('does not let a reviewer write the workspace it reviews', () => {
    const decision = authorize(request(agent('reviewer'), 'workspace', 'write'));
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toBe('role-lacks-action');
  });

  it('lets the developer push a branch but not merge or deploy', () => {
    expect(authorize(request(agent('developer'), 'repository', 'push-branch')).allowed).toBe(true);
    expect(authorize(request(agent('developer'), 'repository', 'write')).allowed).toBe(false);
    expect(authorize(request(agent('developer'), 'deployment', 'deploy')).allowed).toBe(false);
  });

  it('gives no agent role the ability to read a secret value', () => {
    for (const role of ROLES) {
      const decision = authorize(request(agent(role), 'secret', 'read'));
      expect(decision.allowed, `agent:${role} secret:read`).toBe(false);
    }
  });

  it('gives no agent role the ability to inject a secret', () => {
    // Injection is a runtime operation. If an agent could ask for it, a prompt could exfiltrate a
    // key without ever appearing to handle one.
    for (const role of ROLES) {
      expect(authorize(request(agent(role), 'secret', 'inject')).allowed, role).toBe(false);
    }
  });

  it('lets the security agent list secret names without reading values', () => {
    expect(authorize(request(agent('security'), 'secret', 'list')).allowed).toBe(true);
    expect(authorize(request(agent('security'), 'secret', 'read')).allowed).toBe(false);
  });

  it('lets the runtime inject secrets into its own project only', () => {
    expect(authorize(request(RUNTIME, 'secret', 'inject')).allowed).toBe(true);
    const foreign = authorize(request(RUNTIME, 'secret', 'inject', OTHER));
    expect(foreign.allowed).toBe(false);
    if (!foreign.allowed) expect(foreign.reason).toBe('cross-project');
  });
});

describe('database is not agent-reachable', () => {
  it('refuses every agent action on a database, even in its own project', () => {
    for (const role of ROLES) {
      for (const action of ACTIONS) {
        const decision = authorize(request(agent(role), 'database', action));
        expect(decision.allowed, `agent:${role} database:${action}`).toBe(false);
        if (!decision.allowed) expect(decision.reason).toBe('database-not-agent-reachable');
      }
    }
  });

  it('refuses runtime access too', () => {
    const decision = authorize(request(RUNTIME, 'database', 'read'));
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toBe('database-not-agent-reachable');
  });
});

describe('production actions need a second party', () => {
  it('refuses a deploy with no approval record', () => {
    const decision = authorize(request(RUNTIME, 'deployment', 'deploy'));
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toBe('approval-required');
  });

  it('refuses a deploy approved by the requester', () => {
    const selfApproved = authorize(
      request(agent('developer'), 'deployment', 'deploy', OWN, {
        approvedBy: actorId('actor-developer'),
        at: '2026-01-01T00:00:00.000Z',
      }),
    );
    // The developer has no deployment capability at all, so this is a capability denial first.
    expect(selfApproved.allowed).toBe(false);
  });

  it('allows a deploy with a named approver', () => {
    const decision = authorize(
      request(RUNTIME, 'deployment', 'deploy', OWN, {
        approvedBy: actorId('actor-operator'),
        at: '2026-01-01T00:00:00.000Z',
      }),
    );
    expect(decision.allowed).toBe(true);
  });
});

describe('the matrix is inspectable', () => {
  it('returns a table for every role and for the runtime', () => {
    for (const role of ROLES) expect(capabilitiesFor(agent(role))).toBeTypeOf('object');
    expect(capabilitiesFor(RUNTIME)).toBeTypeOf('object');
  });
});
