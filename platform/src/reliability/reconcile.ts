/**
 * Reconciliation — finding billable resources that outlived the work that created them.
 *
 * Every failure mode in the lifecycle leaves the same residue: a NAT gateway, a disk, a VM. The
 * supervisor tries to tear them down, but a supervisor that crashed, a VM that was deleted by hand, or
 * a process killed at the wrong moment all leave something billing silently.
 *
 * This is the independent check. It is deliberately *not* part of the supervisor: a component cannot
 * reliably audit its own omissions.
 *
 * The design has one non-negotiable property: **it may only ever delete resources whose ownership
 * metadata names them and whose application it can see.** A reconciler that guesses is a reconciler
 * that eventually deletes production networking during an incident, and no amount of retry logic makes
 * that acceptable.
 *
 * It is pure: it classifies resources and returns a plan. Deleting is the caller's job, so the decision
 * can be tested exhaustively and reviewed before anything acts on it.
 */

import type { WorkerState } from '../worker/lifecycle.ts';

/** Label keys stamped on every resource the platform creates. */
export const OWNERSHIP_LABELS = {
  /** Exactly `"true"`. Anything else means "not ours". */
  managed: 'dam-managed',
  application: 'dam-application',
  /** `vm`, `disk`, `snapshot`, `nat`. Anything unrecognised is alerted, not deleted. */
  purpose: 'dam-purpose',
  /** Distinguishes one experiment or environment from another. */
  scope: 'dam-scope',
  /** ISO timestamp, so age does not depend on the provider's clock. */
  createdAt: 'dam-created-at',
} as const;

export type ReconcilableKind = 'vm' | 'disk' | 'snapshot' | 'nat';

export interface ReconcilableResource {
  readonly kind: ReconcilableKind;
  /** Provider name, for the audit record and for the caller to delete. */
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  /** Provider-reported: attached to a running VM, or in use by a route. */
  readonly inUse: boolean;
}

export interface WorkerActivity {
  readonly applicationId: string;
  readonly state: WorkerState;
  /** Last time anything happened. Null means "never", in which case creation time is used. */
  readonly lastActivityAt: string | null;
}

export interface ReconcileOptions {
  readonly now: string;
  /** Applications the registry knows about. Anything else is alerted, never deleted. */
  readonly registeredApplications: readonly string[];
  readonly workers: readonly WorkerActivity[];
  /** Resources are only reapable after their application has been inactive for this long. */
  readonly graceMs?: number;
  /**
   * When set, only resources carrying this scope label are considered. This is what stops an
   * experiment reconciler from touching another experiment, let alone production.
   */
  readonly scope?: string;
}

export const DEFAULT_RECONCILE_GRACE_MS = 30 * 60 * 1000;

export type KeepReason = 'active' | 'within-grace' | 'in-use';
export type AlertReason =
  | 'unmanaged'
  | 'unknown-purpose'
  | 'missing-application'
  | 'unregistered-application'
  | 'unknown-kind';

export type ReconcileAction =
  | { readonly kind: 'delete'; readonly reason: 'abandoned' }
  | { readonly kind: 'keep'; readonly reason: KeepReason }
  | { readonly kind: 'alert'; readonly reason: AlertReason; readonly detail: string }
  | { readonly kind: 'skip'; readonly reason: 'out-of-scope' };

export interface ReconcileDecision {
  readonly resource: ReconcilableResource;
  readonly action: ReconcileAction;
}

export interface ReconcilePlan {
  readonly decisions: readonly ReconcileDecision[];
  readonly deletes: readonly ReconcileDecision[];
  readonly alerts: readonly ReconcileDecision[];
  readonly kept: readonly ReconcileDecision[];
}

const PURPOSES: Readonly<Record<string, ReconcilableKind>> = {
  vm: 'vm',
  disk: 'disk',
  snapshot: 'snapshot',
  nat: 'nat',
};

const ACTIVE_STATES: ReadonlySet<WorkerState> = new Set<WorkerState>([
  'starting',
  'running',
  'stopping',
]);

/** True when the worker for this application is doing, or about to do, something. */
function isActive(worker: WorkerActivity | undefined): boolean {
  return worker !== undefined && ACTIVE_STATES.has(worker.state);
}

function lastTouched(resource: ReconcilableResource, worker: WorkerActivity | undefined): string {
  const created = resource.labels[OWNERSHIP_LABELS.createdAt];
  const fromWorker = worker?.lastActivityAt ?? null;
  if (fromWorker !== null) return fromWorker;
  return created ?? new Date(0).toISOString();
}

