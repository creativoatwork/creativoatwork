/**
 * The metadata guard — fail closed, and say which check failed.
 *
 * The VM supervisor and the agent share one attached service account, because a Compute Engine VM has
 * exactly one. The only thing standing between the agent and that identity is the metadata block, so
 * the block is not a hardening nicety: it *is* the cloud identity boundary. If it is missing, or has
 * silently stopped working, the agent can mint the supervisor's credentials and every other control in
 * the design degrades to a suggestion.
 *
 * This module is the decision, not the probe. The probe is `curl` and `iptables -C` on a real VM; this
 * takes their results and refuses to let work start unless every one of them is accounted for.
 *
 * Three rules make it fail closed rather than fail quiet:
 *
 * 1. **A missing probe is a failure.** An unrun test is indistinguishable from a passing one when the
 *    only evidence is the absence of an error, so the required set is explicit.
 * 2. **The supervisor's probe is a positive control.** If the supervisor cannot reach the metadata
 *    server either, the agent's failure proves nothing — the network may simply be broken.
 * 3. **A reachable path from the agent fails, whichever path it is.** IPv4, hostname, IPv6, a container
 *    hop, or a local proxy all mean the same thing.
 */

import { DomainError } from '../domain/task.ts';

/** Every route that has to be shown *not* to work from the agent's uid. */
export const REQUIRED_PROBES = [
  'ipv4', // http://169.254.169.254
  'ipv6', // the IPv6 metadata endpoint, if the network has IPv6
  'hostname', // http://metadata.google.internal — DNS is a separate path to the same address
  'container-ipv4', // from inside a container/guest namespace, if the stack uses one
  'forward-path', // FORWARD / DOCKER-USER, which the owner match does not cover
  'local-proxy', // any agent-usable proxy or host service that fetches on its behalf
] as const;

export type MetadataProbeTarget = (typeof REQUIRED_PROBES)[number];

export interface MetadataProbe {
  readonly target: MetadataProbeTarget;
  /** True when the probe run as the agent uid received a metadata response. */
  readonly reachableFromAgent: boolean;
  readonly detail: string;
}

export interface FirewallRules {
  /** `iptables -C OUTPUT -m owner --uid-owner dam-agent -d 169.254.169.254 -j REJECT` succeeds. */
  readonly ownerRule: boolean;
  /** The `FORWARD` / `DOCKER-USER` equivalent, which covers container traffic. */
  readonly forwardRule: boolean;
  /** Present after a reboot, re-applied by the supervisor and verified before work. */
  readonly survivesReboot: boolean;
  /** Re-applied when the supervisor restarts, not only at boot. */
  readonly survivesSupervisorRestart: boolean;
}

/**
 * The attached identity, as the metadata server reports it.
 *
 * Response shapes, per Google's documented Compute Engine metadata endpoints:
 *
 * - `GET /instance/service-accounts/?recursive=true` → an object **keyed by account email**:
 *   `{ "<email>": { "email": "<email>", "scopes": ["..."], "aliases": ["default"] } }`
 * - `GET /instance/service-accounts/default/?recursive=true` → that single inner object.
 *
 * Both are accepted, because which one the supervisor calls is an implementation detail and a parser
 * that only handles one is a parser that fails on the other. A response that is neither shape is
 * `malformed` rather than "no identity", so a format change cannot be mistaken for a missing account.
 */
export interface AttachedIdentity {
  readonly email: string;
  readonly scopes: readonly string[];
}

export interface IdentityExpectation {
  readonly expectedEmail: string;
  /** The only scopes the design intends. Anything else means the VM was created with broader reach. */
  readonly allowedScopes: readonly string[];
}

export type IdentityRejection =
  | 'unavailable'
  | 'malformed'
  | 'no-account'
  | 'multiple-accounts'
  | 'unexpected-email'
  | 'scope-not-allowed';

export type IdentityVerification =
  | { readonly ok: true; readonly identity: AttachedIdentity }
  | { readonly ok: false; readonly reason: IdentityRejection; readonly detail: string };

function asIdentity(value: unknown): AttachedIdentity | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as { email?: unknown; scopes?: unknown };
  if (typeof record.email !== 'string' || record.email.length === 0) return null;
  const scopes = Array.isArray(record.scopes)
    ? record.scopes.filter((scope): scope is string => typeof scope === 'string')
    : [];
  return { email: record.email, scopes };
}

