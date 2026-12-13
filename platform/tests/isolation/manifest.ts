/**
 * The isolation manifest.
 *
 * Every cross-project attack the platform must resist, with an honest status. This file exists so
 * that "isolated" is a list of checks rather than an adjective, and so that a status can only be
 * promoted by changing this record — which is visible in review.
 *
 * Statuses:
 *   enforced-local  A test in this repository exercises the boundary with real adapters and fails if
 *                   it weakens.
 *   emulator        Enforced by rules or configuration, verified against the Firebase emulator.
 *   partial-local   The decision is checked in code, but the mechanism that would stop a bypass
 *                   (kernel, firewall, cloud IAM) does not exist locally.
 *   cloud-required  Cannot be exercised without the per-project VM, real service accounts and a
 *                   real network. Nothing may describe these as enforced.
 */

export type IsolationCategory =
  | 'identity'
  | 'filesystem'
  | 'credentials'
  | 'environment'
  | 'repository'
  | 'logs-artifacts'
  | 'database'
  | 'processes'
  | 'network';

export type IsolationStatus = 'enforced-local' | 'emulator' | 'partial-local' | 'cloud-required';

export interface IsolationCheck {
  readonly id: string;
  readonly category: IsolationCategory;
  readonly status: IsolationStatus;
  /** The attack, stated as an attempt. */
  readonly spec: string;
  /** Where the check lives, when it is exercised. */
  readonly evidence: string;
  /** Milestone that will make a cloud-required check real. */
  readonly milestone?: string;
}

