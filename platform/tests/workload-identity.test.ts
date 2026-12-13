/**
 * Google Cloud workload identity, verified for real against a locally generated RSA key.
 *
 * The point of these tests is that nothing is stubbed: a key pair is generated, a JWT is signed by
 * hand, and the verifier either accepts it or does not. That is the same code path a GCE instance
 * token takes in production, minus the metadata server.
 */

import { createHmac, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GcpWorkerIdentity,
  GoogleIdTokenVerifier,
  InMemoryWorkerRegistry,
  cloudProjectId,
  projectId,
  workerId,
  WorkerAuthError,
  type JwkSet,
} from '../src/index.ts';
import { ManualClock } from './support/doubles.ts';

const clock = new ManualClock('2026-12-13T10:00:00.000Z');
const AUDIENCE = 'dam-control-plane';
const KEY_ID = 'test-key-1';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
const KEYS: JwkSet = { keys: [{ ...publicJwk, kid: KEY_ID }] };

interface ClaimOverrides {
  readonly iss?: string;
  readonly aud?: string;
  readonly sub?: string;
  readonly iat?: number;
  readonly exp?: number;
  readonly alg?: string;
  readonly kid?: string;
  readonly extra?: Record<string, unknown>;
}

function nowSeconds(): number {
  return Math.floor(Date.parse(clock.now()) / 1_000);
}

function token(overrides: ClaimOverrides = {}): string {
  const header = {
    alg: overrides.alg ?? 'RS256',
    typ: 'JWT',
    kid: overrides.kid ?? KEY_ID,
  };
  const issued = overrides.iat ?? nowSeconds();
  const payload = {
    iss: overrides.iss ?? 'https://accounts.google.com',
    aud: overrides.aud ?? AUDIENCE,
    sub: overrides.sub ?? '112233445566778899',
    iat: issued,
    exp: overrides.exp ?? issued + 600,
    ...(overrides.extra ?? {}),
  };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  // `alg: none` and HS256 tokens are signed with something other than the RSA key on purpose:
  // a verifier that accepts them is the bug these tests exist to catch.
  if (overrides.alg === 'none') return `${signingInput}.`;
  if (overrides.alg === 'HS256') {
    const signature = createHmac('sha256', Buffer.from(JSON.stringify(publicJwk)))
      .update(signingInput)
      .digest('base64url');
    return `${signingInput}.${signature}`;
  }

  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  return `${signingInput}.${signer.sign(privateKey as KeyObject).toString('base64url')}`;
}

function verifier(): GoogleIdTokenVerifier {
  return new GoogleIdTokenVerifier({ keys: KEYS, audience: AUDIENCE, clock });
}

describe('Google identity token verification', () => {
  it('accepts a correctly signed token', () => {
    const claims = verifier().verify(token());
    expect(claims.sub).toBe('112233445566778899');
    expect(claims.aud).toBe(AUDIENCE);
  });

  it('accepts the legacy issuer form Google also emits', () => {
    expect(() => verifier().verify(token({ iss: 'accounts.google.com' }))).not.toThrow();
  });

  it('rejects a token for another audience', () => {
    expect(() => verifier().verify(token({ aud: 'some-other-service' }))).toThrow(
      /audience .* is not this control plane/,
    );
  });

  it('rejects a token from another issuer', () => {
    expect(() => verifier().verify(token({ iss: 'https://evil.example.com' }))).toThrow(
      /issuer .* is not a Google issuer/,
    );
  });

  it('rejects an expired token', () => {
    const issued = nowSeconds() - 7_200;
    expect(() => verifier().verify(token({ iat: issued, exp: nowSeconds() - 3_600 }))).toThrow(
      /expired/,
    );
  });

  it('rejects a token issued in the future beyond the skew allowance', () => {
    const issued = nowSeconds() + 3_600;
    expect(() => verifier().verify(token({ iat: issued, exp: issued + 600 }))).toThrow(
      /issued in the future/,
    );
  });

  it('rejects an absurdly long lifetime, which a stolen token would want', () => {
    expect(() => verifier().verify(token({ iat: nowSeconds(), exp: nowSeconds() + 86_400 }))).toThrow(
      /lifetime exceeds/,
    );
  });

  it('rejects alg: none', () => {
    expect(() => verifier().verify(token({ alg: 'none' }))).toThrow(/RS256 only/);
  });

  it('rejects an HS256 token that used the public key as its secret', () => {
    expect(() => verifier().verify(token({ alg: 'HS256' }))).toThrow(/RS256 only/);
  });

  it('rejects an unknown key id', () => {
    expect(() => verifier().verify(token({ kid: 'rotated-away' }))).toThrow(/No public key/);
  });

  it('rejects a tampered payload', () => {
    const parts = token().split('.');
    const payload = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    payload.sub = '999999999999999999';
    const tampered = `${parts[0]}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${parts[2]}`;
    expect(() => verifier().verify(tampered)).toThrow(/signature does not verify/);
  });

  it('rejects something that is not a JWT', () => {
    for (const bad of ['', 'a.b', 'not-a-token', 'a.b.c.d']) {
      expect(() => verifier().verify(bad)).toThrow(WorkerAuthError);
    }
  });
});

describe('resolving a workload to an application', () => {
  async function setup(): Promise<{
    registry: InMemoryWorkerRegistry;
    identity: GcpWorkerIdentity;
  }> {
    const registry = new InMemoryWorkerRegistry();
    await registry.authorize({
      workerId: workerId('worker-alpha'),
      applicationId: projectId('alpha'),
      cloudProjectId: cloudProjectId('alpha-app-prod'),
      authorizedBy: 'actor-operator',
      authorizedAt: clock.now(),
      identityKey: '112233445566778899',
    });
    const identity = new GcpWorkerIdentity({
      verifier: new GoogleIdTokenVerifier({ keys: KEYS, audience: AUDIENCE, clock }),
      registry,
      clock,
    });
    return { registry, identity };
  }

  it('resolves the worker and its application from the operator binding', async () => {
    const { identity } = await setup();
    const worker = await identity.authenticate(token());

    expect(String(worker.workerId)).toBe('worker-alpha');
    expect(String(worker.applicationId)).toBe('alpha');
    expect(String(worker.cloudProjectId)).toBe('alpha-app-prod');
  });

  it('refuses a valid token for a workload nobody authorized', async () => {
    const { identity } = await setup();
    await expect(identity.authenticate(token({ sub: '999999999999999999' }))).rejects.toMatchObject({
      code: 'WORKER_NOT_BOUND',
    });
  });

  it('ignores an application claim in the token, because a worker does not get to choose', async () => {
    const { identity } = await setup();
    const worker = await identity.authenticate(
      token({ extra: { applicationId: 'beta', cloudProjectId: 'beta-app-prod' } }),
    );

    // The binding says alpha. The token's opinion is not consulted.
    expect(String(worker.applicationId)).toBe('alpha');
    expect(String(worker.cloudProjectId)).toBe('alpha-app-prod');
  });

  it('carries the token expiry through, so a lease cannot outlive it', async () => {
    const { identity } = await setup();
    const claims = verifier().verify(token());
    const worker = await identity.authenticate(token());
    expect(worker.expiresAt).toBe(new Date(claims.exp * 1_000).toISOString());
  });

  it('refuses a token that fails verification before it ever consults the registry', async () => {
    const { identity } = await setup();
    await expect(identity.authenticate(token({ aud: 'wrong' }))).rejects.toBeInstanceOf(
      WorkerAuthError,
    );
  });
});