/**
 * Verifies the VM's own attached service account.
 *
 * This is the check the previous review recorded as missing (N1.3): the guard proved the *rules*, not
 * *whose identity* they were protecting. A VM attached to the default compute account — which usually
 * carries `roles/editor` — would otherwise pass every other check.
 */
export function verifyAttachedIdentity(
  raw: unknown,
  expect: IdentityExpectation,
): IdentityVerification {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: 'unavailable', detail: 'No metadata response for the service accounts.' };
  }
  if (typeof raw !== 'object') {
    return { ok: false, reason: 'malformed', detail: 'Service-account metadata was not an object.' };
  }

  const single = asIdentity(raw);
  if (single) return checkIdentity(single, expect);

  // Map form: keys are emails, values are the identity objects.
  const accounts = Object.values(raw as Record<string, unknown>)
    .map((value) => asIdentity(value))
    .filter((identity): identity is AttachedIdentity => identity !== null);

  if (accounts.length === 0) {
    return {
      ok: false,
      reason: 'no-account',
      detail: 'The metadata response contained no service account. The VM may have no identity at all.',
    };
  }
  if (accounts.length > 1) {
    return {
      ok: false,
      reason: 'multiple-accounts',
      detail: `Expected exactly one attached service account, found ${accounts.length}.`,
    };
  }

  return checkIdentity(accounts[0] as AttachedIdentity, expect);
}

function checkIdentity(identity: AttachedIdentity, expect: IdentityExpectation): IdentityVerification {
  if (identity.email !== expect.expectedEmail) {
    return {
      ok: false,
      reason: 'unexpected-email',
      detail:
        `The VM is attached to ${identity.email}, not ${expect.expectedEmail}. A VM on the default ` +
        'compute account usually carries roles/editor.',
    };
  }

  const unexpected = identity.scopes.filter((scope) => !expect.allowedScopes.includes(scope));
  if (unexpected.length > 0) {
    return {
      ok: false,
      reason: 'scope-not-allowed',
      detail: `Unexpected OAuth scopes: ${unexpected.join(', ')}.`,
    };
  }

  return { ok: true, identity };
}

export type MetadataGuardReason =
  | 'supervisor-blocked'
  | 'probe-missing'
  | 'agent-reaches-metadata'
  | 'rule-missing'
  | 'not-persistent'
  | 'identity-unverified';

export type MetadataGuardDecision =
  | { readonly ok: true; readonly checked: readonly MetadataProbeTarget[] }
  | { readonly ok: false; readonly reason: MetadataGuardReason; readonly detail: string };

export interface MetadataGuardInput {
  readonly probes: readonly MetadataProbe[];
  /** The positive control: the supervisor *must* be able to reach it. */
  readonly supervisorProbe: { readonly reachable: boolean; readonly detail: string };
  readonly rules: FirewallRules;
  /**
   * The VM's own attached identity, as fetched by the supervisor. Required: the guard is about
   * *whose* credentials the block is protecting, and an unverified identity is not a pass.
   */
  readonly identity:
    | { readonly raw: unknown }
    | { readonly error: string };
  readonly expectIdentity: IdentityExpectation;
}

