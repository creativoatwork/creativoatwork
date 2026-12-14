/**
 * The supervisor: the only code that may power a VM on or off.
 *
 * The requirement this file exists to prove: dispatch asks to run work, the supervisor may start the
 * VM, but a manual stop is never undone by that path.
 */

import { describe, expect, it } from 'vitest';
import {
  InMemoryLifecycleStore,
  WorkerSupervisor,
  projectId,
  taskId,
  type FleetPolicy,
  type ProjectId,
  type ShutdownSteps,
  type StartOutcome,
  type SupervisorAlert,
  type VmController,
} from '../src/index.ts';
import { ManualClock } from './support/doubles.ts';

const APP = projectId('alpha');

class FakeVm implements VmController {
  readonly starts: string[] = [];
  readonly stops: string[] = [];
  outcome: StartOutcome = 'running';
  failStart: Error | null = null;
  failStop: Error | null = null;

  async start(applicationId: string): Promise<StartOutcome> {
    if (this.failStart) throw this.failStart;
    this.starts.push(applicationId);
    return this.outcome;
  }

  async stop(applicationId: string): Promise<void> {
    if (this.failStop) throw this.failStop;
    this.stops.push(applicationId);
  }
}

interface Harness {
  readonly supervisor: WorkerSupervisor;
  readonly vm: FakeVm;
  readonly clock: ManualClock;
  readonly store: InMemoryLifecycleStore;
}

function harness(
  options: {
    readonly policy?: FleetPolicy;
    readonly monthSpend?: number;
    readonly applicationSpend?: number;
    readonly shutdownFor?: (applicationId: ProjectId) => Promise<ShutdownSteps>;
  } = {},
): Harness {
  const clock = new ManualClock();
  const store = new InMemoryLifecycleStore();
  const vm = new FakeVm();
  const supervisor = buildSupervisor({ clock, store, vm, options });
  return { supervisor, vm, clock, store };
}

function buildSupervisor(input: {
  clock: ManualClock;
  store: InMemoryLifecycleStore;
  vm: FakeVm;
  options: {
    policy?: FleetPolicy;
    monthSpend?: number;
    applicationSpend?: number;
    shutdownFor?: (applicationId: ProjectId) => Promise<ShutdownSteps>;
  };
}): WorkerSupervisor {
  return new WorkerSupervisor({
    store: input.store,
    controller: input.vm,
    clock: input.clock,
    ...(input.options.policy
      ? {
          fleet: {
            policy: input.options.policy,
            monthSpendMicros: async () => input.options.monthSpend ?? 0,
            applicationSpendMicros: async () => input.options.applicationSpend ?? 0,
          },
        }
      : {}),
    ...(input.options.shutdownFor ? { shutdownFor: input.options.shutdownFor } : {}),
  });
}

