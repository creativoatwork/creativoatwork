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

export type MetadataGuardReason =
  | 'supervisor-blocked'
  | 'probe-missing'
  | 'agent-reaches-metadata'
  | 'rule-missing'
  | 'not-persistent';

export type MetadataGuardDecision =
  | { readonly ok: true; readonly checked: readonly MetadataProbeTarget[] }
  | { readonly ok: false; readonly reason: MetadataGuardReason; readonly detail: string };

export interface MetadataGuardInput {
  readonly probes: readonly MetadataProbe[];
  /** The positive control: the supervisor *must* be able to reach it. */
  readonly supervisorProbe: { readonly reachable: boolean; readonly detail: string };
  readonly rules: FirewallRules;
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

  // 2. Completeness. An unrun probe is not a passing probe.
  const present = new Set(input.probes.map((probe) => probe.target));
  const missing = REQUIRED_PROBES.filter((target) => !present.has(target));
  if (missing.length > 0) {
    return {
      ok: false,
      reason: 'probe-missing',
      detail: `No result for: ${missing.join(', ')}. An unrun check is not a passed check.`,
    };
  }

  // 3. Any reachable route fails, whichever it is.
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

  // 4. The rules that are supposed to produce that result, checked by presence rather than by faith.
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

  // 5. Persistence, because a rule that exists until the next reboot is a rule that fails open later.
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
