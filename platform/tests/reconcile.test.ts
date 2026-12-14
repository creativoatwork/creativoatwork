/**
 * Reconciliation.
 *
 * The property under test is negative and absolute: **it never deletes something it cannot prove is
 * its own.** Every test that ends in "keep" or "alert" is a test that the reconciler cannot be the
 * cause of an outage.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RECONCILE_GRACE_MS,
  OWNERSHIP_LABELS,
  auditPlan,
  classifyDeleteOutcome,
  planReconciliation,
  type ReconcilableResource,
  type WorkerActivity,
} from '../src/index.ts';

const NOW = '2026-12-13T12:00:00.000Z';
const OLD = '2026-12-13T08:00:00.000Z';

function resource(overrides: Partial<ReconcilableResource> = {}): ReconcilableResource {
  return {
    kind: 'nat',
    name: 'dam-nat-alpha',
    labels: {
      [OWNERSHIP_LABELS.managed]: 'true',
      [OWNERSHIP_LABELS.application]: 'alpha',
      [OWNERSHIP_LABELS.purpose]: 'nat',
      [OWNERSHIP_LABELS.createdAt]: OLD,
    },
    inUse: false,
    ...overrides,
  };
}

function options(overrides: Partial<Parameters<typeof planReconciliation>[1]> = {}) {
  return {
    now: NOW,
    registeredApplications: ['alpha', 'beta'],
    workers: [] as WorkerActivity[],
    ...overrides,
  };
}

describe('ownership is declared, never inferred', () => {
  it('alerts on an unlabelled resource and never deletes it', () => {
    const plan = planReconciliation([resource({ labels: {} })], options());
    expect(plan.deletes).toHaveLength(0);
    expect(plan.alerts[0]?.action).toMatchObject({ kind: 'alert', reason: 'unmanaged' });
  });

  it('alerts on a resource labelled managed=false', () => {
    const plan = planReconciliation(
      [resource({ labels: { [OWNERSHIP_LABELS.managed]: 'false' } })],
      options(),
    );
    expect(plan.deletes).toHaveLength(0);
  });

  it('alerts on an application label that is not registered', () => {
    const plan = planReconciliation(
      [resource({ labels: { ...resource().labels, [OWNERSHIP_LABELS.application]: 'gamma' } })],
      options(),
    );
    expect(plan.deletes).toHaveLength(0);
    expect(plan.alerts[0]?.action).toMatchObject({ reason: 'unregistered-application' });
  });

  it('alerts on a missing application label', () => {
    const labels = { ...resource().labels };
    delete (labels as Record<string, string>)[OWNERSHIP_LABELS.application];
    const plan = planReconciliation([resource({ labels })], options());
    expect(plan.alerts[0]?.action).toMatchObject({ reason: 'missing-application' });
  });

  it('alerts on a purpose it cannot classify', () => {
    const plan = planReconciliation(
      [resource({ labels: { ...resource().labels, [OWNERSHIP_LABELS.purpose]: 'mystery' } })],
      options(),
    );
    expect(plan.deletes).toHaveLength(0);
    expect(plan.alerts[0]?.action).toMatchObject({ reason: 'unknown-purpose' });
  });

  it('skips anything outside its own scope, silently', () => {
    const plan = planReconciliation(
      [resource({ labels: { ...resource().labels, [OWNERSHIP_LABELS.scope]: 'other-experiment' } })],
      options({ scope: 'experiment-001' }),
    );
    expect(plan.deletes).toHaveLength(0);
    expect(plan.alerts).toHaveLength(0);
    expect(plan.decisions[0]?.action).toMatchObject({ kind: 'skip', reason: 'out-of-scope' });
  });
});

describe('active versus abandoned', () => {
  it('keeps a resource attached to a running VM', () => {
    const plan = planReconciliation(
      [resource({ inUse: true })],
      options({ workers: [{ applicationId: 'alpha', state: 'idle-stopped', lastActivityAt: OLD }] }),
    );
    expect(plan.deletes).toHaveLength(0);
    expect(plan.decisions[0]?.action).toMatchObject({ kind: 'keep', reason: 'in-use' });
  });

  it.each(['starting', 'running', 'stopping'] as const)(
    'keeps a resource while the worker is %s',
    (state) => {
      const plan = planReconciliation(
        [resource()],
        options({ workers: [{ applicationId: 'alpha', state, lastActivityAt: OLD }] }),
      );
      expect(plan.deletes).toHaveLength(0);
      expect(plan.decisions[0]?.action).toMatchObject({ kind: 'keep', reason: 'active' });
      expect(DEFAULT_RECONCILE_GRACE_MS).toBeGreaterThan(0);
    },
  );

  it('keeps a resource inside the grace period after a stop', () => {
    const plan = planReconciliation(
      [resource()],
      options({
        workers: [
          { applicationId: 'alpha', state: 'idle-stopped', lastActivityAt: '2026-12-13T11:45:00.000Z' },
        ],
      }),
    );
    expect(plan.deletes).toHaveLength(0);
    expect(plan.decisions[0]?.action).toMatchObject({ kind: 'keep', reason: 'within-grace' });
  });

  it('deletes a resource abandoned past the grace period', () => {
    const plan = planReconciliation(
      [resource()],
      options({
        workers: [{ applicationId: 'alpha', state: 'idle-stopped', lastActivityAt: OLD }],
      }),
    );
    expect(plan.deletes).toHaveLength(1);
    expect(plan.deletes[0]?.action).toMatchObject({ kind: 'delete', reason: 'abandoned' });
  });

  it('measures grace from the last activity, not from creation', () => {
    const recentlyActive = planReconciliation(
      [resource({ labels: { ...resource().labels, [OWNERSHIP_LABELS.createdAt]: OLD } })],
      options({
        workers: [
          { applicationId: 'alpha', state: 'stopped', lastActivityAt: '2026-12-13T11:59:00.000Z' },
        ],
      }),
    );
    expect(recentlyActive.deletes).toHaveLength(0);

    const longIdle = planReconciliation(
      [resource()],
      options({
        workers: [{ applicationId: 'alpha', state: 'stopped', lastActivityAt: OLD }],
      }),
    );
    expect(longIdle.deletes).toHaveLength(1);
  });

  it('does not touch a resource for one application while reaping another’s', () => {
    const alpha = resource();
    const beta = resource({
      name: 'dam-nat-beta',
      labels: {
        ...resource().labels,
        [OWNERSHIP_LABELS.application]: 'beta',
        [OWNERSHIP_LABELS.createdAt]: '2026-12-13T11:58:00.000Z',
      },
    });
    const plan = planReconciliation(
      [alpha, beta],
      options({
        workers: [
          { applicationId: 'alpha', state: 'idle-stopped', lastActivityAt: OLD },
          { applicationId: 'beta', state: 'running', lastActivityAt: NOW },
        ],
      }),
    );

    expect(plan.deletes.map((decision) => decision.resource.name)).toEqual(['dam-nat-alpha']);
  });

  it('is deterministic, so a retry cannot disagree with the first attempt', () => {
    const resources = [resource(), resource({ name: 'dam-disk-alpha', kind: 'disk' })];
    const first = planReconciliation(resources, options());
    const second = planReconciliation(resources, options());
    expect(first.deletes.map((decision) => decision.resource.name)).toEqual(
      second.deletes.map((decision) => decision.resource.name),
    );
  });
});

describe('audit', () => {
  it('records a row for every decision, including do-nothing ones', () => {
    const plan = planReconciliation(
      [
        resource(),
        resource({ name: 'unlabelled', labels: {} }),
        resource({ name: 'dam-disk-alpha', kind: 'disk', inUse: true }),
      ],
      options({ workers: [{ applicationId: 'alpha', state: 'idle-stopped', lastActivityAt: OLD }] }),
    );

    const entries = auditPlan(plan, 'reconciler', NOW);
    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => entry.action)).toEqual(['delete', 'alert', 'keep']);
    for (const entry of entries) {
      expect(entry.at).toBe(NOW);
      expect(entry.actor).toBe('reconciler');
    }
  });

  it('names the application in the audit row, or an empty string when unknown', () => {
    const plan = planReconciliation([resource({ labels: {} })], options());
    const [entry] = auditPlan(plan, 'reconciler', NOW);
    expect(entry?.application).toBe('');
  });
});

describe('delete outcomes', () => {
  it('treats "not found" as success, because a retried cleanup sees it', () => {
    expect(classifyDeleteOutcome({ code: 'NOT_FOUND' })).toBe('not-found');
    expect(classifyDeleteOutcome({ message: 'The resource was not found' })).toBe('not-found');
  });

  it('retries rate limits and timeouts', () => {
    expect(classifyDeleteOutcome({ code: 'RESOURCE_EXHAUSTED' })).toBe('retryable');
    expect(classifyDeleteOutcome({ code: 'UNAVAILABLE' })).toBe('retryable');
  });

  it('does not retry a permission error', () => {
    expect(classifyDeleteOutcome({ code: 'PERMISSION_DENIED' })).toBe('fatal');
  });
});
