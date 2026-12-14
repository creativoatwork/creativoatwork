/**
 * The worker supervisor — the only code allowed to power a VM on or off.
 *
 * It owns three things nothing else may touch: the lifecycle state, the VM controller, and the safe
 * shutdown sequence. Dispatch asks it whether a worker is ready; an operator asks it to start or
 * stop; a timer asks it to evaluate idleness. All three go through the same transitions, so there is
 * no second path by which a manual stop could be undone.
 */

import type { ProjectId, TaskId } from '../ids.ts';
import type { Clock } from '../ports.ts';
import { DomainError } from '../domain/task.ts';
import type { NetworkController } from './network.ts';
import {
  applyLifecycleEvent,
  evaluateLifecycle,
  initialLifecycle,
  refusalForStart,
  type LifecycleAction,
  type WorkerLifecycle,
  type WorkerMode,
} from './lifecycle.ts';
import {
  DEFAULT_GRACE_MS,
  safeShutdown,
  type ShutdownReport,
  type ShutdownSteps,
} from './shutdown.ts';
import {
  evaluateFleet,
  runningTaskPolicy,
  type FleetPolicy,
  type FleetUsage,
} from '../budget/fleet.ts';

/** What the VM provider reports after a start attempt. */
export type StartOutcome = 'running' | 'booting';

export interface VmController {
  start(applicationId: ProjectId): Promise<StartOutcome>;
  stop(applicationId: ProjectId): Promise<void>;
}

export interface LifecycleStore {
  load(applicationId: ProjectId): Promise<WorkerLifecycle | null>;
  save(worker: WorkerLifecycle): Promise<void>;
  list(): Promise<readonly WorkerLifecycle[]>;
}

export class InMemoryLifecycleStore implements LifecycleStore {
  private readonly workers = new Map<string, WorkerLifecycle>();

  async load(applicationId: ProjectId): Promise<WorkerLifecycle | null> {
    return this.workers.get(String(applicationId)) ?? null;
  }

  async save(worker: WorkerLifecycle): Promise<void> {
    this.workers.set(String(worker.applicationId), worker);
  }

  async list(): Promise<readonly WorkerLifecycle[]> {
    return [...this.workers.values()];
  }
}

export interface SupervisorAlert {
  readonly at: string;
  readonly code: 'vm-stop-failed';
  readonly applicationId: ProjectId;
  readonly detail: string;
  /** Always true today: the only alert is a stop that failed. */
  readonly vmMayStillBeRunning: boolean;
}

export type EnsureReason =
  | 'manual-stop'
  | 'manual-mode'
  | 'quarantined'
  | 'starting'
  | 'stopping'
  | 'failed'
  | 'not-provisioned'
  | 'fleet-limit'
  | 'start-failed'
  | 'start-backoff'
  | 'network-not-ready'
  | 'metadata-not-guarded'
  /** Not readiness: the VM could not be stopped, so it may still be running and billing. */
  | 'vm-may-still-be-running';

export type EnsureRunningResult =
  | { readonly ready: true; readonly startedNow: boolean }
  | { readonly ready: false; readonly reason: EnsureReason; readonly detail: string };

export interface FleetSpendSource {
  readonly policy: FleetPolicy;
  monthSpendMicros(): Promise<number>;
  applicationSpendMicros(applicationId: ProjectId): Promise<number>;
}

export interface WorkerSupervisorOptions {
  readonly store: LifecycleStore;
  readonly controller: VmController;
  readonly clock: Clock;
  readonly fleet?: FleetSpendSource;
  /**
   * Owns the billable networking resources. When present, a worker is only reported ready after the
   * egress path exists, and a stop tears it down. When absent, the supervisor behaves as before —
   * which is what keeps the local tests and the pre-cloud deployment usable.
   */
  readonly network?: NetworkController;
  /**
   * Verifies the metadata block on the running VM. When present, a worker is not reported ready until
   * it passes — the agent and the supervisor share one cloud identity, so this is the boundary.
   */
  /**
   * Where a failure the operator must see is sent. Used for the one case the code cannot resolve:
   * an attempted VM stop that failed.
   */
  readonly onAlert?: (alert: SupervisorAlert) => Promise<void> | void;
  readonly metadataGuard?: () => Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: string; readonly detail: string }
  >;
  /** Built per stop, because the shutdown steps are application-specific. */
  readonly shutdownFor?: (applicationId: ProjectId) => Promise<ShutdownSteps>;
  readonly graceMs?: number;
}

