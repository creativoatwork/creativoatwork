/**
 * Agent execution: resolution, timeouts, contract violations, independence, and the runner's
 * budget and accounting behaviour.
 *
 * The provider is a real child process executing a real script. That is deliberate: a timeout that
 * only a mock can trigger is not a timeout. `agent-slow.mjs` sleeps for five seconds and the test
 * waits about a hundred milliseconds to see it killed.
 */

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgentFailure,
  AgentRouter,
  CommandAgentExecutor,
  InMemoryUsageLedger,
  RoutedAgentRunner,
  SuspendingError,
  budgetPolicy,
  cloudProjectId,
  projectId,
  taskId,
  workerId,
  type AgentExecutor,
  type AgentInvocation,
  type AgentProviderId,
  type AgentRole,
  type ApplicationRecord,
  type ExecutionContext,
  type ProviderStatus,
} from '../src/index.ts';
import { UNPRICED } from '../src/budget/pricing.ts';
import { Harness, ALPHA_CLOUD } from './support/harness.ts';
import { ManualClock, STACK } from './support/doubles.ts';

const clock = new ManualClock();

const CONTEXT: ExecutionContext = {
  applicationId: projectId('alpha'),
  cloudProjectId: cloudProjectId(ALPHA_CLOUD),
  repository: { owner: 'creativoatwork', name: 'alpha-repo' },
  stack: STACK,
  workerId: workerId('worker-alpha'),
  workspaceRoot: '/srv/dam/alpha',
  egressAllowlist: ['registry.npmjs.org'],
  budget: { maxCostMicros: null, maxTokens: null, maxDurationMs: null, maxAttempts: 1 },
};

function invocation(overrides: Partial<AgentInvocation> = {}): AgentInvocation {
  return {
    role: 'developer',
    applicationId: projectId('alpha'),
    cloudProjectId: cloudProjectId(ALPHA_CLOUD),
    taskId: taskId('task_0001'),
    attempt: 1,
    prompt: { objective: 'do it', acceptanceCriteria: ['works'], requiredGates: ['typecheck'] },
    workspacePath: process.cwd(),
    timeoutMs: 5_000,
    context: CONTEXT,
    ...overrides,
  };
}

/** A minimal executor, for router tests that are about selection rather than execution. */
class StubExecutor implements AgentExecutor {
  readonly invocations = 0;
  constructor(
    readonly provider: AgentProviderId,
    readonly roles: readonly AgentRole[],
    private readonly available = true,
    private readonly detail = 'stub',
  ) {}

  async checkAvailability(): Promise<ProviderStatus> {
    return { available: this.available, detail: this.detail, checkedAt: clock.now() };
  }

  async invoke(): Promise<never> {
    throw new Error('StubExecutor does not execute');
  }
}

async function scriptedExecutor(
  source: string,
  options: { provider?: AgentProviderId; roles?: readonly AgentRole[]; env?: Record<string, string> } = {},
): Promise<{ executor: CommandAgentExecutor; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'dam-agent-'));
  const path = join(directory, 'agent.mjs');
  await writeFile(path, source, 'utf8');
  const executor = new CommandAgentExecutor({
    provider: options.provider ?? 'opencode-deepseek',
    roles: options.roles ?? ['developer'],
    model: 'test-model',
    binary: process.execPath,
    args: () => [path],
    clock,
    env: options.env ?? {},
    availabilityProbe: async () => ({ available: true, detail: 'probe', checkedAt: clock.now() }),
  });
  return { executor, path };
}

const OK_SCRIPT = `process.stdout.write(JSON.stringify({verdict:'approved',output:'ok',findings:[],changedFiles:[],artifactRef:'artifact://review/1',usage:{inputTokens:12,outputTokens:34,source:'provider-reported'}}));\n`;