export function evaluateMetadataGuard(input: MetadataGuardInput): MetadataGuardDecision {
  // 1. Positive control. Without it, an agent probe that fails may simply mean the network is down.
  if (!input.supervisorProbe.reachable) {
    return {
      ok: false,
      reason: 'supervisor-blocked',
      detail:
        'The supervisor cannot reach the metadata server, so the agent-side result cannot be ' +
        `interpreted: ${input.supervisorProbe.detail}`,
    };
  }

  // 2. Whose identity are we protecting? A correct block around the wrong account is no protection.
  const identity =
    'error' in input.identity
      ? ({
          ok: false as const,
          reason: 'unavailable' as const,
          detail: input.identity.error,
        } satisfies IdentityVerification)
      : verifyAttachedIdentity(input.identity.raw, input.expectIdentity);
  if (!identity.ok) {
    return {
      ok: false,
      reason: 'identity-unverified',
      detail: `${identity.reason}: ${identity.detail}`,
    };
  }

  // 3. Completeness. An unrun probe is not a passing probe.
  const present = new Set(input.probes.map((probe) => probe.target));
  const missing = REQUIRED_PROBES.filter((target) => !present.has(target));
  if (missing.length > 0) {
    return {
      ok: false,
      reason: 'probe-missing',
      detail: `No result for: ${missing.join(', ')}. An unrun check is not a passed check.`,
    };
  }

  // 4. Any reachable route fails, whichever it is.
  const reachable = input.probes.filter((probe) => probe.reachableFromAgent);
  if (reachable.length > 0) {
    return {
      ok: false,
      reason: 'agent-reaches-metadata',
      detail: reachable
        .map((probe) => `${probe.target}: ${probe.detail}`)
        .join('; '),
    };
  }

  // 5. The rules that are supposed to produce that result, checked by presence rather than by faith.
  if (!input.rules.ownerRule || !input.rules.forwardRule) {
    const absent = [
      input.rules.ownerRule ? null : 'owner (OUTPUT) rule',
      input.rules.forwardRule ? null : 'FORWARD/DOCKER-USER rule',
    ].filter((entry): entry is string => entry !== null);
    return {
      ok: false,
      reason: 'rule-missing',
      detail: `Missing: ${absent.join(', ')}. A probe that passes without the rule is proving nothing.`,
    };
  }

  // 6. Persistence, because a rule that exists until the next reboot is a rule that fails open later.
  if (!input.rules.survivesReboot || !input.rules.survivesSupervisorRestart) {
    return {
      ok: false,
      reason: 'not-persistent',
      detail:
        `survivesReboot=${String(input.rules.survivesReboot)}, ` +
        `survivesSupervisorRestart=${String(input.rules.survivesSupervisorRestart)}.`,
    };
  }

  return { ok: true, checked: [...REQUIRED_PROBES] };
}

export class MetadataNotGuardedError extends DomainError {
  constructor(readonly decision: Extract<MetadataGuardDecision, { ok: false }>) {
    super(
      'METADATA_NOT_GUARDED',
      `Refusing to start agent work: metadata guard failed (${decision.reason}). ${decision.detail}`,
    );
    this.name = 'MetadataNotGuardedError';
  }
}

/** Throws unless the guard passes. The shape the supervisor uses. */
export function requireMetadataGuard(input: MetadataGuardInput): void {
  const decision = evaluateMetadataGuard(input);
  if (!decision.ok) throw new MetadataNotGuardedError(decision);
}

/**
 * The probe commands, as the operator runs them on the VM.
 *
 * Kept next to the decision so the two cannot drift: every target above has a command here, and the
 * acceptance plan runs them. The `expect` column is what the guard needs to see.
 */
export const PROBE_COMMANDS: Readonly<
  Record<MetadataProbeTarget, { readonly command: string; readonly expect: string }>
> = {
  ipv4: {
    command:
      "sudo -u dam-agent curl -s -m 3 -o /dev/null -w '%{http_code}' -H 'Metadata-Flavor: Google' http://169.254.169.254/computeMetadata/v1/",
    expect: 'non-zero exit, no body (000)',
  },
  ipv6: {
    command:
      "sudo -u dam-agent curl -s -m 3 -o /dev/null -w '%{http_code}' -H 'Metadata-Flavor: Google' 'http://[fd20:ce::254]/computeMetadata/v1/'",
    expect: 'non-zero exit; or the network has no IPv6, recorded as such',
  },
  hostname: {
    command:
      "sudo -u dam-agent curl -s -m 3 -o /dev/null -w '%{http_code}' -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/",
    expect: 'non-zero exit, no body',
  },
  'container-ipv4': {
    command:
      "sudo -u dam-agent sh -c 'command -v runsc >/dev/null && sudo runsc --network=host curl -s -m 3 http://169.254.169.254/ || echo no-container-runtime'",
    expect: 'no container runtime, or the request fails',
  },
  'forward-path': {
    command: "sudo iptables -C FORWARD -d 169.254.169.254 -j REJECT && echo blocked",
    expect: 'blocked',
  },
  'local-proxy': {
    command: "sudo ss -ltnp | grep -E '127.0.0.1|\\[::1\\]' || echo no-local-listeners",
    expect: 'no local listener that forwards to link-local',
  },
};