export class WorkerSupervisor {
  constructor(private readonly options: WorkerSupervisorOptions) {}

  async get(applicationId: ProjectId): Promise<WorkerLifecycle | null> {
    return this.options.store.load(applicationId);
  }

  async list(): Promise<readonly WorkerLifecycle[]> {
    return this.options.store.list();
  }

  /** Registers a worker. The VM is created by the operator; this only records its lifecycle. */
  async provision(
    applicationId: ProjectId,
    options: { readonly mode?: WorkerMode; readonly idleTimeoutMs?: number; readonly maxRuntimeMs?: number } = {},
  ): Promise<WorkerLifecycle> {
    const existing = await this.options.store.load(applicationId);
    if (existing) return existing;

    const provisioned = applyLifecycleEvent(initialLifecycle(applicationId, options), {
      type: 'provisioned',
      at: this.options.clock.now(),
    });
    await this.options.store.save(provisioned);
    return provisioned;
  }

  /**
   * The one entry point dispatch uses.
   *
   * `source: 'automatic'` is refused for a manually stopped worker and for a worker in manual mode.
   * That refusal is the product requirement — automation must never undo a human decision — and it
   * lives in the state machine, not here, so no new call site can skip it.
   */
  async ensureRunning(
    applicationId: ProjectId,
    source: 'automatic' | 'manual',
  ): Promise<EnsureRunningResult> {
    const worker = await this.options.store.load(applicationId);
    if (!worker) {
      return {
        ready: false,
        reason: 'not-provisioned',
        detail: `No worker is provisioned for ${String(applicationId)}.`,
      };
    }

    if (worker.state === 'running') return { ready: true, startedNow: false };

    if (worker.state === 'starting' || worker.state === 'stopping') {
      return {
        ready: false,
        reason: worker.state === 'starting' ? 'starting' : 'stopping',
        detail: `Worker is ${worker.state}.`,
      };
    }

    const nowIso = this.options.clock.now();
    const refusal = refusalForStart(worker, source, nowIso);
    if (refusal !== null) {
      const reason: EnsureReason =
        refusal === 'manual-stop'
          ? 'manual-stop'
          : refusal === 'manual-mode'
            ? 'manual-mode'
            : refusal === 'quarantined'
              ? 'quarantined'
              : refusal === 'not-ready'
                ? 'not-provisioned'
                : refusal === 'backoff'
                  ? 'start-backoff'
                  : 'failed';
      return {
        ready: false,
        reason,
        detail:
          refusal === 'backoff'
            ? `Worker start failed ${worker.startFailures} time(s); next automatic attempt after ` +
              `${String(worker.retryAfter)}.`
            : `Worker cannot start automatically: ${refusal}.`,
      };
    }

    if (this.options.fleet) {
      const usage = await this.fleetUsage(applicationId);
      const decision = evaluateFleet(this.options.fleet.policy, usage);
      if (!decision.allowed) {
        return { ready: false, reason: 'fleet-limit', detail: decision.detail };
      }
    }

    const now = this.options.clock.now();
    let starting: WorkerLifecycle;
    try {
      starting = applyLifecycleEvent(worker, { type: 'start-requested', source, at: now });
    } catch (error) {
      return {
        ready: false,
        reason: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    await this.options.store.save(starting);

    let outcome: StartOutcome;
    try {
      outcome = await this.options.controller.start(applicationId);
    } catch (error) {
      // A failed start may still have created an instance; the container path below verifies that a
      // stop was attempted rather than assuming there is nothing to clean up.
      const detail = error instanceof Error ? error.message : String(error);
      // Bounded, with backoff: a boot loop that retried immediately would hammer the API and the
      // budget. `start-failed` decides between one more scheduled attempt and `failed`.
      const afterFailure = applyLifecycleEvent(starting, {
        type: 'start-failed',
        source,
        detail,
        at: this.options.clock.now(),
      });
      await this.options.store.save(afterFailure);
      return {
        ready: false,
        reason: afterFailure.state === 'failed' ? 'start-failed' : 'start-backoff',
        detail:
          afterFailure.state === 'failed'
            ? detail
            : `${detail} (attempt ${afterFailure.startFailures} of ${afterFailure.maxStartAttempts}; ` +
              `retry after ${String(afterFailure.retryAfter)})`,
      };
    }

    if (outcome === 'booting') {
      return {
        ready: false,
        reason: 'starting',
        detail: 'VM is booting; dispatch will retry.',
      };
    }

    const running = applyLifecycleEvent(starting, { type: 'started', at: this.options.clock.now() });

    /**
     * A running VM without an egress path is not ready for work. Reporting it as ready would send a
     * job into a sandbox where every network-dependent gate fails, and the failure would look like a
     * defect in the application rather than in the platform.
     */
    if (this.options.network) {
      let readiness;
      try {
        readiness = await this.options.network.prepare(applicationId);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const contained = await this.containFailure(running, `Outbound networking not ready: ${detail}`);
        return {
          ready: false,
          reason: contained === 'unsafe-running' ? 'vm-may-still-be-running' : 'network-not-ready',
          detail,
        };
      }
      if (!readiness.ready) {
        const contained = await this.containFailure(
          running,
          `Outbound networking not ready: ${readiness.detail}`,
        );
        return {
          ready: false,
          reason: contained === 'unsafe-running' ? 'vm-may-still-be-running' : 'network-not-ready',
          detail: readiness.detail,
        };
      }
    }

    /**
     * The last gate before readiness. The agent and the supervisor share the VM's service account, so
     * an unguarded metadata server means the agent can act as the supervisor. Refuse rather than
     * report a worker ready that cannot be trusted.
     */
    if (this.options.metadataGuard) {
      let guard: { ok: true } | { ok: false; reason: string; detail: string };
      try {
        guard = await this.options.metadataGuard();
      } catch (error) {
        // A guard that cannot run has not passed. Treating a throw as "probably fine" is how a
        // security check becomes decorative.
        guard = {
          ok: false,
          reason: 'guard-error',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      if (!guard.ok) {
        const detail = `metadata guard failed (${guard.reason}): ${guard.detail}`;
        const contained = await this.containFailure(running, detail);
        return {
          ready: false,
          reason: contained === 'unsafe-running' ? 'vm-may-still-be-running' : 'metadata-not-guarded',
          detail,
        };
      }
    }

    await this.options.store.save(running);
    return { ready: true, startedNow: true };
  }

  async beginExecution(applicationId: ProjectId, taskId: TaskId): Promise<WorkerLifecycle> {
    const worker = await this.requireLifecycle(applicationId);
    const next = applyLifecycleEvent(worker, {
      type: 'execution-started',
      taskId,
      at: this.options.clock.now(),
    });
    await this.options.store.save(next);
    return next;
  }

  async endExecution(applicationId: ProjectId): Promise<WorkerLifecycle> {
    const worker = await this.requireLifecycle(applicationId);
    const next = applyLifecycleEvent(worker, {
      type: 'execution-finished',
      at: this.options.clock.now(),
    });
    await this.options.store.save(next);
    return next;
  }

  /**
   * A manual stop always wins, and it wins by moving the worker to `stopped`, which no automatic
   * transition may leave.
   */
  async manualStop(applicationId: ProjectId): Promise<ShutdownReport> {
    return this.stopWorker(applicationId, 'manual');
  }

  async manualStart(applicationId: ProjectId): Promise<EnsureRunningResult> {
    return this.ensureRunning(applicationId, 'manual');
  }

  async restart(applicationId: ProjectId): Promise<ShutdownReport> {
    const report = await this.stopWorker(applicationId, 'manual');
    if (!report.ok) return report;
    await this.ensureRunning(applicationId, 'manual');
    return report;
  }

  async setMode(applicationId: ProjectId, mode: WorkerMode): Promise<WorkerLifecycle> {
    const worker = await this.requireLifecycle(applicationId);
    const next = applyLifecycleEvent(worker, { type: 'set-mode', mode });
    await this.options.store.save(next);
    return next;
  }

  async configure(
    applicationId: ProjectId,
    options: { readonly idleTimeoutMs?: number; readonly maxRuntimeMs?: number },
  ): Promise<WorkerLifecycle> {
    const worker = await this.requireLifecycle(applicationId);
    const next = applyLifecycleEvent(worker, { type: 'configured', ...options });
    await this.options.store.save(next);
    return next;
  }

  /**
   * Clears a quarantine after an operator has confirmed the VM is stopped.
   *
   * Deliberately manual and deliberately separate from `ensureRunning`: nothing in the system can
   * release a quarantine on its own, because the reason it exists is that the system could not
   * establish whether the VM was still running.
   */
  async release(applicationId: ProjectId): Promise<WorkerLifecycle> {
    const worker = await this.requireLifecycle(applicationId);
    const next = applyLifecycleEvent(worker, {
      type: 'released',
      at: this.options.clock.now(),
    });
    await this.options.store.save(next);
    return next;
  }

  async quarantine(applicationId: ProjectId, detail: string): Promise<void> {
    const worker = await this.requireLifecycle(applicationId);
    await this.options.store.save(applyLifecycleEvent(worker, {
      type: 'quarantined',
      detail,
      at: this.options.clock.now(),
    }));
  }

  /**
   * Applies the time-based rules: idle timeout, maximum runtime.
   *
   * Returns the action taken so a caller — the scheduler, the dashboard, a test — can see why a VM
   * moved. A `drain` is advisory: the stop happens on a later evaluation, once the execution has
   * finished, because a maximum runtime interrupts at a phase boundary rather than mid-write.
   */
  async evaluateAndAct(applicationId: ProjectId): Promise<LifecycleAction> {
    const worker = await this.options.store.load(applicationId);
    if (!worker) return { kind: 'none' };

    const action = evaluateLifecycle(worker, this.options.clock.now());
    if (action.kind === 'stop') {
      await this.stopWorker(applicationId, action.reason);
    }
    return action;
  }

  /** Evaluates every worker. Called on a timer; never starts anything. */
  async evaluateAll(): Promise<readonly { applicationId: ProjectId; action: LifecycleAction }[]> {
    const results: { applicationId: ProjectId; action: LifecycleAction }[] = [];
    for (const worker of await this.options.store.list()) {
      results.push({
        applicationId: worker.applicationId,
        action: await this.evaluateAndAct(worker.applicationId),
      });
    }
    return results;
  }

  private async stopWorker(
    applicationId: ProjectId,
    reason: 'manual' | 'idle-timeout' | 'max-runtime',
  ): Promise<ShutdownReport> {
    const worker = await this.requireLifecycle(applicationId);

    if (worker.state === 'idle-stopped' || worker.state === 'stopped' || worker.state === 'provisioning') {
      return {
        ok: true,
        completed: ['already-stopped'],
        failedAt: null,
        detail: null,
        vmStopRequested: false,
        hadActiveExecution: false,
      };
    }

    const stopping = applyLifecycleEvent(worker, {
      type: 'stop-requested',
      reason,
      at: this.options.clock.now(),
    });
    await this.options.store.save(stopping);

    if (this.options.shutdownFor) {
      const steps = await this.options.shutdownFor(applicationId);
      const report = await safeShutdown(steps, { graceMs: this.options.graceMs ?? DEFAULT_GRACE_MS });
      if (!report.ok) {
        if (report.failedAt === 'stop-vm') {
          // The shutdown got as far as powering off and could not confirm it. The VM may still be
          // running, so this is a quarantine with an alert, not a failure to retry silently.
          await this.quarantineUnsafe(applicationId, report.detail ?? 'The VM could not be stopped.');
        } else {
          await this.fail(applicationId, report.detail ?? `Shutdown failed at ${report.failedAt ?? 'unknown'}`);
        }
        return report;
      }
      if (!(await this.teardownNetwork(applicationId))) {
        return {
          ...report,
          ok: false,
          failedAt: 'network-teardown',
          detail:
            'The VM stopped but its outbound networking could not be removed; it may still be ' +
            'billing. The worker is marked failed so this is not mistaken for a clean stop.',
        };
      }
      await this.markStopped(applicationId);
      return report;
    }

    try {
      await this.options.controller.stop(applicationId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.quarantineUnsafe(applicationId, `VM stop failed: ${detail}`);
      return {
        ok: false,
        completed: [],
        failedAt: 'stop-vm',
        detail:
          `${detail}. The VM may still be running and billing; the worker is quarantined until an ` +
          'operator releases it.',
        vmStopRequested: false,
        hadActiveExecution: worker.activeExecution !== null,
      };
    }

    if (!(await this.teardownNetwork(applicationId))) {
      return {
        ok: false,
        completed: ['stop-vm'],
        failedAt: 'network-teardown',
        detail:
          'The VM stopped but its outbound networking could not be removed; it may still be billing.',
        vmStopRequested: true,
        hadActiveExecution: worker.activeExecution !== null,
      };
    }

    await this.markStopped(applicationId);
    return {
      ok: true,
      completed: ['stop-vm'],
      failedAt: null,
      detail: null,
      vmStopRequested: true,
      hadActiveExecution: worker.activeExecution !== null,
    };
  }

  /**
   * Removes the billable egress path. Returns false when it could not be removed, so the caller
   * reports a failed shutdown rather than a clean one — an orphaned NAT gateway bills silently.
   */
  private async teardownNetwork(applicationId: ProjectId): Promise<boolean> {
    if (!this.options.network) return true;
    try {
      await this.options.network.teardown(applicationId);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.fail(applicationId, `Network teardown failed: ${detail}`);
      return false;
    }
  }

  /**
   * Contains a worker whose readiness check failed, and reports whether the VM actually stopped.
   *
   * Two outcomes, deliberately different:
   *
   * - **Stopped** → `failed`. The operator can repair and retry; nothing is running.
   * - **Could not stop** → `quarantined` with `unsafeRunning: true`, an operator alert, and no
   *   automatic or manual start until an operator releases it. A VM that may still be running must not
   *   be described as failed-and-idle, because the next dispatch would treat it as available.
   *
   * The one thing this must never do is claim a clean stop it could not verify.
   */
  private async containFailure(
    worker: WorkerLifecycle,
    detail: string,
  ): Promise<'stopped' | 'unsafe-running'> {
    const at = this.options.clock.now();
    try {
      await this.options.controller.stop(worker.applicationId);
    } catch (error) {
      const stopDetail = error instanceof Error ? error.message : String(error);
      const combined =
        `${detail}. The stop attempt also failed (${stopDetail}), so the VM **may still be ` +
        'running and billing**. Dispatch is prohibited until an operator releases this worker.';
      const current = await this.requireLifecycle(worker.applicationId);
      await this.options.store.save(
        applyLifecycleEvent(current, {
          type: 'quarantined',
          detail: combined,
          at,
          unsafeRunning: true,
        }),
      );
      await this.options.onAlert?.({
        at,
        code: 'vm-stop-failed',
        applicationId: worker.applicationId,
        detail: combined,
        vmMayStillBeRunning: true,
      });
      return 'unsafe-running';
    }

    await this.fail(worker.applicationId, detail);
    return 'stopped';
  }

  /**
   * Records that a VM may still be running, and refuses dispatch until an operator looks.
   *
   * Quarantine rather than failure: `failed` is a state an automatic start may leave after a repair,
   * and a VM that might still be up must not be started again, restarted, or dispatched to.
   */
  private async quarantineUnsafe(applicationId: ProjectId, detail: string): Promise<void> {
    const current = await this.requireLifecycle(applicationId);
    const combined = `${detail} The VM may still be running and billing.`;
    await this.options.store.save(
      applyLifecycleEvent(current, {
        type: 'quarantined',
        detail: combined,
        at: this.options.clock.now(),
        unsafeRunning: true,
      }),
    );
    await this.options.onAlert?.({
      at: this.options.clock.now(),
      code: 'vm-stop-failed',
      applicationId,
      detail: combined,
      vmMayStillBeRunning: true,
    });
  }

  private async markStopped(applicationId: ProjectId): Promise<void> {
    const current = await this.requireLifecycle(applicationId);
    await this.options.store.save(applyLifecycleEvent(current, {
      type: 'stopped',
      at: this.options.clock.now(),
    }));
  }

  private async fail(applicationId: ProjectId, detail: string): Promise<void> {
    const current = await this.requireLifecycle(applicationId);
    await this.options.store.save(applyLifecycleEvent(current, {
      type: 'failed',
      detail,
      at: this.options.clock.now(),
    }));
  }

  /** The store is the authority; there is no in-memory mirror to drift from it. */
  private async requireLifecycle(applicationId: ProjectId): Promise<WorkerLifecycle> {
    const worker = await this.options.store.load(applicationId);
    if (!worker) {
      throw new DomainError(
        'WORKER_NOT_PROVISIONED',
        `No worker is provisioned for ${String(applicationId)}.`,
      );
    }
    return worker;
  }

  private async fleetUsage(applicationId: ProjectId): Promise<FleetUsage> {
    const workers = await this.options.store.list();
    const running = workers.filter(
      (worker) => worker.state === 'running' || worker.state === 'starting',
    ).length;
    if (!this.options.fleet) {
      return { runningWorkers: running, monthSpendMicros: 0, applicationSpendMicros: 0 };
    }
    return {
      runningWorkers: running,
      monthSpendMicros: await this.options.fleet.monthSpendMicros(),
      applicationSpendMicros: await this.options.fleet.applicationSpendMicros(applicationId),
    };
  }

  /** Exposed for the drain policy documentation: a limit never kills a phase in flight. */
  static drainPolicy = runningTaskPolicy;
}
