/**
 * Stack discovery and integration selection.
 *
 * The platform must not assume every repository is this one. Onboarding a project means producing
 * a `StackProfile` from observed evidence, and everything downstream — which gates are required,
 * which commands a worker runs, which integrations load — is derived from that profile rather
 * than hardcoded.
 *
 * `detectStack` is a pure function over file names and dependency names. It is deterministic and
 * needs no network, so it is testable and cannot be influenced by what a model claims the stack is.
 * `confidence` is honest: `low` means the evidence was thin, and the roadmap treats a low-confidence
 * profile as something an operator confirms before autonomous work begins.
 */

export const FRONTENDS = [
  'react',
  'next',
  'vue',
  'svelte',
  'astro',
  'static',
  'unknown',
] as const;
export type Frontend = (typeof FRONTENDS)[number];

export const LANGUAGES = ['typescript', 'javascript', 'python', 'other', 'unknown'] as const;
export type Language = (typeof LANGUAGES)[number];

export const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'none', 'unknown'] as const;
export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export const HOSTS = ['firebase', 'vercel', 'cloudflare', 'netlify', 'unknown'] as const;
export type Host = (typeof HOSTS)[number];

export const DATABASES = [
  'firestore',
  'postgres',
  'supabase',
  'mongo',
  'sqlite',
  'none',
  'unknown',
] as const;
export type Database = (typeof DATABASES)[number];

export const TEST_RUNNERS = ['vitest', 'playwright', 'jest', 'pytest', 'none', 'unknown'] as const;
export type TestRunner = (typeof TEST_RUNNERS)[number];

export interface StackProfile {
  readonly frontend: Frontend;
  readonly language: Language;
  readonly packageManager: PackageManager;
  readonly hosting: Host;
  readonly database: Database;
  readonly testRunners: readonly TestRunner[];
  /** The files and dependencies that produced this verdict, so a human can audit the guess. */
  readonly signals: readonly string[];
  readonly confidence: 'high' | 'low';
}

export interface StackEvidence {
  /** Repo-root paths, relative and slash-separated, e.g. "src/App.tsx". */
  readonly files: readonly string[];
  /** Names as they appear in the manifest, e.g. "react", "firebase", "@playwright/test". */
  readonly dependencies: readonly string[];
}

const has = (list: readonly string[], value: string): boolean => list.includes(value);
const hasAny = (list: readonly string[], values: readonly string[]): boolean =>
  values.some((value) => list.includes(value));
const fileNamed = (files: readonly string[], name: string): boolean =>
  files.some((file) => file === name || file.endsWith(`/${name}`));

function detectFrontend(evidence: StackEvidence): Frontend {
  const deps = evidence.dependencies;
  if (has(deps, 'next')) return 'next';
  if (has(deps, 'astro')) return 'astro';
  if (has(deps, 'svelte')) return 'svelte';
  if (has(deps, 'vue')) return 'vue';
  if (has(deps, 'react')) return 'react';
  if (fileNamed(evidence.files, 'index.html')) return 'static';
  return 'unknown';
}

function detectLanguage(evidence: StackEvidence, signals: string[]): Language {
  const files = evidence.files;
  const tsconfig = fileNamed(files, 'tsconfig.json');
  const sourceTs = files.some((file) => file.endsWith('.ts') || file.endsWith('.tsx'));
  const sourcePy = files.some((file) => file.endsWith('.py'));
  if (tsconfig || sourceTs) {
    if (tsconfig) signals.push('tsconfig.json');
    return 'typescript';
  }
  if (sourcePy) return 'python';
  if (files.some((file) => file.endsWith('.js') || file.endsWith('.jsx'))) return 'javascript';
  return 'unknown';
}

function detectPackageManager(evidence: StackEvidence): PackageManager {
  const files = evidence.files;
  if (fileNamed(files, 'pnpm-lock.yaml')) return 'pnpm';
  if (fileNamed(files, 'yarn.lock')) return 'yarn';
  if (fileNamed(files, 'package-lock.json')) return 'npm';
  if (fileNamed(files, 'package.json')) return 'npm';
  if (fileNamed(files, 'requirements.txt') || fileNamed(files, 'pyproject.toml')) return 'none';
  return 'unknown';
}

