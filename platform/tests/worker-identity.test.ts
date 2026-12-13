/**
 * Worker identity: a token plus an operator binding, and never a self-reported project.
 *
 * The interesting case is the last one. A worker can hold a token that is *correctly signed* and
 * still not be allowed to act for the application it names, because the registry — data an agent
 * never touches — says which application that worker serves.
 */

import { describe, expect, it } from 'vitest';
import {
  InMemoryWorkerRegistry,
  WorkerAuthError,
  WorkerAuthenticator,
  cloudProjectId,
  projectId,
  workerId,
  type WorkerBinding,
} from '../src/index.ts';
import { ManualClock } from './support/doubles.ts';

const clock = new ManualClock();
const KEY = 'test-signing-key-that-is-long-enough-32';

function binding(overrides: Partial<WorkerBinding> = {}): WorkerBinding {
  return {
    workerId: workerId('worker-alpha'),
    applicationId: projectId('alpha'),
    cloudProjectId: cloudProjectId('alpha-app-prod'),
    authorizedBy: 'actor-operator',
    authorizedAt: clock.now(),
    ...overrides,
  };
}

async function setup(): Promise<{
  registry: InMemoryWorkerRegistry;
  authenticator: WorkerAuthenticator;
}> {
  const registry = new InMemoryWorkerRegistry();
  await registry.authorize(binding());
  const authenticator = new WorkerAuthenticator({ signingKey: KEY, registry, clock });
  return { registry, authenticator };
}

describe('worker authentication', () => {
  it('authenticates a worker against its operator binding', async () => {
    const { authenticator } = await setup();
    const token = authenticator.issue(
      { workerId: workerId('worker-alpha'), applicationId: projectId('alpha'), nonce: 'n1' },
      60_000,
    );

    const worker = await authenticator.authenticate(token);
    expect(String(worker.workerId)).toBe('worker-alpha');
    expect(String(worker.applicationId)).toBe('alpha');
    expect(String(worker.cloudProjectId)).toBe('alpha-app-prod');
  });

  it('rejects a token signed with a different key', async () => {
    const { registry } = await setup();
    const foreign = new WorkerAuthenticator({ signingKey: 'another-key-that-is-long-enough-here', registry, clock });
    const token = foreign.issue(
      { workerId: workerId('worker-alpha'), applicationId: projectId('alpha'), nonce: 'n1' },
      60_000,
    );

    const authenticator = new WorkerAuthenticator({ signingKey: KEY, registry, clock });
    await expect(authenticator.authenticate(token)).rejects.toMatchObject({
      code: 'WORKER_TOKEN_INVALID',
    });
  });

  it('rejects a tampered payload that keeps the original signature', async () => {
    const { authenticator } = await setup();
    const token = authenticator.issue(
      { workerId: workerId('worker-alpha'), applicationId: projectId('alpha'), nonce: 'n1' },
      60_000,
    );
    const [payload, signature] = token.split('.');
    const decoded = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    decoded.applicationId = 'beta';
    const tampered = `${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${signature}`;

    await expect(authenticator.authenticate(tampered)).rejects.toMatchObject({
      code: 'WORKER_TOKEN_INVALID',
    });
  });

  it('rejects an expired token', async () => {
    const { authenticator } = await setup();
    const token = authenticator.issue(
      { workerId: workerId('worker-alpha'), applicationId: projectId('alpha'), nonce: 'n1' },
      1_000,
    );
    clock.advance(5_000);

    await expect(authenticator.authenticate(token)).rejects.toMatchObject({
      code: 'WORKER_TOKEN_EXPIRED',
    });
  });

  it('rejects a worker with no operator binding', async () => {
    const registry = new InMemoryWorkerRegistry();
    const authenticator = new WorkerAuthenticator({ signingKey: KEY, registry, clock });
    const token = authenticator.issue(
      { workerId: workerId('worker-unknown'), applicationId: projectId('alpha'), nonce: 'n1' },
      60_000,
    );

    await expect(authenticator.authenticate(token)).rejects.toMatchObject({
      code: 'WORKER_NOT_BOUND',
    });
  });

  it('rejects a correctly signed token naming an application the worker is not bound to', async () => {
    const { authenticator } = await setup();
    // Signed by the platform's own key, for a worker that really exists — but claiming beta.
    const token = authenticator.issue(
      { workerId: workerId('worker-alpha'), applicationId: projectId('beta'), nonce: 'n1' },
      60_000,
    );

    const failure = await authenticator.authenticate(token).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkerAuthError);
    expect((failure as WorkerAuthError).code).toBe('WORKER_APPLICATION_MISMATCH');
  });

  it('rejects a malformed token', async () => {
    const { authenticator } = await setup();
    for (const bad of ['', 'not-a-token', 'a.b.c', '.']) {
      await expect(authenticator.authenticate(bad)).rejects.toBeInstanceOf(WorkerAuthError);
    }
  });

  it('refuses to re-point a worker at another application', async () => {
    const { registry } = await setup();
    await expect(
      registry.authorize(
        binding({ applicationId: projectId('beta'), cloudProjectId: cloudProjectId('beta-app-prod') }),
      ),
    ).rejects.toThrow(/already bound/);
  });

  it('refuses a signing key that is too short to be meaningful', () => {
    expect(
      () => new WorkerAuthenticator({ signingKey: 'short', registry: new InMemoryWorkerRegistry(), clock }),
    ).toThrow(/at least 32/);
  });
});
