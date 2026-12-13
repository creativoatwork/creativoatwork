/**
 * A real command-line agent executor.
 *
 * This is the adapter the platform uses to talk to `opencode`, `codex` and `claude`. It runs an
 * actual process, with a real timeout, a real exit code and a constructed environment — which is
 * why the timeout and failure paths can be tested here without a model: any shell command is a
 * valid stand-in for a slow or broken provider.
 *
 * The wire contract is one JSON object on stdout:
 *
 *   { "verdict": "approved" | "rejected" | "n/a",
 *     "output": "...",
 *     "findings": ["..."],
 *     "changedFiles": ["..."],
 *     "artifactRef": "..." | null,
 *     "usage": { "inputTokens": 0, "outputTokens": 0, "source": "unreported" } }
 *
 * The invocation is passed as JSON on stdin, so argument-length limits never matter and a prompt
 * containing shell metacharacters is inert. An answer that does not parse is a
 * `provider-contract-violation`: retrying a provider that returns prose would only spend money.
 *
 * Usage defaults to `unreported`. A CLI cannot count tokens on the platform's behalf, and inventing
 * a number would make cost ceilings silently meaningless.
 */

import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Clock } from '../ports.ts';
import type { AgentRole } from '../domain/task.ts';
import {
  type AgentExecutor,
  type AgentInvocation,
  type AgentProviderId,
  type AgentResult,
  type AgentUsage,
  type ProviderStatus,
} from './contracts.ts';
import { AgentFailure, failureFromExit } from './errors.ts';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT = 256 * 1024;

export interface CommandAgentExecutorOptions {
  readonly provider: AgentProviderId;
  readonly roles: readonly AgentRole[];
  readonly model: string;
  /** The executable to run, e.g. "opencode". */
  readonly binary: string;
  /** Arguments, given the invocation. Defaults to none. */
  readonly args?: (invocation: AgentInvocation) => readonly string[];
  /** Extra environment. Never include secrets here: the runtime injects those. */
  readonly env?: Readonly<Record<string, string>>;
  readonly clock: Clock;
  /** Overrides the `command -v` availability probe, for tests and for non-PATH providers. */
  readonly availabilityProbe?: () => Promise<ProviderStatus>;
}

interface WireUsage {
  readonly inputTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly source?: unknown;
}

interface WireResult {
  readonly verdict?: unknown;
  readonly output?: unknown;
  readonly findings?: unknown;
  readonly changedFiles?: unknown;
  readonly artifactRef?: unknown;
  readonly usage?: WireUsage;
}

const VERDICTS = new Set(['approved', 'rejected', 'n/a']);

