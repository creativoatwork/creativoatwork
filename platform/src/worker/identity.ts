/**
 * Worker identity — authenticated, and bound to one application by operator configuration.
 *
 * The requirement is specific: *do not trust an agent-reported project identifier as proof of
 * identity.* A worker's request body can say anything. So the project a worker acts for is derived
 * from two things it cannot forge together:
 *
 * 1. **A signed token.** HMAC-SHA256 over the token payload. A worker holding a valid token for
 *    application A cannot edit it to name application B — the signature fails.
 * 2. **An operator-authorized binding.** `workerId → applicationId`, recorded when the worker was
 *    provisioned. Even a correctly signed token that names the wrong application is refused,
 *    because the registry is the authority on which worker serves which application.
 *
 * The second check is the one that matters when a signing key leaks or a worker image is built from
 * the wrong template: the binding is data an agent never touches.
 *
 * This is real cryptography with a symmetric key, which is appropriate for a single platform
 * controlling its own workers. On GCE the same interface will be backed by instance identity tokens
 * and IAM, which is stronger; the contract does not change.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { CloudProjectId, ProjectId, WorkerId } from '../ids.ts';
import type { Clock } from '../ports.ts';

export interface WorkerBinding {
  readonly workerId: WorkerId;
  readonly applicationId: ProjectId;
  readonly cloudProjectId: CloudProjectId;
  readonly authorizedBy: string;
  readonly authorizedAt: string;
  /**
   * The worker's stable external identity: on GCE, the service account's unique id, which is the
   * `sub` of its identity token. The HMAC scheme keys on `workerId` instead, which is why this is
   * optional rather than required.
   */
  readonly identityKey?: string;
}

export interface WorkerClaim {
  /** What the token asserts. Compared against the binding before anything is trusted. */
  readonly workerId: WorkerId;
  readonly applicationId: ProjectId;
  readonly nonce: string;
  readonly expiresAt: string;
}

export interface AuthenticatedWorker {
  readonly workerId: WorkerId;
  /** Derived from the operator binding, not from the request body. */
  readonly applicationId: ProjectId;
  readonly cloudProjectId: CloudProjectId;
  readonly nonce: string;
  readonly expiresAt: string;
}

export type WorkerAuthCode =
  | 'WORKER_TOKEN_MALFORMED'
  | 'WORKER_TOKEN_INVALID'
  | 'WORKER_TOKEN_EXPIRED'
  | 'WORKER_NOT_BOUND'
  | 'WORKER_APPLICATION_MISMATCH';

export class WorkerAuthError extends Error {
  readonly code: WorkerAuthCode;
  constructor(code: WorkerAuthCode, message: string) {
    super(message);
    this.name = 'WorkerAuthError';
    this.code = code;
  }
}

export interface WorkerRegistry {
  authorize(binding: WorkerBinding): Promise<void>;
  bindingFor(workerId: WorkerId): Promise<WorkerBinding | null>;
  /** Lookup by the external identity the workload presents. Used by the GCP authenticator. */
  bindingByIdentityKey(identityKey: string): Promise<WorkerBinding | null>;
  list(): Promise<readonly WorkerBinding[]>;
}

export class InMemoryWorkerRegistry implements WorkerRegistry {
  private readonly bindings = new Map<string, WorkerBinding>();

  async authorize(binding: WorkerBinding): Promise<void> {
    // Re-pointing a worker at a different application is refused rather than overwritten: it is
    // either a provisioning mistake or an attempt to widen a worker's scope.
    const existing = this.bindings.get(String(binding.workerId));
    if (existing && String(existing.applicationId) !== String(binding.applicationId)) {
      throw new Error(
        `Worker ${String(binding.workerId)} is already bound to ${String(existing.applicationId)}. ` +
          'Decommission it before binding it to another application.',
      );
    }
    this.bindings.set(String(binding.workerId), binding);
  }

  async bindingFor(workerId: WorkerId): Promise<WorkerBinding | null> {
    return this.bindings.get(String(workerId)) ?? null;
  }

  async bindingByIdentityKey(identityKey: string): Promise<WorkerBinding | null> {
    for (const binding of this.bindings.values()) {
      if ((binding.identityKey ?? String(binding.workerId)) === identityKey) return binding;
    }
    return null;
  }

  async list(): Promise<readonly WorkerBinding[]> {
    return [...this.bindings.values()];
  }
}

interface TokenEnvelope extends WorkerClaim {
  readonly v: 1;
}

export interface WorkerAuthenticatorOptions {
  /** Symmetric signing key. In production this is a Secret Manager value, per environment. */
  readonly signingKey: string;
  readonly registry: WorkerRegistry;
  readonly clock: Clock;
}

export class WorkerAuthenticator {
  constructor(private readonly options: WorkerAuthenticatorOptions) {
    if (options.signingKey.length < 32) {
      throw new Error('Worker signing key must be at least 32 characters.');
    }
  }

  /** Issued by the operator (or, in M3, by the control plane after proving instance identity). */
  issue(claim: Omit<WorkerClaim, 'expiresAt'>, ttlMs: number): string {
    const envelope: TokenEnvelope = {
      v: 1,
      workerId: claim.workerId,
      applicationId: claim.applicationId,
      nonce: claim.nonce,
      expiresAt: new Date(Date.parse(this.options.clock.now()) + ttlMs).toISOString(),
    };
    const payload = Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');
    return `${payload}.${this.sign(payload)}`;
  }

  async authenticate(token: string): Promise<AuthenticatedWorker> {
    const parts = token.split('.');
    if (parts.length !== 2) {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Worker token is not `payload.signature`.');
    }
    const [payload, signature] = parts;
    if (!payload || !signature) {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Worker token is missing a part.');
    }

    if (!this.verify(payload, signature)) {
      throw new WorkerAuthError('WORKER_TOKEN_INVALID', 'Worker token signature does not verify.');
    }

    let claim: TokenEnvelope;
    try {
      claim = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as TokenEnvelope;
    } catch {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Worker token payload is not JSON.');
    }
    if (claim.v !== 1 || !claim.workerId || !claim.applicationId) {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Worker token payload is incomplete.');
    }

    if (Date.parse(claim.expiresAt) <= Date.parse(this.options.clock.now())) {
      throw new WorkerAuthError('WORKER_TOKEN_EXPIRED', 'Worker token has expired.');
    }

    const binding = await this.options.registry.bindingFor(claim.workerId);
    if (!binding) {
      throw new WorkerAuthError(
        'WORKER_NOT_BOUND',
        `Worker ${String(claim.workerId)} is not authorized for any application.`,
      );
    }

    // The signed claim must agree with operator configuration. This is the check that makes the
    // request body irrelevant: a worker cannot name the project it acts for.
    if (String(binding.applicationId) !== String(claim.applicationId)) {
      throw new WorkerAuthError(
        'WORKER_APPLICATION_MISMATCH',
        `Token claims ${String(claim.applicationId)} but worker ${String(claim.workerId)} is ` +
          `authorized for ${String(binding.applicationId)}.`,
      );
    }

    return {
      workerId: binding.workerId,
      applicationId: binding.applicationId,
      cloudProjectId: binding.cloudProjectId,
      nonce: claim.nonce,
      expiresAt: claim.expiresAt,
    };
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.options.signingKey).update(payload).digest('base64url');
  }

  private verify(payload: string, signature: string): boolean {
    const expected = Buffer.from(this.sign(payload), 'utf8');
    const provided = Buffer.from(signature, 'utf8');
    if (expected.length !== provided.length) return false;
    return timingSafeEqual(expected, provided);
  }
}
