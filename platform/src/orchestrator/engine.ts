/**
 * The orchestration engine.
 *
 * One `tick()` advances exactly one phase of one task. That granularity is deliberate: a crash
 * between any two phases leaves a state the log already describes, so recovery is "load and
 * continue" rather than "reconstruct what it was doing". A single long tick that implemented,
 * tested, reviewed and gated in one call would be simpler to write and impossible to resume.
 *
 * The engine depends only on the domain and on ports. It has no filesystem, no network and no
 * model client, which is why the whole development cycle is testable without any of them.
 */

import {
  branchForTask,
  taskId as asTaskId,
  type ActorId,
  type ProjectId,
  type TaskId,
  type WorkerId,
} from '../ids.ts';
import {
  evaluateGates,
  isApprovalGate,
  isExecutionGate,
  type GateKind,
  type GateResult,
} from '../domain/gates.ts';
import { assertIndependentReview, route } from '../domain/router.ts';
import {
  DomainError,
  SuspendingError,
  canAttempt,
  defaultRequiredGates,
  hasBudget,
  renewLease,
  selectNextTask,
  type AgentRole,
  type Task,
  type TaskState,
} from '../domain/task.ts';
import type { StackProfile } from '../domain/stack.ts';
import type {
  AgentRequest,
  AgentResponse,
  AgentRunner,
  Clock,
  EventLog,
  GateExecution,
  IdGenerator,
  RuntimeProvider,
  WorkspaceRef,
} from '../ports.ts';
import type { AdvanceableState, NewEvent } from './events.ts';
import { projectEventInto, replayTasks } from './replay.ts';
import { withRetry } from './retry.ts';
import { checkSandbox, type SandboxViolation } from './workspace-guard.ts';

export interface Identities {
  readonly architect: ActorId;
  readonly developer: ActorId;
  readonly reviewer: ActorId;
  readonly verifier: ActorId;
  readonly qa: ActorId;
  readonly security: ActorId;
}

export interface EngineOptions {
  readonly log: EventLog;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly runtime: RuntimeProvider;
  readonly agents: AgentRunner;
  readonly identities: Identities;
  readonly workerId: WorkerId;
  /** How long a worker may hold a task before another worker may reclaim it. */
  readonly leaseTtlMs?: number;
  /** Resolved by the caller from the project's recorded `StackProfile`. */
  readonly stackFor: (projectId: ProjectId) => StackProfile;
  /**
   * The operator's absolute root for a project's workspaces. Deliberately not supplied by the
   * runtime: this is the value the runtime's self-report is checked against.
   */
  readonly workspaceRootFor: (projectId: ProjectId) => string;
  /** Hosts no sandbox may exceed. Empty by default, which denies all declared egress. */
  readonly egressAllowlist?: readonly string[];
  /** Attempts per event append, including the first. Appends are idempotent, so retrying is safe. */
  readonly appendAttempts?: number;
  /** Injected so tests do not sleep between append retries. */
  readonly retryDelay?: (ms: number) => Promise<void>;
}

export interface CreateTaskInput {
  readonly projectId: ProjectId;
  readonly milestone: string;
  readonly title: string;
  readonly acceptanceCriteria: readonly string[];
  readonly dependsOn?: readonly TaskId[];
  readonly requiredGates?: readonly GateKind[];
  readonly maxAttempts?: number;
}

export type TickOutcome =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'advanced';
      readonly taskId: TaskId;
      readonly from: TaskState;
      readonly to: TaskState;
      readonly detail: string;
    };

type AgentInvocationResult =
  | { readonly kind: 'ok'; readonly response: AgentResponse }
  | { readonly kind: 'violation'; readonly error: SandboxViolationError }
  | { readonly kind: 'suspend'; readonly reason: string; readonly detail: string }
  | { readonly kind: 'error'; readonly detail: string };

export interface RecoveryReport {
  readonly expiredLeases: readonly TaskId[];
  readonly recoveredStates: readonly { readonly taskId: TaskId; readonly state: TaskState }[];
}

