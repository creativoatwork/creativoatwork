/**
 * A real local git repository.
 *
 * This is the adapter that proves the platform can talk to actual git rather than to a mock: it
 * initialises a repository, creates the task branch, commits, and reports the diff the verifier will
 * check. Every operation is a child process, so a failure here is a real failure.
 *
 * Two refusals happen before any network or filesystem mutation, and they are the reason this file
 * is part of the isolation story rather than a convenience:
 *
 * - a branch that is not `dam/…` cannot be pushed to;
 * - a credential issued for another repository cannot be used against this one.
 *
 * The actual push is not implemented: it needs a GitHub App installation token (M2/M3). The checks
 * that decide whether a push would be allowed run first, which is what the local proof covers.
 */

import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { branchName, type BranchName, type TaskId } from '../ids.ts';
import type { RepositoryCredential, RepositoryHandle } from '../ports.ts';

const execFile = promisify(execFileCallback);

export class BranchAuthorizationError extends Error {
  readonly code = 'BRANCH_NOT_AUTHORIZED';
  constructor(branch: string) {
    super(`Refusing to push to "${branch}": only dam/… branches are writable by an agent.`);
    this.name = 'BranchAuthorizationError';
  }
}

export class CredentialScopeError extends Error {
  readonly code = 'CREDENTIAL_SCOPE_VIOLATION';
  constructor(detail: string) {
    super(detail);
    this.name = 'CredentialScopeError';
  }
}

export interface LocalGitOptions {
  /** Absolute path of the worktree. */
  readonly worktree: string;
  /** Optional remote. A push without one cannot be exercised locally, which is stated in the docs. */
  readonly remoteUrl?: string;
  readonly authorName?: string;
  readonly authorEmail?: string;
}

export class LocalGitRepository {
  constructor(
    readonly handle: RepositoryHandle,
    private readonly options: LocalGitOptions,
  ) {}

  get worktree(): string {
    return this.options.worktree;
  }

  private async git(...args: readonly string[]): Promise<string> {
    const { stdout } = await execFile('git', [...args], {
      cwd: this.options.worktree,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: this.options.worktree,
        GIT_TERMINAL_PROMPT: '0',
        NO_COLOR: '1',
      },
    });
    return stdout;
  }

  async init(): Promise<void> {
    await mkdir(this.options.worktree, { recursive: true });
    await this.git('init', '--quiet');
    await this.git('config', 'user.email', this.options.authorEmail ?? 'dam@localhost');
    await this.git('config', 'user.name', this.options.authorName ?? 'DEV AGENT MANAGER');
    await this.git('config', 'commit.gpgsign', 'false');

    const hasHead = await this.git('rev-parse', '--verify', 'HEAD')
      .then(() => true)
      .catch(() => false);
    if (!hasHead) {
      await writeFile(join(this.options.worktree, 'README.md'), '# local fixture\n', 'utf8');
      await this.git('add', '--all');
      await this.git('commit', '--quiet', '--message', 'Initial commit');
    }
  }

  async currentBranch(): Promise<string> {
    return (await this.git('rev-parse', '--abbrev-ref', 'HEAD')).trim();
  }

  /** Creates or resets the task branch. Re-entrant: a resumed task lands on the same branch. */
  async createTaskBranch(task: TaskId): Promise<BranchName> {
    const branch = branchName(`dam/${String(task)}`);
    await this.git('checkout', '--quiet', '-B', String(branch));
    return branch;
  }

  async status(): Promise<readonly string[]> {
    const output = await this.git('status', '--porcelain');
    return output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  async commitAll(message: string): Promise<string> {
    const status = await this.status();
    if (status.length === 0) {
      throw new Error('Nothing to commit.');
    }
    await this.git('add', '--all');
    await this.git('commit', '--quiet', '--message', message);
    return (await this.git('rev-parse', 'HEAD')).trim();
  }

  async changedFiles(base = 'HEAD'): Promise<readonly string[]> {
    const output = await this.git('diff', '--name-only', base);
    return output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  async diffStat(base = 'HEAD'): Promise<string> {
    return (await this.git('diff', '--stat', base)).trim();
  }

  /** Returns the branch name, or throws. Used by both the adapter and the tests. */
  assertBranchAuthorized(branch: string): BranchName {
    try {
      return branchName(branch);
    } catch {
      throw new BranchAuthorizationError(branch);
    }
  }

  /** A credential is valid for exactly one repository. */
  assertCredentialScope(credential: RepositoryCredential): void {
    const sameProject = String(credential.projectId) === String(this.handle.projectId);
    const sameRepository =
      credential.owner === this.handle.owner && credential.name === this.handle.name;
    if (!sameProject || !sameRepository) {
      throw new CredentialScopeError(
        `Credential for ${credential.owner}/${credential.name} (${String(credential.projectId)}) ` +
          `cannot be used against ${this.handle.owner}/${this.handle.name} ` +
          `(${String(this.handle.projectId)}).`,
      );
    }
    if (Date.parse(credential.expiresAt) <= Date.now()) {
      throw new CredentialScopeError('Credential has expired.');
    }
  }

  /**
   * Validates, then pushes. Both refusals run before any git command, so a foreign credential or a
   * protected branch never reaches the transport.
   */
  async push(credential: RepositoryCredential, branch: string): Promise<{ readonly wouldPush: string }> {
    const authorized = this.assertBranchAuthorized(branch);
    this.assertCredentialScope(credential);

    if (!this.options.remoteUrl) {
      throw new Error(
        'NO_REMOTE: this local repository has no remote. A real push needs a GitHub App ' +
          'installation token and is M2/M3 work; the authorization checks above are what run here.',
      );
    }

    await this.git('push', '--dry-run', this.options.remoteUrl, String(authorized));
    return { wouldPush: String(authorized) };
  }
}
