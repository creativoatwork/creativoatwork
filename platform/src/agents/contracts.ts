/**
 * Agent executor contracts.
 *
 * One interface per family of agent, and a router that picks one by role. The point of the interface
 * is that the orchestration engine never learns which vendor implements a role: swapping DeepSeek
 * for another implementer is a new `AgentExecutor`, not a change to the state machine.
 *
 * Three properties are contractual rather than advisory:
 *
 * - **Availability is asked, never assumed.** `checkAvailability()` exists because a provider being
 *   configured is not the same as being reachable, and a review that silently did not run is worse
 *   than one that failed.
 * - **A timeout is a failure, not a hang.** Every invocation carries `timeoutMs` and an
 *   `AbortSignal`; an executor that ignores the signal is wrapped by the runner.
 * - **Usage is reported honestly.** `source: 'unreported'` is a legitimate answer from a CLI that
 *   cannot count tokens. It is recorded as unreported rather than invented, so cost ceilings do not
 *   quietly treat unknown usage as zero expenditure.
 */

import type { CloudProjectId, ProjectId, TaskId } from '../ids.ts';
import type { AgentRole } from '../domain/task.ts';
import type { AgentPrompt, AgentVerdict } from '../ports.ts';
import type { ExecutionContext } from '../execution/context.ts';

export type AgentProviderId = 'opencode-deepseek' | 'codex' | 'claude-code' | 'qa-tooling';

export const AGENT_PROVIDER_IDS: readonly AgentProviderId[] = [
  'opencode-deepseek',
  'codex',
  'claude-code',
  'qa-tooling',
];

export interface ProviderStatus {
  readonly available: boolean;
  readonly detail: string;
  readonly checkedAt: string;
}

export interface AgentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /**
   * `unreported` means the executor cannot measure usage. It is not zero and must not be treated as
   * zero when enforcing cost ceilings — see `src/budget/guard.ts`.
   */
  readonly source: 'provider-reported' | 'unreported';
}

export interface AgentInvocation {
  readonly role: AgentRole;
  readonly applicationId: ProjectId;
  readonly cloudProjectId: CloudProjectId;
  readonly taskId: TaskId;
  readonly attempt: number;
  readonly prompt: AgentPrompt;
  readonly workspacePath: string;
  readonly timeoutMs: number;
  readonly context: ExecutionContext;
}

export interface AgentResult {
  readonly verdict: AgentVerdict;
  readonly output: string;
  readonly findings: readonly string[];
  readonly changedFiles: readonly string[];
  readonly artifactRef: string | null;
  readonly usage: AgentUsage;
  readonly provider: AgentProviderId;
  readonly model: string;
  readonly durationMs: number;
}

export interface AgentExecutor {
  readonly provider: AgentProviderId;
  /** Roles this executor is allowed to serve. A reviewer executor never serves `developer`. */
  readonly roles: readonly AgentRole[];
  checkAvailability(): Promise<ProviderStatus>;
  invoke(invocation: AgentInvocation, signal: AbortSignal): Promise<AgentResult>;
}

/** Providers that may act as an independent reviewer of a change implemented by another provider. */
export function isIndependentOf(implementer: AgentProviderId, reviewer: AgentProviderId): boolean {
  if (implementer === reviewer) return false;
  // QA tooling is deterministic and never reviews a change; it cannot be an independent reviewer.
  return reviewer !== 'qa-tooling';
}