describe('agent router', () => {
  it('resolves an available executor for a role', async () => {
    const router = new AgentRouter(
      [new StubExecutor('opencode-deepseek', ['developer'])],
      { clock },
    );
    const executor = await router.resolve('developer');
    expect(executor.provider).toBe('opencode-deepseek');
  });

  it('refuses a role with no registered executor', async () => {
    const router = new AgentRouter([new StubExecutor('opencode-deepseek', ['developer'])], { clock });
    await expect(router.resolve('reviewer')).rejects.toBeInstanceOf(AgentFailure);
  });

  it('refuses when every candidate is unavailable, naming them', async () => {
    const router = new AgentRouter(
      [new StubExecutor('codex', ['reviewer'], false, 'not installed')],
      { clock },
    );
    const failure = await router.resolve('reviewer').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentFailure);
    expect((failure as AgentFailure).code).toBe('provider-unavailable');
    expect((failure as AgentFailure).detail).toContain('not installed');
  });

  it('falls through to a second available candidate rather than failing', async () => {
    const router = new AgentRouter(
      [
        new StubExecutor('codex', ['reviewer'], false, 'down'),
        new StubExecutor('claude-code', ['reviewer'], true, 'up'),
      ],
      { clock },
    );
    expect((await router.resolve('reviewer')).provider).toBe('claude-code');
  });

  it('rejects two executors for the same provider', () => {
    expect(
      () =>
        new AgentRouter(
          [
            new StubExecutor('codex', ['reviewer']),
            new StubExecutor('codex', ['security']),
          ],
          { clock },
        ),
    ).toThrow(/Duplicate executor/);
  });

  it('refuses a reviewer that is the implementer', async () => {
    // A same-provider pair cannot even be assembled: the router rejects two executors per provider,
    // which removes the configuration in which self-review would be possible.
    expect(
      () =>
        new AgentRouter(
          [
            new StubExecutor('opencode-deepseek', ['developer']),
            new StubExecutor('opencode-deepseek', ['reviewer']),
          ],
          { clock },
        ),
    ).toThrow(/Duplicate executor/);

    const router = new AgentRouter(
      [new StubExecutor('opencode-deepseek', ['developer']), new StubExecutor('codex', ['reviewer'])],
      { clock },
    );
    expect(() => router.assertIndependentReview('opencode-deepseek', 'opencode-deepseek')).toThrow(
      AgentFailure,
    );
  });

  it('refuses QA tooling as an independent reviewer', async () => {
    const router = new AgentRouter([new StubExecutor('qa-tooling', ['qa'])], { clock });
    expect(() => router.assertIndependentReview('opencode-deepseek', 'qa-tooling')).toThrow(
      /not independent/,
    );
  });

  it('accepts a different vendor as reviewer', async () => {
    const router = new AgentRouter([new StubExecutor('codex', ['reviewer'])], { clock });
    expect(() => router.assertIndependentReview('opencode-deepseek', 'codex')).not.toThrow();
  });
});