/**
 * Raised when a runtime's workspace claim fails one of the boundary checks.
 *
 * This replaced a check that could never fire. The previous guard asked the policy matrix whether
 * the developer role may write a workspace, which is always true and therefore never denied
 * anything — a control in name only. The checks behind this error compare the runtime's claim
 * against values the runtime does not control: the project's configured root, whether the workspace
 * is writable, and the platform's egress allowlist.
 */
export class SandboxViolationError extends DomainError {
  constructor(readonly violation: SandboxViolation) {
    super('SANDBOX_VIOLATION', violation.detail);
    this.name = 'SandboxViolationError';
  }

  get reason(): SandboxViolation['reason'] {
    return this.violation.reason;
  }
}

const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;

export class Orchestrator {
  private readonly deps: EngineOptions;
  private readonly leaseTtlMs: number;
  private tasks = new Map<string, Task>();

  constructor(options: EngineOptions) {
    const { developer, reviewer, verifier } = options.identities;
    if (developer === reviewer || developer === verifier || reviewer === verifier) {
      throw new DomainError(
        'IDENTITY_COLLISION',
        'Developer, reviewer and verifier must be distinct identities. Separation of duties is a ' +
          'precondition of the engine, not a runtime check.',
      );
    }
    this.deps = options;
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  }

  /**
   * Rebuilds the projection from the durable log. The projection is a cache: this instance only
   * sees events it appended itself until `load()` is called, which is correct for a single
   * scheduler and is the assumption to revisit when more than one runs at once.
   */
  async load(): Promise<void> {
    this.tasks = replayTasks(await this.deps.log.read());
  }

  list(): readonly Task[] {
    return [...this.tasks.values()];
  }

  get(id: TaskId): Task {
    return this.require(id);
  }

  async createTask(input: CreateTaskInput): Promise<Task> {
    const now = this.deps.clock.now();
    const id = asTaskId(this.deps.ids.next('task'));
    await this.append({
      type: 'task.created',
      at: now,
      projectId: input.projectId,
      taskId: id,
      init: {
        id,
        projectId: input.projectId,
        milestone: input.milestone,
        title: input.title,
        acceptanceCriteria: input.acceptanceCriteria,
        dependsOn: input.dependsOn ?? [],
        requiredGates: input.requiredGates ?? defaultRequiredGates(),
        maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        createdAt: now,
      },
    });
    return this.require(id);
  }

  /**
   * Advances one phase of one task.
   *
   * Order: reclaim dead leases, then pick the next eligible task, then act on the phase it is in.
   * A task already in flight is always preferred over starting a new one.
   */
  async tick(): Promise<TickOutcome> {
    return this.advanceOnce([...this.tasks.values()], this.deps.workerId);
  }

  /**
   * Advances one phase of one task **belonging to this application**.
   *
   * The scoped variant is what a worker calls. Selection is filtered by project before the engine
   * sees anything, so a worker's dispatch cannot reach another application's task even if the
   * caller asks for it with a different id — the filter is applied to the projection, not to the
   * request.
   */
  async tickScoped(
    applicationId: ProjectId,
    actingWorker: WorkerId = this.deps.workerId,
  ): Promise<TickOutcome> {
    const scoped = [...this.tasks.values()].filter(
      (task) => String(task.projectId) === String(applicationId),
    );
    return this.advanceOnce(scoped, actingWorker);
  }

  private async advanceOnce(
    candidates: readonly Task[],
    actingWorker: WorkerId,
  ): Promise<TickOutcome> {
    const now = this.deps.clock.now();
    await this.reclaimExpiredLeases(now);

    // Re-read after reclaiming: a released lease changes eligibility.
    const fresh = candidates
      .map((task) => this.tasks.get(String(task.id)))
      .filter((task): task is Task => task !== undefined);

    const task = selectNextTask(fresh);
    if (!task) return { kind: 'idle' };

    // `from` is the state at the start of the tick, not the last intermediate state: a tick that
    // starts ready and ends testing performed the whole implementation, and reporting it as
    // "implementing → testing" would hide the entry into implementing from the caller.
    const from = task.state;
    const outcome = await this.dispatch(task, now, actingWorker);
    if (outcome.kind === 'idle') return outcome;
    return { ...outcome, from };
  }

