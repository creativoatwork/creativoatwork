/**
 * Local integration: the whole cycle against real processes, a real git repository and real files.
 *
 * This is the test that would have caught the classes of failure the unit suite cannot see — a gate
 * command that does not exist, a subprocess that inherits the worker's environment, a secret that
 * reaches the wrong project. The engine is unchanged; only the adapters under it are real.
 */

import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Orchestrator,
  branchName,
  projectId,
  taskId,
  type StackProfile,
  type Task,
} from '../../src/index.ts';
import { LocalRuntime } from '../../src/adapters/local-runtime.ts';
import { FileSecretBroker } from '../../src/adapters/file-secrets.ts';
import { FileArtifactStore } from '../../src/adapters/file-artifacts.ts';
import { JsonlEventLog } from '../../src/adapters/jsonl-log.ts';
import { RandomIdGenerator, SystemClock } from '../../src/adapters/system.ts';
import { createProjectFixture } from '../support/fixtures.ts';
import { IDS, ScriptedAgents, WORKER } from '../support/doubles.ts';

const PROJECT = projectId('proj-alpha');
const OTHER = projectId('proj-beta');

/** TypeScript + npm + vitest, which is what this repository actually is. */
const STACK: StackProfile = {
  frontend: 'react',
  language: 'typescript',
  packageManager: 'npm',
  hosting: 'unknown',
  database: 'none',
  testRunners: ['vitest'],
  signals: ['package.json', 'tsconfig.json'],
  confidence: 'high',
};

const GATES = ['typecheck', 'build', 'unit-tests', 'review', 'verification'] as const;

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dam-integration-'));
});

afterEach(() => {
  delete process.env.DAM_PARENT_ONLY;
});

async function engineFor(options: {
  readonly projects: readonly { projectId: typeof PROJECT; repositoryPath: string }[];
  readonly outputs?: readonly string[];
}) {
  const clock = new SystemClock();
  const log = new JsonlEventLog(join(root, 'events.jsonl'));
  const agents = new ScriptedAgents();
  const runtime = new LocalRuntime({
    root,
    workerId: WORKER,
    projects: options.projects,
    defaultAllowedHosts: ['registry.npmjs.org'],
  });
  const orchestrator = new Orchestrator({
    log,
    clock,
    ids: new RandomIdGenerator(),
    runtime,
    agents,
    identities: IDS,
    workerId: WORKER,
    stackFor: () => STACK,
    workspaceRootFor: (project) => join(root, String(project)),
    egressAllowlist: ['registry.npmjs.org'],
    leaseTtlMs: 60_000,
  });
  return { orchestrator, agents, log, runtime };
}

async function createTask(orchestrator: Orchestrator, project = PROJECT): Promise<Task> {
  return orchestrator.createTask({
    projectId: project,
    milestone: 'M1',
    title: 'Add the thing',
    acceptanceCriteria: ['the thing exists'],
    requiredGates: [...GATES],
    maxAttempts: 1,
  });
}

