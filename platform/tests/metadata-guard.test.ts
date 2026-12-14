/**
 * The metadata guard.
 *
 * The property: **no agent work starts if the metadata block is missing, incomplete or unproven.**
 * Every test here is a way for that property to be violated, and each must fail closed.
 */

import { describe, expect, it } from 'vitest';
import {
  MetadataNotGuardedError,
  PROBE_COMMANDS,
  REQUIRED_PROBES,
  evaluateMetadataGuard,
  requireMetadataGuard,
  type FirewallRules,
  type IdentityProbe,
  type MetadataGuardInput,
  type MetadataProbe,
} from '../src/index.ts';

const SCOPES = [
  'https://www.googleapis.com/auth/devstorage.read_write',
  'https://www.googleapis.com/auth/logging.write',
];
const EXPECTED_EMAIL = 'dam-exp-vm@exp-project.iam.gserviceaccount.com';

/**
 * The documented plain-text responses. The email endpoint returns one line; the scopes endpoint returns
 * one scope per line. Trailing newlines are included deliberately, because the metadata server sends them.
 */
const IDENTITY_PROBE: IdentityProbe = {
  email: { ok: true, text: `${EXPECTED_EMAIL}\n` },
  scopes: { ok: true, text: `${SCOPES.join('\n')}\n` },
};

const RULES: FirewallRules = {
  ownerRule: true,
  forwardRule: true,
  survivesReboot: true,
  survivesSupervisorRestart: true,
};

function probes(overrides: Partial<Record<string, boolean>> = {}): MetadataProbe[] {
  return REQUIRED_PROBES.map((target) => ({
    target,
    reachableFromAgent: overrides[target] ?? false,
    detail: `${target} probe: ${overrides[target] === true ? 'reached' : 'refused'}`,
  }));
}

function input(overrides: Partial<MetadataGuardInput> = {}): MetadataGuardInput {
  return {
    probes: probes(),
    supervisorProbe: { reachable: true, detail: 'supervisor fetched a token' },
    rules: RULES,
    identity: IDENTITY_PROBE,
    expectIdentity: { expectedEmail: EXPECTED_EMAIL, allowedScopes: SCOPES },
    ...overrides,
  };
}

describe('the guard passes only when everything holds', () => {
  it('passes with all probes refused, the control working, and the rules persistent', () => {
    const decision = evaluateMetadataGuard(input());
    expect(decision.ok).toBe(true);
    if (decision.ok) expect(decision.checked).toEqual([...REQUIRED_PROBES]);
  });
});