describe('starting', () => {
  it('provisions a worker as automatically stopped', async () => {
    const { supervisor } = harness();
    const worker = await supervisor.provision(APP);
    expect(worker.state).toBe('idle-stopped');
    expect(worker.mode).toBe('automatic');
  });

  it('starts an idle-stopped worker for dispatch', async () => {
    const { supervisor, vm } = harness();
    await supervisor.provision(APP);

    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result).toEqual({ ready: true, startedNow: true });
    expect(vm.starts).toEqual(['alpha']);
    expect((await supervisor.get(APP))?.state).toBe('running');
  });

  it('does not start a worker that is already running', async () => {
    const { supervisor, vm } = harness();
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');
    const second = await supervisor.ensureRunning(APP, 'automatic');

    expect(second).toEqual({ ready: true, startedNow: false });
    expect(vm.starts).toHaveLength(1);
  });

  it('reports a booting VM as not ready rather than claiming it is running', async () => {
    const { supervisor, vm } = harness();
    await supervisor.provision(APP);
    vm.outcome = 'booting';

    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result.ready).toBe(false);
    if (!result.ready) expect(result.reason).toBe('starting');
    expect((await supervisor.get(APP))?.state).toBe('starting');
  });

  it('retries a failed start once, with backoff, then stops', async () => {
    const { supervisor, vm, clock } = harness();
    await supervisor.provision(APP);
    vm.failStart = new Error('quota exceeded');

    const first = await supervisor.ensureRunning(APP, 'automatic');
    expect(first.ready).toBe(false);
    if (!first.ready) expect(first.reason).toBe('start-backoff');
    const afterFirst = await supervisor.get(APP);
    expect(afterFirst?.state).toBe('idle-stopped');
    expect(afterFirst?.startFailures).toBe(1);
    expect(afterFirst?.retryAfter).not.toBeNull();

    // An immediate retry is refused rather than hammering the API.
    const duringBackoff = await supervisor.ensureRunning(APP, 'automatic');
    expect(duringBackoff.ready).toBe(false);
    if (!duringBackoff.ready) expect(duringBackoff.reason).toBe('start-backoff');

    clock.advance(5 * 60 * 1000);
    const second = await supervisor.ensureRunning(APP, 'automatic');
    expect(second.ready).toBe(false);
    if (!second.ready) expect(second.reason).toBe('start-failed');
    expect((await supervisor.get(APP))?.state).toBe('failed');
    // Two attempts, no more: the worker now waits for a human.
    expect((await supervisor.get(APP))?.startFailures).toBe(2);
  });

  it('reports a manual start failure immediately, with no silent retry', async () => {
    const { supervisor, vm } = harness();
    await supervisor.provision(APP);
    vm.failStart = new Error('image not found');

    const result = await supervisor.ensureRunning(APP, 'manual');
    expect(result.ready).toBe(false);
    if (!result.ready) expect(result.reason).toBe('start-failed');
    expect((await supervisor.get(APP))?.state).toBe('failed');
  });

  it('lets an operator start during backoff, which clears it', async () => {
    const { supervisor, vm } = harness();
    await supervisor.provision(APP);
    vm.failStart = new Error('transient');
    await supervisor.ensureRunning(APP, 'automatic');
    expect((await supervisor.get(APP))?.retryAfter).not.toBeNull();

    vm.failStart = null;
    const result = await supervisor.ensureRunning(APP, 'manual');
    expect(result.ready).toBe(true);
    const worker = await supervisor.get(APP);
    expect(worker?.retryAfter).toBeNull();
    expect(worker?.startFailures).toBe(0);
  });

  it('refuses to start a worker that was never provisioned', async () => {
    const { supervisor, vm } = harness();
    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result.ready).toBe(false);
    if (!result.ready) expect(result.reason).toBe('not-provisioned');
    expect(vm.starts).toEqual([]);
  });
});

describe('a manual stop wins', () => {
  it('refuses an automatic start after an operator stopped the worker', async () => {
    const { supervisor, vm } = harness();
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');

    const report = await supervisor.manualStop(APP);
    expect(report.ok).toBe(true);
    expect((await supervisor.get(APP))?.state).toBe('stopped');
    expect(vm.stops).toEqual(['alpha']);

    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result.ready).toBe(false);
    if (!result.ready) expect(result.reason).toBe('manual-stop');
    // The critical assertion: the VM was not touched.
    expect(vm.starts).toHaveLength(1);
  });

  it('lets the operator start it again', async () => {
    const { supervisor, vm } = harness();
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');
    await supervisor.manualStop(APP);

    const result = await supervisor.ensureRunning(APP, 'manual');
    expect(result.ready).toBe(true);
    expect(vm.starts).toHaveLength(2);
  });

  it('refuses automatic starts in manual mode', async () => {
    const { supervisor, vm } = harness();
    await supervisor.provision(APP);
    await supervisor.setMode(APP, 'manual');

    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result.ready).toBe(false);
    if (!result.ready) expect(result.reason).toBe('manual-mode');
    expect(vm.starts).toEqual([]);
  });

  it('restarts by stopping and starting in one operation', async () => {
    const { supervisor, vm } = harness();
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');

    const report = await supervisor.restart(APP);
    expect(report.ok).toBe(true);
    expect(vm.stops).toEqual(['alpha']);
    expect(vm.starts).toHaveLength(2);
    expect((await supervisor.get(APP))?.state).toBe('running');
  });
});

