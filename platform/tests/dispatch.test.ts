/**
 * Dispatch — the project-scoping tests.
 *
 * Every case here is one of the negatives from the brief, attempted against the real dispatcher
 * rather than against a predicate: a worker asking for another application's work, a worker
 * reporting on another application's task, a job minted for one application run by another.
 */

import { describe, expect, it } from 'vitest';
import {
  DispatchError,
  OrchestratingDispatcher,
  budgetPolicy,
  cloudProjectId,
  projectId,
  taskId,
  type ApplicationRecord,
  type SecurityAlert,
} from '../src/index.ts';
import { Harness, ALPHA_CLOUD, BETA_CLOUD } from './support/harness.ts';
import { UNPRICED } from '../src/budget/pricing.ts';
import { DEFAULT_WORKSPACE_HOSTS, workspaceRootFor } from './support/doubles.ts';

async function platform(): Promise<{
  harness: Harness;
  alpha: ApplicationRecord;
  beta: ApplicationRecord;
}> {
  const harness = await Harness.create();
  const alpha = await harness.register('alpha', ALPHA_CLOUD, 'creativoatwork', 'alpha-repo');
  const beta = await harness.register('beta', BETA_CLOUD, 'creativoatwork', 'beta-repo');
  return { harness, alpha, beta };
}

describe('claims are scoped to the authenticated worker', () => {
  it('gives a worker only its own application’s tasks', async () => {
    const { harness, alpha, beta } = await platform();
    await harness.createTask(alpha, { title: 'Alpha task' });
    await harness.createTask(beta, { title: 'Beta task' });

    const alphaWorker = await harness.workerFor(alpha);
    const betaWorker = await harness.workerFor(beta);

    const alphaClaim = await harness.dispatcher.claim(alphaWorker.worker, { requestId: 'r1' });
    const betaClaim = await harness.dispatcher.claim(betaWorker.worker, { requestId: 'r2' });

    expect(alphaClaim.kind).toBe('claimed');
    expect(betaClaim.kind).toBe('claimed');
    if (alphaClaim.kind === 'claimed' && betaClaim.kind === 'claimed') {
      expect(String(alphaClaim.job.applicationId)).toBe('alpha');
      expect(String(betaClaim.job.applicationId)).toBe('beta');
      expect(alphaClaim.job.taskId).not.toBe(betaClaim.job.taskId);
      expect(String(alphaClaim.job.cloudProjectId)).toBe(ALPHA_CLOUD);
    }
  });

  it('reports no work when only another application has tasks', async () => {
    const { harness, alpha, beta } = await platform();
    await harness.createTask(alpha, { title: 'Alpha only' });

    const betaWorker = await harness.workerFor(beta);
    const claim = await harness.dispatcher.claim(betaWorker.worker, { requestId: 'r1' });

    expect(claim.kind).toBe('no-work');
  });

  it('refuses to run a job minted for another application', async () => {
    const { harness, alpha, beta } = await platform();
    await harness.createTask(alpha);
    const alphaWorker = await harness.workerFor(alpha);
    const betaWorker = await harness.workerFor(beta);

    const claim = await harness.dispatcher.claim(alphaWorker.worker, { requestId: 'r1' });
    if (claim.kind !== 'claimed') throw new Error('expected a job');

    const outcome = await harness.dispatcher.run(betaWorker.worker, claim.job.jobId);
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') expect(outcome.code).toBe('isolation-violation');
  });

  it('is idempotent for a retried claim with the same request id', async () => {
    const { harness, alpha } = await platform();
    await harness.createTask(alpha);
    const worker = await harness.workerFor(alpha);

    const first = await harness.dispatcher.claim(worker.worker, { requestId: 'same' });
    const second = await harness.dispatcher.claim(worker.worker, { requestId: 'same' });

    if (first.kind !== 'claimed' || second.kind !== 'claimed') throw new Error('expected jobs');
    expect(second.job.jobId).toBe(first.job.jobId);
    expect(second.duplicate).toBe(true);
    expect(first.duplicate).toBe(false);
  });

  it('produces the same job id after a restart, because jobs are projections of task state', async () => {
    const { harness, alpha } = await platform();
    await harness.createTask(alpha);
    const worker = await harness.workerFor(alpha);

    const first = await harness.dispatcher.claim(worker.worker, { requestId: 'a' });
    await harness.engine.load();
    const second = await harness.dispatcher.claim(worker.worker, { requestId: 'b' });

    if (first.kind !== 'claimed' || second.kind !== 'claimed') throw new Error('expected jobs');
    expect(second.job.jobId).toBe(first.job.jobId);
  });

  it('refuses a claim from a worker whose application is not dispatchable', async () => {
    const { harness, alpha } = await platform();
    await harness.createTask(alpha);
    await harness.applications.transition(alpha.id, 'quarantine');
    const worker = await harness.workerFor(alpha);

    const claim = await harness.dispatcher.claim(worker.worker, { requestId: 'r1' });
    expect(claim.kind).toBe('denied');
    if (claim.kind === 'denied') expect(claim.code).toBe('application-not-dispatchable');
  });

  it('refuses a claim from a worker with no registered application', async () => {
    const { harness, alpha } = await platform();
    const worker = await harness.workerFor(alpha, 'worker-ghost');
    // Remove the application behind the worker's back.
    const claim = await harness.dispatcher.claim(
      { ...worker.worker, applicationId: projectId('missing') },
      { requestId: 'r1' },
    );
    expect(claim.kind).toBe('denied');
    if (claim.kind === 'denied') expect(claim.code).toBe('application-not-found');
  });
});

