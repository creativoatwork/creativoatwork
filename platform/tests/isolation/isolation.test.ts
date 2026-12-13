/**
 * The adversarial isolation suite — everything that can be exercised locally.
 *
 * Each test here corresponds to an entry in `manifest.ts` with status `enforced-local`. The point is
 * to attempt the forbidden thing against the real adapters and require a refusal, rather than to
 * assert that a policy function returns false.
 *
 * The checks that need a VM, real service accounts or a real network are **not** here. They are in
 * the manifest as `cloud-required` and are not claimed anywhere as working.
 */

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  JsonlEventLog,
  Orchestrator,
  projectId,
  taskId,
  replayProject,
  type StackProfile,
} from '../../src/index.ts';
import { FileSecretBroker } from '../../src/adapters/file-secrets.ts';
import { FileArtifactStore } from '../../src/adapters/file-artifacts.ts';
import { LocalRuntime } from '../../src/adapters/local-runtime.ts';
import { RandomIdGenerator, SystemClock } from '../../src/adapters/system.ts';
import { createProjectFixture } from '../support/fixtures.ts';
import { IDS, ScriptedAgents, WORKER, workspaceRootFor, DEFAULT_WORKSPACE_HOSTS } from '../support/doubles.ts';
import { CHECKS_BY_STATUS, ISOLATION_CHECKS } from './manifest.ts';
import { Harness } from '../support/harness.ts';

const ALPHA = projectId('proj-alpha');
const BETA = projectId('proj-beta');

async function root(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dam-isolation-'));
}

describe('credentials', () => {
  it('never returns a secret value to a caller', async () => {
    const base = await root();
    const broker = new FileSecretBroker(base);
    await mkdir(join(base, String(ALPHA), 'secrets'), { recursive: true });
    await writeFile(join(base, String(ALPHA), 'secrets', 'API_KEY'), 'value-that-must-not-escape\n');

    const result = await broker.inject({ projectId: ALPHA, workerId: WORKER, names: ['API_KEY'] });

    expect(Object.keys(result)).toEqual(['injected']);
    expect(result.injected).toEqual(['API_KEY']);
    expect(JSON.stringify(result)).not.toContain('value-that-must-not-escape');
    // The broker has no getter, so there is no API through which a value could be read.
    expect('getSecret' in broker).toBe(false);
    expect('readSecret' in broker).toBe(false);
  });

  it('cannot satisfy a request for another project’s secret', async () => {
    const base = await root();
    const broker = new FileSecretBroker(base);
    await mkdir(join(base, String(BETA), 'secrets'), { recursive: true });
    await writeFile(join(base, String(BETA), 'secrets', 'BETA_TOKEN'), 'beta-secret\n');

    await expect(
      broker.inject({ projectId: ALPHA, workerId: WORKER, names: ['BETA_TOKEN'] }),
    ).rejects.toThrow(/not provisioned/);
    expect(await broker.listNames({ projectId: ALPHA })).toEqual([]);
    expect(await broker.listNames({ projectId: BETA })).toEqual(['BETA_TOKEN']);
  });

  it('refuses a secret name that looks like a path', async () => {
    const base = await root();
    const broker = new FileSecretBroker(base);
    for (const name of ['../../proj-beta/secrets/TOKEN', 'api_key', 'API-KEY', 'API KEY', '']) {
      expect(() => broker.secretPath(ALPHA, name)).toThrow();
    }
  });
});

