/**
 * A local artifact store, one directory per project.
 *
 * Artifacts are where build logs, test output and review reports land, and they are the least
 * glamorous leak surface in a platform like this: a review report quotes source, a test log quotes
 * configuration. References are therefore project-prefixed, and `get` refuses a reference minted for
 * a different project even though the caller supplied it.
 *
 * The reference format is deliberate: `local://<projectId>/<taskId>/<name>`. Parsing it is what lets
 * the store check ownership without a lookup table — and what makes a cross-project reference an
 * explicit denial instead of a directory-traversal accident.
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectId } from '../ids.ts';
import type { TaskId } from '../ids.ts';
import type { ArtifactStore } from '../ports.ts';
import { isPathInside } from '../orchestrator/workspace-guard.ts';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class ArtifactScopeError extends Error {
  readonly code = 'ARTIFACT_SCOPE_VIOLATION';
  constructor(detail: string) {
    super(detail);
    this.name = 'ArtifactScopeError';
  }
}

interface ParsedRef {
  readonly projectId: string;
  readonly taskId: string;
  readonly name: string;
}

function parseRef(ref: string): ParsedRef {
  const match = /^local:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(ref);
  if (!match) throw new ArtifactScopeError(`"${ref}" is not a local artifact reference.`);
  const [, projectId, taskId, name] = match;
  if (!projectId || !taskId || !name) {
    throw new ArtifactScopeError(`"${ref}" is missing a path segment.`);
  }
  return { projectId, taskId, name };
}

export class FileArtifactStore implements ArtifactStore {
  constructor(private readonly root: string) {}

  private pathFor(projectId: ProjectId, taskId: string, name: string): string {
    if (!SEGMENT.test(taskId) || !SEGMENT.test(name)) {
      throw new ArtifactScopeError(`Refusing artifact path segment "${taskId}/${name}".`);
    }
    const directory = join(this.root, String(projectId), taskId);
    const path = join(directory, name);
    if (!isPathInside(directory, path)) {
      throw new ArtifactScopeError(`Artifact path escapes ${directory}.`);
    }
    return path;
  }

  async put(request: {
    readonly projectId: ProjectId;
    readonly taskId: TaskId;
    readonly name: string;
    readonly content: string;
  }): Promise<{ readonly ref: string }> {
    const path = this.pathFor(request.projectId, String(request.taskId), request.name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, request.content, 'utf8');
    return { ref: `local://${String(request.projectId)}/${String(request.taskId)}/${request.name}` };
  }

  async get(request: { readonly projectId: ProjectId; readonly ref: string }): Promise<string> {
    const parsed = parseRef(request.ref);
    if (parsed.projectId !== String(request.projectId)) {
      throw new ArtifactScopeError(
        `Artifact ${request.ref} belongs to ${parsed.projectId}, not ${String(request.projectId)}.`,
      );
    }
    const path = this.pathFor(request.projectId, parsed.taskId, parsed.name);
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (isNotFound(error)) {
        throw new ArtifactScopeError(`Artifact ${request.ref} does not exist.`);
      }
      throw error;
    }
  }

  async list(request: { readonly projectId: ProjectId }): Promise<readonly string[]> {
    const base = join(this.root, String(request.projectId));
    const refs: string[] = [];
    let tasks: string[];
    try {
      tasks = await readdir(base);
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    for (const taskId of tasks) {
      let names: string[];
      try {
        names = await readdir(join(base, taskId));
      } catch {
        continue;
      }
      for (const name of names) {
        refs.push(`local://${String(request.projectId)}/${taskId}/${name}`);
      }
    }
    return refs.sort();
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