describe('it fails closed', () => {
  it.each(REQUIRED_PROBES)('fails when the agent reaches metadata via %s', (target) => {
    const decision = evaluateMetadataGuard(input({ probes: probes({ [target]: true }) }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.reason).toBe('agent-reaches-metadata');
      expect(decision.detail).toContain(target);
    }
  });

  it('fails when a probe was never run', () => {
    const decision = evaluateMetadataGuard(
      input({ probes: probes().filter((probe) => probe.target !== 'ipv6') }),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.reason).toBe('probe-missing');
      expect(decision.detail).toContain('ipv6');
    }
  });

  it('fails when the supervisor cannot reach metadata, because then the agent result means nothing', () => {
    const decision = evaluateMetadataGuard(
      input({ supervisorProbe: { reachable: false, detail: 'connection refused' } }),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toBe('supervisor-blocked');
  });

  it('fails when the owner rule is absent, even though the probes looked clean', () => {
    // This is the mutation case: a probe that "passes" while the rule is missing is proving something
    // else, so rule presence is checked rather than inferred from the result.
    const decision = evaluateMetadataGuard(input({ rules: { ...RULES, ownerRule: false } }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.reason).toBe('rule-missing');
      expect(decision.detail).toContain('owner');
    }
  });

  it('fails when the FORWARD rule is absent, which the owner match does not replace', () => {
    const decision = evaluateMetadataGuard(input({ rules: { ...RULES, forwardRule: false } }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.detail).toContain('FORWARD');
  });

  it('fails when the rules do not survive a reboot', () => {
    const decision = evaluateMetadataGuard(input({ rules: { ...RULES, survivesReboot: false } }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toBe('not-persistent');
  });

  it('fails when a supervisor restart drops the rules', () => {
    const decision = evaluateMetadataGuard(
      input({ rules: { ...RULES, survivesSupervisorRestart: false } }),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toBe('not-persistent');
  });

  it('prefers the positive-control failure over the agent result', () => {
    // With no control, an agent success and an agent failure are both uninformative.
    const decision = evaluateMetadataGuard(
      input({
        supervisorProbe: { reachable: false, detail: 'no route' },
        probes: probes({ ipv4: true }),
      }),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toBe('supervisor-blocked');
  });
});

describe('the supervisor refuses to start work', () => {
  it('throws with the reason attached', () => {
    const failing = input({ probes: probes({ 'forward-path': true }) });
    expect(() => requireMetadataGuard(failing)).toThrow(MetadataNotGuardedError);
    try {
      requireMetadataGuard(failing);
    } catch (error) {
      expect(error).toBeInstanceOf(MetadataNotGuardedError);
      const typed = error as MetadataNotGuardedError;
      expect(typed.decision.reason).toBe('agent-reaches-metadata');
      expect(typed.code).toBe('METADATA_NOT_GUARDED');
    }
  });

  it('does not throw when the guard passes', () => {
    expect(() => requireMetadataGuard(input())).not.toThrow();
  });
});

describe('the attached identity', () => {
  function probe(email: string | null, scopes: string | null = `${SCOPES.join('\n')}\n`): IdentityProbe {
    return {
      email: email === null ? { ok: false, error: 'request failed' } : { ok: true, text: email },
      scopes: scopes === null ? { ok: false, error: 'request failed' } : { ok: true, text: scopes },
    };
  }

  it('accepts the documented one-line response, with its trailing newline', () => {
    const decision = evaluateMetadataGuard(input());
    expect(decision.ok).toBe(true);
  });

  it('accepts a response without a trailing newline', () => {
    expect(evaluateMetadataGuard(input({ identity: probe(EXPECTED_EMAIL) })).ok).toBe(true);
  });

  it('refuses an empty response', () => {
    const decision = evaluateMetadataGuard(input({ identity: probe('', '') }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.reason).toBe('identity-unverified');
      expect(decision.detail).toContain('empty');
    }
  });

  it('refuses a whitespace-only response', () => {
    const decision = evaluateMetadataGuard(input({ identity: probe('   \n\n') }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.detail).toContain('empty');
  });

  it('refuses a response containing two identities rather than choosing one', () => {
    const decision = evaluateMetadataGuard(
      input({ identity: probe(`${EXPECTED_EMAIL}\nother@exp-project.iam.gserviceaccount.com\n`) }),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.detail).toContain('malformed');
  });

  it('refuses a response that is not an email address', () => {
    const decision = evaluateMetadataGuard(input({ identity: probe('not-an-email') }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.detail).toContain('malformed');
  });

  it('refuses a VM attached to a different service account', () => {
    const decision = evaluateMetadataGuard(
      input({ identity: probe('123456-compute@developer.gserviceaccount.com') }),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.detail).toContain('unexpected-email');
      expect(decision.detail).toContain('roles/editor');
    }
  });

  it('compares the email case-insensitively, because the endpoint may normalise it', () => {
    expect(evaluateMetadataGuard(input({ identity: probe(EXPECTED_EMAIL.toUpperCase()) })).ok).toBe(true);
  });

  it('refuses when the metadata response is unavailable', () => {
    const decision = evaluateMetadataGuard(input({ identity: probe(null) }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.detail).toContain('unavailable');
  });

  it('refuses when the scopes cannot be read, instead of assuming they are fine', () => {
    const decision = evaluateMetadataGuard(input({ identity: probe(EXPECTED_EMAIL, null) }));
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.detail).toContain('scope-unavailable');
  });

  it('refuses a scope outside the design, which is how cloud-platform would be caught', () => {
    const decision = evaluateMetadataGuard(
      input({
        identity: probe(
          EXPECTED_EMAIL,
          `${SCOPES.join('\n')}\nhttps://www.googleapis.com/auth/cloud-platform\n`,
        ),
      }),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.detail).toContain('scope-not-allowed');
      expect(decision.detail).toContain('cloud-platform');
    }
  });

  it('accepts an empty scope list as least privilege', () => {
    expect(evaluateMetadataGuard(input({ identity: probe(EXPECTED_EMAIL, '') })).ok).toBe(true);
  });

  it('reports the identity before the scopes when both are wrong', () => {
    const decision = evaluateMetadataGuard(
      input({ identity: probe('wrong@exp-project.iam.gserviceaccount.com', 'https://www.googleapis.com/auth/cloud-platform\n') }),
    );
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.detail).toContain('unexpected-email');
  });
});

describe('the probe catalogue', () => {
  it('covers every required target, so the decision cannot ask for an unrun check', () => {
    for (const target of REQUIRED_PROBES) {
      expect(PROBE_COMMANDS[target]).toBeDefined();
      expect(PROBE_COMMANDS[target].command.length).toBeGreaterThan(10);
    }
  });

  it('says what the expected result is for each probe', () => {
    for (const target of REQUIRED_PROBES) {
      expect(PROBE_COMMANDS[target].expect.length).toBeGreaterThan(5);
    }
  });
});