function detectHosting(evidence: StackEvidence, signals: string[]): Host {
  const files = evidence.files;
  if (fileNamed(files, 'firebase.json')) {
    signals.push('firebase.json');
    return 'firebase';
  }
  if (fileNamed(files, 'vercel.json') || fileNamed(files, 'now.json')) return 'vercel';
  if (fileNamed(files, 'wrangler.toml') || fileNamed(files, 'wrangler.jsonc')) return 'cloudflare';
  if (fileNamed(files, 'netlify.toml')) return 'netlify';
  return 'unknown';
}

function detectDatabase(evidence: StackEvidence, signals: string[]): Database {
  const deps = evidence.dependencies;
  const files = evidence.files;
  if (fileNamed(files, 'firestore.rules') || has(deps, 'firebase') || has(deps, 'firebase-admin')) {
    signals.push('firestore');
    return 'firestore';
  }
  if (hasAny(deps, ['@supabase/supabase-js'])) return 'supabase';
  if (hasAny(deps, ['pg', 'postgres', 'prisma', '@prisma/client'])) return 'postgres';
  if (has(deps, 'mongodb')) return 'mongo';
  if (has(deps, 'better-sqlite3') || has(deps, 'sqlite3')) return 'sqlite';
  if (fileNamed(files, 'package.json') || fileNamed(files, 'pyproject.toml')) return 'none';
  return 'unknown';
}

function detectTests(evidence: StackEvidence, signals: string[]): readonly TestRunner[] {
  const deps = evidence.dependencies;
  const files = evidence.files;
  const runners: TestRunner[] = [];
  if (has(deps, 'vitest') || fileNamed(files, 'vitest.config.ts')) runners.push('vitest');
  if (has(deps, '@playwright/test') || fileNamed(files, 'playwright.config.ts')) {
    runners.push('playwright');
  }
  if (has(deps, 'jest')) runners.push('jest');
  if (has(deps, 'pytest') || fileNamed(files, 'pytest.ini')) runners.push('pytest');
  signals.push(runners.length > 0 ? `tests:${runners.join(',')}` : 'tests:none');
  return runners.length > 0 ? runners : ['none'];
}

export function detectStack(evidence: StackEvidence): StackProfile {
  const signals: string[] = [];
  const frontend = detectFrontend(evidence);
  const language = detectLanguage(evidence, signals);
  const packageManager = detectPackageManager(evidence);
  const hosting = detectHosting(evidence, signals);
  const database = detectDatabase(evidence, signals);
  const testRunners = detectTests(evidence, signals);

  const established = [frontend, language, hosting].filter((value) => value !== 'unknown').length;
  return {
    frontend,
    language,
    packageManager,
    hosting,
    database,
    testRunners,
    signals,
    confidence: established >= 2 ? 'high' : 'low',
  };
}

/**
 * Which gates a project must pass, derived from its own stack.
 *
 * A project with no test runner does not get to skip testing quietly: `unit-tests` is required
 * whenever the stack claims any runner, and its absence is recorded as `skipped` evidence, which
 * fails evaluation rather than passing it. `isolation` is always required — it is the platform's
 * own invariant, not the project's choice.
 *
 * `security` is deliberately absent until the scanner exists (ROADMAP M4). `defaultRequiredGates()`
 * in task.ts includes it because that is the intended standard for any task that does not derive
 * its gates from a stack; a task created that way before M4 will suspend on a gate nothing can run,
 * which is the correct visible outcome rather than a silent pass.
 */
export function requiredGatesFor(profile: StackProfile): readonly (
  | 'build'
  | 'typecheck'
  | 'unit-tests'
  | 'e2e'
  | 'isolation'
  | 'review'
  | 'verification'
)[] {
  const gates: (
    | 'build'
    | 'typecheck'
    | 'unit-tests'
    | 'e2e'
    | 'isolation'
    | 'review'
    | 'verification'
  )[] = [];
  if (profile.language === 'typescript') gates.push('typecheck');
  if (profile.packageManager !== 'none' && profile.packageManager !== 'unknown') gates.push('build');
  if (profile.testRunners.some((runner) => runner !== 'none')) gates.push('unit-tests');
  if (profile.testRunners.includes('playwright')) gates.push('e2e');
  gates.push('isolation', 'review', 'verification');
  return gates;
}
