/**
 * The M2 harness: a whole platform in one object.
 *
 * Registry, worker authenticator, engine, dispatcher, ledger and budget — assembled the way the
 * control plane will assemble them, with real identities and real scoping. Tests then attack it
 * rather than reaching into its parts, which is the point: a test that calls `checkBudget` directly
 * proves the function works, not that the platform uses it.
 */

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InMemoryApplicationRegistry,
  InMemoryUsageLedger,
  InMemoryWorkerRegistry,
  OrchestratingDispatcher,
  Orchestrator,
  WorkerAuthenticator,
  actorId,
  budgetPolicy,
  cloudProjectId,
  projectId,
  taskId,
  workerId,
  type ActorId,
  type ApplicationRecord,
  type AuthenticatedWorker,
  type CloudProjectId,
  type ProjectId,
  type SecurityAlert,
  type Task,
  type WorkerId,
} from '../../src/index.ts';
import { UNPRICED } from '../../src/budget/pricing.ts';
import { JsonlEventLog } from '../../src/adapters/jsonl-log.ts';
import {
  DEFAULT_WORKSPACE_HOSTS,
  FakeRuntime,
  IDS,
  ManualClock,
  STACK,
  ScriptedAgents,
  WORKER,
  workspaceRootFor,
} from './doubles.ts';
import { SequentialIds } from './doubles.ts';

export const PLATFORM_PROJECT: CloudProjectId = cloudProjectId('dam-platform-prod');
export const OPERATOR: ActorId = actorId('actor-operator');

export interface HarnessOptions {
  readonly root: string;
  readonly clock?: ManualClock;
  readonly agents?: ScriptedAgents;
  readonly runtime?: FakeRuntime;
  readonly onSecurityAlert?: (alert: SecurityAlert) => Promise<void> | void;
}

export class Harness {
  readonly clock: ManualClock;
  readonly applications: InMemoryApplicationRegistry;
  readonly workers: InMemoryWorkerRegistry;
  readonly authenticator: WorkerAuthenticator;
  readonly engine: Orchestrator;
  readonly dispatcher: OrchestratingDispatcher;
  readonly agents: ScriptedAgents;
  readonly ledger: InMemoryUsageLedger;
  readonly runtime: FakeRuntime;
  readonly root: string;

  private constructor(options: HarnessOptions) {
    this.root = options.root;
    this.clock = options.clock ?? new ManualClock();
    this.agents = options.agents ?? new ScriptedAgents();
    this.runtime = options.runtime ?? new FakeRuntime();
    this.ledger = new InMemoryUsageLedger();
    this.applications = new InMemoryApplicationRegistry({
      platformCloudProjectId: PLATFORM_PROJECT,
      operatorActors: [OPERATOR],
      clock: this.clock,
    });
    this.workers = new InMemoryWorkerRegistry();
    this.authenticator = new WorkerAuthenticator({
      signingKey: 'test-signing-key-that-is-long-enough-32',
      registry: this.workers,
      clock: this.clock,
    });

    this.engine = new Orchestrator({
      log: new JsonlEventLog(join(options.root, 'events.jsonl')),
      clock: this.clock,
      ids: new SequentialIds(),
      runtime: this.runtime,
      agents: this.agents,
      identities: IDS,
      workerId: WORKER,
      stackFor: () => STACK,
      workspaceRootFor,
      egressAllowlist: DEFAULT_WORKSPACE_HOSTS,
      leaseTtlMs: 60_000,
      appendAttempts: 3,
      retryDelay: async () => undefined,
    });

    const policy = budgetPolicy({ pricing: UNPRICED });
    this.dispatcher = new OrchestratingDispatcher({
      engine: this.engine,
      applications: this.applications,
      clock: this.clock,
      budget: policy,
      ledger: this.ledger,
      workspaceRootFor,
      egressAllowlist: DEFAULT_WORKSPACE_HOSTS,
      ...(options.onSecurityAlert ? { onSecurityAlert: options.onSecurityAlert } : {}),
    });
  }

  static async create(options: Partial<HarnessOptions> = {}): Promise<Harness> {
    const root = options.root ?? (await mkdtemp(join(tmpdir(), 'dam-m2-')));
    return new Harness({ ...options, root });
  }

  async register(
    id: string,
    cloud: string,
    owner = 'creativoatwork',
    name = `${id}-repo`,
  ): Promise<ApplicationRecord> {
    const result = await this.applications.register({
      id,
      name: `Application ${id}`,
      cloudProjectId: cloud,
      repository: { owner, name },
      stack: STACK,
      authorization: {
        approvedBy: String(OPERATOR),
        approvedAt: this.clock.now(),
        evidence: 'operator ticket',
      },
    });
    if (!result.ok) throw new Error(`Registration failed: ${result.code} — ${result.detail}`);
    await this.applications.transition(result.application.id, 'activate');
    return this.applications
      .get(result.application.id)
      .then((application) => {
        if (!application) throw new Error('application vanished');
        return application;
      });
  }

  /** Binds a worker to an application and issues a token, as provisioning would. */
  async workerFor(
    application: ApplicationRecord,
    id = `worker-${String(application.id)}`,
  ): Promise<{ worker: AuthenticatedWorker; token: string; workerId: WorkerId }> {
    const identifier = workerId(id);
    await this.workers.authorize({
      workerId: identifier,
      applicationId: application.id,
      cloudProjectId: application.cloudProjectId,
      authorizedBy: String(OPERATOR),
      authorizedAt: this.clock.now(),
    });
    const token = this.authenticator.issue(
      { workerId: identifier, applicationId: application.id, nonce: `nonce-${id}` },
      60 * 60 * 1000,
    );
    return { worker: await this.authenticator.authenticate(token), token, workerId: identifier };
  }

  async createTask(
    application: ApplicationRecord,
    overrides: Partial<{
      title: string;
      requiredGates: readonly Task['requiredGates'][number][];
      maxAttempts: number;
      dependsOn: readonly ReturnType<typeof taskId>[];
    }> = {},
  ): Promise<Task> {
    return this.engine.createTask({
      projectId: application.id,
      milestone: 'M1',
      title: overrides.title ?? 'Do the thing',
      acceptanceCriteria: ['the thing exists'],
      requiredGates: overrides.requiredGates ?? ['typecheck', 'review', 'verification'],
      maxAttempts: overrides.maxAttempts ?? 1,
      ...(overrides.dependsOn ? { dependsOn: overrides.dependsOn } : {}),
    });
  }
}

export const ALPHA_ID: ProjectId = projectId('alpha');
export const BETA_ID: ProjectId = projectId('beta');
export const ALPHA_CLOUD = 'alpha-app-prod';
export const BETA_CLOUD = 'beta-app-prod';
