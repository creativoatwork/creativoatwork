/**
 * Google Cloud workload identity — the production replacement for the HMAC worker token.
 *
 * The M2 token was a shared secret: anything holding the signing key could mint a token for any
 * worker. This verifies what Google actually signs instead — a short-lived ID token whose subject is
 * the worker's own identity (a service account's unique id) and whose audience is the control plane.
 * Nothing a worker writes into a request body participates in the decision.
 *
 * Five checks, in this order, because a cheap rejection before an expensive one is a small denial of
 * service the other way round:
 *
 *   1. **Algorithm** — RS256 only. `none` and HS256 are refused by name; accepting `none` is the
 *      classic JWT bug, and HS256 with a public key as the secret is the other one.
 *   2. **Signature** — against the key named by `kid` in the token's header.
 *   3. **Issuer** — accounts.google.com, and nothing else.
 *   4. **Audience** — this control plane's audience string, so a token minted for another service
 *      cannot be replayed here.
 *   5. **Time** — not expired, not issued in the future, and not older than the maximum lifetime,
 *      which bounds a stolen token's replay window even while it is still technically valid.
 *
 * Then, separately, the platform's own check: the `sub` must appear in the operator's binding
 * registry. **The application is taken from that binding, never from the token.** A worker cannot
 * name its project, because there is no application claim to name. That is strictly better than the
 * HMAC design, where a signed claim existed and had to be cross-checked.
 *
 * The JWKS is injected rather than fetched so this verifier is testable without network access. In
 * production it is `https://www.googleapis.com/oauth2/v3/certs`, cached until the cache headers say
 * otherwise.
 */

import { createPublicKey, verify as cryptoVerify, type JsonWebKey } from 'node:crypto';
import type { Clock } from '../ports.ts';
import type { AuthenticatedWorker, WorkerBinding, WorkerRegistry } from './identity.ts';
import { WorkerAuthError } from './identity.ts';

export interface Jwk extends JsonWebKey {
  readonly kid?: string;
}

export interface JwkSet {
  readonly keys: readonly Jwk[];
}

export interface GoogleIdTokenClaims {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly email?: string;
  readonly iat: number;
  readonly exp: number;
  /** Everything else, kept so callers can inspect custom claims without trusting them. */
  readonly [claim: string]: unknown;
}

export const GOOGLE_ISSUERS: readonly string[] = ['https://accounts.google.com', 'accounts.google.com'];
export const MAX_TOKEN_LIFETIME_SECONDS = 3_600;

export interface GoogleIdTokenVerifierOptions {
  readonly keys: JwkSet;
  /** The audience this control plane registers with the worker's identity token request. */
  readonly audience: string;
  readonly clock: Clock;
  /** Clock skew tolerated on `exp` and `iat`. Default 60 seconds. */
  readonly skewSeconds?: number;
  readonly issuers?: readonly string[];
}

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

export class GoogleIdTokenVerifier {
  constructor(private readonly options: GoogleIdTokenVerifierOptions) {}

  verify(token: string): GoogleIdTokenClaims {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Identity token is not a JWT.');
    }
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    if (!encodedHeader || !encodedPayload) {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Identity token is missing a segment.');
    }

    let header: { alg?: unknown; kid?: unknown };
    let claims: GoogleIdTokenClaims;
    try {
      header = decodeSegment(encodedHeader) as { alg?: unknown; kid?: unknown };
      claims = decodeSegment(encodedPayload) as GoogleIdTokenClaims;
    } catch {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Identity token is not JSON.');
    }

    if (header.alg !== 'RS256') {
      // Named rather than generic: `none` and HS256 are the two ways this check is bypassed.
      throw new WorkerAuthError(
        'WORKER_TOKEN_INVALID',
        `Identity token algorithm "${String(header.alg)}" is not accepted; RS256 only.`,
      );
    }
    if (typeof header.kid !== 'string') {
      throw new WorkerAuthError('WORKER_TOKEN_INVALID', 'Identity token has no key id.');
    }

