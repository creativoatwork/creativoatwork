/**
 * Fleet cost controls.
 *
 * Two properties: money is integer arithmetic, and an unpriced machine is unpriced — not free.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FLEET_POLICY,
  REFERENCE_VM_PRICING,
  UNPRICED_VMS,
  evaluateFleet,
  runningTaskPolicy,
  vmCostMicros,
  type FleetPolicy,
} from '../src/index.ts';

const POLICY: FleetPolicy = {
  monthlyCeilingMicros: 10_000_000,
  perApplicationCeilingMicros: 2_000_000,
  maxConcurrentWorkers: 2,
};

describe('VM cost', () => {
  it('computes an hour of a known machine type exactly', () => {
    const result = vmCostMicros(REFERENCE_VM_PRICING, 'e2-standard-2', 3_600);
    expect(result.costMicros).toBe(67_100);
    expect(result.priced).toBe(true);
    expect(result.pricingVersion).toBe(REFERENCE_VM_PRICING.version);
  });

  it('computes a fraction of an hour proportionally', () => {
    expect(vmCostMicros(REFERENCE_VM_PRICING, 'e2-standard-2', 1_800).costMicros).toBe(33_550);
    expect(vmCostMicros(REFERENCE_VM_PRICING, 'e2-standard-2', 6).costMicros).toBe(112);
  });

  it('costs nothing for zero powered seconds', () => {
    expect(vmCostMicros(REFERENCE_VM_PRICING, 'e2-standard-2', 0)).toEqual({
      costMicros: 0,
      priced: true,
      pricingVersion: REFERENCE_VM_PRICING.version,
    });
  });

  it('reports an unknown machine type as unpriced rather than free', () => {
    const result = vmCostMicros(REFERENCE_VM_PRICING, 'c3-highcpu-192', 3_600);
    expect(result.priced).toBe(false);
    expect(result.costMicros).toBeNull();
  });

  it('has no prices by default', () => {
    expect(UNPRICED_VMS.prices).toEqual([]);
    expect(vmCostMicros(UNPRICED_VMS, 'e2-standard-2', 3_600).priced).toBe(false);
  });

  it('records where its reference rates came from', () => {
    expect(REFERENCE_VM_PRICING.source.length).toBeGreaterThan(10);
    expect(REFERENCE_VM_PRICING.verifiedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('fleet decisions', () => {
  it('allows work below every limit', () => {
    expect(
      evaluateFleet(POLICY, { runningWorkers: 1, monthSpendMicros: 0, applicationSpendMicros: 0 }).allowed,
    ).toBe(true);
  });

  it('refuses at the concurrency limit, before looking at money', () => {
    const decision = evaluateFleet(POLICY, {
      runningWorkers: 2,
      monthSpendMicros: 10_000_000,
      applicationSpendMicros: 2_000_000,
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toBe('concurrency-limit');
  });

  it('refuses at the monthly ceiling', () => {
    const decision = evaluateFleet(POLICY, {
      runningWorkers: 0,
      monthSpendMicros: 10_000_000,
      applicationSpendMicros: 0,
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toBe('monthly-ceiling');
  });

  it('refuses at an application ceiling', () => {
    const decision = evaluateFleet(POLICY, {
      runningWorkers: 0,
      monthSpendMicros: 0,
      applicationSpendMicros: 2_000_000,
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.reason).toBe('application-ceiling');
  });

  it('does not count another application’s spend against this one', () => {
    expect(
      evaluateFleet(POLICY, {
        runningWorkers: 0,
        monthSpendMicros: 5_000_000,
        applicationSpendMicros: 0,
      }).allowed,
    ).toBe(true);
  });

  it('defaults to a concurrency limit rather than unlimited', () => {
    expect(DEFAULT_FLEET_POLICY.maxConcurrentWorkers).toBe(3);
    expect(DEFAULT_FLEET_POLICY.monthlyCeilingMicros).toBeNull();
  });
});

describe('what happens to work already running', () => {
  it('always lets the current phase finish', () => {
    const denied = evaluateFleet(POLICY, {
      runningWorkers: 2,
      monthSpendMicros: 0,
      applicationSpendMicros: 0,
    });
    // A limit refuses the next phase; it does not throw away tokens already spent mid-write.
    expect(runningTaskPolicy(denied)).toBe('continue-current-phase');
    expect(runningTaskPolicy({ allowed: true })).toBe('continue-current-phase');
  });
});
