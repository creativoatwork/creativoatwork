/**
 * The one-to-one invariant: one application, one Firebase project.
 *
 * These are the tests that make §1.1 of the brief enforceable rather than aspirational. Each one
 * registers something the platform must refuse.
 */

import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileApplicationRegistry,
  InMemoryApplicationRegistry,
  RegistryCorruptionError,
  cloudProjectId,
  cloudProjectKey,
  projectId,
  registerApplication,
  type RegistrationContext,
  type RegistrationInput,
} from '../src/index.ts';
import { ManualClock, STACK } from './support/doubles.ts';
import { OPERATOR, PLATFORM_PROJECT } from './support/harness.ts';

const clock = new ManualClock();

function input(overrides: Partial<RegistrationInput> = {}): RegistrationInput {
  return {
    id: 'alpha',
    name: 'Alpha',
    cloudProjectId: 'alpha-app-prod',
    repository: { owner: 'creativoatwork', name: 'alpha' },
    stack: STACK,
    authorization: {
      approvedBy: String(OPERATOR),
      approvedAt: clock.now(),
      evidence: 'operator ticket',
    },
    ...overrides,
  };
}

function context(overrides: Partial<RegistrationContext> = {}): RegistrationContext {
  return {
    existing: [],
    platformCloudProjectId: PLATFORM_PROJECT,
    now: clock.now(),
    operatorActors: [OPERATOR],
    ...overrides,
  };
}

function asRecord(value: string) {
  const result = registerApplication(input({ id: 'alpha', cloudProjectId: value }), context());
  if (!result.ok) throw new Error(result.detail);
  return result.application;
}

