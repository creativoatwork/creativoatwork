/**
 * Ports — the boundaries between the orchestration engine and everything that touches the world.
 *
 * The engine in `orchestrator/engine.ts` imports only this file and the domain. That is what lets
 * the whole development cycle be exercised in tests without a VM, a GitHub token, or a model, and
 * it is what keeps adapters swappable: a new project stack means a new `RuntimeProvider`, not a
 * change to the state machine.
 *
 * Every port is project-scoped. There is no method that takes no project, which means a caller
 * cannot forget to scope a call — there is nothing else to pass.
 */

import type { ProjectId, TaskId, WorkerId, BranchName } from './ids.ts';
import type { AgentRole } from './domain/task.ts';
import type { GateKind } from './domain/gates.ts';
import type { StackProfile } from './domain/stack.ts';
import type { DomainEvent, NewEvent } from './orchestrator/events.ts';

export interface Clock {
  /** ISO 8601 UTC. Injected so that lease expiry and retry windows are testable. */
  now(): string;
}

export interface IdGenerator {
  next(prefix: string): string;
}

export interface EventLog {
  append(event: NewEvent): Promise<DomainEvent>;
  read(): Promise<readonly DomainEvent[]>;
}

export interface WorkspaceRef {
  readonly projectId: ProjectId;
  readonly workerId: WorkerId;
  readonly path: string;
  readonly branch: BranchName;
}

export interface GateExecution {
  readonly gate: GateKind;
  /** Null when the stack has no way to run this gate. Recorded as such, never treated as a pass. */
  readonly command: string | null;
  readonly exitCode: number;
  readonly output: string;
}

/**
 * The isolated execution environment for one project.
 *
 * Implementations must be per-project: `prepareWorkspace` may only ever return a path inside the
 * project's own VM and filesystem, and a runtime asked about a project it does not own must fail
 * rather than improvise. The engine never passes a filesystem path in, so it cannot address one
 * project's directory while acting on another's behalf.
 */
export interface RuntimeProvider {
  prepareWorkspace(request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
    readonly taskId: TaskId;
    readonly branch: BranchName;
  }): Promise<WorkspaceRef>;

  runGate(request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
    readonly gate: GateKind;
    readonly stack: StackProfile;
  }): Promise<GateExecution>;

  releaseWorkspace(request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
  }): Promise<void>;
}

export interface AgentPrompt {
  readonly objective: string;
  readonly acceptanceCriteria: readonly string[];
  readonly requiredGates: readonly GateKind[];
  /** Prior failure, when this invocation is a correction. Absent on a first attempt. */
  readonly correction?: {
    readonly gates: readonly GateKind[];
    readonly detail: string;
  };
}

export type AgentVerdict = 'approved' | 'rejected' | 'n/a';

export interface AgentRequest {
  readonly role: AgentRole;
  readonly projectId: ProjectId;
  readonly taskId: TaskId;
  readonly attempt: number;
  readonly workspace: WorkspaceRef;
  readonly prompt: AgentPrompt;
}

export interface AgentResponse {
  readonly output: string;
  readonly verdict: AgentVerdict;
  readonly findings: readonly string[];
  readonly changedFiles: readonly string[];
  /** Where the reviewer's or verifier's reasoning was recorded, for the gate evidence. */
  readonly artifactRef: string | null;
}

export interface AgentRunner {
  invoke(request: AgentRequest): Promise<AgentResponse>;
}

export interface RepositoryHandle {
  readonly projectId: ProjectId;
  readonly owner: string;
  readonly name: string;
}

export interface GitHubClient {
  /** Installation tokens are minted per call and never retained by the caller. */
  listRepositories(): Promise<readonly RepositoryHandle[]>;
  readStackEvidence(request: {
    readonly projectId: ProjectId;
  }): Promise<{ readonly files: readonly string[]; readonly dependencies: readonly string[] }>;
  openPullRequest(request: {
    readonly projectId: ProjectId;
    readonly branch: BranchName;
    readonly title: string;
    readonly body: string;
  }): Promise<{ readonly url: string; readonly number: number }>;
}

export interface SecretBroker {
  /**
   * Materialises a secret into a runtime environment. Deliberately not `getSecret()`: there is no
   * API that returns a value to a caller, so no value can end up in a log, a prompt or an error.
   */
  inject(request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
    readonly names: readonly string[];
  }): Promise<{ readonly injected: readonly string[] }>;
  listNames(request: { readonly projectId: ProjectId }): Promise<readonly string[]>;
}
