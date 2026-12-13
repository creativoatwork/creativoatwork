/**
 * The platform's public surface.
 *
 * Anything not exported here is internal. The dashboard and the API/control plane are meant to
 * depend on this, and on the ports, rather than reaching into the domain directly — which is what
 * keeps the state machine free to change without a dashboard rewrite.
 */

export {
  branchForTask,
  InvalidIdentifierError,
  actorId,
  branchName,
  projectId,
  taskId,
  workerId,
  type ActorId,
  type BranchName,
  type ProjectId,
  type TaskId,
  type WorkerId,
} from './ids.ts';

export {
  APPROVAL_GATES,
  EXECUTION_GATES,
  GATE_KINDS,
  evaluateGates,
  expectedSource,
  isApprovalGate,
  isExecutionGate,
  latestGates,
  unsatisfiedGates,
  type EvaluateGatesInput,
  type GateEvaluation,
  type GateEvidence,
  type GateFailure,
  type GateFailureReason,
  type GateKind,
  type GateResult,
  type GateSource,
  type GateStatus,
} from './domain/gates.ts';

export {
  DomainError,
  TASK_STATES,
  acquireLease,
  advanceTo,
  beginImplementation,
  canAttempt,
  canTransition,
  cancel,
  defaultRequiredGates,
  hasBudget,
  isInFlight,
  isTerminal,
  markReady,
  recordGate,
  releaseLease,
  remainingAttempts,
  requestCorrection,
  resume,
  selectNextTask,
  submitImplementation,
  succeed,
  suspend,
  tasksBlockedByDependencies,
  type AgentRole,
  type BlockerNote,
  type FailureNote,
  type Lease,
  type Task,
  type TaskState,
} from './domain/task.ts';

export {
  ACTIONS,
  RESOURCE_KINDS,
  authorize,
  authorizeEgress,
  capabilitiesFor,
  isAllowed,
  isHostAllowed,
  type AccessDecision,
  type AccessRequest,
  type Action,
  type Approval,
  type DenyReason,
  type EgressRequest,
  type Principal,
  type ResourceKind,
  type ResourceRef,
} from './domain/policy.ts';

export {
  assertIndependentReview,
  assertSandboxMatchesRole,
  isIndependentReview,
  route,
  type AgentPolicy,
  type ModelChoice,
  type Provider,
} from './domain/router.ts';

export {
  DATABASES,
  FRONTENDS,
  HOSTS,
  LANGUAGES,
  PACKAGE_MANAGERS,
  TEST_RUNNERS,
  detectStack,
  requiredGatesFor,
  type Database,
  type Frontend,
  type Host,
  type Language,
  type PackageManager,
  type StackEvidence,
  type StackProfile,
  type TestRunner,
} from './domain/stack.ts';

export {
  EVENT_TYPES,
  type AdvanceableState,
  type DomainEvent,
  type DomainEventType,
  type NewEvent,
  type TaskInit,
} from './orchestrator/events.ts';

export {
  applyEvent,
  eventsForProject,
  projectEventInto,
  replayProject,
  replayTasks,
  taskFromInit,
} from './orchestrator/replay.ts';

export {
  Orchestrator,
  SandboxViolationError,
  type CreateTaskInput,
  type EngineOptions,
  type Identities,
  type RecoveryReport,
  type TickOutcome,
} from './orchestrator/engine.ts';

export { isPathInside, checkSandbox, type SandboxCheck, type SandboxViolation } from './orchestrator/workspace-guard.ts';
export { RetryExhaustedError, isTransient, withRetry, type RetryOptions } from './orchestrator/retry.ts';

export type {
  AgentPrompt,
  AgentRequest,
  AgentResponse,
  AgentRunner,
  AgentVerdict,
  ArtifactStore,
  Clock,
  EventLog,
  GateExecution,
  GitHubClient,
  IdGenerator,
  RepositoryCredential,
  RepositoryHandle,
  RuntimeProvider,
  SecretBroker,
  WorkspaceRef,
} from './ports.ts';

export { CorruptEventLogError, JsonlEventLog } from './adapters/jsonl-log.ts';
export { RandomIdGenerator, SystemClock } from './adapters/system.ts';