  /** Tasks belonging to one application. The dispatcher's view, and nobody else's. */
  tasksFor(applicationId: ProjectId): readonly Task[] {
    return [...this.tasks.values()].filter(
      (task) => String(task.projectId) === String(applicationId),
    );
  }

  /**
   * Extends the lease a worker holds. Refused unless this worker is the holder.
   *
   * A heartbeat is not a progress report — it only keeps a slow phase from being reclaimed. Losing
   * a lease is not a failure of the work; it means another worker may now take the task, and the
   * attempt counter is deliberately unaffected.
   */
  async heartbeat(id: TaskId, workerId: WorkerId, ttlMs: number): Promise<Task> {
    const task = this.require(id);
    const now = this.deps.clock.now();
    // `renewLease` throws when this worker does not hold the lease, so `lease` is never null here.
    const renewed = renewLease(task, { workerId, at: now, ttlMs });
    if (renewed.lease === null) {
      throw new DomainError('LEASE_NOT_HELD', `Task ${String(id)} lost its lease during renewal.`);
    }
    await this.append({
      type: 'lease.renewed',
      at: now,
      projectId: task.projectId,
      taskId: task.id,
      workerId,
      lease: renewed.lease,
    });
    return this.require(id);
  }

  private async dispatch(
    task: Task,
    now: string,
    actingWorker: WorkerId,
  ): Promise<TickOutcome> {
    switch (task.state) {
      case 'pending':
        return this.promote(task, now);
      case 'ready':
      case 'implementing':
        return this.implement(task, now, actingWorker);
      case 'testing':
        return this.test(task, now, actingWorker);
      case 'reviewing':
        return this.review(task, now, actingWorker);
      case 'verifying':
        return this.verify(task, now, actingWorker);
      case 'gating':
        return this.gate(task, now, actingWorker);
      default:
        return { kind: 'idle' };
    }
  }

  /** Runs ticks until nothing is eligible. The bound is a guard, not a queue depth. */
  async runUntilIdle(maxTicks = 64): Promise<readonly TickOutcome[]> {
    const outcomes: TickOutcome[] = [];
    for (let index = 0; index < maxTicks; index += 1) {
      const outcome = await this.tick();
      outcomes.push(outcome);
      if (outcome.kind === 'idle') break;
    }
    return outcomes;
  }

  /**
   * Records an externally produced gate result — a security scan, or a review run by a human.
   *
   * A self-issued approval is refused here rather than merely ignored at evaluation time, because
   * the earlier it is refused the smaller the chance something downstream reads it as real.
   */
  async recordGateResult(id: TaskId, result: GateResult): Promise<void> {
    const task = this.require(id);
    if (
      isApprovalGate(result.kind) &&
      task.implementer !== null &&
      result.actorId === task.implementer
    ) {
      throw new DomainError(
        'SELF_APPROVAL_REJECTED',
        `${String(result.actorId)} implemented task ${String(id)} and may not record its ` +
          `${result.kind} gate.`,
      );
    }
    await this.append({
      type: 'gate.recorded',
      at: result.at,
      projectId: task.projectId,
      taskId: task.id,
      result,
    });
  }

  /**
   * Recovery after an interruption.
   *
   * Expired leases are released so the task can be picked up again; tasks that were mid-phase are
   * reported so an operator — or the dashboard — can see that work resumed rather than silently
   * restarted. Attempt budget is *not* refunded: an interrupted attempt consumed compute and may
   * have left the workspace modified, so counting it is the honest accounting.
   */
  async recover(): Promise<RecoveryReport> {
    await this.load();
    const now = this.deps.clock.now();
    const expiredLeases = await this.reclaimExpiredLeases(now);
    const recoveredStates = this.list()
      .filter((task) => task.state !== 'pending' && task.state !== 'succeeded')
      .map((task) => ({ taskId: task.id, state: task.state }));
    return { expiredLeases, recoveredStates };
  }

  // ---------------------------------------------------------------------------------------------
  // Phases
  // ---------------------------------------------------------------------------------------------