describe('the cycle against real processes', () => {
  it('completes a task when every real gate exits zero', async () => {
    const fixture = await createProjectFixture(root, PROJECT, {
      scripts: { typecheck: 'exit 0', build: 'exit 0', test: 'exit 0' },
    });
    const { orchestrator } = await engineFor({
      projects: [{ projectId: PROJECT, repositoryPath: fixture.repositoryPath }],
    });

    const task = await createTask(orchestrator);
    await orchestrator.runUntilIdle();

    const final = orchestrator.get(task.id);
    expect(final.state).toBe('succeeded');

    // The evidence must name the command that actually ran and its real exit code.
    const execution = final.gates.filter((gate) => gate.source === 'execution');
    expect(execution.map((gate) => gate.kind)).toEqual(['typecheck', 'build', 'unit-tests']);
    expect(execution.every((gate) => gate.evidence.exitCode === 0)).toBe(true);
    expect(execution.map((gate) => gate.evidence.command)).toEqual([
      'npm run typecheck',
      'npm run build',
      'npm test',
    ]);
  });

  it('suspends when a real gate exits non-zero, naming the command', async () => {
    const fixture = await createProjectFixture(root, PROJECT, {
      scripts: {
        typecheck: 'exit 0',
        build: 'exit 0',
        test: 'echo "expected 2 received 1"; exit 1',
      },
    });
    const { orchestrator } = await engineFor({
      projects: [{ projectId: PROJECT, repositoryPath: fixture.repositoryPath }],
    });

    const task = await createTask(orchestrator);
    await orchestrator.runUntilIdle();

    const final = orchestrator.get(task.id);
    expect(final.state).toBe('suspended');
    const unit = final.gates.find((gate) => gate.kind === 'unit-tests');
    expect(unit?.status).toBe('fail');
    expect(unit?.evidence.exitCode).toBe(1);
  });

  it('does not hand a project’s environment to the child process', async () => {
    // The child exits 1 if it can see a variable that exists only in this test process.
    process.env.DAM_PARENT_ONLY = 'leaked';
    const fixture = await createProjectFixture(root, PROJECT, {
      scripts: { typecheck: 'node check-parent.cjs', build: 'exit 0', test: 'exit 0' },
      files: {
        'check-parent.cjs': 'process.exit(process.env.DAM_PARENT_ONLY ? 1 : 0);\n',
      },
    });
    const { orchestrator } = await engineFor({
      projects: [{ projectId: PROJECT, repositoryPath: fixture.repositoryPath }],
    });

    const task = await createTask(orchestrator);
    await orchestrator.runUntilIdle();

    expect(orchestrator.get(task.id).state).toBe('succeeded');
    const typecheck = orchestrator.get(task.id).gates.find((gate) => gate.kind === 'typecheck');
    expect(typecheck?.evidence.exitCode).toBe(0);
  });

  it('injects a project’s own secret into its gates and nothing else', async () => {
    const broker = new FileSecretBroker(root);
    const secretDir = join(root, String(PROJECT), 'secrets');
    await mkdir(secretDir, { recursive: true });
    await writeFile(join(secretDir, 'API_KEY'), 's3cret\n', 'utf8');

    const injected = await broker.inject({
      projectId: PROJECT,
      workerId: WORKER,
      names: ['API_KEY'],
    });
    // No value crosses the boundary, only the name.
    expect(JSON.stringify(injected)).not.toContain('s3cret');

    const fixture = await createProjectFixture(root, PROJECT, {
      scripts: { typecheck: 'node check-secret.cjs', build: 'exit 0', test: 'exit 0' },
      files: {
        'check-secret.cjs': "process.exit(process.env.API_KEY === 's3cret' ? 0 : 1);\n",
      },
    });

    const { orchestrator } = await engineFor({
      projects: [{ projectId: PROJECT, repositoryPath: fixture.repositoryPath }],
    });
    const task = await createTask(orchestrator);
    await orchestrator.runUntilIdle();

    expect(orchestrator.get(task.id).state).toBe('succeeded');
  });

  it('refuses a gate for a project the runtime does not own', async () => {
    const fixture = await createProjectFixture(root, PROJECT, {
      scripts: { typecheck: 'exit 0', build: 'exit 0', test: 'exit 0' },
    });
    const runtime = new LocalRuntime({
      root,
      workerId: WORKER,
      projects: [{ projectId: PROJECT, repositoryPath: fixture.repositoryPath }],
    });

    await expect(
      runtime.runGate({
        projectId: OTHER,
        workerId: WORKER,
        taskId: taskId('task_x'),
        gate: 'typecheck',
        stack: STACK,
      }),
    ).rejects.toThrow(/No local project is registered/);
  });

  it('refuses a repository that sits outside the project sandbox', async () => {
    const outside = join(root, 'elsewhere');
    await mkdir(outside, { recursive: true });
    const runtime = new LocalRuntime({
      root,
      workerId: WORKER,
      projects: [{ projectId: PROJECT, repositoryPath: outside }],
    });

    await expect(
      runtime.prepareWorkspace({
        projectId: PROJECT,
        workerId: WORKER,
        taskId: taskId('task_x'),
        branch: branchName('dam/x'),
      }),
    ).rejects.toThrow(/outside the sandbox/);
  });
});

describe('durability across a restart', () => {
  it('replays the real log into an identical projection', async () => {
    const fixture = await createProjectFixture(root, PROJECT, {
      scripts: { typecheck: 'exit 0', build: 'exit 0', test: 'exit 0' },
    });
    const first = await engineFor({
      projects: [{ projectId: PROJECT, repositoryPath: fixture.repositoryPath }],
    });
    const task = await createTask(first.orchestrator);
    await first.orchestrator.runUntilIdle();

    const second = await engineFor({
      projects: [{ projectId: PROJECT, repositoryPath: fixture.repositoryPath }],
    });
    await second.orchestrator.load();

    expect(second.orchestrator.get(task.id)).toEqual(first.orchestrator.get(task.id));
    expect(second.orchestrator.get(task.id).state).toBe('succeeded');
  });

  it('writes every event to disk exactly once', async () => {
    const fixture = await createProjectFixture(root, PROJECT, {
      scripts: { typecheck: 'exit 0', build: 'exit 0', test: 'exit 0' },
    });
    const { orchestrator } = await engineFor({
      projects: [{ projectId: PROJECT, repositoryPath: fixture.repositoryPath }],
    });
    await createTask(orchestrator);
    await orchestrator.runUntilIdle();

    const raw = await readFile(join(root, 'events.jsonl'), 'utf8');
    const lines = raw.trim().split('\n');
    const ids = lines.map((line) => (JSON.parse(line) as { id: string }).id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('artifacts stay inside their project', () => {
  it('stores and retrieves within one project, and refuses another project’s reference', async () => {
    const store = new FileArtifactStore(join(root, 'artifacts'));
    const { ref } = await store.put({
      projectId: PROJECT,
      taskId: taskId('task_fixture01'),
      name: 'review.md',
      content: 'looks correct',
    });

    await expect(store.get({ projectId: PROJECT, ref })).resolves.toBe('looks correct');
    await expect(store.get({ projectId: OTHER, ref })).rejects.toThrow(/belongs to/);
    expect(await store.list({ projectId: OTHER })).toEqual([]);
  });
});
