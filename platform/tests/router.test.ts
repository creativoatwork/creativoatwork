import { describe, expect, it } from 'vitest';
import {
  assertIndependentReview,
  assertSandboxMatchesRole,
  isIndependentReview,
  route,
  type AgentPolicy,
} from '../src/index.ts';

describe('model routing', () => {
  it('implements with DeepSeek', () => {
    const policy = route('developer');
    expect(policy.provider).toBe('deepseek');
    expect(policy.sandbox).toBe('read-write');
  });

  it('reviews with a different vendor than the implementer', () => {
    expect(route('reviewer').provider).toBe('openai');
    expect(isIndependentReview(route('developer'), route('reviewer'))).toBe(true);
  });

  it('verifies independently too', () => {
    expect(isIndependentReview(route('developer'), route('verifier'))).toBe(true);
  });

  it('gives QA no model at all', () => {
    // Running a test suite is deterministic. Routing it through a language model adds a way to be
    // wrong, and no way to be more right.
    expect(route('qa').provider).toBe('none');
  });

  it('routes read-only roles to read-only sandboxes', () => {
    for (const role of ['architect', 'reviewer', 'verifier', 'security'] as const) {
      expect(route(role).sandbox).toBe('read-only');
    }
  });
});

describe('review independence', () => {
  it('rejects a review by the same provider that implemented', () => {
    expect(() =>
      assertIndependentReview({ provider: 'deepseek', model: 'a' }, { provider: 'deepseek', model: 'b' }),
    ).toThrow(/REVIEW_NOT_INDEPENDENT|same as the implementer/);
  });

  it('rejects a review that ran on no model', () => {
    expect(() =>
      assertIndependentReview(
        { provider: 'deepseek', model: 'a' },
        { provider: 'none', model: 'deterministic' },
      ),
    ).toThrow(/REVIEW_NOT_PERFORMED|none/);
  });

  it('reports independence as a value for callers that need to branch', () => {
    expect(isIndependentReview({ provider: 'deepseek', model: 'a' }, { provider: 'openai', model: 'b' })).toBe(true);
    expect(isIndependentReview({ provider: 'openai', model: 'a' }, { provider: 'openai', model: 'b' })).toBe(false);
  });
});

describe('sandbox consistency', () => {
  it('accepts the shipped routing table', () => {
    for (const role of ['architect', 'developer', 'reviewer', 'verifier', 'qa', 'security'] as const) {
      expect(() => assertSandboxMatchesRole(route(role))).not.toThrow();
    }
  });

  it('refuses a read-only role routed into a writing sandbox', () => {
    const misrouted: AgentPolicy = {
      role: 'reviewer',
      provider: 'openai',
      model: 'codex',
      sandbox: 'read-write',
      needsNetwork: false,
    };
    expect(() => assertSandboxMatchesRole(misrouted)).toThrow(/ROLE_SANDBOX_MISMATCH|must not write/);
  });
});