  private async promote(task: Task, now: string): Promise<TickOutcome> {
    await this.advance(task, 'ready', 'dependencies satisfied', now);
    return this.outcome(task, 'ready', 'dependencies satisfied');
  }

  private async implement(task: Task, now: string, actingWorker: WorkerId): Promise<TickOutcome> {
    if (task.state === 'ready' && !canAttempt(task)) {
      const detail =
        `Task used ${task.attempt} of ${task.maxAttempts} attempts without satisfying its gates.`;
      await this.suspendTask(task, 'attempt-budget-exhausted', detail, now);
      return this.outcome(task, 'suspended', detail);
    }

    const branch = branchForTask(task.id);

    if (task.state === 'ready') {
      const lease = {
        workerId: actingWorker,
        acquiredAt: now,
        expiresAt: new Date(Date.parse(now) + this.leaseTtlMs).toISOString(),
      };
      await this.append({
        type: 'task.implement.started',
        at: now,
        projectId: task.projectId,
        taskId: task.id,
        attempt: task.attempt + 1,
        implementer: this.deps.identities.developer,
        lease,
        branch,
      });
    }

    const current = this.require(task.id);
    try {
      // The boundary is checked before the agent is invoked, not after it has run.
      const workspace = await this.openSandbox(current, 'developer', true, actingWorker);
      await this.deps.agents.invoke({
        role: 'developer',
        projectId: current.projectId,
        taskId: current.id,
        workerId: actingWorker,
        attempt: current.attempt,
        workspace,
        prompt: this.promptFor(current),
      });
    } catch (error) {
      if (error instanceof SandboxViolationError) {
        await this.recordSandboxDenial(current, 'developer', error, now);
        await this.suspendTask(current, 'isolation-violation', error.message, now);
        return this.outcome(current, 'suspended', error.message);
      }
      if (error instanceof SuspendingError) {
        await this.suspendTask(current, error.reason, error.detail, now);
        return this.outcome(current, 'suspended', error.detail);
      }
      return this.failCycle(
        current,
        [],
        `implementation-error: ${error instanceof Error ? error.message : String(error)}`,
        now,
      );
    }

    const detail = `attempt ${current.attempt} implemented`;
    await this.advance(current, 'testing', detail, now);
    return this.outcome(current, 'testing', detail);
  }

  private async test(task: Task, now: string, actingWorker: WorkerId): Promise<TickOutcome> {
    const stack = this.deps.stackFor(task.projectId);
    const required = task.requiredGates.filter(isExecutionGate);

    // Every execution gate is re-run after a correction. A gate that passed two attempts ago is
    // not evidence about the code that exists now.
    for (const gate of required) {
      const execution = await this.runGate(task, gate, stack, actingWorker);
      const result = this.executionGateResult(gate, execution, now);
      await this.append({
        type: 'gate.recorded',
        at: result.at,
        projectId: task.projectId,
        taskId: task.id,
        result,
      });
    }

    const current = this.require(task.id);
    const evaluation = evaluateGates({
      required,
      results: current.gates,
      implementer: current.implementer,
    });

    if (evaluation.complete) {
      const next: AdvanceableState = task.requiredGates.includes('review')
        ? 'reviewing'
        : task.requiredGates.includes('verification')
          ? 'verifying'
          : 'gating';
      const detail = 'all execution gates satisfied';
      await this.advance(current, next, detail, now);
      return this.outcome(current, next, detail);
    }

    return this.failCycle(
      current,
      evaluation.failures.map((failure) => failure.kind),
      evaluation.failures
        .map((failure) => `${failure.kind}: ${failure.reason} — ${failure.detail}`)
        .join('; '),
      now,
    );
  }

