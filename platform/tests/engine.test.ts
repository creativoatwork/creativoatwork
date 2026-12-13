import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  JsonlEventLog,
  Orchestrator,
  branchForTask,
  projectId,
  workerId,
  type EventLog,
  type Task,
  type TaskState,
} from '../src/index.ts';
import {
  FakeRuntime,
  IDS,
  ManualClock,
  MemoryEventLog,
  STACK,
  ScriptedAgents,
  SequentialIds,
  WORKER,
  approvedResponse,
  rejectedResponse,
} from './support/doubles.ts';

const PROJECT = projectId('proj-alpha');
const OTHER_PROJECT = projectId('proj-beta');

function build(options: {
  clock?: ManualClock;
  log?: EventLog;
  runtime?: FakeRuntime;
  agents?: ScriptedAgents;
  workerId?: ReturnType<typeof workerId>;
} = {}) {
  const clock = options.clock ?? new ManualClock();
  const log = options.log ?? new MemoryEventLog();
  const runtime = options.runtime ?? new FakeRuntime();
  const agents = options.agents ?? new ScriptedAgents();
  const orchestrator = new Orchestrator({
    log,
    clock,
    ids: new SequentialIds(),
    runtime,
    agents,
    identities: IDS,
    workerId: options.workerId ?? WORKER,
    leaseTtlMs: 60_000,
    stackFor: () => STACK,
  });
  return { orchestrator, clock, log, runtime, agents };
}

const timeline = (outcomes: readonly { kind: string; to?: TaskState }[]): string[] =>
  outcomes.map((outcome) => (outcome.kind === 'advanced' ? String(outcome.to) : 'idle'));

async function createTask(orchestrator: Orchestrator, overrides: Partial<Parameters<Orchestrator['createTask']>[0]> = {}): Promise<Task> {
  return orchestrator.createTask({
    projectId: PROJECT,
    milestone: 'M1',
    title: 'Add the thing',
    acceptanceCriteria: ['the thing exists', 'tests cover it'],
    ...overrides,
  });
}

