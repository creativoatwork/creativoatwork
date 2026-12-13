/**
 * Outbound networking lifecycle.
 *
 * The requirement is exact: **a worker must not execute agent work before secure outbound networking
 * is ready**, and a shutdown must not leave billable network resources behind. Both are ordering
 * problems, so they are modelled as one.
 *
 * Why this is a separate port rather than part of `VmController`: the two have different failure
 * modes and different costs. A VM that fails to start is a compute problem; a VM that starts without
 * NAT cannot reach the package registry or a model API, so every gate fails for a reason that looks
 * like a code defect. Keeping them apart means the supervisor can refuse readiness, and the report
 * can say which half was missing.
 *
 * The concrete implementation is the operator's concern: `gcloud compute routers nats create` before
 * the VM is considered ready, and `... nats delete` after it stops. This module only enforces the
 * order and the refusal.
 */

import type { ProjectId } from '../ids.ts';

export interface NetworkReadiness {
  readonly ready: boolean;
  readonly detail: string;
  /** The egress address, when the provider can report one. Null when unused or unavailable. */
  readonly egressAddress: string | null;
}

/**
 * A controller owns every billable networking resource for one application: the NAT gateway and its
 * address. `teardown` must be safe to call when nothing exists, so a retried shutdown converges.
 */
export interface NetworkController {
  prepare(applicationId: ProjectId): Promise<NetworkReadiness>;
  teardown(applicationId: ProjectId): Promise<void>;
}

export class NetworkNotReadyError extends Error {
  readonly code = 'EGRESS_NOT_READY';
  constructor(
    readonly applicationId: ProjectId,
    readonly detail: string,
  ) {
    super(`Outbound networking is not ready for ${String(applicationId)}: ${detail}`);
    this.name = 'NetworkNotReadyError';
  }
}

export const READY: NetworkReadiness = {
  ready: true,
  detail: 'Outbound networking is configured.',
  egressAddress: null,
};
