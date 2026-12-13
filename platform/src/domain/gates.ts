/**
 * Quality gates.
 *
 * A gate is the only thing that can make a task complete. Gates are evaluated from evidence, not
 * from prose: an agent saying "tests pass" is not a gate result, and the types make that
 * distinction structural rather than a matter of everyone remembering.
 *
 * Two rules carry almost all of the weight here:
 *
 *   1. A passing result is only satisfied if `evidence.executed` is true — the command actually
 *      ran and exited. A model's claim is recorded, logged, and does not complete anything.
 *   2. An approval gate (review, verification) is void if the actor who recorded it is the actor
 *      who implemented the work. Nobody approves their own work, and this is enforced by value
 *      comparison rather than by convention.
 */

import type { ActorId } from '../ids.ts';

export const GATE_KINDS = [
  'build',
  'typecheck',
  'unit-tests',
  'rules-tests',
  'e2e',
  'security',
  'isolation',
  'review',
  'verification',
] as const;

export type GateKind = (typeof GATE_KINDS)[number];

/** Gates whose evidence is an executed command. The orchestrator runs these; nobody asserts them. */
export const EXECUTION_GATES: readonly GateKind[] = [
  'build',
  'typecheck',
  'unit-tests',
  'rules-tests',
  'e2e',
  'security',
  'isolation',
];

/** Gates that require a second party. The orchestrator invokes an independent agent. */
export const APPROVAL_GATES: readonly GateKind[] = ['review', 'verification'];

export type GateSource = 'execution' | 'review' | 'verification';
export type GateStatus = 'pass' | 'fail' | 'error' | 'skipped';

export function expectedSource(kind: GateKind): GateSource {
  if (kind === 'review') return 'review';
  if (kind === 'verification') return 'verification';
  return 'execution';
}

export function isApprovalGate(kind: GateKind): boolean {
  return APPROVAL_GATES.includes(kind);
}

export function isExecutionGate(kind: GateKind): boolean {
  return EXECUTION_GATES.includes(kind);
}

/**
 * What a gate result is allowed to claim.
 *
 * `executed` is deliberately not inferred. A result that cannot point at a command and an exit
 * code, or at a review artifact, is recorded with `executed: false` and cannot satisfy anything.
 */
export interface GateEvidence {
  readonly executed: boolean;
  readonly command: string | null;
  readonly exitCode: number | null;
  readonly summary: string;
  readonly artifactRef: string | null;
}

export interface GateResult {
  readonly kind: GateKind;
  readonly status: GateStatus;
  readonly source: GateSource;
  readonly actorId: ActorId;
  readonly at: string;
  readonly evidence: GateEvidence;
}

export type GateFailureReason =
  | 'missing'
  | 'not-passed'
  | 'unverified-evidence'
  | 'wrong-source'
  | 'self-approval';

export interface GateFailure {
  readonly kind: GateKind;
  readonly reason: GateFailureReason;
  readonly detail: string;
}

export interface GateEvaluation {
  /** True only when every required gate is satisfied. There is no partial credit. */
  readonly complete: boolean;
  readonly passed: readonly GateKind[];
  readonly failures: readonly GateFailure[];
}

/** Latest result per kind wins, so a correction cycle supersedes an earlier failure. */
export function latestGates(results: readonly GateResult[]): ReadonlyMap<GateKind, GateResult> {
  const latest = new Map<GateKind, GateResult>();
  for (const result of results) latest.set(result.kind, result);
  return latest;
}

export interface EvaluateGatesInput {
  readonly required: readonly GateKind[];
  readonly results: readonly GateResult[];
  /** Who implemented the current attempt. Null means nobody has, so no approval can be self-issued. */
  readonly implementer: ActorId | null;
}

export function evaluateGates(input: EvaluateGatesInput): GateEvaluation {
  const latest = latestGates(input.results);
  const passed: GateKind[] = [];
  const failures: GateFailure[] = [];

  for (const kind of input.required) {
    const result = latest.get(kind);
    if (!result) {
      failures.push({ kind, reason: 'missing', detail: 'No result recorded for this gate.' });
      continue;
    }
    if (result.status !== 'pass') {
      failures.push({
        kind,
        reason: 'not-passed',
        detail: `Gate status is "${result.status}": ${result.evidence.summary}`,
      });
      continue;
    }
    if (!result.evidence.executed) {
      failures.push({
        kind,
        reason: 'unverified-evidence',
        detail: 'Result claims a pass but cites no executed command or review artifact.',
      });
      continue;
    }
    if (result.source !== expectedSource(kind)) {
      failures.push({
        kind,
        reason: 'wrong-source',
        detail: `Gate "${kind}" must be sourced from "${expectedSource(kind)}", got "${result.source}".`,
      });
      continue;
    }
    if (
      isApprovalGate(kind) &&
      input.implementer !== null &&
      result.actorId === input.implementer
    ) {
      failures.push({
        kind,
        reason: 'self-approval',
        detail: 'The actor who implemented this attempt recorded the approval.',
      });
      continue;
    }
    passed.push(kind);
  }

  return { complete: failures.length === 0, passed, failures };
}

/** Gates that are not yet satisfied, in the declared order. Drives the correction prompt. */
export function unsatisfiedGates(input: EvaluateGatesInput): readonly GateKind[] {
  return evaluateGates(input).failures.map((failure) => failure.kind);
}