describe('the development cycle', () => {
  it('drives a task from pending to succeeded through every phase', async () => {
    const { orchestrator, agents } = build();
    const task = await createTask(orchestrator);

    const outcomes = await orchestrator.runUntilIdle();

    expect(timeline(outcomes)).toEqual([
      'ready',
      'testing',
      'reviewing',
      'verifying',
      'gating',
      'succeeded',
      'idle',
    ]);
    expect(orchestrator.get(task.id).state).toBe('succeeded');
    expect(orchestrator.get(task.id).attempt).toBe(1);
    expect(agents.count('developer')).toBe(1);
    expect(agents.count('reviewer')).toBe(1);
    expect(agents.count('verifier')).toBe(1);
  });

  it('emits a continuous chain of transitions', async () => {
    const { orchestrator } = build();
    await createTask(orchestrator);
    const outcomes = await orchestrator.runUntilIdle();

    const advanced = outcomes.filter((outcome) => outcome.kind === 'advanced');
    for (let index = 1; index < advanced.length; index += 1) {
      const previous = advanced[index - 1];
      const current = advanced[index];
      if (!previous || !current) throw new Error('unreachable');
      expect(current.from).toBe(previous.to);
    }
  });

  it('does not complete a task whose execution gate failed', async () => {
    const { orchestrator, runtime } = build();
    runtime.setGate('unit-tests', { exitCode: 1, output: '2 tests failed' });
    const task = await createTask(orchestrator, { maxAttempts: 1 });

    await orchestrator.runUntilIdle();

    const final = orchestrator.get(task.id);
    expect(final.state).toBe('suspended');
    expect(final.blocker?.reason).toBe('gates-not-satisfied');
    expect(final.blocker?.detail).toContain('unit-tests');
  });

  it('records a skipped gate as unsatisfied, not as a pass', async () => {
    const { orchestrator, runtime } = build();
    runtime.removeGate('isolation');
    const task = await createTask(orchestrator, { maxAttempts: 1 });

    await orchestrator.runUntilIdle();

    const final = orchestrator.get(task.id);
    expect(final.state).toBe('suspended');
    const isolation = final.gates.find((gate) => gate.kind === 'isolation');
    expect(isolation?.status).toBe('skipped');
    expect(isolation?.evidence.executed).toBe(false);
  });

  it('sends a rejected review back for correction, then accepts the fix', async () => {
    const agents = new ScriptedAgents().script(
      'reviewer',
      rejectedResponse('no error handling'),
      approvedResponse(),
    );
    const { orchestrator } = build({ agents });
    const task = await createTask(orchestrator, { maxAttempts: 2 });

    const outcomes = await orchestrator.runUntilIdle();

    expect(timeline(outcomes)).toEqual([
      'ready',
      'testing',
      'reviewing',
      'ready',
      'testing',
      'reviewing',
      'verifying',
      'gating',
      'succeeded',
      'idle',
    ]);
    const final = orchestrator.get(task.id);
    expect(final.state).toBe('succeeded');
    expect(final.attempt).toBe(2);
    expect(agents.count('reviewer')).toBe(2);
  });

  it('tells the implementer what failed when it corrects', async () => {
    const agents = new ScriptedAgents().script('reviewer', rejectedResponse('missing tests'), approvedResponse());
    const { orchestrator } = build({ agents });
    await createTask(orchestrator, { maxAttempts: 2 });
    await orchestrator.runUntilIdle();

    const developerRequests = agents.requests.filter((request) => request.role === 'developer');
    expect(developerRequests).toHaveLength(2);
    expect(developerRequests[0]?.prompt.correction).toBeUndefined();
    expect(developerRequests[1]?.prompt.correction).toMatchObject({ gates: ['review'] });
    expect(developerRequests[1]?.prompt.correction?.detail).toContain('missing tests');
  });

  it('suspends a task that exhausts its attempts, without losing the reason', async () => {
    const agents = new ScriptedAgents().script(
      'reviewer',
      rejectedResponse('still wrong'),
      rejectedResponse('still wrong'),
    );
    const { orchestrator } = build({ agents });
    const task = await createTask(orchestrator, { maxAttempts: 1 });

    await orchestrator.runUntilIdle();

    const final = orchestrator.get(task.id);
    expect(final.state).toBe('suspended');
    expect(final.attempt).toBe(1);
    expect(final.blocker?.detail).toContain('still wrong');
  });

  it('does not accept an approval that cites no artifact', async () => {
    const agents = new ScriptedAgents().script(
      'reviewer',
      approvedResponse(null),
      approvedResponse('artifact://review/2'),
    );
    const { orchestrator } = build({ agents });
    const task = await createTask(orchestrator, { maxAttempts: 2 });

    await orchestrator.runUntilIdle();

    expect(orchestrator.get(task.id).state).toBe('succeeded');
    expect(orchestrator.get(task.id).attempt).toBe(2);
    const reviews = orchestrator.get(task.id).gates.filter((gate) => gate.kind === 'review');
    expect(reviews[0]?.status).toBe('fail');
    expect(reviews[1]?.status).toBe('pass');
  });
});

describe('separation of duties', () => {
  it('refuses an engine whose reviewer is its implementer', () => {
    expect(
      () =>
        new Orchestrator({
          log: new MemoryEventLog(),
          clock: new ManualClock(),
          ids: new SequentialIds(),
          runtime: new FakeRuntime(),
          agents: new ScriptedAgents(),
          identities: { ...IDS, reviewer: IDS.developer },
          workerId: WORKER,
          stackFor: () => STACK,
        }),
    ).toThrow(/IDENTITY_COLLISION|distinct identities/);
  });

  it('refuses a gate result the implementer recorded for itself', async () => {
    const { orchestrator } = build();
    const task = await createTask(orchestrator);
    await orchestrator.tick(); // ready
    await orchestrator.tick(); // implemented → testing

    await expect(
      orchestrator.recordGateResult(task.id, {
        kind: 'verification',
        status: 'pass',
        source: 'verification',
        actorId: IDS.developer,
        at: '2026-01-01T09:00:00.000Z',
        evidence: {
          executed: true,
          command: null,
          exitCode: null,
          summary: 'I checked my own work',
          artifactRef: 'artifact://self',
        },
      }),
    ).rejects.toThrow(/SELF_APPROVAL_REJECTED|may not record/);
  });

  it('accepts a gate result recorded by a different actor', async () => {
    const { orchestrator } = build();
    const task = await createTask(orchestrator);
    await orchestrator.tick();
    await orchestrator.tick();

    await expect(
      orchestrator.recordGateResult(task.id, {
        kind: 'security',
        status: 'pass',
        source: 'execution',
        actorId: IDS.security,
        at: '2026-01-01T09:00:00.000Z',
        evidence: {
          executed: true,
          command: 'npm audit',
          exitCode: 0,
          summary: 'no advisories',
          artifactRef: 'artifact://audit/1',
        },
      }),
    ).resolves.toBeUndefined();
  });
});