export const ISOLATION_CHECKS: readonly IsolationCheck[] = [
  {
    id: 'identity-one-project-per-application',
    category: 'identity',
    status: 'enforced-local',
    spec:
      "Register a second application against a Firebase project already registered to another application.",
    evidence: 'tests/application.test.ts',
  },
  {
    id: 'identity-platform-project-reserved',
    category: 'identity',
    status: 'enforced-local',
    spec: "Register an application on DEV AGENT MANAGER's own Firebase project.",
    evidence: 'tests/application.test.ts',
  },
  {
    id: 'identity-worker-token-forgery',
    category: 'identity',
    status: 'enforced-local',
    spec: 'Present a worker token with a tampered payload or a foreign signature.',
    evidence: 'tests/worker-identity.test.ts',
  },
  {
    id: 'identity-worker-claim-mismatch',
    category: 'identity',
    status: 'enforced-local',
    spec:
      "Present a correctly signed worker token that names an application the operator did not bind that worker to.",
    evidence: 'tests/worker-identity.test.ts',
  },
  {
    id: 'identity-gcp-token-forgery',
    category: 'identity',
    status: 'enforced-local',
    spec:
      'Present a Google identity token with alg none, an HS256 signature, a tampered payload or an unknown key id.',
    evidence: 'tests/workload-identity.test.ts',
  },
  {
    id: 'identity-gcp-wrong-audience',
    category: 'identity',
    status: 'enforced-local',
    spec: "Present a validly signed identity token minted for another audience or another issuer.",
    evidence: 'tests/workload-identity.test.ts',
  },
  {
    id: 'identity-gcp-unbound-workload',
    category: 'identity',
    status: 'enforced-local',
    spec: 'Present a valid identity token for a workload the operator never authorized.',
    evidence: 'tests/workload-identity.test.ts',
  },
  {
    id: 'identity-gcp-application-claim-ignored',
    category: 'identity',
    status: 'enforced-local',
    spec: "Present a token carrying an application claim, to see whether the verifier trusts it.",
    evidence: 'tests/workload-identity.test.ts',
  },
  {
    id: 'identity-expired-token',
    category: 'identity',
    status: 'enforced-local',
    spec: 'Present an expired identity token, or one issued in the future, or with an absurd lifetime.',
    evidence: 'tests/workload-identity.test.ts',
  },
  {
    id: 'dispatch-quarantine-mid-flight',
    category: 'identity',
    status: 'enforced-local',
    spec: 'Quarantine an application between a worker claiming a job and running it.',
    evidence: 'tests/dispatch.test.ts',
  },
  {
    id: 'dispatch-stale-binding',
    category: 'identity',
    status: 'enforced-local',
    spec:
      "Present a worker whose authenticated cloud project disagrees with the application record it is bound to.",
    evidence: 'tests/dispatch.test.ts',
  },
  {
    id: 'dispatch-cross-application-job',
    category: 'identity',
    status: 'enforced-local',
    spec: "Run a job minted for another application; the offending application is quarantined and an alert is raised.",
    evidence: 'tests/dispatch.test.ts',
  },
  {
    id: 'dispatch-foreign-task-mutation',
    category: 'identity',
    status: 'enforced-local',
    spec: "Heartbeat, report a gate for, or release another application's task.",
    evidence: 'tests/dispatch.test.ts',
  },
  {
    id: 'dispatch-task-listing-scoped',
    category: 'identity',
    status: 'enforced-local',
    spec: "Retrieve another application's tasks through the dispatcher or the engine projection.",
    evidence: 'tests/dispatch.test.ts',
  },
  {
    id: 'dispatch-unregistered-application',
    category: 'identity',
    status: 'enforced-local',
    spec: 'Claim work for an application that is not registered, or one that is quarantined.',
    evidence: 'tests/dispatch.test.ts',
  },
  {
    id: 'job-carries-no-foreign-context',
    category: 'credentials',
    status: 'enforced-local',
    spec:
      "Read a dispatched job looking for another application's identifiers, workspace path, repository or any credential.",
    evidence: 'tests/isolation/isolation.test.ts',
  },
  {
    id: 'budget-cannot-be-evaded',
    category: 'credentials',
    status: 'enforced-local',
    spec:
      'Keep invoking an agent after the task budget is exhausted, or configure a cost ceiling that cannot be computed.',
    evidence: 'tests/agents.test.ts',
  },
  {
    id: 'fs-engine-path-containment',
    category: 'filesystem',
    status: 'enforced-local',
    spec: "A runtime declares a workspace path outside project A's root; the engine refuses to invoke an agent.",
    evidence: 'tests/engine.test.ts',
  },
  {
    id: 'fs-engine-prefix-sibling',
    category: 'filesystem',
    status: 'enforced-local',
    spec: 'A workspace path shares a prefix with the project root (/srv/dam/a vs /srv/dam/a-evil).',
    evidence: 'tests/engine.test.ts',
  },
  {
    id: 'fs-runtime-unknown-project',
    category: 'filesystem',
    status: 'enforced-local',
    spec: 'A gate or workspace is requested for a project the runtime does not own.',
    evidence: 'tests/integration/local-loop.test.ts',
  },
  {
    id: 'fs-runtime-repository-outside-sandbox',
    category: 'filesystem',
    status: 'enforced-local',
    spec: "A project's repository path is configured outside its sandbox.",
    evidence: 'tests/integration/local-loop.test.ts',
  },
  {
    id: 'fs-readonly-review-sandbox',
    category: 'filesystem',
    status: 'enforced-local',
    spec: 'A write-capable phase is handed a workspace reported read-only.',
    evidence: 'tests/engine.test.ts',
  },
  {
    id: 'secret-no-value-api',
    category: 'credentials',
    status: 'enforced-local',
    spec: 'Any caller asks the broker for a secret value.',
    evidence: 'tests/isolation/isolation.test.ts',
  },
  {
    id: 'secret-cross-project-namespace',
    category: 'credentials',
    status: 'enforced-local',
    spec: "Project A asks for a secret that exists only under project B's namespace.",
    evidence: 'tests/isolation/isolation.test.ts',
  },
  {
    id: 'secret-name-traversal',
    category: 'credentials',
    status: 'enforced-local',
    spec: 'A secret name contains path traversal (../../proj-beta/secrets/TOKEN).',
    evidence: 'tests/isolation/isolation.test.ts',
  },
  {
    id: 'env-no-inheritance',
    category: 'environment',
    status: 'enforced-local',
    spec: "A gate process tries to read a variable that exists only in the worker's own environment.",
    evidence: 'tests/integration/local-loop.test.ts',
  },
  {
    id: 'env-scoped-injection',
    category: 'environment',
    status: 'enforced-local',
    spec: "Project B's child process looks for a secret injected for project A.",
    evidence: 'tests/isolation/isolation.test.ts',
  },
  {
    id: 'repo-credential-scope',
    category: 'repository',
    status: 'enforced-local',
    spec: "A credential issued for project A's repository is used against project B's.",
    evidence: 'tests/integration/repository.test.ts',
  },
  {
    id: 'repo-protected-branch',
    category: 'repository',
    status: 'enforced-local',
    spec: 'An agent pushes to main, master, production or a non-dam/ branch.',
    evidence: 'tests/integration/repository.test.ts',
  },
  {
    id: 'repo-github-server-side',
    category: 'repository',
    status: 'cloud-required',
    spec: "Project A's installation token is used against project B's repository, at the GitHub API.",
    evidence: 'none — requires a real GitHub App installation',
    milestone: 'M3',
  },
  {
    id: 'artifact-cross-project-ref',
    category: 'logs-artifacts',
    status: 'enforced-local',
    spec: "A reference minted for project A is resolved while acting for project B.",
    evidence: 'tests/integration/local-loop.test.ts',
  },
  {
    id: 'artifact-traversal',
    category: 'logs-artifacts',
    status: 'enforced-local',
    spec: 'An artifact name or task id contains path traversal.',
    evidence: 'tests/isolation/isolation.test.ts',
  },
  {
    id: 'artifact-list-scoped',
    category: 'logs-artifacts',
    status: 'enforced-local',
    spec: "Listing project B's artifacts as project A returns nothing of B's.",
    evidence: 'tests/isolation/isolation.test.ts',
  },
  {
    id: 'db-client-access-denied',
    category: 'database',
    status: 'emulator',
    spec: 'An unauthenticated or authenticated client reads or writes the platform database.',
    evidence: 'tests/integration/emulator/firestore-rules.test.ts',
    milestone: 'M1',
  },
  {
    id: 'db-worker-has-no-firestore-iam',
    category: 'database',
    status: 'cloud-required',
    spec: "A worker principal attempts any Firestore operation.",
    evidence: 'none — the control plane is the only Firestore principal by construction',
    milestone: 'M3',
  },
  {
    id: 'db-cross-project-query',
    category: 'database',
    status: 'enforced-local',
    spec: "Project A's event projection is asked for project B's events.",
    evidence: 'tests/isolation/isolation.test.ts',
  },
  {
    id: 'proc-no-spawn-before-authorization',
    category: 'processes',
    status: 'enforced-local',
    spec: 'A gate is requested for a foreign or unregistered project; no process starts.',
    evidence: 'tests/integration/local-loop.test.ts',
  },
  {
    id: 'proc-grandchild-termination',
    category: 'processes',
    status: 'enforced-local',
    spec: 'Spawn a grandchild process from an agent invocation and let the timeout fire; the grandchild must die.',
    evidence: 'tests/agents.test.ts',
  },
  {
    id: 'proc-os-user-separation',
    category: 'processes',
    status: 'cloud-required',
    spec: "A process in project A's sandbox inspects or signals project B's processes.",
    evidence: 'none — locally every process runs as the operator',
    milestone: 'M3',
  },
  {
    id: 'net-egress-allowlist',
    category: 'network',
    status: 'partial-local',
    spec: 'A sandbox declares egress to a host the platform allowlist does not name.',
    evidence: 'tests/engine.test.ts',
  },
  {
    id: 'worker-manual-stop-survives-dispatch',
    category: 'processes',
    status: 'enforced-local',
    spec: 'Dispatch attempts to start a worker that an operator manually stopped.',
    evidence: 'tests/worker-supervisor.test.ts',
  },
  {
    id: 'worker-shutdown-refuses-without-persistence',
    category: 'processes',
    status: 'enforced-local',
    spec: 'Power off a worker whose checkpoint persistence failed.',
    evidence: 'tests/worker-shutdown.test.ts',
  },
  {
    id: 'worker-unauthorized-start-refused',
    category: 'processes',
    status: 'enforced-local',
    spec: 'Start a worker from a quarantined state or against a fleet limit.',
    evidence: 'tests/worker-supervisor.test.ts',
  },
  {
    id: 'metadata-block-for-agent-uid',
    category: 'network',
    status: 'cloud-required',
    spec: 'From an agent process, request an identity token from 169.254.169.254.',
    evidence: 'none — needs a real VM and a per-uid firewall rule',
    milestone: 'M3-B',
  },
  {
    id: 'identity-live-token-residual-window',
    category: 'identity',
    status: 'cloud-required',
    spec:
      'Use a captured, still-valid worker token after the worker is stopped, until its expiry.',
    evidence: 'none — needs a real GCE metadata token and a provisioned VM',
    milestone: 'M3-B',
  },
  {
    id: 'net-vm-to-vm',
    category: 'network',
    status: 'cloud-required',
    spec: "From project A's VM, connect to project B's internal address on any port.",
    evidence: 'none — needs the VM network',
    milestone: 'M3',
  },
  {
    id: 'net-egress-firewall',
    category: 'network',
    status: 'cloud-required',
    spec: 'A process in the sandbox connects to a host outside the allowlist.',
    evidence: 'none — the allowlist check is policy, not a firewall',
    milestone: 'M3',
  },
];

export const CHECKS_BY_STATUS = {
  enforcedLocal: ISOLATION_CHECKS.filter((check) => check.status === 'enforced-local'),
  emulator: ISOLATION_CHECKS.filter((check) => check.status === 'emulator'),
  partialLocal: ISOLATION_CHECKS.filter((check) => check.status === 'partial-local'),
  cloudRequired: ISOLATION_CHECKS.filter((check) => check.status === 'cloud-required'),
} as const;