describe('environment', () => {
  it('does not leak one project’s injected secret into another project’s process', async () => {
    const base = await root();
    const broker = new FileSecretBroker(base);
    await mkdir(join(base, String(ALPHA), 'secrets'), { recursive: true });
    await writeFile(join(base, String(ALPHA), 'secrets', 'ALPHA_TOKEN'), 'alpha-secret\n');
    await broker.inject({ projectId: ALPHA, workerId: WORKER, names: ['ALPHA_TOKEN'] });

    const beta = await createProjectFixture(base, BETA, {
      scripts: { test: 'node check.cjs' },
      files: {
        // Fails if it can see the variable that was injected for the other project.
        'check.cjs': 'process.exit(process.env.ALPHA_TOKEN ? 1 : 0);\n',
      },
    });

    const runtime = new LocalRuntime({
      root: base,
      workerId: WORKER,
      projects: [{ projectId: BETA, repositoryPath: beta.repositoryPath }],
    });
    const stack: StackProfile = {
      frontend: 'unknown',
      language: 'javascript',
      packageManager: 'npm',
      hosting: 'unknown',
      database: 'none',
      testRunners: ['vitest'],
      signals: [],
      confidence: 'low',
    };

    const execution = await runtime.runGate({
      projectId: BETA,
      workerId: WORKER,
      taskId: taskId('task_beta01'),
      gate: 'unit-tests',
      stack,
    });

    expect(execution.exitCode).toBe(0);
  });
});

describe('artifacts', () => {
  it('refuses a reference minted for another project', async () => {
    const base = await root();
    const store = new FileArtifactStore(join(base, 'artifacts'));
    const { ref } = await store.put({
      projectId: ALPHA,
      taskId: taskId('task_0001'),
      name: 'review.md',
      content: 'alpha report',
    });

    await expect(store.get({ projectId: BETA, ref })).rejects.toThrow(/belongs to/);
  });

  it('refuses path traversal in an artifact name', async () => {
    const base = await root();
    const store = new FileArtifactStore(join(base, 'artifacts'));
    await expect(
      store.put({
        projectId: ALPHA,
        taskId: taskId('task_0001'),
        name: '../../proj-beta/task_beta/review.md',
        content: 'x',
      }),
    ).rejects.toThrow();
  });

  it('lists only the asking project’s artifacts', async () => {
    const base = await root();
    const store = new FileArtifactStore(join(base, 'artifacts'));
    await store.put({ projectId: ALPHA, taskId: taskId('t1'), name: 'a.log', content: 'a' });
    await store.put({ projectId: BETA, taskId: taskId('t2'), name: 'b.log', content: 'b' });

    expect(await store.list({ projectId: ALPHA })).toEqual(['local://proj-alpha/t1/a.log']);
    expect(await store.list({ projectId: BETA })).toEqual(['local://proj-beta/t2/b.log']);
  });
});

describe('agent context', () => {
  it('projects one project’s events without any of another’s', async () => {
    const base = await root();
    const log = new JsonlEventLog(join(base, 'events.jsonl'));
    const orchestrator = new Orchestrator({
      log,
      clock: new SystemClock(),
      ids: new RandomIdGenerator(),
      runtime: new LocalRuntime({ root: base, workerId: WORKER, projects: [] }),
      agents: new ScriptedAgents(),
      identities: IDS,
      workerId: WORKER,
      stackFor: () => {
        throw new Error('not used');
      },
      workspaceRootFor,
      egressAllowlist: DEFAULT_WORKSPACE_HOSTS,
    });

    await orchestrator.createTask({
      projectId: ALPHA,
      milestone: 'M1',
      title: 'Alpha task',
      acceptanceCriteria: ['a'],
    });
    await orchestrator.createTask({
      projectId: BETA,
      milestone: 'M1',
      title: 'Beta task',
      acceptanceCriteria: ['b'],
    });

    const events = await log.read();
    const alpha = replayProject(events, String(ALPHA));

    expect(alpha.size).toBe(1);
    const only = [...alpha.values()][0];
    expect(only?.projectId).toBe(ALPHA);
    expect(JSON.stringify([...alpha.values()])).not.toContain(String(BETA));
    // And the reverse direction, so the filter is not accidentally passing everything.
    expect(replayProject(events, String(BETA)).size).toBe(1);
  });

  it('gives the agent a prompt that names no other project', async () => {
    const base = await root();
    const agents = new ScriptedAgents();
    const fixture = await createProjectFixture(base, ALPHA, {
      scripts: { typecheck: 'exit 0', build: 'exit 0', test: 'exit 0' },
    });
    const orchestrator = new Orchestrator({
      log: new JsonlEventLog(join(base, 'events.jsonl')),
      clock: new SystemClock(),
      ids: new RandomIdGenerator(),
      runtime: new LocalRuntime({
        root: base,
        workerId: WORKER,
        projects: [{ projectId: ALPHA, repositoryPath: fixture.repositoryPath }],
        defaultAllowedHosts: ['registry.npmjs.org'],
      }),
      agents,
      identities: IDS,
      workerId: WORKER,
      stackFor: () => ({
        frontend: 'react',
        language: 'typescript',
        packageManager: 'npm',
        hosting: 'unknown',
        database: 'none',
        testRunners: ['vitest'],
        signals: [],
        confidence: 'high',
      }),
      workspaceRootFor: (project) => join(base, String(project)),
      egressAllowlist: ['registry.npmjs.org'],
    });

    await orchestrator.createTask({
      projectId: ALPHA,
      milestone: 'M1',
      title: 'Alpha task',
      acceptanceCriteria: ['the thing exists'],
      requiredGates: ['typecheck'],
      maxAttempts: 1,
    });
    await orchestrator.runUntilIdle();

    const prompts = JSON.stringify(agents.prompts);
    expect(prompts).toContain('Alpha task');
    expect(prompts).not.toContain(String(BETA));
    // The prompt carries no filesystem path either: the workspace is the agent's cwd, not its data.
    expect(prompts).not.toContain(base);
  });
});