  private async review(task: Task, now: string, actingWorker: WorkerId): Promise<TickOutcome> {
    if (!task.requiredGates.includes('review')) {
      const next: AdvanceableState = task.requiredGates.includes('verification')
        ? 'verifying'
        : 'gating';
      const detail = 'review not required for this task';
      await this.advance(task, next, detail, now);
      return this.outcome(task, next, detail);
    }

    // Independence is asserted before the call, so an unresolvable configuration fails loudly
    // instead of producing a review that looks real.
    assertIndependentReview(route('developer'), route('reviewer'));

    const invocation = await this.invokeAgent(task, 'reviewer', actingWorker);
    if (invocation.kind === 'violation') {
      await this.recordSandboxDenial(task, 'reviewer', invocation.error, now);
      await this.suspendTask(task, 'isolation-violation', invocation.error.message, now);
      return this.outcome(task, 'suspended', invocation.error.message);
    }
    if (invocation.kind === 'suspend') {
      await this.suspendTask(task, invocation.reason, invocation.detail, now);
      return this.outcome(task, 'suspended', invocation.detail);
    }
    if (invocation.kind === 'error') return this.failCycle(task, [], invocation.detail, now);
    const response = invocation.response;

    // An approval with no artifact is a claim. It is recorded, and it is not an approval.
    const approved = response.verdict === 'approved' && response.artifactRef !== null;
    const findings = response.findings.join('; ');
    const at = this.deps.clock.now();
    await this.append({
      type: 'gate.recorded',
      at,
      projectId: task.projectId,
      taskId: task.id,
      result: {
        kind: 'review',
        status: approved ? 'pass' : 'fail',
        source: 'review',
        actorId: this.deps.identities.reviewer,
        at,
        evidence: {
          executed: response.artifactRef !== null,
          command: null,
          exitCode: null,
          summary: approved
            ? `approved: ${findings}`
            : response.artifactRef === null
              ? 'review produced no artifact; a verdict without a record is not evidence'
              : `rejected: ${findings}`,
          artifactRef: response.artifactRef,
        },
      },
    });

    const current = this.require(task.id);
    if (!approved) {
      const detail =
        response.artifactRef === null
          ? 'review produced no artifact'
          : findings || 'review rejected';
      return this.failCycle(current, ['review'], detail, now);
    }

    const next: AdvanceableState = task.requiredGates.includes('verification')
      ? 'verifying'
      : 'gating';
    await this.advance(current, next, 'review approved', now);
    return this.outcome(current, next, 'review approved');
  }

  private async verify(task: Task, now: string, actingWorker: WorkerId): Promise<TickOutcome> {
    if (!task.requiredGates.includes('verification')) {
      const detail = 'verification not required for this task';
      await this.advance(task, 'gating', detail, now);
      return this.outcome(task, 'gating', detail);
    }

    assertIndependentReview(route('developer'), route('verifier'));

    const invocation = await this.invokeAgent(task, 'verifier', actingWorker);
    if (invocation.kind === 'violation') {
      await this.recordSandboxDenial(task, 'verifier', invocation.error, now);
      await this.suspendTask(task, 'isolation-violation', invocation.error.message, now);
      return this.outcome(task, 'suspended', invocation.error.message);
    }
    if (invocation.kind === 'suspend') {
      await this.suspendTask(task, invocation.reason, invocation.detail, now);
      return this.outcome(task, 'suspended', invocation.detail);
    }
    if (invocation.kind === 'error') return this.failCycle(task, [], invocation.detail, now);
    const response = invocation.response;

    const approved = response.verdict === 'approved' && response.artifactRef !== null;
    const findings = response.findings.join('; ');
    const at = this.deps.clock.now();
    await this.append({
      type: 'gate.recorded',
      at,
      projectId: task.projectId,
      taskId: task.id,
      result: {
        kind: 'verification',
        status: approved ? 'pass' : 'fail',
        source: 'verification',
        actorId: this.deps.identities.verifier,
        at,
        evidence: {
          executed: response.artifactRef !== null,
          command: null,
          exitCode: null,
          summary: approved
            ? 'independently verified'
            : response.artifactRef === null
              ? 'verification produced no artifact; a verdict without a record is not evidence'
              : `verification failed: ${findings}`,
          artifactRef: response.artifactRef,
        },
      },
    });

    const current = this.require(task.id);
    if (!approved) {
      const detail =
        response.artifactRef === null
          ? 'verification produced no artifact'
          : findings || 'verification failed';
      return this.failCycle(current, ['verification'], detail, now);
    }

    await this.advance(current, 'gating', 'verification passed', now);
    return this.outcome(current, 'gating', 'verification passed');
  }