describe('fleet limits', () => {
  const policy: FleetPolicy = {
    monthlyCeilingMicros: 10_000_000,
    perApplicationCeilingMicros: 5_000_000,
    maxConcurrentWorkers: 1,
  };

  it('refuses to start when the concurrency limit is reached', async () => {
    const clock = new ManualClock();
    const store = new InMemoryLifecycleStore();
    const vm = new FakeVm();
    const supervisor = buildSupervisor({ clock, store, vm, options: { policy } });

    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');

    const other = projectId('beta');
    await supervisor.provision(other);
    const result = await supervisor.ensureRunning(other, 'automatic');

    expect(result.ready).toBe(false);
    if (!result.ready) expect(result.reason).toBe('fleet-limit');
    expect(vm.starts).toEqual(['alpha']);
  });

  it('refuses to start when the monthly ceiling is reached', async () => {
    const { supervisor, vm } = harness({ policy, monthSpend: 10_000_000 });
    await supervisor.provision(APP);

    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result.ready).toBe(false);
    if (!result.ready) expect(result.reason).toBe('fleet-limit');
    expect(vm.starts).toEqual([]);
  });

  it('refuses to start when the application ceiling is reached', async () => {
    const { supervisor, vm } = harness({ policy, applicationSpend: 5_000_000 });
    await supervisor.provision(APP);

    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result.ready).toBe(false);
    expect(vm.starts).toEqual([]);
  });
});

describe('idle and maximum runtime', () => {
  it('stops an idle worker and returns it to automatically stopped', async () => {
    const { supervisor, vm, clock } = harness();
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');

    clock.advance(11 * 60 * 1000); // past the default 10 minute idle timeout
    const action = await supervisor.evaluateAndAct(APP);

    expect(action.kind).toBe('stop');
    expect(vm.stops).toEqual(['alpha']);
    expect((await supervisor.get(APP))?.state).toBe('idle-stopped');
  });

  it('does not stop a worker that is executing', async () => {
    const { supervisor, vm, clock } = harness();
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');
    await supervisor.beginExecution(APP, taskId('task_0001'));

    clock.advance(11 * 60 * 1000);
    const action = await supervisor.evaluateAndAct(APP);

    expect(action.kind).toBe('none');
    expect(vm.stops).toEqual([]);
  });

  it('drains instead of stopping when the maximum runtime passes mid-execution', async () => {
    const { supervisor, vm, clock } = harness();
    await supervisor.provision(APP, { maxRuntimeMs: 60_000 });
    await supervisor.ensureRunning(APP, 'automatic');
    await supervisor.beginExecution(APP, taskId('task_0001'));

    clock.advance(61_000);
    const action = await supervisor.evaluateAndAct(APP);

    expect(action.kind).toBe('drain');
    expect(vm.stops).toEqual([]);
    expect((await supervisor.get(APP))?.state).toBe('running');
  });

  it('records execution start and finish so idle time is measured from work, not from boot', async () => {
    const { supervisor, clock } = harness();
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');

    clock.advance(9 * 60 * 1000);
    await supervisor.beginExecution(APP, taskId('task_0001'));
    clock.advance(9 * 60 * 1000);
    await supervisor.endExecution(APP);

    // 18 minutes since boot but only 0 since the execution finished.
    const action = await supervisor.evaluateAndAct(APP);
    expect(action.kind).toBe('none');
  });
});

