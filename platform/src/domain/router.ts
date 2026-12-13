/**
 * Model routing and review independence.
 *
 * One table decides which model implements, which reviews, and which verifies. It lives here, not
 * in prompts, so a prompt injection cannot re-route work to a model it is cheaper or easier to
 * fool, and so "the reviewer must be a different system from the implementer" is a checked
 * property rather than a sentence in a document.
 *
 * `assertIndependentReview` throws. An orchestrator that tries to run a review with the same
 * provider that wrote the code gets a `DomainError`, not a silently weaker review.
 */

import { DomainError } from './task.ts';
import type { AgentRole } from './task.ts';

export type Provider = 'deepseek' | 'anthropic' | 'openai' | 'none';

export interface ModelChoice {
  readonly provider: Provider;
  readonly model: string;
}

export interface AgentPolicy extends ModelChoice {
  readonly role: AgentRole;
  /** What the sandbox permits. Read-only agents cannot change the workspace at all. */
  readonly sandbox: 'read-only' | 'read-write' | 'execute-only';
  readonly needsNetwork: boolean;
}

/**
 * Primary implementation is DeepSeek through OpenCode: cheap, strong at code, and fast enough to
 * sit inside a correction loop. Architecture and independent verification use Claude. Adversarial
 * review uses Codex on OpenAI. Those three are different vendors, which is what makes independent
 * review mean something — three prompts to one model is not independence.
 *
 * `qa` has no model at all. Running a test suite is a deterministic operation and routing it
 * through a language model would only add a way to get a wrong answer.
 */
const ROUTES: Readonly<Record<AgentRole, AgentPolicy>> = {
  architect: {
    role: 'architect',
    provider: 'anthropic',
    model: 'claude-sonnet',
    sandbox: 'read-only',
    needsNetwork: false,
  },
  developer: {
    role: 'developer',
    provider: 'deepseek',
    model: 'deepseek-chat',
    sandbox: 'read-write',
    needsNetwork: true,
  },
  reviewer: {
    role: 'reviewer',
    provider: 'openai',
    model: 'codex',
    sandbox: 'read-only',
    needsNetwork: false,
  },
  verifier: {
    role: 'verifier',
    provider: 'anthropic',
    model: 'claude-sonnet',
    sandbox: 'read-only',
    needsNetwork: false,
  },
  qa: {
    role: 'qa',
    provider: 'none',
    model: 'deterministic',
    sandbox: 'execute-only',
    needsNetwork: true,
  },
  security: {
    role: 'security',
    provider: 'openai',
    model: 'codex',
    sandbox: 'read-only',
    needsNetwork: false,
  },
};

export function route(role: AgentRole): AgentPolicy {
  return ROUTES[role];
}

/** Read-only roles cannot be routed into a sandbox that writes. Enforced, not assumed. */
export function assertSandboxMatchesRole(policy: AgentPolicy): void {
  const writes = policy.sandbox === 'read-write' || policy.sandbox === 'execute-only';
  const mayWrite = policy.role === 'developer' || policy.role === 'qa';
  if (writes && !mayWrite) {
    throw new DomainError(
      'ROLE_SANDBOX_MISMATCH',
      `Role "${policy.role}" is routed to a "${policy.sandbox}" sandbox but must not write.`,
    );
  }
}

/**
 * The independence rule.
 *
 * Same provider fails, whichever roles are involved, and so does a provider-less review: a review
 * with `provider: 'none'` did not happen, it was merely recorded.
 */
export function assertIndependentReview(
  implementer: ModelChoice,
  reviewer: ModelChoice,
): void {
  if (reviewer.provider === 'none') {
    throw new DomainError('REVIEW_NOT_PERFORMED', 'A review must run on a model; "none" is not one.');
  }
  if (implementer.provider !== 'none' && implementer.provider === reviewer.provider) {
    throw new DomainError(
      'REVIEW_NOT_INDEPENDENT',
      `Reviewer provider "${reviewer.provider}" is the same as the implementer's. ` +
        'Independent review requires a different vendor.',
    );
  }
}

export function isIndependentReview(implementer: ModelChoice, reviewer: ModelChoice): boolean {
  try {
    assertIndependentReview(implementer, reviewer);
    return true;
  } catch {
    return false;
  }
}
