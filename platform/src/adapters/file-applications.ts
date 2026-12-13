/**
 * A durable application registry.
 *
 * JSON on disk, written atomically (temp file + rename), and **validated on load**. That last part
 * matters more than the persistence: a registry file hand-edited to give two applications the same
 * Firebase project would otherwise silently undo the one-to-one invariant at the next start. Instead
 * the store refuses to load, and the platform does not start.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CloudProjectId, ProjectId } from '../ids.ts';
import type { Clock } from '../ports.ts';
import type { ActorId } from '../ids.ts';
import {
  cloudProjectKey,
  registerApplication,
  repositoryKey,
  transitionStatus,
  type ApplicationRecord,
  type RegistrationInput,
  type RegistrationResult,
  type StatusTransition,
} from '../application/registration.ts';
import {
  ApplicationNotFoundError,
  type ApplicationRegistry,
} from '../application/registry.ts';

export class RegistryCorruptionError extends Error {
  readonly code = 'REGISTRY_CORRUPT';
  constructor(detail: string) {
    super(`Application registry is corrupt: ${detail}`);
    this.name = 'RegistryCorruptionError';
  }
}

interface RegistryFile {
  readonly version: 1;
  readonly applications: readonly ApplicationRecord[];
}

export interface FileApplicationRegistryOptions {
  readonly path: string;
  readonly platformCloudProjectId: CloudProjectId;
  readonly operatorActors: readonly ActorId[];
  readonly clock: Clock;
}

export class FileApplicationRegistry implements ApplicationRegistry {
  private applications = new Map<string, ApplicationRecord>();
  private loaded = false;

  constructor(private readonly options: FileApplicationRegistryOptions) {}

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    let raw: string;
    try {
      raw = await readFile(this.options.path, 'utf8');
    } catch (error) {
      if (isNotFound(error)) {
        this.loaded = true;
        return;
      }
      throw error;
    }

    let parsed: RegistryFile;
    try {
      parsed = JSON.parse(raw) as RegistryFile;
    } catch (error) {
      throw new RegistryCorruptionError(error instanceof Error ? error.message : String(error));
    }
    if (parsed.version !== 1 || !Array.isArray(parsed.applications)) {
      throw new RegistryCorruptionError('not a version 1 registry file');
    }

    const projects = new Set<string>();
    const repositories = new Set<string>();
    for (const application of parsed.applications) {
      const project = cloudProjectKey(application.cloudProjectId);
      if (projects.has(project)) {
        throw new RegistryCorruptionError(
          `${String(application.cloudProjectId)} is registered to more than one application. ` +
            'One application per Firebase project, without exception.',
        );
      }
      if (project === cloudProjectKey(this.options.platformCloudProjectId)) {
        throw new RegistryCorruptionError(
          `Application ${String(application.id)} claims the platform's own project ` +
            `${String(application.cloudProjectId)}.`,
        );
      }
      projects.add(project);

      const repo = repositoryKey(application.repository);
      if (repositories.has(repo)) {
        throw new RegistryCorruptionError(`Repository ${repo} is registered twice.`);
      }
      repositories.add(repo);

      this.applications.set(String(application.id), application);
    }

    this.loaded = true;
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.options.path), { recursive: true });
    const temporary = `${this.options.path}.tmp`;
    const payload: RegistryFile = {
      version: 1,
      applications: [...this.applications.values()],
    };
    await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await rename(temporary, this.options.path);
  }

  async register(input: RegistrationInput): Promise<RegistrationResult> {
    await this.ensureLoaded();
    const result = registerApplication(input, {
      existing: [...this.applications.values()],
      platformCloudProjectId: this.options.platformCloudProjectId,
      now: this.options.clock.now(),
      operatorActors: this.options.operatorActors,
    });
    if (result.ok) {
      this.applications.set(String(result.application.id), result.application);
      await this.persist();
    }
    return result;
  }

  async get(id: ProjectId): Promise<ApplicationRecord | null> {
    await this.ensureLoaded();
    return this.applications.get(String(id)) ?? null;
  }

  async getByCloudProject(cloudProjectId: CloudProjectId): Promise<ApplicationRecord | null> {
    await this.ensureLoaded();
    const key = cloudProjectKey(cloudProjectId);
    for (const application of this.applications.values()) {
      if (cloudProjectKey(application.cloudProjectId) === key) return application;
    }
    return null;
  }

  async list(): Promise<readonly ApplicationRecord[]> {
    await this.ensureLoaded();
    return [...this.applications.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  async transition(id: ProjectId, transition: StatusTransition): Promise<ApplicationRecord> {
    await this.ensureLoaded();
    const current = this.applications.get(String(id));
    if (!current) throw new ApplicationNotFoundError(String(id));
    const next = transitionStatus(current, transition, this.options.clock.now());
    this.applications.set(String(id), next);
    await this.persist();
    return next;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
