import { describe, expect, it } from 'vitest';
import {
  actorId,
  evaluateGates,
  expectedSource,
  isExecutionGate,
  type GateKind,
  type GateResult,
} from '../src/index.ts';

const IMPLEMENTER = actorId('actor-developer');
const REVIEWER = actorId('actor-reviewer');

function result(kind: GateKind, overrides: Partial<GateResult> = {}): GateResult {
  const execution = isExecutionGate(kind);
  return {
    kind,
    status: 'pass',
    source: expectedSource(kind),
    actorId: REVIEWER,
    at: '2026-01-01T00:00:00.000Z',
    evidence: {
      executed: true,
      command: execution ? `npm run ${kind}` : null,
      exitCode: execution ? 0 : null,
      summary: 'ok',
      artifactRef: execution ? null : 'artifact://review/1',
    },
    ...overrides,
  };
}

const ALL: readonly GateKind[] = ['build', 'typecheck', 'unit-tests', 'review', 'verification'];

describe('gate evaluation', () => {
  it('completes only when every required gate passes', () => {
    const evaluation = evaluateGates({
      required: ALL,
      results: ALL.map((kind) => result(kind)),
      implementer: IMPLEMENTER,
    });
    expect(evaluation.complete).toBe(true);
    expect(evaluation.failures).toEqual([]);
    expect(evaluation.passed).toEqual(ALL);
  });

  it('reports a missing gate rather than assuming it', () => {
    const evaluation = evaluateGates({
      required: ['build', 'review'],
      results: [result('build')],
      implementer: IMPLEMENTER,
    });
    expect(evaluation.complete).toBe(false);
    expect(evaluation.failures).toEqual([
      expect.objectContaining({ kind: 'review', reason: 'missing' }),
    ]);
  });

  it('treats a failed gate as failed', () => {
    const evaluation = evaluateGates({
      required: ['unit-tests'],
      results: [result('unit-tests', { status: 'fail' })],
      implementer: IMPLEMENTER,
    });
    expect(evaluation.failures[0]).toMatchObject({ kind: 'unit-tests', reason: 'not-passed' });
  });

  it('refuses a pass that cites no executed evidence', () => {
    const claimed = result('build', {
      evidence: {
        executed: false,
        command: null,
        exitCode: null,
        summary: 'the agent reports that the build passes',
        artifactRef: null,
      },
    });
    const evaluation = evaluateGates({
      required: ['build'],
      results: [claimed],
      implementer: IMPLEMENTER,
    });
    expect(evaluation.complete).toBe(false);
    expect(evaluation.failures[0]).toMatchObject({ reason: 'unverified-evidence' });
  });

  it('refuses an approval recorded by the implementer', () => {
    const evaluation = evaluateGates({
      required: ['review'],
      results: [result('review', { actorId: IMPLEMENTER })],
      implementer: IMPLEMENTER,
    });
    expect(evaluation.complete).toBe(false);
    expect(evaluation.failures[0]).toMatchObject({ kind: 'review', reason: 'self-approval' });
  });

  it('does not apply the self-approval rule to deterministic gates', () => {
    // The implementer is allowed to have run the build; that is what a build gate is.
    const evaluation = evaluateGates({
      required: ['build'],
      results: [result('build', { actorId: IMPLEMENTER })],
      implementer: IMPLEMENTER,
    });
    expect(evaluation.complete).toBe(true);
  });

  it('refuses an approval attributed to the wrong source', () => {
    const evaluation = evaluateGates({
      required: ['verification'],
      results: [result('verification', { source: 'review' })],
      implementer: IMPLEMENTER,
    });
    expect(evaluation.complete).toBe(false);
    expect(evaluation.failures[0]).toMatchObject({ reason: 'wrong-source' });
  });

  it('lets a later result supersede an earlier one in both directions', () => {
    const required: readonly GateKind[] = ['unit-tests'];
    const recovered = evaluateGates({
      required,
      results: [result('unit-tests', { status: 'fail' }), result('unit-tests')],
      implementer: IMPLEMENTER,
    });
    expect(recovered.complete).toBe(true);

    const regressed = evaluateGates({
      required,
      results: [result('unit-tests'), result('unit-tests', { status: 'fail' })],
      implementer: IMPLEMENTER,
    });
    expect(regressed.complete).toBe(false);
  });

  it('requires approval even when the implementer is unknown', () => {
    // implementer: null cannot trigger self-approval, but it also cannot be used to wave an
    // approval through: the gate still has to be a real, executed, correctly-sourced result.
    const evaluation = evaluateGates({
      required: ['review'],
      results: [result('review', { evidence: { executed: false, command: null, exitCode: null, summary: 'n/a', artifactRef: null } })],
      implementer: null,
    });
    expect(evaluation.complete).toBe(false);
    expect(evaluation.failures[0]).toMatchObject({ reason: 'unverified-evidence' });
  });
});
