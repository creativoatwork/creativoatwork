/**
 * The application registry port, and an in-memory implementation.
 *
 * The property that matters is not storage, it is that **registration is the only way an application
 * enters the platform**, and registration enforces the one-to-one invariant. A dispatcher cannot
 * invent an application, and a worker cannot create one by asking.
 */

import type { CloudProjectId, ProjectId } from '../ids.ts';
import type { Clock } from '../ports.ts';
import {
  cloudProjectKey,
  isDispatchable,
  registerApplication,
  transitionStatus,
  type ApplicationRecord,
  type RegistrationInput,
  type RegistrationResult,
  type StatusTransition,
} from './registration.ts';
import type { ActorId } from '../ids.ts';

export interface ApplicationRegistry {
  register(input: RegistrationInput): Promise<RegistrationResult>;
  get(id: ProjectId): Promise<ApplicationRecord | null>;
  getByCloudProject(cloudProjectId: CloudProjectId): Promise<ApplicationRecord | null>;
  list(): Promise<readonly ApplicationRecord[]>;
  transition(id: ProjectId, transition: StatusTransition): Promise<ApplicationRecord>;
}

export interface ApplicationRegistryOptions {
  readonly platformCloudProjectId: CloudProjectId;
  readonly operatorActors: readonly ActorId[];
  readonly clock: Clock;
}

export class ApplicationNotFoundError extends Error {
  readonly code = 'APPLICATION_NOT_FOUND';
  constructor(readonly id: string) {
    super(`Application ${id} is not registered.`);
    this.name = 'ApplicationNotFoundError';
  }
}

export class InMemoryApplicationRegistry implements ApplicationRegistry {
  private readonly applications = new Map<string, ApplicationRecord>();

  constructor(private readonly options: ApplicationRegistryOptions) {
    // The registry may be seeded only through `register`, so the invariant is checked once, in one
    // place, instead of at every entry point.
  }

  async register(input: RegistrationInput): Promise<RegistrationResult> {
    const result = registerApplication(input, {
      existing: [...this.applications.values()],
      platformCloudProjectId: this.options.platformCloudProjectId,
      now: this.options.clock.now(),
      operatorActors: this.options.operatorActors,
    });
    if (result.ok) this.applications.set(String(result.application.id), result.application);
    return result;
  }

  async get(id: ProjectId): Promise<ApplicationRecord | null> {
    return this.applications.get(String(id)) ?? null;
  }

  async getByCloudProject(cloudProjectId: CloudProjectId): Promise<ApplicationRecord | null> {
    const key = cloudProjectKey(cloudProjectId);
    for (const application of this.applications.values()) {
      if (cloudProjectKey(application.cloudProjectId) === key) return application;
    }
    return null;
  }

  async list(): Promise<readonly ApplicationRecord[]> {
    return [...this.applications.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  async transition(id: ProjectId, transition: StatusTransition): Promise<ApplicationRecord> {
    const current = this.applications.get(String(id));
    if (!current) throw new ApplicationNotFoundError(String(id));
    const next = transitionStatus(current, transition, this.options.clock.now());
    this.applications.set(String(id), next);
    return next;
  }

  /** Dispatcher helper: the application, but only if it may receive work. */
  async dispatchable(id: ProjectId): Promise<ApplicationRecord> {
    const application = await this.get(id);
    if (!application) throw new ApplicationNotFoundError(String(id));
    if (!isDispatchable(application)) {
      throw new Error(
        `Application ${String(id)} is "${application.status}" and cannot be dispatched work.`,
      );
    }
    return application;
  }
}