describe('a worker cannot touch another application’s task', () => {
  it('refuses a heartbeat on a foreign task', async () => {
    const { harness, alpha, beta } = await platform();
    const task = await harness.createTask(alpha);
    const betaWorker = await harness.workerFor(beta);

    await expect(
      harness.dispatcher.heartbeat(betaWorker.worker, task.id, 60_000),
    ).rejects.toBeInstanceOf(DispatchError);
  });

  it('refuses a gate report on a foreign task', async () => {
    const { harness, alpha, beta } = await platform();
    const task = await harness.createTask(alpha);
    const betaWorker = await harness.workerFor(beta);

    await expect(
      harness.dispatcher.reportGate(betaWorker.worker, task.id, {
        kind: 'security',
        status: 'pass',
        source: 'execution',
        actorId: betaWorker.worker.workerId as never,
        at: harness.clock.now(),
        evidence: { executed: true, command: 'true', exitCode: 0, summary: 'ok', artifactRef: null },
      }),
    ).rejects.toBeInstanceOf(DispatchError);
  });

  it('refuses an unknown task id as a denial, not an exception', async () => {
    const { harness, alpha } = await platform();
    const worker = await harness.workerFor(alpha);

    const failure = await harness.dispatcher
      .heartbeat(worker.worker, taskId('task_does_not_exist'), 60_000)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DispatchError);
    expect((failure as DispatchError).code).toBe('task-not-found');
  });

  it('refuses a release on a foreign task', async () => {
    const { harness, alpha, beta } = await platform();
    const task = await harness.createTask(alpha);
    const betaWorker = await harness.workerFor(beta);

    await expect(
      harness.dispatcher.release(betaWorker.worker, task.id, 'draining'),
    ).rejects.toBeInstanceOf(DispatchError);
  });

  it('refuses a heartbeat from a worker that does not hold the lease', async () => {
    const { harness, alpha, beta } = await platform();
    const task = await harness.createTask(alpha);
    const alphaWorker = await harness.workerFor(alpha);
    const otherAlphaWorker = await harness.workerFor(alpha, 'worker-alpha-2');

    const claim = await harness.dispatcher.claim(alphaWorker.worker, { requestId: 'r1' });
    if (claim.kind !== 'claimed') throw new Error('expected a job');
    await harness.dispatcher.run(alphaWorker.worker, claim.job.jobId);

    await expect(
      harness.dispatcher.heartbeat(otherAlphaWorker.worker, task.id, 60_000),
    ).rejects.toThrow(/LEASE_NOT_HELD|not leased/);
    void beta;
  });

  it('quarantines the offending application and raises an alert on a cross-application job', async () => {
    const alerts: SecurityAlert[] = [];
    const harness = await Harness.create({
      onSecurityAlert: (alert) => {
        alerts.push(alert);
      },
    });
    const alpha = await harness.register('alpha', ALPHA_CLOUD, 'creativoatwork', 'alpha-repo');
    const beta = await harness.register('beta', BETA_CLOUD, 'creativoatwork', 'beta-repo');
    const alphaTask = await harness.createTask(alpha);

    const alphaWorker = await harness.workerFor(alpha);
    const betaWorker = await harness.workerFor(beta);

    const claim = await harness.dispatcher.claim(alphaWorker.worker, { requestId: 'r1' });
    if (claim.kind !== 'claimed') throw new Error('expected a job');

    const outcome = await harness.dispatcher.run(betaWorker.worker, claim.job.jobId);
    expect(outcome.kind).toBe('failed');
    if (outcome.kind === 'failed') expect(outcome.code).toBe('isolation-violation');

    // The offending application is contained...
    expect((await harness.applications.get(beta.id))?.status).toBe('quarantined');
    // ...the alert is raised...
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.code).toBe('cross-application-job');
    expect(String(alerts[0]?.applicationId)).toBe('beta');
    // ...and the other application's work is untouched.
    expect(harness.engine.get(alphaTask.id).state).toBe('pending');
    expect((await harness.applications.get(alpha.id))?.status).toBe('active');

    // A quarantined application gets no further work.
    const nextClaim = await harness.dispatcher.claim(betaWorker.worker, { requestId: 'r2' });
    expect(nextClaim.kind).toBe('denied');
    if (nextClaim.kind === 'denied') expect(nextClaim.code).toBe('application-not-dispatchable');
  });

  it('never exposes another application’s task through the engine projection', async () => {
    const { harness, alpha, beta } = await platform();
    const alphaTask = await harness.createTask(alpha);
    await harness.createTask(beta);

    const betaTasks = harness.engine.tasksFor(beta.id);
    expect(betaTasks.map((task) => String(task.id))).not.toContain(String(alphaTask.id));
  });
});

