import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectId, taskId, type RepositoryCredential } from '../../src/index.ts';
import {
  BranchAuthorizationError,
  CredentialScopeError,
  LocalGitRepository,
} from '../../src/adapters/local-git.ts';
import { createProjectFixture } from '../support/fixtures.ts';

const PROJECT = projectId('proj-alpha');
const OTHER = projectId('proj-beta');

async function repo(): Promise<LocalGitRepository> {
  const root = await mkdtemp(join(tmpdir(), 'dam-git-'));
  const fixture = await createProjectFixture(root, PROJECT, {
    scripts: { test: 'exit 0' },
    owner: 'creativoatwork',
    name: 'alpha',
  });
  return fixture.git;
}

function credential(overrides: Partial<RepositoryCredential> = {}): RepositoryCredential {
  return {
    projectId: PROJECT,
    owner: 'creativoatwork',
    name: 'alpha',
    token: 'ghs_test_token_value',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...overrides,
  };
}

describe('a real local git repository', () => {
  it('initialises with a commit and a clean tree', async () => {
    const git = await repo();
    expect(await git.status()).toEqual([]);
    expect(await git.currentBranch()).toMatch(/^(main|master)$/);
  });

  it('creates the task branch and commits on it', async () => {
    const git = await repo();
    const branch = await git.createTaskBranch(taskId('task_0001'));
    expect(String(branch)).toBe('dam/task_0001');
    expect(await git.currentBranch()).toBe('dam/task_0001');

    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(git.worktree, 'feature.ts'), 'export const x = 1;\n', 'utf8');

    const sha = await git.commitAll('Add feature');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(await git.changedFiles('HEAD~1')).toEqual(['feature.ts']);
    expect(await git.diffStat('HEAD~1')).toContain('feature.ts');
  });

  it('refuses to commit an empty change', async () => {
    const git = await repo();
    await expect(git.commitAll('nothing')).rejects.toThrow(/Nothing to commit/);
  });
});

describe('branch and credential authorization', () => {
  it('refuses a protected branch before touching the transport', async () => {
    const git = await repo();
    expect(() => git.assertBranchAuthorized('main')).toThrow(BranchAuthorizationError);
    expect(() => git.assertBranchAuthorized('master')).toThrow(BranchAuthorizationError);
    expect(() => git.assertBranchAuthorized('production')).toThrow(BranchAuthorizationError);
    expect(() => git.assertBranchAuthorized('feature/thing')).toThrow(BranchAuthorizationError);
    expect(String(git.assertBranchAuthorized('dam/task_0001'))).toBe('dam/task_0001');
  });

  it('refuses a credential issued for another repository', async () => {
    const git = await repo();
    expect(() =>
      git.assertCredentialScope(credential({ owner: 'someone-else', name: 'beta' })),
    ).toThrow(CredentialScopeError);
  });

  it('refuses a credential issued for the same repository name in another project', async () => {
    const git = await repo();
    expect(() => git.assertCredentialScope(credential({ projectId: OTHER }))).toThrow(
      CredentialScopeError,
    );
  });

  it('refuses an expired credential', async () => {
    const git = await repo();
    expect(() =>
      git.assertCredentialScope(credential({ expiresAt: new Date(Date.now() - 1000).toISOString() })),
    ).toThrow(/expired/);
  });

  it('checks the branch before the credential, so neither is a bypass for the other', async () => {
    const git = await repo();
    // Both are invalid; the branch refusal is the one that must fire first.
    await expect(
      git.push(credential({ name: 'beta' }), 'main'),
    ).rejects.toBeInstanceOf(BranchAuthorizationError);
  });

  it('accepts a valid credential for a dam/ branch and stops at the missing remote', async () => {
    const git = await repo();
    // There is no remote locally. The refusals above are the part this test proves; the push itself
    // needs a GitHub App installation token and is M2/M3.
    await expect(git.push(credential(), 'dam/task_0001')).rejects.toThrow(/NO_REMOTE/);
  });
});
