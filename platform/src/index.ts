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
  cloudProjectId,
  projectId,
  taskId,
  workerId,
  type ActorId,
  type BranchName,
  type CloudProjectId,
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
  SuspendingError,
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
  renewLease,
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

// --- M2: application identity, dispatch, agents, budgets, reliability ---------------------------

export {
  cloudProjectKey,
  isDispatchable,
  registerApplication,
  repositoryKey,
  transitionStatus,
  type ApplicationRecord,
  type ApplicationStatus,
  type OperatorAuthorization,
  type RegistrationContext,
  type RegistrationInput,
  type RegistrationRejection,
  type RegistrationResult,
  type StatusTransition,
} from './application/registration.ts';

export {
  ApplicationNotFoundError,
  InMemoryApplicationRegistry,
  type ApplicationRegistry,
  type ApplicationRegistryOptions,
} from './application/registry.ts';

export {
  bindingKeyOf,
  GcpWorkerIdentity,
  GoogleIdTokenVerifier,
  GOOGLE_ISSUERS,
  MAX_TOKEN_LIFETIME_SECONDS,
  type GcpWorkerIdentityOptions,
  type GoogleIdTokenClaims,
  type GoogleIdTokenVerifierOptions,
  type Jwk,
  type JwkSet,
} from './worker/gcp-identity.ts';

export {
  InMemoryWorkerRegistry,
  WorkerAuthError,
  WorkerAuthenticator,
  type AuthenticatedWorker,
  type WorkerAuthCode,
  type WorkerAuthenticatorOptions,
  type WorkerBinding,
  type WorkerClaim,
  type WorkerRegistry,
} from './worker/identity.ts';

export {
  ContextMismatchError,
  buildExecutionContext,
  describeContext,
  type ExecutionContext,
} from './execution/context.ts';

export {
  AGENT_PROVIDER_IDS,
  isIndependentOf,
  type AgentExecutor,
  type AgentInvocation,
  type AgentProviderId,
  type AgentResult,
  type AgentUsage,
  type ProviderStatus,
} from './agents/contracts.ts';

export {
  AgentFailure,
  FAILURE_CODES,
  classifyError,
  failureFromExit,
  isAgentFailure,
  isRetryable,
  type FailureCode,
} from './agents/errors.ts';

export { AgentRouter, failureCodeFor, type AgentAvailability, type AgentRouterOptions } from './agents/router.ts';
export { CommandAgentExecutor, type CommandAgentExecutorOptions } from './agents/command-executor.ts';
export { RoutedAgentRunner, type RoutedAgentRunnerOptions } from './agents/routed-runner.ts';

export {
  DEFAULT_MAX_ATTEMPTS,
  UNLIMITED,
  budgetPolicy,
  validateBudgetPolicy,
  type BudgetLimits,
  type BudgetPolicy,
  type BudgetPolicyInput,
} from './budget/policy.ts';

export {
  UNPRICED,
  costOf,
  formatMicros,
  validatePricing,
  type CostResult,
  type ModelPrice,
  type PricedUsage,
  type PricingTable,
} from './budget/pricing.ts';

export {
  InMemoryUsageLedger,
  matchesScope,
  totalOf,
  type UsageLedger,
  type UsageOutcome,
  type UsageRecord,
  type UsageScope,
  type UsageTotals,
} from './budget/ledger.ts';

export {
  checkBudget,
  invocationTimeoutMs,
  type BudgetCheckInput,
  type BudgetDecision,
  type BudgetDenyReason,
  type BudgetScope,
} from './budget/guard.ts';

export {
  jobIdFor,
  type ClaimOutcome,
  type ClaimRequest,
  type DispatchDenyCode,
  type ExecutionJob,
  type JobDispatcher,
  type JobOutcome,
} from './dispatch/contracts.ts';

export {
  DispatchError,
  OrchestratingDispatcher,
  type DispatcherOptions,
  type SecurityAlert,
  type WorkerPowerControl,
  type WorkerPowerResult,
} from './dispatch/dispatcher.ts';

export {
  FileCheckpointStore,
  resumeFromCheckpoint,
  snapshot,
  type Checkpoint,
  type CheckpointStore,
} from './reliability/checkpoint.ts';

export {
  digestOf,
  openCheckpoint,
  sealCheckpoint,
  type CheckpointBinding,
  type CheckpointRejection,
  type OpenExpectation,
  type OpenResult,
  type SealedCheckpoint,
} from './reliability/checkpoint-envelope.ts';

