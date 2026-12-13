/**
 * Fixtures for the local integration tests.
 *
 * These build a real project on disk: a package.json with real scripts, a real git repository, and
 * helper scripts that assert on the environment a gate process actually receives. Nothing here is
 * mocked — the point of the integration layer is to fail when a real subprocess behaves differently
 * from the model of it.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LocalGitRepository } from '../../src/adapters/local-git.ts';
import type { ProjectId } from '../../src/index.ts';

export interface FixtureOptions {
  /** npm scripts, e.g. `{ typecheck: 'exit 0' }`. */
  readonly scripts: Record<string, string>;
  /** Extra files to write at the repository root: relative path → contents. */
  readonly files?: Readonly<Record<string, string>>;
  readonly owner?: string;
  readonly name?: string;
}

export interface ProjectFixture {
  readonly repositoryPath: string;
  readonly git: LocalGitRepository;
}

export async function createProjectFixture(
  root: string,
  project: ProjectId,
  options: FixtureOptions,
): Promise<ProjectFixture> {
  const repositoryPath = join(root, String(project), 'repo');
  await mkdir(repositoryPath, { recursive: true });

  await writeFile(
    join(repositoryPath, 'package.json'),
    `${JSON.stringify(
      {
        name: `fixture-${String(project)}`,
        private: true,
        version: '1.0.0',
        scripts: options.scripts,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  for (const [path, contents] of Object.entries(options.files ?? {})) {
    await writeFile(join(repositoryPath, path), contents, 'utf8');
  }

  const git = new LocalGitRepository(
    {
      projectId: project,
      owner: options.owner ?? 'creativoatwork',
      name: options.name ?? `fixture-${String(project)}`,
    },
    { worktree: repositoryPath },
  );
  await git.init();

  return { repositoryPath, git };
}