describe('command executor', () => {
  it('parses a conforming answer and reports usage', async () => {
    const { executor } = await scriptedExecutor(OK_SCRIPT);
    const result = await executor.invoke(invocation(), new AbortController().signal);

    expect(result.verdict).toBe('approved');
    expect(result.artifactRef).toBe('artifact://review/1');
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 34, source: 'provider-reported' });
    expect(result.provider).toBe('opencode-deepseek');
  });

  it('treats a provider that reports nothing as unreported, not as zero cost', async () => {
    const { executor } = await scriptedExecutor(
      `process.stdout.write(JSON.stringify({verdict:'n/a',output:'done',
        usage:{inputTokens:0,outputTokens:0,source:'provider-reported'}}));`,
    );
    const result = await executor.invoke(invocation(), new AbortController().signal);
    expect(result.usage.source).toBe('unreported');
  });

  it('fails on a non-zero exit and keeps stderr', async () => {
    const { executor } = await scriptedExecutor(
      `process.stderr.write('model exploded'); process.exit(3);`,
    );
    const failure = await executor.invoke(invocation(), new AbortController().signal).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AgentFailure);
    expect((failure as AgentFailure).code).toBe('provider-error');
    expect((failure as AgentFailure).detail).toContain('model exploded');
    expect((failure as AgentFailure).retryable).toBe(true);
  });

  it('refuses output that is not the agreed JSON', async () => {
    const { executor } = await scriptedExecutor(`console.log('looks good to me');`);
    const failure = await executor
      .invoke(invocation(), new AbortController().signal)
      .catch((error: unknown) => error);
    expect((failure as AgentFailure).code).toBe('provider-contract-violation');
    expect((failure as AgentFailure).retryable).toBe(false);
  });

  it('refuses an unknown verdict', async () => {
    const { executor } = await scriptedExecutor(
      `process.stdout.write(JSON.stringify({verdict:'maybe',output:'x'}));`,
    );
    const failure = await executor
      .invoke(invocation(), new AbortController().signal)
      .catch((error: unknown) => error);
    expect((failure as AgentFailure).code).toBe('provider-contract-violation');
  });

  it('kills a provider that exceeds its timeout', async () => {
    const { executor } = await scriptedExecutor(
      `await new Promise((resolve) => setTimeout(resolve, 5000));\n${OK_SCRIPT}`,
    );
    const started = Date.now();
    const failure = await executor
      .invoke(invocation({ timeoutMs: 200 }), new AbortController().signal)
      .catch((error: unknown) => error);
    const elapsed = Date.now() - started;

    expect((failure as AgentFailure).code).toBe('provider-timeout');
    expect((failure as AgentFailure).retryable).toBe(true);
    expect(elapsed).toBeLessThan(4_000);
  });

  it('kills the whole process group, so a grandchild cannot outlive the timeout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dam-agent-group-'));
    const pidFile = join(directory, 'grandchild.pid');
    const { executor } = await scriptedExecutor(
      `import { spawn } from 'node:child_process';
       import { writeFileSync } from 'node:fs';
       const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
       writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
       await new Promise((resolve) => setTimeout(resolve, 60000));`,
    );

    const failure = await executor
      .invoke(invocation({ timeoutMs: 800 }), new AbortController().signal)
      .catch((error: unknown) => error);
    expect((failure as AgentFailure).code).toBe('provider-timeout');

    const { readFileSync, existsSync } = await import('node:fs');

    // The pid file is written by the child after Node starts, which can take longer than the timeout
    // on a loaded machine. Poll for it rather than assuming a fixed delay.
    const fileDeadline = Date.now() + 5_000;
    while (!existsSync(pidFile) && Date.now() < fileDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(existsSync(pidFile)).toBe(true);

    const grandchild = Number(readFileSync(pidFile, 'utf8').trim());

    /**
     * Poll instead of sleeping a fixed interval.
     *
     * The executor sends SIGTERM at the timeout and SIGKILL a second later, so a fixed sleep either
     * races the backstop or waits far longer than necessary. Polling makes the test measure the
     * property — the grandchild dies — rather than the timing of an implementation detail.
     */
    const deathDeadline = Date.now() + 10_000;
    let alive = true;
    while (Date.now() < deathDeadline) {
      try {
        process.kill(grandchild, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(alive).toBe(false);
  });

  it('aborts when the caller’s signal fires', async () => {
    const { executor } = await scriptedExecutor(
      `await new Promise((resolve) => setTimeout(resolve, 5000));`,
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    const failure = await executor
      .invoke(invocation({ timeoutMs: 10_000 }), controller.signal)
      .catch((error: unknown) => error);
    expect((failure as AgentFailure).code).toBe('provider-timeout');
  });

  it('does not pass the platform environment to the provider', async () => {
    process.env.DAM_PARENT_ONLY = 'leaked';
    const { executor } = await scriptedExecutor(
      `if (process.env.DAM_PARENT_ONLY) process.exit(9);\n${OK_SCRIPT}`,
    );
    const result = await executor.invoke(invocation(), new AbortController().signal);
    expect(result.verdict).toBe('approved');
    delete process.env.DAM_PARENT_ONLY;
  });

  it('reports availability from its probe', async () => {
    const { executor } = await scriptedExecutor(OK_SCRIPT);
    expect((await executor.checkAvailability()).available).toBe(true);
  });
});

describe('the routed runner', () => {
  async function setup(options: {
    executor: AgentExecutor;
    maxTokens?: number | null;
    application?: ApplicationRecord;
  }): Promise<{
    runner: RoutedAgentRunner;
    ledger: InMemoryUsageLedger;
    application: ApplicationRecord;
  }> {
    const harness = await Harness.create();
    const application =
      options.application ??
      (await harness.register('alpha', ALPHA_CLOUD, 'creativoatwork', 'alpha-repo'));
    const ledger = new InMemoryUsageLedger();
    const router = new AgentRouter([options.executor], { clock });
    const runner = new RoutedAgentRunner({
      router,
      ledger,
      policy: budgetPolicy({
        pricing: UNPRICED,
        perTask: options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
      }),
      applications: harness.applications,
      clock,
      ids: { next: (prefix) => `${prefix}_${Math.random().toString(36).slice(2, 8)}` },
      defaultTimeoutMs: 5_000,
      workspaceRootFor: (id) => `/srv/dam/${String(id)}`,
      egressAllowlist: ['registry.npmjs.org'],
    });
    return { runner, ledger, application };
  }

  function request(application: ApplicationRecord) {
    return {
      role: 'developer' as const,
      projectId: application.id,
      taskId: taskId('task_0001'),
      workerId: workerId('worker-alpha'),
      attempt: 1,
      workspace: {
        projectId: application.id,
        workerId: workerId('worker-alpha'),
        // A real directory: the executor spawns with this as its cwd, and ENOENT here would look
        // like a missing provider rather than a missing fixture.
        path: process.cwd(),
        branch: 'dam/task_0001' as never,
        writable: true,
        allowedHosts: ['registry.npmjs.org'],
      },
      prompt: { objective: 'do it', acceptanceCriteria: ['works'], requiredGates: ['typecheck' as const] },
    };
  }

  it('records exactly one usage row per invocation', async () => {
    const { executor } = await scriptedExecutor(OK_SCRIPT);
    const { runner, ledger, application } = await setup({ executor });

    const response = await runner.invoke(request(application));
    expect(response.verdict).toBe('approved');

    const rows = await ledger.rows({ applicationId: application.id });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.role).toBe('developer');
    expect(rows[0]?.outcome).toBe('ok');
    expect(rows[0]?.usageSource).toBe('provider-reported');
  });

  it('records a failed call too, so a correction loop can be costed', async () => {
    const { executor } = await scriptedExecutor(`process.exit(2);`);
    const { runner, ledger, application } = await setup({ executor });

    await expect(runner.invoke(request(application))).rejects.toBeInstanceOf(AgentFailure);
    const rows = await ledger.rows({ applicationId: application.id });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('failed');
  });

  it('suspends when the provider is unavailable instead of burning attempts', async () => {
    const { runner, application } = await setup({
      executor: new StubExecutor('opencode-deepseek', ['developer'], false, 'not installed'),
    });

    const failure = await runner.invoke(request(application)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SuspendingError);
    expect((failure as SuspendingError).reason).toBe('provider-unavailable');
  });

  it('refuses the call outright when the task is already at its ceiling', async () => {
    const { executor } = await scriptedExecutor(OK_SCRIPT);
    const { runner, ledger, application } = await setup({ executor, maxTokens: 10 });

    // A previous attempt already spent the budget.
    await ledger.record({
      id: 'seed',
      at: clock.now(),
      applicationId: application.id,
      taskId: taskId('task_0001'),
      role: 'developer',
      provider: 'opencode-deepseek',
      model: 'test-model',
      inputTokens: 6,
      outputTokens: 6,
      durationMs: 10,
      costMicros: null,
      pricingVersion: 'unpriced-0',
      usageSource: 'provider-reported',
      outcome: 'ok',
    });

    const failure = await runner.invoke(request(application)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SuspendingError);
    expect((failure as SuspendingError).reason).toBe('budget-exhausted');
    // The provider was never invoked, so no further spend was recorded.
    expect(await ledger.rows({ applicationId: application.id })).toHaveLength(1);
  });

  it('refuses to spend again once the task is at its ceiling', async () => {
    const { executor } = await scriptedExecutor(
      `process.stdout.write(JSON.stringify({verdict:'n/a',output:'ok',
        usage:{inputTokens:8,outputTokens:8,source:'provider-reported'}}));`,
    );
    const { runner, ledger, application } = await setup({ executor, maxTokens: 16 });

    // The first call fits and is recorded; it also reaches the ceiling exactly.
    const first = await runner.invoke(request(application)).catch((error: unknown) => error);
    expect(first).toBeInstanceOf(SuspendingError);
    expect(await ledger.rows({ applicationId: application.id })).toHaveLength(1);

    // The next call is refused before the provider is asked, so nothing more is spent.
    const second = await runner.invoke(request(application)).catch((error: unknown) => error);
    expect(second).toBeInstanceOf(SuspendingError);
    expect((second as SuspendingError).detail).toContain('ceiling');
    expect(await ledger.rows({ applicationId: application.id })).toHaveLength(1);
  });

  it('refuses to run for an application that is not registered', async () => {
    const { executor } = await scriptedExecutor(OK_SCRIPT);
    const { runner, application } = await setup({ executor });
    const foreign = { ...application, id: projectId('missing') };

    const failure = await runner.invoke(request(foreign)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SuspendingError);
    expect((failure as SuspendingError).reason).toBe('application-not-found');
  });
});