describe('dispatch and the worker VM', () => {
  it('refuses a claim when the worker VM is not ready, naming why', async () => {
    const { harness, alpha } = await platform();
    await harness.createTask(alpha);
    const worker = await harness.workerFor(alpha);

    // A dispatcher wired to a power control that refuses: the manual-stop case, in miniature.
    const dispatcher = new OrchestratingDispatcher({
      engine: harness.engine,
      applications: harness.applications,
      clock: harness.clock,
      budget: budgetPolicy({ pricing: UNPRICED }),
      ledger: harness.ledger,
      workspaceRootFor,
      egressAllowlist: DEFAULT_WORKSPACE_HOSTS,
      workers: {
        ensureRunning: async () => ({
          ready: false,
          reason: 'manual-stop',
          detail: 'Worker was stopped by an operator.',
        }),
      },
    });

    const claim = await dispatcher.claim(worker.worker, { requestId: 'r1' });
    expect(claim.kind).toBe('denied');
    if (claim.kind === 'denied') {
      expect(claim.code).toBe('worker-not-ready');
      expect(claim.detail).toContain('manual-stop');
    }
  });

  it('does not wake a worker when there is no work to run', async () => {
    const { harness, alpha } = await platform();
    const worker = await harness.workerFor(alpha);
    const calls: string[] = [];

    const dispatcher = new OrchestratingDispatcher({
      engine: harness.engine,
      applications: harness.applications,
      clock: harness.clock,
      budget: budgetPolicy({ pricing: UNPRICED }),
      ledger: harness.ledger,
      workspaceRootFor,
      egressAllowlist: DEFAULT_WORKSPACE_HOSTS,
      workers: {
        ensureRunning: async (applicationId) => {
          calls.push(String(applicationId));
          return { ready: true };
        },
      },
    });

    const claim = await dispatcher.claim(worker.worker, { requestId: 'r1' });
    expect(claim.kind).toBe('no-work');
    // Starting a VM and then finding nothing to do is the most avoidable cost in the system.
    expect(calls).toEqual([]);
  });

  it('wakes the worker only after a task has been found', async () => {
    const { harness, alpha } = await platform();
    await harness.createTask(alpha);
    const worker = await harness.workerFor(alpha);
    const calls: string[] = [];

    const dispatcher = new OrchestratingDispatcher({
      engine: harness.engine,
      applications: harness.applications,
      clock: harness.clock,
      budget: budgetPolicy({ pricing: UNPRICED }),
      ledger: harness.ledger,
      workspaceRootFor,
      egressAllowlist: DEFAULT_WORKSPACE_HOSTS,
      workers: {
        ensureRunning: async (applicationId) => {
          calls.push(String(applicationId));
          return { ready: true };
        },
      },
    });

    const claim = await dispatcher.claim(worker.worker, { requestId: 'r1' });
    expect(claim.kind).toBe('claimed');
    expect(calls).toEqual(['alpha']);
  });
});