describe('outbound networking lifecycle', () => {
  class FakeNetwork {
    readonly prepared: string[] = [];
    readonly tornDown: string[] = [];
    ready = true;
    detail = 'NAT created';
    failPrepare: Error | null = null;
    failTeardown: Error | null = null;

    async prepare(applicationId: string) {
      if (this.failPrepare) throw this.failPrepare;
      this.prepared.push(applicationId);
      return { ready: this.ready, detail: this.detail, egressAddress: '34.0.0.1' };
    }

    async teardown(applicationId: string) {
      if (this.failTeardown) throw this.failTeardown;
      this.tornDown.push(applicationId);
    }
  }

  function withNetwork(): { supervisor: WorkerSupervisor; vm: FakeVm; network: FakeNetwork } {
    const clock = new ManualClock();
    const store = new InMemoryLifecycleStore();
    const vm = new FakeVm();
    const network = new FakeNetwork();
    const supervisor = new WorkerSupervisor({
      store,
      controller: vm,
      clock,
      network,
    });
    return { supervisor, vm, network };
  }

  it('prepares the egress path before reporting the worker ready', async () => {
    const { supervisor, network } = withNetwork();
    await supervisor.provision(APP);

    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result).toEqual({ ready: true, startedNow: true });
    expect(network.prepared).toEqual(['alpha']);
  });

  it('refuses readiness and stops the VM when the egress path is not ready', async () => {
    const { supervisor, vm, network } = withNetwork();
    await supervisor.provision(APP);
    network.ready = false;
    network.detail = 'NAT gateway did not become active';

    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result.ready).toBe(false);
    if (!result.ready) {
      expect(result.reason).toBe('network-not-ready');
      expect(result.detail).toContain('did not become active');
    }
    // A VM that cannot reach the network cannot do useful work, so it is not left running.
    expect(vm.stops).toEqual(['alpha']);
    expect((await supervisor.get(APP))?.state).toBe('failed');
  });

  it('treats a thrown preparation error the same way', async () => {
    const { supervisor, vm, network } = withNetwork();
    await supervisor.provision(APP);
    network.failPrepare = new Error('routers.nats.create: quota exceeded');

    const result = await supervisor.ensureRunning(APP, 'manual');
    expect(result.ready).toBe(false);
    expect(vm.stops).toEqual(['alpha']);
    expect((await supervisor.get(APP))?.state).toBe('failed');
    expect((await supervisor.get(APP))?.failure).toContain('quota exceeded');
  });

  it('tears the egress path down after a clean stop', async () => {
    const { supervisor, network } = withNetwork();
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');

    const report = await supervisor.manualStop(APP);
    expect(report.ok).toBe(true);
    expect(network.tornDown).toEqual(['alpha']);
    expect((await supervisor.get(APP))?.state).toBe('stopped');
  });

  it('reports a failed shutdown when the egress path cannot be removed', async () => {
    const { supervisor, vm, network } = withNetwork();
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');
    network.failTeardown = new Error('nats.delete: resource in use');

    const report = await supervisor.manualStop(APP);
    expect(report.ok).toBe(false);
    if (!report.ok) expect(report.failedAt).toBe('network-teardown');
    // The VM did stop, and the worker is failed rather than stopped: billing may still be running.
    expect(vm.stops).toEqual(['alpha']);
    expect((await supervisor.get(APP))?.state).toBe('failed');
  });

  it('does not touch networking when no controller is configured', async () => {
    const { supervisor } = harness();
    await supervisor.provision(APP);
    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result.ready).toBe(true);
  });
});

