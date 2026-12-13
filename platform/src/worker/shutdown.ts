/**
 * Safe shutdown.
 *
 * The steps are ordered so that nothing irreversible happens before the work is durable. The single
 * rule that matters: **if persistence cannot be verified, the VM is not stopped.** A worker that
 * reports "safely stopped" after losing a checkpoint is worse than a worker that stayed up, because
 * the platform will then schedule the next task on a machine that lied about its state.
 *
 * Every step is injected. The orchestration — order, abort conditions, what is reported — is what is
 * tested; whether a real VM eventually powers off is M3-B.
 */

export interface ShutdownSteps {
  /** 1. Stop claiming new work. */
  readonly stopAccepting: () => Promise<void>;
  /** 2. Is anything running right now? */
  readonly activeExecution: () => Promise<{ readonly taskId: string } | null>;
  /** 3. Wait up to `graceMs` for it to finish. */
  readonly waitForCompletion: (graceMs: number) => Promise<'completed' | 'timeout'>;
  /** 3b. Only if the grace expired: ask the agent to stop at its next safe point. */
  readonly requestInterruption: () => Promise<void>;
  /** 4. Task state and recovery checkpoints. */
  readonly persistState: () => Promise<void>;
  readonly persistCheckpoints: () => Promise<void>;
  /** 5. Work that lives outside the workspace. */
  readonly persistGit: () => Promise<void>;
  readonly persistArtifacts: () => Promise<void>;
  /** 6. Re-read what was written and prove it is there. */
  readonly verifyPersistence: () => Promise<boolean>;
  /** 7. Kill agent processes. */
  readonly terminateAgents: () => Promise<void>;
  /** 8. Power off. */
  readonly stopVm: () => Promise<void>;
}

export interface ShutdownOptions {
  /** How long an active execution may finish before it is interrupted. */
  readonly graceMs: number;
}

export type ShutdownFailure =
  | 'stop-accepting'
  | 'active-check'
  | 'completion-wait'
  | 'interruption'
  | 'persist-state'
  | 'persist-checkpoints'
  | 'persist-git'
  | 'persist-artifacts'
  | 'verification'
  | 'terminate-agents'
  | 'stop-vm'
  /** The VM stopped but the billable egress path could not be removed. */
  | 'network-teardown';

export interface ShutdownReport {
  readonly ok: boolean;
  /** Steps that ran, in order. Useful when a shutdown fails at step 5 and step 4 is already durable. */
  readonly completed: readonly string[];
  readonly failedAt: ShutdownFailure | null;
  readonly detail: string | null;
  /** True only when the VM was actually asked to stop. */
  readonly vmStopRequested: boolean;
  readonly hadActiveExecution: boolean;
}

export const DEFAULT_GRACE_MS = 5 * 60 * 1000;

async function run(
  report: { completed: string[]; failedAt: ShutdownFailure | null; detail: string | null },
  step: ShutdownFailure,
  action: () => Promise<unknown>,
): Promise<boolean> {
  try {
    await action();
    report.completed.push(step);
    return true;
  } catch (error) {
    report.failedAt = step;
    report.detail = error instanceof Error ? error.message : String(error);
    return false;
  }
}

export async function safeShutdown(
  steps: ShutdownSteps,
  options: ShutdownOptions = { graceMs: DEFAULT_GRACE_MS },
): Promise<ShutdownReport> {
  const report = {
    completed: [] as string[],
    failedAt: null as ShutdownFailure | null,
    detail: null as string | null,
  };

  const fail = (hadActiveExecution: boolean): ShutdownReport => ({
    ok: false,
    completed: report.completed,
    failedAt: report.failedAt,
    detail: report.detail,
    vmStopRequested: false,
    hadActiveExecution,
  });

  if (!(await run(report, 'stop-accepting', steps.stopAccepting))) return fail(false);

  let active: { readonly taskId: string } | null;
  try {
    active = await steps.activeExecution();
    report.completed.push('active-check');
  } catch (error) {
    report.failedAt = 'active-check';
    report.detail = error instanceof Error ? error.message : String(error);
    return fail(false);
  }
  const hadActiveExecution = active !== null;

  if (hadActiveExecution) {
    let outcome: 'completed' | 'timeout';
    try {
      outcome = await steps.waitForCompletion(options.graceMs);
      report.completed.push('completion-wait');
    } catch (error) {
      report.failedAt = 'completion-wait';
      report.detail = error instanceof Error ? error.message : String(error);
      return fail(true);
    }
    if (outcome === 'timeout') {
      if (!(await run(report, 'interruption', steps.requestInterruption))) return fail(true);
    }
  }

  if (!(await run(report, 'persist-state', steps.persistState))) return fail(hadActiveExecution);
  if (!(await run(report, 'persist-checkpoints', steps.persistCheckpoints))) return fail(hadActiveExecution);
  if (!(await run(report, 'persist-git', steps.persistGit))) return fail(hadActiveExecution);
  if (!(await run(report, 'persist-artifacts', steps.persistArtifacts))) return fail(hadActiveExecution);

  // Verification is its own decision, not a step: a `false` here means the data is not there, which
  // is exactly the case where stopping would be a lie.
  let verified: boolean;
  try {
    verified = await steps.verifyPersistence();
    report.completed.push('verification');
  } catch (error) {
    report.failedAt = 'verification';
    report.detail = error instanceof Error ? error.message : String(error);
    return fail(hadActiveExecution);
  }
  if (!verified) {
    report.failedAt = 'verification';
    report.detail =
      'Persistence verification failed: state, checkpoints or artifacts were not found after being ' +
      'written. The VM is left running so the work is not lost.';
    return fail(hadActiveExecution);
  }

  if (!(await run(report, 'terminate-agents', steps.terminateAgents))) return fail(hadActiveExecution);
  if (!(await run(report, 'stop-vm', steps.stopVm))) return fail(hadActiveExecution);

  return {
    ok: true,
    completed: report.completed,
    failedAt: null,
    detail: null,
    vmStopRequested: true,
    hadActiveExecution,
  };
}