describe('project isolation at the workspace boundary', () => {
  it('stops before invoking the agent if the runtime returns another project’s workspace', async () => {
    const runtime = new FakeRuntime();
    runtime.workspaceProject = OTHER_PROJECT;
    const log = new MemoryEventLog();
    const agents = new ScriptedAgents();
    const { orchestrator } = build({ runtime, log, agents });

    const task = await createTask(orchestrator);
    await orchestrator.tick(); // pending → ready
    await orchestrator.tick(); // implementation: scope check fails

    const final = orchestrator.get(task.id);
    expect(final.state).toBe('suspended');
    expect(final.blocker?.reason).toBe('workspace-scope-violation');
    // The agent must not have run at all: the boundary is checked before the model is invoked.
    expect(agents.count('developer')).toBe(0);

    const events = await log.read();
    const denial = events.find((event) => event.type === 'security.denied');
    expect(denial).toBeDefined();
    if (denial && denial.type === 'security.denied') {
      expect(denial.reason).toBe('cross-project');
      expect(denial.resource).toContain(String(OTHER_PROJECT));
    }
  });

  it('proceeds normally when the runtime honours the project scope', async () => {
    const { orchestrator, agents } = build();
    const task = await createTask(orchestrator);
    await orchestrator.runUntilIdle();
    expect(orchestrator.get(task.id).state).toBe('succeeded');
    expect(agents.count('developer')).toBe(1);
  });
});

describe('durability and recovery', () => {
  async function persistentLog(): Promise<JsonlEventLog> {
    const directory = await mkdtemp(join(tmpdir(), 'dam-engine-'));
    return new JsonlEventLog(join(directory, 'events.jsonl'));
  }

  it('resumes a task that was interrupted mid-implementation', async () => {
    const log = await persistentLog();
    const clock = new ManualClock();
    const first = build({ log, clock });

    const task = await createTask(first.orchestrator);
    await first.orchestrator.tick(); // pending → ready
    // The attempt starts, then the worker dies before reporting anything.
    await log.append({
      type: 'task.implement.started',
      at: clock.now(),
      projectId: PROJECT,
      taskId: task.id,
      attempt: 1,
      implementer: IDS.developer,
      lease: {
        workerId: WORKER,
        acquiredAt: clock.now(),
        expiresAt: new Date(Date.parse(clock.now()) + 60_000).toISOString(),
      },
      branch: branchForTask(task.id),
    });

    const agents = new ScriptedAgents();
    const second = build({ log, clock, agents });
    await second.orchestrator.load();

    const interrupted = second.orchestrator.get(task.id);
    expect(interrupted.state).toBe('implementing');
    expect(interrupted.attempt).toBe(1);

    clock.advance(1_000);
    await second.orchestrator.runUntilIdle();

    const final = second.orchestrator.get(task.id);
    expect(final.state).toBe('succeeded');
    // The interrupted attempt is not refunded: it consumed compute, and the workspace may be dirty.
    expect(final.attempt).toBe(1);
    expect(agents.count('developer')).toBe(1);
  });

  it('reclaims a task whose worker stopped heartbeating', async () => {
    const log = await persistentLog();
    const clock = new ManualClock();
    const first = build({ log, clock });
    const task = await createTask(first.orchestrator);
    await first.orchestrator.tick();
    await log.append({
      type: 'task.implement.started',
      at: clock.now(),
      projectId: PROJECT,
      taskId: task.id,
      attempt: 1,
      implementer: IDS.developer,
      lease: {
        workerId: WORKER,
        acquiredAt: clock.now(),
        expiresAt: new Date(Date.parse(clock.now()) + 5_000).toISOString(),
      },
      branch: branchForTask(task.id),
    });

    clock.advance(10_000);
    const second = build({ log, clock });
    const report = await second.orchestrator.recover();

    expect(report.expiredLeases).toEqual([task.id]);
    expect(second.orchestrator.get(task.id).lease).toBeNull();
    expect(second.orchestrator.get(task.id).state).toBe('implementing');
  });

  it('rebuilds identical state from the log alone', async () => {
    const log = await persistentLog();
    const first = build({ log });
    const task = await createTask(first.orchestrator);
    await first.orchestrator.tick();
    await first.orchestrator.tick();

    const replay = build({ log });
    await replay.orchestrator.load();
    expect(replay.orchestrator.get(task.id)).toEqual(first.orchestrator.get(task.id));
  });
});