describe('the metadata guard gates readiness', () => {
  function withGuard(
    guard: () => Promise<{ ok: true } | { ok: false; reason: string; detail: string }>,
  ): { supervisor: WorkerSupervisor; vm: FakeVm } {
    const clock = new ManualClock();
    const store = new InMemoryLifecycleStore();
    const vm = new FakeVm();
    const supervisor = new WorkerSupervisor({ store, controller: vm, clock, metadataGuard: guard });
    return { supervisor, vm };
  }

  it('refuses readiness and stops the VM when the block is not proven', async () => {
    const { supervisor, vm } = withGuard(async () => ({
      ok: false,
      reason: 'agent-reaches-metadata',
      detail: 'ipv4: reached 200',
    }));
    await supervisor.provision(APP);

    const result = await supervisor.ensureRunning(APP, 'automatic');
    expect(result.ready).toBe(false);
    if (!result.ready) {
      expect(result.reason).toBe('metadata-not-guarded');
      expect(result.detail).toContain('agent-reaches-metadata');
    }
    // A VM that cannot be trusted with its own identity must not keep running agent work.
    expect(vm.stops).toEqual(['alpha']);
    expect((await supervisor.get(APP))?.state).toBe('failed');
  });

  it('reports ready when the guard passes', async () => {
    const { supervisor } = withGuard(async () => ({ ok: true }));
    await supervisor.provision(APP);

    expect(await supervisor.ensureRunning(APP, 'automatic')).toEqual({
      ready: true,
      startedNow: true,
    });
  });

  it('treats a thrown guard as a failure, not as a pass', async () => {
    const { supervisor, vm } = withGuard(async () => {
      throw new Error('iptables not found');
    });
    await supervisor.provision(APP);

    const result = await supervisor.ensureRunning(APP, 'automatic');
    // A guard that cannot run is a refusal, not a pass — and the VM it just started is stopped
    // rather than left running behind a failed readiness check.
    expect(result.ready).toBe(false);
    if (!result.ready) {
      expect(result.reason).toBe('metadata-not-guarded');
      expect(result.detail).toContain('iptables not found');
    }
    expect(vm.stops).toEqual(['alpha']);
    expect((await supervisor.get(APP))?.state).toBe('failed');
  });
});

describe('a stop that fails is recorded, alerted and quarantined', () => {
  it('quarantines the worker when the guard fails and the VM cannot be stopped', async () => {
    const alerts: SupervisorAlert[] = [];
    const clock = new ManualClock();
    const store = new InMemoryLifecycleStore();
    const vm = new FakeVm();
    const supervisor = new WorkerSupervisor({
      store,
      controller: vm,
      clock,
      onAlert: (alert) => {
        alerts.push(alert);
      },
      metadataGuard: async () => ({
        ok: false,
        reason: 'agent-reaches-metadata',
        detail: 'ipv4: reached',
      }),
    });
    vm.failStop = new Error('instance busy in another operation');

    await supervisor.provision(APP);
    const result = await supervisor.ensureRunning(APP, 'automatic');

    expect(result.ready).toBe(false);
    if (!result.ready) expect(result.reason).toBe('vm-may-still-be-running');

    const worker = await supervisor.get(APP);
    // Quarantined, not failed: `failed` is a state automatic work may leave after a repair, and a VM
    // that might still be running must never be restarted into service.
    expect(worker?.state).toBe('quarantined');
    expect(worker?.unsafeRunning).toBe(true);
    expect(worker?.failure).toContain('may still be running');

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ code: 'vm-stop-failed', vmMayStillBeRunning: true });

    // Dispatch is prohibited: automatic start is refused, and so is a manual one.
    const automatic = await supervisor.ensureRunning(APP, 'automatic');
    expect(automatic.ready).toBe(false);
    if (!automatic.ready) expect(automatic.reason).toBe('quarantined');
    const manual = await supervisor.ensureRunning(APP, 'manual');
    expect(manual.ready).toBe(false);
    if (!manual.ready) expect(manual.reason).toBe('quarantined');
  });

  it('reports failed, not quarantined, when the VM does stop', async () => {
    const alerts: SupervisorAlert[] = [];
    const clock = new ManualClock();
    const store = new InMemoryLifecycleStore();
    const vm = new FakeVm();
    const supervisor = new WorkerSupervisor({
      store,
      controller: vm,
      clock,
      onAlert: (alert) => {
        alerts.push(alert);
      },
      metadataGuard: async () => ({ ok: false, reason: 'rule-missing', detail: 'no owner rule' }),
    });

    await supervisor.provision(APP);
    const result = await supervisor.ensureRunning(APP, 'automatic');

    expect(result.ready).toBe(false);
    if (!result.ready) expect(result.reason).toBe('metadata-not-guarded');
    expect((await supervisor.get(APP))?.state).toBe('failed');
    expect((await supervisor.get(APP))?.unsafeRunning).toBe(false);
    // No alert: the containment worked, so there is nothing for an operator to chase.
    expect(alerts).toEqual([]);
  });

  it('never reports a clean stop when a manual stop cannot verify the VM went down', async () => {
    const alerts: SupervisorAlert[] = [];
    const clock = new ManualClock();
    const store = new InMemoryLifecycleStore();
    const vm = new FakeVm();
    const supervisor = new WorkerSupervisor({
      store,
      controller: vm,
      clock,
      onAlert: (alert) => {
        alerts.push(alert);
      },
    });
    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'manual');

    vm.failStop = new Error('rpc deadline exceeded');
    const report = await supervisor.manualStop(APP);

    expect(report.ok).toBe(false);
    expect(report.vmStopRequested).toBe(false);
    if (!report.ok) expect(report.failedAt).toBe('stop-vm');
    expect((await supervisor.get(APP))?.state).toBe('quarantined');
    expect((await supervisor.get(APP))?.unsafeRunning).toBe(true);
    expect(alerts).toHaveLength(1);
  });

  it('clears the doubt once a later stop reports the VM stopped', async () => {
    const clock = new ManualClock();
    const store = new InMemoryLifecycleStore();
    const vm = new FakeVm();
    const supervisor = new WorkerSupervisor({ store, controller: vm, clock });

    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'manual');
    vm.failStop = new Error('transient');
    await supervisor.manualStop(APP);
    expect((await supervisor.get(APP))?.unsafeRunning).toBe(true);

    // An operator releases the quarantine after confirming the instance is stopped.
    const released = await supervisor.release(APP);
    expect(released.state).toBe('stopped');
    expect(released.unsafeRunning).toBe(false);
  });
});