describe('a dispatched job carries no foreign context', () => {
  it('names only its own application, its own repository and its own workspace', async () => {
    const harness = await Harness.create();
    const alpha = await harness.register('alpha', 'alpha-app-prod', 'creativoatwork', 'alpha-repo');
    const beta = await harness.register('beta', 'beta-app-prod', 'creativoatwork', 'beta-repo');
    await harness.createTask(alpha);

    const worker = await harness.workerFor(alpha);
    const claim = await harness.dispatcher.claim(worker.worker, { requestId: 'r1' });
    if (claim.kind !== 'claimed') throw new Error('expected a job');

    const serialised = JSON.stringify(claim.job);
    expect(serialised).not.toContain(String(beta.id));
    expect(serialised).not.toContain('beta-app-prod');
    expect(serialised).not.toContain('beta-repo');
    expect(String(claim.job.applicationId)).toBe('alpha');
    expect(String(claim.job.cloudProjectId)).toBe('alpha-app-prod');

    // A job has exactly these fields. An allowlist is stronger than scanning for words: a field
    // added later has to be justified here, and no credential can ride along unnoticed.
    expect(Object.keys(claim.job).sort()).toEqual([
      'acceptanceCriteria',
      'applicationId',
      'attempt',
      'budget',
      'cloudProjectId',
      'egressAllowlist',
      'jobId',
      'leaseExpiresAt',
      'maxAttempts',
      'phase',
      'requiredGates',
      'taskId',
      'workspaceRoot',
    ]);

    // The workspace root is the application's own.
    expect(claim.job.workspaceRoot).toContain('alpha');
    expect(claim.job.workspaceRoot).not.toContain('beta');
  });
});

describe('the manifest is a record, not a claim', () => {
  it('only uses known statuses', () => {
    const allowed = ['enforced-local', 'emulator', 'partial-local', 'cloud-required'];
    for (const check of ISOLATION_CHECKS) expect(allowed).toContain(check.status);
  });

  it('gives every cloud-required check a milestone', () => {
    for (const check of CHECKS_BY_STATUS.cloudRequired) {
      expect(check.milestone, check.id).toBeDefined();
    }
  });

  it('points every exercised check at a test file that exists', () => {
    for (const check of ISOLATION_CHECKS) {
      if (check.status === 'cloud-required') continue;
      expect(existsSync(join(__dirname, '..', '..', check.evidence)), check.id).toBe(true);
    }
  });

  it('does not let a cloud-required check be described as enforced', () => {
    for (const check of CHECKS_BY_STATUS.cloudRequired) {
      expect(check.evidence.startsWith('none'), check.id).toBe(true);
    }
  });

  it('states an attack for every check', () => {
    for (const check of ISOLATION_CHECKS) expect(check.spec.length, check.id).toBeGreaterThan(20);
  });
});