describe('scheduling across tasks', () => {
  it('continues with an independent task after one is suspended', async () => {
    const { orchestrator, runtime } = build();
    runtime.setGate('e2e', { exitCode: 1, output: 'browser suite failed' });

    const fragile = await orchestrator.createTask({
      projectId: PROJECT,
      milestone: 'M1',
      title: 'Fragile task',
      acceptanceCriteria: ['works'],
      requiredGates: ['build', 'e2e', 'review', 'verification'],
      maxAttempts: 1,
    });
    const healthy = await orchestrator.createTask({
      projectId: PROJECT,
      milestone: 'M1',
      title: 'Healthy task',
      acceptanceCriteria: ['works'],
      requiredGates: ['build', 'review', 'verification'],
    });

    await orchestrator.runUntilIdle();

    expect(orchestrator.get(fragile.id).state).toBe('suspended');
    expect(orchestrator.get(healthy.id).state).toBe('succeeded');
  });

  it('keeps a dependent task pending while its dependency is suspended', async () => {
    const { orchestrator, runtime } = build();
    runtime.setGate('e2e', { exitCode: 1 });

    const blocker = await orchestrator.createTask({
      projectId: PROJECT,
      milestone: 'M1',
      title: 'Blocker',
      acceptanceCriteria: ['works'],
      requiredGates: ['e2e', 'review', 'verification'],
      maxAttempts: 1,
    });
    const dependent = await orchestrator.createTask({
      projectId: PROJECT,
      milestone: 'M2',
      title: 'Dependent',
      acceptanceCriteria: ['works'],
      dependsOn: [blocker.id],
    });

    await orchestrator.runUntilIdle();

    expect(orchestrator.get(blocker.id).state).toBe('suspended');
    expect(orchestrator.get(dependent.id).state).toBe('pending');
    expect(orchestrator.get(dependent.id).attempt).toBe(0);
  });

  it('advances a dependent task once its dependency succeeds', async () => {
    const { orchestrator } = build();
    const first = await createTask(orchestrator, { title: 'First', milestone: 'M1' });
    const second = await createTask(orchestrator, {
      title: 'Second',
      milestone: 'M2',
      dependsOn: [first.id],
    });

    await orchestrator.runUntilIdle();

    expect(orchestrator.get(first.id).state).toBe('succeeded');
    expect(orchestrator.get(second.id).state).toBe('succeeded');
    expect(orchestrator.get(second.id).attempt).toBe(1);
  });

  it('never runs two projects under one task id', async () => {
    const { orchestrator } = build();
    const alpha = await createTask(orchestrator, { title: 'Alpha' });
    const beta = await orchestrator.createTask({
      projectId: OTHER_PROJECT,
      milestone: 'M1',
      title: 'Beta',
      acceptanceCriteria: ['works'],
    });

    expect(String(alpha.projectId)).toBe('proj-alpha');
    expect(String(beta.projectId)).toBe('proj-beta');
    expect(alpha.id).not.toBe(beta.id);
    expect(orchestrator.get(beta.id).projectId).toBe(OTHER_PROJECT);
  });
});
