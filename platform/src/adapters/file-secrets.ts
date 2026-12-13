/**
 * A local secret broker.
 *
 * The port has no `getSecret()`, and this adapter keeps it that way: `inject` reads the value and
 * writes it into the project's own sandbox as a private env file, then returns only the *names* it
 * injected. Nothing on the return path carries a value, so a caller cannot log one, prompt a model
 * with one, or commit one by accident.
 *
 * Secrets live at `root/<projectId>/secrets/<NAME>`. A project can only ever be asked for its own
 * directory, so a request for another project's secret resolves to a path that does not exist —
 * and the name is validated against an environment-variable pattern before any path is built, so
 * traversal is unrepresentable rather than merely rejected.
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectId, WorkerId } from '../ids.ts';
import type { SecretBroker } from '../ports.ts';
import { isPathInside } from '../orchestrator/workspace-guard.ts';
import { INJECTED_ENV_FILE, assertEnvName, sandboxDir, toEnvFile } from './local-sandbox.ts';

export class SecretAccessError extends Error {
  readonly code = 'SECRET_ACCESS_DENIED';
  constructor(detail: string) {
    super(detail);
    this.name = 'SecretAccessError';
  }
}

export class FileSecretBroker implements SecretBroker {
  constructor(private readonly root: string) {}

  /** Where an operator would place a secret, per project. */
  secretPath(projectId: ProjectId, name: string): string {
    assertEnvName(name);
    const directory = join(sandboxDir(this.root, projectId), 'secrets');
    const path = join(directory, name);
    if (!isPathInside(directory, path)) {
      throw new SecretAccessError(`Refusing to resolve "${name}" outside the project's secret directory.`);
    }
    return path;
  }

  async inject(request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
    readonly names: readonly string[];
  }): Promise<{ readonly injected: readonly string[] }> {
    const values: Record<string, string> = {};
    for (const name of request.names) {
      const path = this.secretPath(request.projectId, name);
      try {
        values[name] = (await readFile(path, 'utf8')).trim();
      } catch (error) {
        // A missing secret fails the injection. Returning an empty value would start a build with a
        // blank credential and produce a confusing failure much later.
        throw new SecretAccessError(
          `Secret ${name} is not provisioned for ${String(request.projectId)}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const sandbox = sandboxDir(this.root, request.projectId);
    await mkdir(sandbox, { recursive: true });
    await writeFile(join(sandbox, INJECTED_ENV_FILE), toEnvFile(values), { mode: 0o600 });

    // Only names cross this boundary.
    return { injected: request.names.map((name) => name) };
  }

  async listNames(request: { readonly projectId: ProjectId }): Promise<readonly string[]> {
    const directory = join(sandboxDir(this.root, request.projectId), 'secrets');
    try {
      const entries = await readdir(directory);
      return entries.filter((name) => /^[A-Z][A-Z0-9_]{0,63}$/.test(name));
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