describe('one application, one Firebase project', () => {
  it('accepts a first registration', () => {
    const result = registerApplication(input(), context());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(String(result.application.cloudProjectId)).toBe('alpha-app-prod');
      expect(result.application.status).toBe('onboarding');
      expect(result.application.revision).toBe(1);
    }
  });

  it('refuses a second application on the same Firebase project', () => {
    const existing = asRecord('shared-project-1');
    const result = registerApplication(
      input({ id: 'beta', cloudProjectId: 'shared-project-1', repository: { owner: 'o', name: 'beta' } }),
      context({ existing: [existing] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('duplicate-cloud-project');
  });

  it('treats the project id case-insensitively, because Google does', () => {
    const existing = asRecord('shared-project-1');
    const result = registerApplication(
      input({ id: 'beta', cloudProjectId: 'SHARED-PROJECT-1', repository: { owner: 'o', name: 'beta' } }),
      context({ existing: [existing] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('duplicate-cloud-project');
    expect(cloudProjectKey('SHARED-PROJECT-1')).toBe(cloudProjectKey('shared-project-1'));
  });

  it('refuses the platform’s own project', () => {
    const result = registerApplication(
      input({ cloudProjectId: String(PLATFORM_PROJECT) }),
      context(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('reserved-cloud-project');
  });

  it('refuses the same repository twice', () => {
    const existing = asRecord('alpha-app-prod');
    const result = registerApplication(
      input({ id: 'beta', cloudProjectId: 'beta-app-prod', repository: { owner: 'CreativoAtWork', name: 'Alpha' } }),
      context({ existing: [existing] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('duplicate-repository');
  });

  it('refuses the same application id twice', () => {
    const existing = asRecord('alpha-app-prod');
    const result = registerApplication(
      input({ cloudProjectId: 'other-app-prod' }),
      context({ existing: [existing] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('duplicate-application');
  });

  it('refuses an authorization from an agent identity', () => {
    const result = registerApplication(
      input({ authorization: { approvedBy: 'actor-developer', approvedAt: clock.now(), evidence: 'self' } }),
      context(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('authorization-invalid');
  });

  it('refuses an authorization with no evidence', () => {
    const result = registerApplication(
      input({ authorization: { approvedBy: String(OPERATOR), approvedAt: clock.now(), evidence: '  ' } }),
      context(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('authorization-invalid');
  });

  it('refuses a cloud project id that is not a project id', () => {
    for (const bad of ['', 'A', 'has spaces', 'AWS', '../../../etc', 'a'.repeat(40)]) {
      const result = registerApplication(input({ cloudProjectId: bad }), context());
      expect(result.ok, bad).toBe(false);
    }
  });

  it('refuses a repository that is not owner/name', () => {
    const result = registerApplication(
      input({ repository: { owner: 'bad owner', name: 'x' } }),
      context(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('invalid-repository');
  });
});

describe('the repository rule is policy, the project rule is not', () => {
  const existing = (): ReturnType<typeof asRecord> =>
    registerApplication(input({ id: 'alpha', cloudProjectId: 'alpha-app-prod' }), context()).ok
      ? asRecord('alpha-app-prod')
      : (() => {
          throw new Error('setup failed');
        })();

  it('refuses a shared repository by default', () => {
    const result = registerApplication(
      input({
        id: 'beta',
        cloudProjectId: 'beta-app-prod',
        repository: { owner: 'creativoatwork', name: 'alpha' },
      }),
      context({ existing: [existing()] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('duplicate-repository');
  });

  it('permits a shared repository when the policy says so', () => {
    const result = registerApplication(
      input({
        id: 'beta',
        cloudProjectId: 'beta-app-prod',
        repository: { owner: 'creativoatwork', name: 'alpha' },
      }),
      context({ existing: [existing()], policy: { allowSharedRepository: true } }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Sharing a repository does not blur the project: each application still names its own.
      expect(String(result.application.cloudProjectId)).toBe('beta-app-prod');
    }
  });

  it('still refuses a shared Firebase project when repositories may be shared', () => {
    const result = registerApplication(
      input({
        id: 'beta',
        cloudProjectId: 'alpha-app-prod',
        repository: { owner: 'creativoatwork', name: 'alpha' },
      }),
      context({ existing: [existing()], policy: { allowSharedRepository: true } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('duplicate-cloud-project');
  });
});

describe('the stack recorded at registration', () => {
  it('refuses a stack profile with an unknown language', () => {
    const result = registerApplication(
      input({ stack: { ...STACK, language: 'elvish' as never } }),
      context(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('invalid-stack');
  });

  it('refuses an unknown test runner', () => {
    const result = registerApplication(
      input({ stack: { ...STACK, testRunners: ['vitest', 'mocha' as never] } }),
      context(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('invalid-stack');
  });

  it('refuses a stack that is not an object at all', () => {
    const result = registerApplication(input({ stack: null as never }), context());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('invalid-stack');
  });
});

describe('the registry is the only door', () => {
  it('refuses the duplicate through the registry, not only the pure function', async () => {
    const registry = new InMemoryApplicationRegistry({
      platformCloudProjectId: PLATFORM_PROJECT,
      operatorActors: [OPERATOR],
      clock,
    });
    expect((await registry.register(input())).ok).toBe(true);

    const second = await registry.register(
      input({ id: 'beta', cloudProjectId: 'alpha-app-prod', repository: { owner: 'o', name: 'beta' } }),
    );
    expect(second.ok).toBe(false);
    expect(await registry.list()).toHaveLength(1);
    expect(await registry.getByCloudProject(cloudProjectId('alpha-app-prod'))).not.toBeNull();
  });

  it('will not load a hand-edited registry that gives two applications one project', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dam-registry-'));
    const path = join(directory, 'applications.json');

    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        applications: [
          { ...asRecord('shared-project-1') },
          {
            ...asRecord('shared-project-1'),
            id: projectId('beta'),
            repository: { projectId: projectId('beta'), owner: 'o', name: 'beta' },
          },
        ],
      }),
      'utf8',
    );

    const registry = new FileApplicationRegistry({
      path,
      platformCloudProjectId: PLATFORM_PROJECT,
      operatorActors: [OPERATOR],
      clock,
    });

    await expect(registry.list()).rejects.toBeInstanceOf(RegistryCorruptionError);
  });

  it('persists registrations and reloads them', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dam-registry-'));
    const path = join(directory, 'applications.json');
    const options = {
      path,
      platformCloudProjectId: PLATFORM_PROJECT,
      operatorActors: [OPERATOR],
      clock,
    };

    const first = new FileApplicationRegistry(options);
    await first.register(input());
    await first.transition(projectId('alpha'), 'activate');

    const second = new FileApplicationRegistry(options);
    const reloaded = await second.get(projectId('alpha'));
    expect(reloaded?.status).toBe('active');
    expect(String(reloaded?.cloudProjectId)).toBe('alpha-app-prod');

    const raw = await readFile(path, 'utf8');
    expect(raw).toContain('alpha-app-prod');
  });

  it('refuses to move a quarantined application back to active by an agent path', async () => {
    const registry = new InMemoryApplicationRegistry({
      platformCloudProjectId: PLATFORM_PROJECT,
      operatorActors: [OPERATOR],
      clock,
    });
    await registry.register(input());
    await registry.transition(projectId('alpha'), 'activate');
    await registry.transition(projectId('alpha'), 'quarantine');

    // Quarantine is not reversible by activation from the platform's own transitions.
    await expect(registry.transition(projectId('alpha'), 'activate')).rejects.toThrow();
  });
});
