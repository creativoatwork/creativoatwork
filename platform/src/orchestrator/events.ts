/**
 * The event log — the only durable state.
 *
 * Tasks are projections of these events. Nothing else is stored, so "recover from an interrupted
 * execution" and "rebuild the dashboard" are the same operation: replay. The log is append-only
 * and `seq` is assigned by the store, which is what gives a total order across concurrent writers.
 *
 * Events carry no secrets and no file contents. They carry identifiers, verdicts, gate evidence and
 * reasons, so the log can be read by an operator or rendered in a dashboard without a redaction
 * pass — and so a compromised log reader learns nothing it could not already see.
 */

import type { ActorId, BranchName, ProjectId, TaskId, WorkerId } from '../ids.ts';
import type { Lease, TaskState } from '../domain/task.ts';
import type { GateKind, GateResult } from '../domain/gates.ts';
import type { DenyReason } from '../domain/policy.ts';

export interface TaskInit {
  readonly id: TaskId;
  readonly projectId: ProjectId;
  readonly milestone: string;
  readonly title: string;
  readonly acceptanceCriteria: readonly string[];
  readonly dependsOn: readonly TaskId[];
  readonly requiredGates: readonly GateKind[];
  readonly maxAttempts: number;
  readonly createdAt: string;
}

interface Envelope {
  /**
   * Idempotency key, chosen by the writer. A retried append reuses it, so an ambiguous write — the
   * store persisted the event but the response was lost — cannot become two events.
   */
  readonly id: string;
  readonly seq: number;
  readonly at: string;
  readonly projectId: ProjectId;
  readonly taskId: TaskId;
}

/** States a task may be advanced *into* by a `task.advanced` event. */
export const ADVANCEABLE_STATES = ['ready', 'testing', 'reviewing', 'verifying', 'gating'] as const;
export type AdvanceableState = (typeof ADVANCEABLE_STATES)[number];

export type DomainEvent =
  | (Envelope & { readonly type: 'task.created'; readonly init: TaskInit })
  | (Envelope & {
      readonly type: 'task.implement.started';
      readonly attempt: number;
      readonly implementer: ActorId;
      readonly lease: Lease;
      readonly branch: BranchName;
    })
  | (Envelope & {
      readonly type: 'task.advanced';
      readonly to: AdvanceableState;
      readonly detail: string;
    })
  | (Envelope & { readonly type: 'gate.recorded'; readonly result: GateResult })
  | (Envelope & {
      readonly type: 'task.correction.requested';
      readonly gates: readonly GateKind[];
      readonly detail: string;
    })
  | (Envelope & { readonly type: 'task.succeeded' })
  | (Envelope & {
      readonly type: 'task.suspended';
      readonly reason: string;
      readonly detail: string;
    })
  | (Envelope & { readonly type: 'task.cancelled'; readonly detail: string })
  | (Envelope & {
      readonly type: 'lease.renewed';
      readonly workerId: WorkerId;
      readonly lease: Lease;
    })
  | (Envelope & { readonly type: 'lease.expired'; readonly workerId: WorkerId })
  | (Envelope & { readonly type: 'lease.released'; readonly workerId: WorkerId })
  | (Envelope & {
      readonly type: 'security.denied';
      readonly principal: string;
      readonly resource: string;
      readonly reason: DenyReason;
    });

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What a writer supplies. `seq` is the store's and `id` is the writer's idempotency key. */
export type NewEvent = DistributiveOmit<DomainEvent, 'seq' | 'id'>;

export type DomainEventType = DomainEvent['type'];

export const EVENT_TYPES: readonly DomainEventType[] = [
  'task.created',
  'task.implement.started',
  'task.advanced',
  'gate.recorded',
  'task.correction.requested',
  'task.succeeded',
  'task.suspended',
  'task.cancelled',
  'lease.renewed',
  'lease.expired',
  'lease.released',
  'security.denied',
];

/** States a task can be in while a gate result is recorded. */
export const GATE_RECORDING_STATES: readonly TaskState[] = [
  'implementing',
  'testing',
  'reviewing',
  'verifying',
  'gating',
];