export function planReconciliation(
  resources: readonly ReconcilableResource[],
  options: ReconcileOptions,
): ReconcilePlan {
  const graceMs = options.graceMs ?? DEFAULT_RECONCILE_GRACE_MS;
  const registered = new Set(options.registeredApplications);
  const workers = new Map(options.workers.map((worker) => [worker.applicationId, worker]));
  const now = Date.parse(options.now);

  const decisions: ReconcileDecision[] = resources.map((resource) => {
    const labels = resource.labels;

    // 1. Ownership is declared, never inferred. An unlabelled resource is somebody's.
    if (labels[OWNERSHIP_LABELS.managed] !== 'true') {
      return {
        resource,
        action: {
          kind: 'alert',
          reason: 'unmanaged',
          detail: `Resource ${resource.name} is not labelled ${OWNERSHIP_LABELS.managed}=true.`,
        },
      };
    }

    // 2. Scope: an experiment reconciler must not see anything outside its own experiment.
    if (options.scope !== undefined && labels[OWNERSHIP_LABELS.scope] !== options.scope) {
      return { resource, action: { kind: 'skip', reason: 'out-of-scope' } };
    }

    // 3. Purpose must be one this reconciler understands. "Unknown" is a reason to look, not to delete.
    const purpose = labels[OWNERSHIP_LABELS.purpose] ?? '';
    if (!(purpose in PURPOSES)) {
      return {
        resource,
        action: {
          kind: 'alert',
          reason: 'unknown-purpose',
          detail: `Resource ${resource.name} has purpose "${purpose}", which this reconciler cannot classify.`,
        },
      };
    }

    // 4. Whose is it? Without an application label it cannot be attributed, so it cannot be deleted.
    const application = labels[OWNERSHIP_LABELS.application] ?? '';
    if (application === '') {
      return {
        resource,
        action: {
          kind: 'alert',
          reason: 'missing-application',
          detail: `Resource ${resource.name} has no ${OWNERSHIP_LABELS.application} label.`,
        },
      };
    }

    // 5. A registered application only. An unknown one is either a typo or a resource created
    //    mid-registration; both deserve a human, and neither deserves deletion.
    if (!registered.has(application)) {
      return {
        resource,
        action: {
          kind: 'alert',
          reason: 'unregistered-application',
          detail: `Resource ${resource.name} names application "${application}", which is not registered.`,
        },
      };
    }

    // 6. In use by the provider: attached to a running VM, or serving a route.
    if (resource.inUse) {
      return { resource, action: { kind: 'keep', reason: 'in-use' } };
    }

    // 7. The worker is starting, running or draining: the resource belongs to live work.
    if (isActive(workers.get(application))) {
      return { resource, action: { kind: 'keep', reason: 'active' } };
    }

    // 8. Grace period, measured from the last thing that happened rather than from creation, so a
    //    long-lived worker that stopped one minute ago is not reaped immediately.
    const touched = Date.parse(lastTouched(resource, workers.get(application)));
    if (Number.isFinite(touched) && now - touched < graceMs) {
      return { resource, action: { kind: 'keep', reason: 'within-grace' } };
    }

    return { resource, action: { kind: 'delete', reason: 'abandoned' } };
  });

  return {
    decisions,
    deletes: decisions.filter((decision) => decision.action.kind === 'delete'),
    alerts: decisions.filter((decision) => decision.action.kind === 'alert'),
    kept: decisions.filter((decision) => decision.action.kind === 'keep'),
  };
}

export interface AuditEntry {
  readonly at: string;
  readonly actor: string;
  readonly resourceKind: ReconcilableKind;
  readonly resourceName: string;
  readonly application: string;
  readonly action: ReconcileAction['kind'];
  readonly reason: string;
  readonly detail: string;
}

/** One audit row per decision, including the ones that did nothing. "Nothing happened" is a finding too. */
export function auditPlan(plan: ReconcilePlan, actor: string, at: string): readonly AuditEntry[] {
  return plan.decisions.map((decision) => ({
    at,
    actor,
    resourceKind: decision.resource.kind,
    resourceName: decision.resource.name,
    application: decision.resource.labels[OWNERSHIP_LABELS.application] ?? '',
    action: decision.action.kind,
    reason: decision.action.reason,
    detail:
      decision.action.kind === 'alert'
        ? decision.action.detail
        : decision.action.kind === 'delete'
          ? 'abandoned past its grace period'
          : decision.action.reason,
  }));
}

/**
 * Whether a delete failure deserves another attempt.
 *
 * `not-found` is success — the resource is already gone, which is what a retried cleanup sees. Rate
 * limiting and timeouts are retried with backoff. A permission error is not retried: repeating it just
 * fills the log, and an operator has to fix a binding.
 */
export type DeleteOutcome = 'deleted' | 'not-found' | 'retryable' | 'fatal';

export function classifyDeleteOutcome(error: {
  readonly code?: string;
  readonly message?: string;
}): DeleteOutcome {
  const code = (error.code ?? '').toUpperCase();
  const message = (error.message ?? '').toLowerCase();
  if (code === 'NOT_FOUND' || message.includes('not found')) return 'not-found';
  if (code === 'RESOURCE_EXHAUSTED' || code === 'UNAVAILABLE' || code === 'DEADLINE_EXCEEDED') {
    return 'retryable';
  }
  if (code === 'PERMISSION_DENIED' || code === 'FORBIDDEN') return 'fatal';
  return 'retryable';
}