describe('defence against a stale or inconsistent binding', () => {
  it('refuses a job claimed before the application was quarantined', async () => {
    const { harness, alpha } = await platform();
    const task = await harness.createTask(alpha);
    const worker = await harness.workerFor(alpha);

    const claim = await harness.dispatcher.claim(worker.worker, { requestId: 'r1' });
    if (claim.kind !== 'claimed') throw new Error('expected a job');

    // Quarantine lands between the claim and the run, as it would when an operator reacts to an
    // incident while a worker is mid-loop.
    await harness.applications.transition(alpha.id, 'quarantine');

    const outcome = await harness.dispatcher.run(worker.worker, claim.job.jobId);
    expect(outcome.kind).toBe('failed');
    // The task must not have moved: a quarantine that only affects the next claim is not a
    // quarantine, it is a delay.
    expect(harness.engine.get(task.id).state).toBe('pending');
  });

  it('refuses a worker whose cloud project disagrees with the application record', async () => {
    const { harness, alpha } = await platform();
    const worker = await harness.workerFor(alpha);

    // A binding left over from before a project migration, or edited by hand.
    const stale = { ...worker.worker, cloudProjectId: cloudProjectId('gamma-app-prod') };
    const claim = await harness.dispatcher.claim(stale, { requestId: 'r1' });

    expect(claim.kind).toBe('denied');
    if (claim.kind === 'denied') expect(claim.code).toBe('identity-binding-mismatch');
  });
});

describe('running work advances only the worker’s own application', () => {
  it('advances the claimed task and leaves the other application untouched', async () => {
    const { harness, alpha, beta } = await platform();
    const alphaTask = await harness.createTask(alpha);
    const betaTask = await harness.createTask(beta);
    const alphaWorker = await harness.workerFor(alpha);

    const claim = await harness.dispatcher.claim(alphaWorker.worker, { requestId: 'r1' });
    if (claim.kind !== 'claimed') throw new Error('expected a job');

    const outcome = await harness.dispatcher.run(alphaWorker.worker, claim.job.jobId);
    expect(outcome.kind).toBe('advanced');

    expect(harness.engine.get(alphaTask.id).state).toBe('ready');
    expect(harness.engine.get(betaTask.id).state).toBe('pending');
  });

  it('drives a task to completion through repeated claim and run', async () => {
    const { harness, alpha } = await platform();
    const task = await harness.createTask(alpha);
    const worker = await harness.workerFor(alpha);

    for (let index = 0; index < 10; index += 1) {
      const claim = await harness.dispatcher.claim(worker.worker, { requestId: `r${index}` });
      if (claim.kind === 'no-work') break;
      if (claim.kind !== 'claimed') throw new Error(`claim denied: ${claim.code}`);
      await harness.dispatcher.run(worker.worker, claim.job.jobId);
    }

    expect(harness.engine.get(task.id).state).toBe('succeeded');
  });
});
