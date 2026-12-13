/**
 * Test doubles for the ports.
 *
 * Each implements exactly one port from `src/ports.ts`, so the engine can be exercised without a
 * VM, a model or a network. These are test-only: the production adapters (Firestore event log, GCE
 * runtime, CLI agent runners) are milestones 2–4 in ROADMAP.md and none of them exists yet, which
 * is precisely why the engine is tested against substitutions.
 */

import {
  actorId,
  workerId,
  type AgentPrompt,
  type AgentRequest,
  type AgentResponse,
  type AgentRole,
  type AgentRunner,
  type Clock,
  type DomainEvent,
  type EventLog,
  type GateExecution,
  type GateKind,
  type IdGenerator,
  type NewEvent,
  type ProjectId,
  type RuntimeProvider,
  type StackProfile,
  type TaskId,
  type WorkerId,
  type WorkspaceRef,
  type BranchName,
} from '../../src/index.ts';

export class ManualClock implements Clock {
  private current: number;

  constructor(startIso = '2026-01-01T09:00:00.000Z') {
    this.current = Date.parse(startIso);
  }

  now(): string {
    return new Date(this.current).toISOString();
  }

  advance(ms: number): void {
    this.current += ms;
  }

  set(iso: string): void {
    this.current = Date.parse(iso);
  }
}

/**
 * Ids are unique per *instance as well as per call*.
 *
 * A per-instance counter restarting at 1 is how two engines in one test both produce `evt_0001`,
 * which made an idempotent store hand back the wrong event and corrupted a projection. Uniqueness
 * is the property the store relies on, so the double provides it the way production does.
 */
export class SequentialIds implements IdGenerator {
  private static instances = 0;
  private counter = 0;
  private readonly instance = SequentialIds.instances++;

  next(prefix: string): string {
    this.counter += 1;
    const instance = this.instance.toString(36);
    return `${prefix}_${instance}${String(this.counter).padStart(4, '0')}`;
  }
}

export class MemoryEventLog implements EventLog {
  private readonly events: DomainEvent[] = [];
  private readonly byKey = new Map<string, DomainEvent>();
  private seq = 0;

  async append(event: NewEvent, idempotencyKey: string): Promise<DomainEvent> {
    const existing = this.byKey.get(idempotencyKey);
    if (existing) return existing;
    this.seq += 1;
    const stored = { ...event, id: idempotencyKey, seq: this.seq } as DomainEvent;
    this.events.push(stored);
    this.byKey.set(idempotencyKey, stored);
    return stored;
  }

  async read(): Promise<readonly DomainEvent[]> {
    return [...this.events];
  }
}

export class FakeRuntime implements RuntimeProvider {
  private readonly gates = new Map<GateKind, GateExecution>();
  readonly prepared: { taskId: TaskId; branch: BranchName }[] = [];
  readonly released: ProjectId[] = [];
  prepareError: Error | null = null;

  /** Sabotage switches. Each simulates one way a runtime adapter can misreport its workspace. */
  workspaceProject: ProjectId | null = null;
  workspacePath: string | null = null;
  workspaceWritable: boolean | null = null;
  workspaceHosts: readonly string[] | null = null;

  setGate(gate: GateKind, execution: Partial<GateExecution> & { exitCode: number }): void {
    this.gates.set(gate, {
      gate,
      command: execution.command === undefined ? `npm run ${gate}` : execution.command,
      exitCode: execution.exitCode,
      output: execution.output ?? '',
    });
  }

  /** A stack with no way to run a gate: the command is absent, which is not the same as passing. */
  removeGate(gate: GateKind): void {
    this.gates.set(gate, { gate, command: null, exitCode: -1, output: 'no command for this gate' });
  }

  reset(): void {
    this.gates.clear();
  }

  async prepareWorkspace(request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
    readonly taskId: TaskId;
    readonly branch: BranchName;
  }): Promise<WorkspaceRef> {
    if (this.prepareError) throw this.prepareError;
    this.prepared.push({ taskId: request.taskId, branch: request.branch });
    return {
      projectId: this.workspaceProject ?? request.projectId,
      workerId: request.workerId,
      path:
        this.workspacePath ??
        `/srv/dam/${String(request.projectId)}/workspaces/${String(request.taskId)}`,
      branch: request.branch,
      writable: this.workspaceWritable ?? true,
      allowedHosts: this.workspaceHosts ?? DEFAULT_WORKSPACE_HOSTS,
    };
  }

  async runGate(request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
    readonly taskId: TaskId;
    readonly gate: GateKind;
    readonly stack: StackProfile;
  }): Promise<GateExecution> {
    const configured = this.gates.get(request.gate);
    if (configured) return configured;
    return { gate: request.gate, command: `npm run ${request.gate}`, exitCode: 0, output: 'ok' };
  }

  async releaseWorkspace(_request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
  }): Promise<void> {
    // Nothing to release in memory.
  }
}

export function approvedResponse(artifactRef: string | null = 'artifact://review/1'): AgentResponse {
  return { output: 'looks correct', verdict: 'approved', findings: [], changedFiles: [], artifactRef };
}

export function rejectedResponse(...findings: string[]): AgentResponse {
  return {
    output: 'changes required',
    verdict: 'rejected',
    findings,
    changedFiles: [],
    artifactRef: 'artifact://review/1',
  };
}

export function implementedResponse(): AgentResponse {
  return {
    output: 'implemented',
    verdict: 'n/a',
    findings: [],
    changedFiles: ['src/thing.ts'],
    artifactRef: null,
  };
}

/** Queues responses per role; falls back to a default so tests state only what matters. */
export class ScriptedAgents implements AgentRunner {
  readonly requests: AgentRequest[] = [];
  readonly prompts: AgentPrompt[] = [];
  private readonly queues = new Map<AgentRole, AgentResponse[]>();

  script(role: AgentRole, ...responses: AgentResponse[]): this {
    const queue = this.queues.get(role) ?? [];
    queue.push(...responses);
    this.queues.set(role, queue);
    return this;
  }

  async invoke(request: AgentRequest): Promise<AgentResponse> {
    this.requests.push(request);
    this.prompts.push(request.prompt);
    const queue = this.queues.get(request.role);
    const next = queue?.shift();
    if (next) return next;
    if (request.role === 'developer') return implementedResponse();
    return approvedResponse();
  }

  count(role: AgentRole): number {
    return this.requests.filter((request) => request.role === role).length;
  }
}

export const IDS = {
  developer: actorId('actor-developer'),
  reviewer: actorId('actor-reviewer'),
  verifier: actorId('actor-verifier'),
  qa: actorId('actor-qa'),
  architect: actorId('actor-architect'),
  security: actorId('actor-security'),
} as const;

export const WORKER: WorkerId = workerId('worker-1');

/** The default egress a test sandbox declares. Matches the platform allowlist in `build()`. */
export const DEFAULT_WORKSPACE_HOSTS: readonly string[] = ['registry.npmjs.org', 'api.github.com'];

/** Where the fake runtime claims workspaces live. The engine checks paths against this root. */
export const WORKSPACE_ROOT = '/srv/dam';

export function workspaceRootFor(project: ProjectId): string {
  return `${WORKSPACE_ROOT}/${String(project)}`;
}

export const STACK: StackProfile = {
  frontend: 'react',
  language: 'typescript',
  packageManager: 'npm',
  hosting: 'firebase',
  database: 'firestore',
  testRunners: ['vitest', 'playwright'],
  signals: [],
  confidence: 'high',
};
