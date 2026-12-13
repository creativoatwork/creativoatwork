/**
 * Replay — events in, tasks out.
 *
 * Both the live engine and recovery use exactly this reducer, so there is no second code path that
 * could drift from the event log. If replay and live execution disagreed, a restart would change
 * behaviour, which is the specific class of bug this design exists to prevent.
 *
 * Replay is strict. An illegal transition in the log throws rather than being smoothed over: the
 * log is the record of what happened, and a log that cannot be replayed is either corrupt or
 * written by something that bypassed the state machine. Both are worth failing loudly for.
 */

import { DomainError, type Task, type TaskState } from '../domain/task.ts';
import {
  advanceTo,
  beginImplementation,
  cancel,
  markReady,
  recordGate,
  releaseLease,
  renewLease,
  requestCorrection,
  submitImplementation,
  succeed,
  suspend,
} from '../domain/task.ts';
import { GATE_RECORDING_STATES, type DomainEvent, type TaskInit } from './events.ts';

export function taskFromInit(init: TaskInit): Task {
  return {
    id: init.id,
    projectId: init.projectId,
    milestone: init.milestone,
    title: init.title,
    acceptanceCriteria: init.acceptanceCriteria,
    dependsOn: init.dependsOn,
    requiredGates: init.requiredGates,
    maxAttempts: init.maxAttempts,
    state: 'pending',
    attempt: 0,
    gates: [],
    implementer: null,
    lease: null,
    lastFailure: null,
    blocker: null,
    createdAt: init.createdAt,
    updatedAt: init.createdAt,
  };
}

function expectState(task: Task, event: DomainEvent, ...allowed: readonly TaskState[]): void {
  if (!allowed.includes(task.state)) {
    throw new DomainError(
      'REPLAY_STATE_VIOLATION',
      `Event "${event.type}" (seq ${event.seq}) cannot apply to task ${task.id} in state ` +
        `"${task.state}"; expected one of [${allowed.join(', ')}].`,
    );
  }
}

/** Reduces one event onto a task. */
export function applyEvent(task: Task, event: DomainEvent): Task {
  switch (event.type) {
    case 'task.created':
      throw new DomainError(
        'REPLAY_USAGE',
        'task.created constructs a task; it cannot be applied to an existing one.',
      );

    case 'task.implement.started':
      expectState(task, event, 'ready');
      return beginImplementation(task, {
        implementer: event.implementer,
        lease: event.lease,
        at: event.at,
      });

    case 'task.advanced':
      if (event.to === 'ready') {
        expectState(task, event, 'pending');
        return markReady(task, event.at);
      }
      if (event.to === 'testing') {
        expectState(task, event, 'implementing');
        return submitImplementation(task, event.at);
      }
      return advanceTo(task, event.to, event.at);

    case 'gate.recorded':
      expectState(task, event, ...GATE_RECORDING_STATES);
      return recordGate(task, event.result);

    case 'task.correction.requested':
      expectState(task, event, ...GATE_RECORDING_STATES);
      return requestCorrection(task, { gates: event.gates, detail: event.detail }, event.at);

    case 'task.succeeded':
      expectState(task, event, 'gating');
      return succeed(task, event.at);

    case 'task.suspended':
      return suspend(task, { reason: event.reason, detail: event.detail }, event.at);

    case 'task.cancelled':
      return cancel(task, event.detail, event.at);

    case 'lease.renewed':
      return renewLease(task, {
        workerId: event.workerId,
        at: event.at,
        // The event carries the new absolute expiry; recompute the TTL from it so the reducer does
        // not depend on configuration the log did not record.
        ttlMs: Date.parse(event.lease.expiresAt) - Date.parse(event.at),
      });

    case 'lease.expired':
    case 'lease.released':
      return task.lease === null ? task : releaseLease(task, event.at);

    case 'security.denied':
      // Security events are the audit trail. They do not move a task by themselves.
      return task;
  }
}

/** Replays every task in the log, across all projects. The control plane's view. */
export function replayTasks(events: readonly DomainEvent[]): Map<string, Task> {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const tasks = new Map<string, Task>();

  for (const event of ordered) {
    if (event.type === 'task.created') {
      const existing = tasks.get(String(event.init.id));
      if (existing) {
        throw new DomainError(
          'REPLAY_DUPLICATE_TASK',
          `Task ${event.init.id} was created twice (seq ${event.seq}).`,
        );
      }
      tasks.set(String(event.init.id), taskFromInit(event.init));
      continue;
    }
    projectEventInto(tasks, event);
  }

  return tasks;
}

/** Applies an event to an existing projection, keeping the live engine and replay in lockstep. */
export function projectEventInto(tasks: Map<string, Task>, event: DomainEvent): void {  if (event.type === 'task.created') {
    tasks.set(String(event.init.id), taskFromInit(event.init));
    return;
  }
  const key = String(event.taskId);
  const task = tasks.get(key);
  if (!task) {
    throw new DomainError(
      'REPLAY_UNKNOWN_TASK',
      `Event "${event.type}" (seq ${event.seq}) refers to unknown task ${key}.`,
    );
  }
  tasks.set(key, applyEvent(task, event));
}

/**
 * Everything the log holds about one project, and nothing about any other.
 *
 * Agent context is built from one project at a time. Filtering by `projectId` here rather than at
 * each call site means a prompt builder cannot accidentally read across projects, and the filter is
 * a single auditable expression instead of a convention repeated everywhere.
 */
export function eventsForProject(
  events: readonly DomainEvent[],
  projectId: string,
): readonly DomainEvent[] {
  return events
    .filter((event) => String(event.projectId) === projectId)
    .sort((a, b) => a.seq - b.seq);
}

/** A projection containing only one project's tasks. */
export function replayProject(
  events: readonly DomainEvent[],
  projectId: string,
): Map<string, Task> {
  return replayTasks(eventsForProject(events, projectId));
}