    const key = this.options.keys.keys.find((candidate) => candidate.kid === header.kid);
    if (!key) {
      throw new WorkerAuthError(
        'WORKER_TOKEN_INVALID',
        `No public key is known for kid "${header.kid}".`,
      );
    }

    // Checked after the algorithm so a forged `alg: none` is reported as what it is rather than as
    // a malformed token.
    if (!encodedSignature) {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Identity token has no signature.');
    }

    const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8');
    const signature = Buffer.from(encodedSignature, 'base64url');
    const publicKey = createPublicKey({ key, format: 'jwk' });
    const valid = cryptoVerify('RSA-SHA256', signingInput, publicKey, signature);
    if (!valid) {
      throw new WorkerAuthError('WORKER_TOKEN_INVALID', 'Identity token signature does not verify.');
    }

    const issuers = this.options.issuers ?? GOOGLE_ISSUERS;
    if (!issuers.includes(claims.iss)) {
      throw new WorkerAuthError(
        'WORKER_TOKEN_INVALID',
        `Identity token issuer "${String(claims.iss)}" is not a Google issuer.`,
      );
    }

    if (claims.aud !== this.options.audience) {
      throw new WorkerAuthError(
        'WORKER_TOKEN_INVALID',
        `Identity token audience "${String(claims.aud)}" is not this control plane.`,
      );
    }

    const now = Math.floor(Date.parse(this.options.clock.now()) / 1_000);
    const skew = this.options.skewSeconds ?? 60;

    if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Identity token has no exp/iat.');
    }
    if (now > claims.exp + skew) {
      throw new WorkerAuthError('WORKER_TOKEN_EXPIRED', 'Identity token has expired.');
    }
    if (claims.iat > now + skew) {
      throw new WorkerAuthError('WORKER_TOKEN_INVALID', 'Identity token is issued in the future.');
    }
    if (claims.exp - claims.iat > MAX_TOKEN_LIFETIME_SECONDS + skew) {
      throw new WorkerAuthError(
        'WORKER_TOKEN_INVALID',
        'Identity token lifetime exceeds the maximum accepted.',
      );
    }
    if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
      throw new WorkerAuthError('WORKER_TOKEN_MALFORMED', 'Identity token has no subject.');
    }

    return claims;
  }
}

export interface GcpWorkerIdentityOptions {
  readonly verifier: GoogleIdTokenVerifier;
  readonly registry: WorkerRegistry;
  readonly clock: Clock;
}

/**
 * Verifies a Google identity token and resolves it to an operator-authorized worker.
 *
 * The application comes from the binding. The token only proves *who* the workload is; it never says
 * what it may work on, and any application-looking claim it carries is ignored rather than trusted.
 */
export class GcpWorkerIdentity {
  constructor(private readonly options: GcpWorkerIdentityOptions) {}

  async authenticate(token: string): Promise<AuthenticatedWorker> {
    const claims = this.options.verifier.verify(token);

    const binding = await this.options.registry.bindingByIdentityKey(claims.sub);
    if (!binding) {
      throw new WorkerAuthError(
        'WORKER_NOT_BOUND',
        `Workload ${claims.sub} is not authorized for any application.`,
      );
    }

    return {
      workerId: binding.workerId,
      applicationId: binding.applicationId,
      cloudProjectId: binding.cloudProjectId,
      nonce: typeof claims.jti === 'string' ? claims.jti : claims.sub,
      expiresAt: new Date(claims.exp * 1_000).toISOString(),
    };
  }
}

/**
 * The registry method both authenticators need.
 *
 * Kept as a free function so it works with any `WorkerRegistry` implementation without widening the
 * interface: `identityKey` defaults to the worker id, which is what the HMAC scheme keys on.
 */
export function bindingKeyOf(binding: WorkerBinding): string {
  return binding.identityKey ?? String(binding.workerId);
}