export {
  DEFAULT_EVIDENCE_LIMITS,
  checkEvidenceWrite,
  evidenceObjectName,
  isUniqueEvidenceName,
  type EvidenceDecision,
  type EvidenceDenial,
  type EvidenceLimits,
  type EvidenceNameInput,
  type EvidenceUsage,
  type EvidenceWriteCheck,
} from './reliability/evidence-budget.ts';

export {
  appendEvidence,
  verifyEvidenceChain,
  type ChainBreak,
  type ChainResult,
  type EvidenceRecord,
} from './reliability/evidence.ts';

export {
  DEFAULT_RECONCILE_GRACE_MS,
  OWNERSHIP_LABELS,
  auditPlan,
  classifyDeleteOutcome,
  planReconciliation,
  type AlertReason,
  type AuditEntry,
  type DeleteOutcome,
  type KeepReason,
  type ReconcileAction,
  type ReconcileDecision,
  type ReconcileOptions,
  type ReconcilePlan,
  type ReconcilableKind,
  type ReconcilableResource,
  type WorkerActivity,
} from './reliability/reconcile.ts';

export {
  DEFAULT_INTEGRATIONS,
  FIREBASE_INTEGRATION,
  GITHUB_INTEGRATION,
  NODE_INTEGRATION,
  PLAYWRIGHT_INTEGRATION,
  REACT_INTEGRATION,
  STRIPE_INTEGRATION,
  SUPABASE_INTEGRATION,
  TAILWIND_INTEGRATION,
  TYPESCRIPT_INTEGRATION,
  gatesForIntegrations,
  integrationNotes,
  loadIntegrations,
  type IntegrationAdapter,
  type IntegrationEvidence,
} from './adapters/integrations.ts';

export {
  FileApplicationRegistry,
  RegistryCorruptionError,
  type FileApplicationRegistryOptions,
} from './adapters/file-applications.ts';
export { FileUsageLedger } from './adapters/file-ledger.ts';

// --- Worker VM lifecycle and fleet cost controls ------------------------------------------------

export {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_RUNTIME_MS,
  WORKER_STATES,
  applyLifecycleEvent,
  canTransitionWorker,
  describeWorkerState,
  evaluateLifecycle,
  initialLifecycle,
  isInStartBackoff,
  isPowered,
  isStopped,
  mayAutoStart,
  refusalForStart,
  type ActiveExecution,
  type LifecycleAction,
  type LifecycleEvent,
  type StartRefusal,
  type StopReason,
  type WorkerLifecycle,
  type WorkerMode,
  type WorkerState,
} from './worker/lifecycle.ts';

export {
  NetworkNotReadyError,
  READY,
  type NetworkController,
  type NetworkReadiness,
} from './worker/network.ts';

export {
  DEFAULT_GRACE_MS,
  safeShutdown,
  type ShutdownFailure,
  type ShutdownOptions,
  type ShutdownReport,
  type ShutdownSteps,
} from './worker/shutdown.ts';

export {
  MetadataNotGuardedError,
  PROBE_COMMANDS,
  IDENTITY_ENDPOINTS,
  parseScopes,
  parseServiceAccountEmail,
  verifyAttachedIdentity,
  REQUIRED_PROBES,
  evaluateMetadataGuard,
  requireMetadataGuard,
  type FirewallRules,
  type MetadataGuardDecision,
  type MetadataGuardInput,
  type MetadataGuardReason,
  type MetadataProbe,
  type MetadataProbeTarget,
  type AttachedIdentity,
  type IdentityExpectation,
  type IdentityProbe,
  type IdentityRejection,
  type IdentityVerification,
} from './worker/metadata-guard.ts';

export {
  InMemoryLifecycleStore,
  WorkerSupervisor,
  type EnsureReason,
  type EnsureRunningResult,
  type SupervisorAlert,
  type FleetSpendSource,
  type LifecycleStore,
  type StartOutcome,
  type VmController,
  type WorkerSupervisorOptions,
} from './worker/supervisor.ts';

export {
  DEFAULT_FLEET_POLICY,
  REFERENCE_VM_PRICING,
  UNPRICED_VMS,
  evaluateFleet,
  runningTaskPolicy,
  vmCostMicros,
  type FleetDecision,
  type FleetDenyReason,
  type FleetPolicy,
  type FleetUsage,
  type RunningTaskPolicy,
  type VmCostResult,
  type VmPrice,
  type VmPricing,
} from './budget/fleet.ts';
