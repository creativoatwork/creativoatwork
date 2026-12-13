/**
 * Safe shutdown.
 *
 * The rule under test: nothing irreversible happens before the work is durable, and a failed
 * verification leaves the VM running.
 */

import { describe, expect, it } from 'vitest';
import { safeShutdown, type ShutdownSteps } from '../src/index.ts';

interface Fixture {
  readonly calls: string[];
  readonly steps: ShutdownSteps;
}

function makeSteps(overrides: Partial<ShutdownSteps> = {}): Fixture {
  const calls: string[] = [];
  const base: ShutdownSteps = {
    stopAccepting: async () => {
      calls.push('stop-accepting');
    },
    activeExecution: async () => {
      calls.push('active-check');
      return null;
    },
    waitForCompletion: async () => {
      calls.push('completion-wait');
      return 'completed';
    },
    requestInterruption: async () => {
      calls.push('interruption');
    },
    persistState: async () => {
      calls.push('persist-state');
    },
    persistCheckpoints: async () => {
      calls.push('persist-checkpoints');
    },
    persistGit: async () => {
      calls.push('persist-git');
    },
    persistArtifacts: async () => {
      calls.push('persist-artifacts');
    },
    verifyPersistence: async () => {
      calls.push('verification');
      return true;
    },
    terminateAgents: async () => {
      calls.push('terminate-agents');
    },
    stopVm: async () => {
      calls.push('stop-vm');
    },
  };
  return { calls, steps: { ...base, ...overrides } };
}

describe('the ordered shutdown', () => {
  it('persists, verifies, terminates and stops — in that order', async () => {
    const { calls, steps } = makeSteps();
    const report = await safeShutdown(steps, { graceMs: 1_000 });

    expect(report.ok).toBe(true);
    expect(report.vmStopRequested).toBe(true);
    expect(calls).toEqual([
      'stop-accepting',
      'active-check',
      'persist-state',
      'persist-checkpoints',
      'persist-git',
      'persist-artifacts',
      'verification',
      'terminate-agents',
      'stop-vm',
    ]);
  });

  it('waits for an active execution and does not interrupt it when it finishes in time', async () => {
    const { calls, steps } = makeSteps({
      activeExecution: async () => ({ taskId: 'task_0001' }),
    });
    const report = await safeShutdown(steps, { graceMs: 60_000 });

    expect(report.ok).toBe(true);
    expect(report.hadActiveExecution).toBe(true);
    expect(calls).toContain('completion-wait');
    expect(calls).not.toContain('interruption');
  });

  it('requests interruption when the grace period expires', async () => {
    const { calls, steps } = makeSteps({
      activeExecution: async () => ({ taskId: 'task_0001' }),
      waitForCompletion: async () => 'timeout',
    });
    const report = await safeShutdown(steps, { graceMs: 10 });

    expect(report.ok).toBe(true);
    expect(calls).toContain('interruption');
    expect(calls.indexOf('interruption')).toBeLessThan(
      calls.indexOf('persist-state'),
    );
  });
});

describe('a shutdown that cannot persist is not a shutdown', () => {
  it('does not stop the VM when checkpoint persistence fails', async () => {
    const { calls, steps } = makeSteps({
      persistCheckpoints: async () => {
        throw new Error('checkpoint store unavailable');
      },
    });
    const report = await safeShutdown(steps, { graceMs: 1_000 });

    expect(report.ok).toBe(false);
    expect(report.failedAt).toBe('persist-checkpoints');
    expect(report.detail).toContain('checkpoint store unavailable');
    expect(report.vmStopRequested).toBe(false);
    expect(calls).not.toContain('terminate-agents');
    expect(calls).not.toContain('stop-vm');
  });

  it('does not stop the VM when verification returns false', async () => {
    const { calls, steps } = makeSteps({ verifyPersistence: async () => false });
    const report = await safeShutdown(steps, { graceMs: 1_000 });

    expect(report.ok).toBe(false);
    expect(report.failedAt).toBe('verification');
    expect(report.detail).toContain('left running');
    expect(calls).not.toContain('stop-vm');
  });

  it('does not stop the VM when verification throws', async () => {
    const { calls, steps } = makeSteps({
      verifyPersistence: async () => {
        throw new Error('cannot read back');
      },
    });
    const report = await safeShutdown(steps, { graceMs: 1_000 });
    expect(report.ok).toBe(false);
    expect(calls).not.toContain('stop-vm');
  });

  it('does not stop the VM when git persistence fails, and says which step', async () => {
    const { calls, steps } = makeSteps({
      persistGit: async () => {
        throw new Error('push rejected');
      },
    });
    const report = await safeShutdown(steps, { graceMs: 1_000 });
    expect(report.failedAt).toBe('persist-git');
    expect(calls).toContain('persist-checkpoints');
    expect(calls).not.toContain('stop-vm');
  });

  it('reports a failed VM stop rather than a clean shutdown', async () => {
    const { steps } = makeSteps({
      stopVm: async () => {
        throw new Error('instance busy');
      },
    });
    const report = await safeShutdown(steps, { graceMs: 1_000 });
    expect(report.ok).toBe(false);
    expect(report.failedAt).toBe('stop-vm');
    // Everything before it did happen, which is what makes the retry cheap.
    expect(report.completed).toContain('verification');
  });

  it('stops before persisting if the worker cannot even stop accepting work', async () => {
    const { calls, steps } = makeSteps({
      stopAccepting: async () => {
        throw new Error('dispatcher unreachable');
      },
    });
    const report = await safeShutdown(steps, { graceMs: 1_000 });
    expect(report.failedAt).toBe('stop-accepting');
    expect(calls).not.toContain('persist-state');
  });
});
