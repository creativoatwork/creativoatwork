/**
 * Shared conventions for a local sandbox directory.
 *
 * The layout is `root/<projectId>/…` and nothing else lives in `root`. That single rule is what
 * makes path containment a meaningful check in `LocalRuntime` and in the secret broker: a workspace
 * or a secret is inside exactly one project's directory, so "is this path inside the project's
 * sandbox" is answerable without trusting a caller-supplied value.
 */

import { join, resolve } from 'node:path';
import type { ProjectId } from '../ids.ts';

/** Written by the secret broker, read by the runtime. Never committed, never logged. */
export const INJECTED_ENV_FILE = '.dam-env';

export function sandboxDir(root: string, project: ProjectId): string {
  return resolve(join(root, String(project)));
}

/** Environment variable names are the only thing a secret file may contain. */
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export function assertEnvName(name: string): void {
  if (!ENV_NAME.test(name)) {
    throw new Error(`"${name}" is not a valid environment variable name for a secret.`);
  }
}

export function parseEnvFile(contents: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of contents.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index <= 0) continue;
    const name = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1);
    if (ENV_NAME.test(name)) values[name] = value;
  }
  return values;
}

export function toEnvFile(values: Readonly<Record<string, string>>): string {
  return `${Object.entries(values)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n')}\n`;
}