  private async gate(task: Task, now: string, _actingWorker: WorkerId): Promise<TickOutcome> {
    const evaluation = evaluateGates({
      required: task.requiredGates,
      results: task.gates,
      implementer: task.implementer,
    });

    if (evaluation.complete) {
      await this.append({
        type: 'task.succeeded',
        at: now,
        projectId: task.projectId,
        taskId: task.id,
      });
      return this.outcome(
        task,
        'succeeded',
        `all ${task.requiredGates.length} gates satisfied`,
      );
    }

    return this.failCycle(
      task,
      evaluation.failures.map((failure) => failure.kind),
      evaluation.failures
        .map((failure) => `${failure.kind}: ${failure.reason} — ${failure.detail}`)
        .join('; '),
      now,
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------------------------

  /** A failed cycle either earns another attempt or stops, with the blocker recorded. */
  private async failCycle(
    task: Task,
    gates: readonly GateKind[],
    detail: string,
    now: string,
  ): Promise<TickOutcome> {
    if (hasBudget(task)) {
      await this.append({
        type: 'task.correction.requested',
        at: now,
        projectId: task.projectId,
        taskId: task.id,
        gates,
        detail,
      });
      return this.outcome(task, 'ready', detail);
    }
    await this.suspendTask(task, 'gates-not-satisfied', detail, now);
    return this.outcome(task, 'suspended', detail);
  }

  private async suspendTask(
    task: Task,
    reason: string,
    detail: string,
    now: string,
  ): Promise<void> {
    await this.append({
      type: 'task.suspended',
      at: now,
      projectId: task.projectId,
      taskId: task.id,
      reason,
      detail,
    });
  }

  private async advance(
    task: Task,
    to: AdvanceableState,
    detail: string,
    at: string,
  ): Promise<void> {
    await this.append({
      type: 'task.advanced',
      at,
      projectId: task.projectId,
      taskId: task.id,
      to,
      detail,
    });
  }

  /**
   * Opens a workspace and checks the runtime's claim against the operator's configuration.
   *
   * `requiresWrite` is what makes "a reviewer must not modify the change under review" a boundary:
   * the read-only roles are handed a workspace the runtime reports as read-only, and if it reports
   * otherwise the check still holds because the role's requirement is what is being asserted.
   */
  private async openSandbox(
    task: Task,
    role: AgentRole,
    requiresWrite: boolean,
    actingWorker: WorkerId,
  ): Promise<WorkspaceRef> {
    const workspace = await this.deps.runtime.prepareWorkspace({
      projectId: task.projectId,
      workerId: actingWorker,
      taskId: task.id,
      branch: branchForTask(task.id),
    });

    const violation = checkSandbox({
      projectId: task.projectId,
      principal: {
        kind: 'agent',
        role,
        actorId: this.deps.identities[role],
        projectId: task.projectId,
      },
      workspace,
      expectedRoot: this.deps.workspaceRootFor(task.projectId),
      requiresWrite,
      egressAllowlist: this.deps.egressAllowlist ?? [],
    });

    if (violation) throw new SandboxViolationError(violation);
    return workspace;
  }

  private async runGate(
    task: Task,
    gate: GateKind,
    stack: StackProfile,
    actingWorker: WorkerId,
  ): Promise<GateExecution> {
    try {
      return await this.deps.runtime.runGate({
        projectId: task.projectId,
        workerId: actingWorker,
        taskId: task.id,
        gate,
        stack,
      });
    } catch (error) {
      return {
        gate,
        command: null,
        exitCode: -1,
        output: `gate-error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private executionGateResult(
    gate: GateKind,
    execution: GateExecution,
    at: string,
  ): GateResult {
    const ran = execution.command !== null;
    return {
      kind: gate,
      status: ran ? (execution.exitCode === 0 ? 'pass' : 'fail') : 'skipped',
      source: 'execution',
      actorId: this.deps.identities.qa,
      at,
      evidence: {
        executed: ran,
        command: execution.command,
        exitCode: ran ? execution.exitCode : null,
        summary: ran ? `\`${execution.command}\` exited ${execution.exitCode}` : execution.output,
        artifactRef: null,
      },
    };
  }

  private async recordSandboxDenial(
    task: Task,
    role: AgentRole,
    error: SandboxViolationError,
    now: string,
  ): Promise<void> {
    await this.append({
      type: 'security.denied',
      at: now,
      projectId: task.projectId,
      taskId: task.id,
      principal: `agent:${role}:${String(this.deps.identities[role])}`,
      resource: `${error.reason === 'cross-project' ? 'workspace' : 'sandbox'}:${String(task.id)}`,
      reason: error.reason,
    });
  }

  private async invokeAgent(
    task: Task,
    role: 'reviewer' | 'verifier',
    actingWorker: WorkerId,
  ): Promise<AgentInvocationResult> {
    try {
      const workspace = await this.openSandbox(task, role, false, actingWorker);
      const request: AgentRequest = {
        role,
        projectId: task.projectId,
        taskId: task.id,
        workerId: actingWorker,
        attempt: task.attempt,
        workspace,
        prompt: this.promptFor(task),
      };
      return { kind: 'ok', response: await this.deps.agents.invoke(request) };
    } catch (error) {
      // A boundary violation while opening a read-only sandbox is a security event, not a task
      // failure. The caller suspends and records it rather than retrying the same broken claim.
      if (error instanceof SandboxViolationError) return { kind: 'violation', error };
      if (error instanceof SuspendingError) {
        return { kind: 'suspend', reason: error.reason, detail: error.detail };
      }
      const detail = `${role}-error: ${error instanceof Error ? error.message : String(error)}`;
      return { kind: 'error', detail };
    }
  }

  private promptFor(task: Task): AgentRequest['prompt'] {
    const base = {
      objective: task.title,
      acceptanceCriteria: task.acceptanceCriteria,
      requiredGates: task.requiredGates,
    };
    if (task.lastFailure === null) return base;
    return {
      ...base,
      correction: { gates: task.lastFailure.gates, detail: task.lastFailure.detail },
    };
  }

  private async reclaimExpiredLeases(now: string): Promise<readonly TaskId[]> {
    const expired: TaskId[] = [];
    for (const task of this.list()) {
      if (task.lease === null) continue;
      if (Date.parse(task.lease.expiresAt) > Date.parse(now)) continue;
      await this.append({
        type: 'lease.expired',
        at: now,
        projectId: task.projectId,
        taskId: task.id,
        workerId: task.lease.workerId,
      });
      expired.push(task.id);
    }
    return expired;
  }

  private outcome(task: Task, to: TaskState, detail: string): TickOutcome {
    return { kind: 'advanced', taskId: task.id, from: task.state, to, detail };
  }

  /**
   * Gives a lease back without touching the attempt counter.
   *
   * A worker that is being drained, or that hit a condition it cannot fix, releases rather than
   * waiting for expiry — expiry is the fallback for a worker that died, not the normal path.
   */
  async release(id: TaskId, workerId: WorkerId): Promise<Task> {
    const task = this.require(id);
    if (task.lease === null || task.lease.workerId !== workerId) {
      throw new DomainError(
        'LEASE_NOT_HELD',
        `Task ${String(id)} is not leased to worker ${String(workerId)}.`,
      );
    }
    await this.append({
      type: 'lease.released',
      at: this.deps.clock.now(),
      projectId: task.projectId,
      taskId: task.id,
      workerId,
    });
    return this.require(id);
  }

  private async append(event: NewEvent): Promise<void> {
    // One idempotency key for every attempt at this append: the retry either creates the event or
    // discovers the one a previous attempt already stored.
    const idempotencyKey = this.deps.ids.next('evt');
    const stored = await withRetry(() => this.deps.log.append(event, idempotencyKey), {
      attempts: this.deps.appendAttempts ?? 3,
      delay: this.deps.retryDelay,
    });
    projectEventInto(this.tasks, stored);
  }

  private require(id: TaskId): Task {
    const task = this.tasks.get(String(id));
    if (!task) {
      throw new DomainError('UNKNOWN_TASK', `Task ${String(id)} is not in the projection.`);
    }
    return task;
  }
}