describe('safe shutdown integration', () => {
  it('does not power the VM off when the checkpoint step fails', async () => {
    const { supervisor, vm } = harness({
      shutdownFor: async () => ({
        stopAccepting: async () => undefined,
        activeExecution: async () => null,
        waitForCompletion: async () => 'completed',
        requestInterruption: async () => undefined,
        persistState: async () => undefined,
        persistCheckpoints: async () => {
          throw new Error('checkpoint store unavailable');
        },
        persistGit: async () => undefined,
        persistArtifacts: async () => undefined,
        verifyPersistence: async () => true,
        terminateAgents: async () => undefined,
        stopVm: async () => {
          vm.stops.push('should-not-happen');
        },
      }),
    });

    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');

    const report = await supervisor.manualStop(APP);
    expect(report.ok).toBe(false);
    expect(report.failedAt).toBe('persist-checkpoints');
    expect(vm.stops).toEqual([]);
    expect((await supervisor.get(APP))?.state).toBe('failed');
  });

  it('uses the shutdown sequence and then marks the worker stopped', async () => {
    const order: string[] = [];
    const { supervisor, clock } = harness({
      shutdownFor: async () => ({
        stopAccepting: async () => {
          order.push('stop-accepting');
        },
        activeExecution: async () => null,
        waitForCompletion: async () => 'completed',
        requestInterruption: async () => undefined,
        persistState: async () => {
          order.push('persist-state');
        },
        persistCheckpoints: async () => {
          order.push('persist-checkpoints');
        },
        persistGit: async () => undefined,
        persistArtifacts: async () => undefined,
        verifyPersistence: async () => true,
        terminateAgents: async () => {
          order.push('terminate-agents');
        },
        stopVm: async () => {
          order.push('stop-vm');
        },
      }),
    });

    await supervisor.provision(APP);
    await supervisor.ensureRunning(APP, 'automatic');
    clock.advance(1_000);

    const report = await supervisor.manualStop(APP);
    expect(report.ok).toBe(true);
    expect(order).toEqual(['stop-accepting', 'persist-state', 'persist-checkpoints', 'terminate-agents', 'stop-vm']);
    expect((await supervisor.get(APP))?.state).toBe('stopped');
    expect((await supervisor.get(APP))?.lastStoppedAt).not.toBeNull();
  });
});
