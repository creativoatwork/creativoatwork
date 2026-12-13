/**
 * A real local runtime: one directory tree per project, real processes for gates, and an environment
 * that is constructed rather than inherited.
 *
 * This exists to test the platform against things that can actually fail — a missing binary, a
 * non-zero exit code, a child process that cannot see the parent's variables. It is the local
 * analogue of the per-project VM in `ARCHITECTURE.md` §3.2, and the checks it implements are the
 * ones that will still matter on a VM.
 *
 * What it deliberately does **not** do:
 *
 * - No OS-level user separation. On a VM each project runs under its own uid; locally every process
 *   runs as the operator. `PROJECT_ISOLATION.md` records this as a cloud-only control.
 * - No network namespace or egress enforcement. Hosts are declared and checked by the platform's
 *   allowlist, which is a policy check, not a firewall.
 * - No VM boundary. A process here could read anything the operator can read; the guard the engine
 *   applies is about which *path* it is handed, not about kernel enforcement.
 */

import { exec as execCallback } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { ProjectId, TaskId, WorkerId } from '../ids.ts';
import type { GateKind } from '../domain/gates.ts';
import type { StackProfile } from '../domain/stack.ts';
import type { GateExecution, RuntimeProvider, WorkspaceRef } from '../ports.ts';
import { isPathInside } from '../orchestrator/workspace-guard.ts';
import { gateCommand } from './gate-commands.ts';
import { INJECTED_ENV_FILE, parseEnvFile, sandboxDir } from './local-sandbox.ts';

const exec = promisify(execCallback);

export interface LocalProject {
  readonly projectId: ProjectId;
  /** Absolute checkout path. Must be inside `<root>/<projectId>`. */
  readonly repositoryPath: string;
  readonly allowedHosts?: readonly string[];
}

export interface LocalRuntimeOptions {
  readonly root: string;
  readonly workerId: WorkerId;
  readonly projects: readonly LocalProject[];
  readonly defaultAllowedHosts?: readonly string[];
  readonly commandTimeoutMs?: number;
}

export class UnknownProjectError extends Error {
  readonly code = 'UNKNOWN_PROJECT';
  constructor(readonly projectId: ProjectId) {
    super(`No local project is registered for ${String(projectId)}.`);
    this.name = 'UnknownProjectError';
  }
}

export class SandboxPathError extends Error {
  readonly code = 'SANDBOX_PATH_VIOLATION';
  constructor(detail: string) {
    super(detail);
    this.name = 'SandboxPathError';
  }
}

/** Keeps gate output bounded so a runaway build cannot exhaust a worker's memory. */
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export class LocalRuntime implements RuntimeProvider {
  private readonly projects = new Map<string, LocalProject>();

  constructor(private readonly options: LocalRuntimeOptions) {
    for (const project of options.projects) {
      this.projects.set(String(project.projectId), project);
    }
  }

  private project(projectId: ProjectId): LocalProject {
    const project = this.projects.get(String(projectId));
    // A runtime asked about a project it does not own fails rather than improvising a workspace.
    if (!project) throw new UnknownProjectError(projectId);
    return project;
  }

  private sandbox(projectId: ProjectId): string {
    return sandboxDir(this.options.root, projectId);
  }

  async prepareWorkspace(request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
    readonly taskId: TaskId;
    readonly branch: string;
  }): Promise<WorkspaceRef> {
    const project = this.project(request.projectId);
    const sandbox = this.sandbox(request.projectId);

    if (!isPathInside(sandbox, project.repositoryPath)) {
      throw new SandboxPathError(
        `Repository ${project.repositoryPath} is outside the sandbox for ${String(request.projectId)}.`,
      );
    }

    await mkdir(project.repositoryPath, { recursive: true });

    return {
      projectId: request.projectId,
      workerId: request.workerId,
      path: project.repositoryPath,
      branch: request.branch as WorkspaceRef['branch'],
      writable: true,
      allowedHosts: project.allowedHosts ?? this.options.defaultAllowedHosts ?? [],
    };
  }

  async runGate(request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
    readonly taskId: TaskId;
    readonly gate: GateKind;
    readonly stack: StackProfile;
  }): Promise<GateExecution> {
    const project = this.project(request.projectId);
    const command = gateCommand(request.stack, request.gate);
    if (command === null) {
      return {
        gate: request.gate,
        command: null,
        exitCode: -1,
        output: `No command is defined for gate "${request.gate}" in a ` +
          `${request.stack.language}/${request.stack.packageManager} project.`,
      };
    }

    const env = await this.environment(request.projectId);

    try {
      const { stdout, stderr } = await exec(command, {
        cwd: project.repositoryPath,
        env,
        timeout: this.options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
        shell: '/bin/sh',
      });
      return { gate: request.gate, command, exitCode: 0, output: truncate(`${stdout}${stderr}`) };
    } catch (error) {
      const failure = error as {
        code?: unknown;
        stdout?: string;
        stderr?: string;
        killed?: boolean;
      };
      const exitCode = typeof failure.code === 'number' ? failure.code : 124;
      const killed = failure.killed === true ? ' (terminated by timeout)' : '';
      return {
        gate: request.gate,
        command,
        exitCode,
        output: truncate(`${failure.stdout ?? ''}${failure.stderr ?? ''}${killed}`),
      };
    }
  }

  async releaseWorkspace(_request: {
    readonly projectId: ProjectId;
    readonly workerId: WorkerId;
  }): Promise<void> {
    // Nothing to release: the checkout belongs to the project, not to this task.
  }

  /**
   * The child environment: a fixed base plus injected secrets, never the parent's environment.
   *
   * Passing `process.env` through would hand every project whatever the worker process happens to
   * hold — the platform's own configuration, model API keys, an operator's `AWS_*` variables. The
   * base is deliberately small and `HOME` points at the project's own sandbox.
   */
  private async environment(projectId: ProjectId): Promise<Record<string, string>> {
    const sandbox = this.sandbox(projectId);
    const base: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: sandbox,
      CI: '1',
      // Colour codes make captured output harder to read in a gate summary.
      NO_COLOR: '1',
    };
    return { ...base, ...(await this.injectedEnvironment(projectId)) };
  }

  private async injectedEnvironment(projectId: ProjectId): Promise<Record<string, string>> {
    try {
      const contents = await readFile(`${this.sandbox(projectId)}/${INJECTED_ENV_FILE}`, 'utf8');
      return parseEnvFile(contents);
    } catch (error) {
      if (isNotFound(error)) return {};
      throw error;
    }
  }
}

function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT_BYTES) return text;
  return `${text.slice(0, MAX_OUTPUT_BYTES)}\n… output truncated at ${MAX_OUTPUT_BYTES} bytes`;
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