function strings(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function usageOf(value: WireUsage | undefined): AgentUsage {
  if (!value) return { inputTokens: 0, outputTokens: 0, source: 'unreported' };
  const input = typeof value.inputTokens === 'number' && value.inputTokens >= 0 ? value.inputTokens : 0;
  const output =
    typeof value.outputTokens === 'number' && value.outputTokens >= 0 ? value.outputTokens : 0;
  const reported = value.source === 'provider-reported';
  // A provider that claims to report usage but supplies nothing is treated as unreported.
  const source = reported && (input > 0 || output > 0) ? 'provider-reported' : 'unreported';
  return { inputTokens: input, outputTokens: output, source };
}

export class CommandAgentExecutor implements AgentExecutor {
  constructor(private readonly options: CommandAgentExecutorOptions) {}

  get provider(): AgentProviderId {
    return this.options.provider;
  }

  get roles(): readonly AgentRole[] {
    return this.options.roles;
  }

  async checkAvailability(): Promise<ProviderStatus> {
    if (this.options.availabilityProbe) return this.options.availabilityProbe();
    try {
      await execFileAsync('sh', ['-c', `command -v ${JSON.stringify(this.options.binary)}`], {
        timeout: 5_000,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });
      return {
        available: true,
        detail: `${this.options.binary} is on PATH.`,
        checkedAt: this.options.clock.now(),
      };
    } catch {
      return {
        available: false,
        detail: `${this.options.binary} is not on PATH.`,
        checkedAt: this.options.clock.now(),
      };
    }
  }

  async invoke(invocation: AgentInvocation, signal: AbortSignal): Promise<AgentResult> {
    const started = Date.now();
    const args = [...(this.options.args?.(invocation) ?? [])];

    const payload = JSON.stringify({
      role: invocation.role,
      applicationId: String(invocation.applicationId),
      cloudProjectId: String(invocation.cloudProjectId),
      taskId: String(invocation.taskId),
      attempt: invocation.attempt,
      prompt: invocation.prompt,
      // The agent gets the workspace as its cwd, and a summary of its context. It never receives
      // another application's identifiers, and it does not receive absolute platform paths.
      context: {
        repository: `${invocation.context.repository.owner}/${invocation.context.repository.name}`,
        language: invocation.context.stack.language,
        packageManager: invocation.context.stack.packageManager,
      },
    });

    const outcome = await this.run(args, invocation, payload, signal);
    const durationMs = Date.now() - started;

    if (outcome.timedOut) {
      throw new AgentFailure('provider-timeout', `Provider exceeded ${invocation.timeoutMs}ms.`);
    }
    if (outcome.code !== 0) {
      throw failureFromExit(outcome.code, outcome.stderr);
    }

    let parsed: WireResult;
    try {
      parsed = JSON.parse(outcome.stdout.trim()) as WireResult;
    } catch {
      throw new AgentFailure(
        'provider-contract-violation',
        'Provider output was not the agreed JSON object.',
      );
    }

    const verdict = typeof parsed.verdict === 'string' ? parsed.verdict : '';
    if (!VERDICTS.has(verdict)) {
      throw new AgentFailure(
        'provider-contract-violation',
        `Provider returned verdict "${verdict}", which is not approved/rejected/n/a.`,
      );
    }

    return {
      verdict: verdict as AgentResult['verdict'],
      output: typeof parsed.output === 'string' ? parsed.output : '',
      findings: strings(parsed.findings),
      changedFiles: strings(parsed.changedFiles),
      artifactRef: typeof parsed.artifactRef === 'string' ? parsed.artifactRef : null,
      usage: usageOf(parsed.usage),
      provider: this.options.provider,
      model: this.options.model,
      durationMs,
    };
  }

  private run(
    args: readonly string[],
    invocation: AgentInvocation,
    payload: string,
    signal: AbortSignal,
  ): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
    return new Promise((resolve) => {
      const child = spawn(this.options.binary, [...args], {
        cwd: invocation.workspacePath,
        // A new process group, so termination reaches grandchildren. An agent CLI that shells out
        // must not leave orphaned processes behind when a timeout fires — a stray build watcher is
        // a CPU leak that outlives the task and the attempt counter cannot see it.
        detached: process.platform !== 'win32',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: invocation.workspacePath,
          NO_COLOR: '1',
          ...this.options.env,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;

      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve({ code, stdout, stderr, timedOut });
      };

      const signalGroup = (signal: NodeJS.Signals): void => {
        if (child.pid === undefined) return;
        try {
          if (process.platform === 'win32') {
            child.kill(signal);
          } else {
            // Negative pid addresses the whole process group created by `detached`.
            process.kill(-child.pid, signal);
          }
        } catch {
          // The group may already be gone; the `close` event is the authority.
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        signalGroup('SIGTERM');
        // Give it a moment to exit, then make sure the whole group is gone.
        setTimeout(() => signalGroup('SIGKILL'), 1_000);
      }, invocation.timeoutMs);

      const abort = (): void => {
        timedOut = true;
        signalGroup('SIGKILL');
      };
      signal.addEventListener('abort', abort, { once: true });

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT) stderr += chunk.toString('utf8');
      });

      child.on('error', (error) => {
        stderr += `spawn error: ${error.message}`;
        finish(null);
      });
      child.on('close', (code) => finish(code));

      child.stdin.on('error', () => {
        // A provider that closes stdin early is not an error by itself; the exit code decides.
      });
      child.stdin.end(payload);
    });
  }
}
