/**
 * Integration adapters — how a discovered stack becomes a set of gates and notes.
 *
 * The engine never mentions Firebase, Stripe or Playwright. It asks for a `StackProfile`, and the
 * integration catalogue turns that profile into the gates a project must pass. Adding Supabase
 * support is a new entry in this file, not a change to the state machine.
 *
 * `detectStack` remains the only thing that reads repository evidence; these adapters consume its
 * output, so detection and integration cannot disagree about which stack they are looking at.
 */

import type { GateKind } from '../domain/gates.ts';
import { requiredGatesFor, type StackProfile } from '../domain/stack.ts';

export interface IntegrationEvidence {
  readonly files: readonly string[];
  readonly dependencies: readonly string[];
}

export interface IntegrationAdapter {
  readonly id: string;
  readonly label: string;
  /** True when this stack's own evidence is present. */
  detects(evidence: IntegrationEvidence): boolean;
  /** Gates this integration requires *in addition to* the stack-derived ones. */
  extraGates?(profile: StackProfile): readonly GateKind[];
  /** Human-readable consequences, shown on onboarding. */
  notes?(profile: StackProfile): readonly string[];
}

const has = (list: readonly string[], value: string): boolean => list.includes(value);
const fileNamed = (files: readonly string[], name: string): boolean =>
  files.some((file) => file === name || file.endsWith(`/${name}`));

export const FIREBASE_INTEGRATION: IntegrationAdapter = {
  id: 'firebase',
  label: 'Firebase (Hosting, Firestore, Auth)',
  detects: (evidence) =>
    fileNamed(evidence.files, 'firebase.json') ||
    fileNamed(evidence.files, 'firestore.rules') ||
    has(evidence.dependencies, 'firebase') ||
    has(evidence.dependencies, 'firebase-admin'),
  extraGates: (profile) =>
    profile.database === 'firestore' ? ['rules-tests'] : [],
  notes: () => [
    'Security Rules are the access control; a rules change needs the rules gate to pass.',
    'One application, one Firebase project. This adapter never shares a project.',
  ],
};

export const SUPABASE_INTEGRATION: IntegrationAdapter = {
  id: 'supabase',
  label: 'Supabase',
  detects: (evidence) =>
    has(evidence.dependencies, '@supabase/supabase-js') ||
    fileNamed(evidence.files, 'supabase/config.toml'),
  extraGates: () => ['rules-tests'],
  notes: () => ['Row Level Security is the access control and is treated as a gate.'],
};

export const STRIPE_INTEGRATION: IntegrationAdapter = {
  id: 'stripe',
  label: 'Stripe',
  detects: (evidence) => has(evidence.dependencies, 'stripe'),
  extraGates: () => ['security'],
  notes: () => [
    'Webhook signature verification is a security gate, not a test detail.',
    'No live keys in a sandbox: workers receive test-mode credentials only.',
  ],
};

export const PLAYWRIGHT_INTEGRATION: IntegrationAdapter = {
  id: 'playwright',
  label: 'Playwright',
  detects: (evidence) =>
    has(evidence.dependencies, '@playwright/test') ||
    fileNamed(evidence.files, 'playwright.config.ts'),
  extraGates: () => ['e2e'],
  notes: () => ['Browser tests run inside the application sandbox, never against production.'],
};

export const GITHUB_INTEGRATION: IntegrationAdapter = {
  id: 'github',
  label: 'GitHub',
  detects: (evidence) => fileNamed(evidence.files, '.git') || fileNamed(evidence.files, 'CODEOWNERS'),
  notes: () => [
    'Installation tokens are minted per repository and expire in about an hour.',
    'Agents may push only `dam/…` branches.',
  ],
};

export const REACT_INTEGRATION: IntegrationAdapter = {
  id: 'react',
  label: 'React',
  detects: (evidence) => has(evidence.dependencies, 'react'),
  notes: () => ['Prerender safety applies when the project prerenders.'],
};

export const TAILWIND_INTEGRATION: IntegrationAdapter = {
  id: 'tailwind',
  label: 'Tailwind CSS',
  detects: (evidence) => has(evidence.dependencies, 'tailwindcss'),
};

export const NODE_INTEGRATION: IntegrationAdapter = {
  id: 'node',
  label: 'Node.js',
  detects: (evidence) => fileNamed(evidence.files, 'package.json'),
  notes: () => ['Gate commands come from package.json scripts; a missing script fails its gate.'],
};

export const TYPESCRIPT_INTEGRATION: IntegrationAdapter = {
  id: 'typescript',
  label: 'TypeScript',
  detects: (evidence) => fileNamed(evidence.files, 'tsconfig.json'),
  extraGates: () => ['typecheck'],
};

export const DEFAULT_INTEGRATIONS: readonly IntegrationAdapter[] = [
  FIREBASE_INTEGRATION,
  SUPABASE_INTEGRATION,
  STRIPE_INTEGRATION,
  PLAYWRIGHT_INTEGRATION,
  GITHUB_INTEGRATION,
  REACT_INTEGRATION,
  TAILWIND_INTEGRATION,
  NODE_INTEGRATION,
  TYPESCRIPT_INTEGRATION,
];

/** The integrations this project's evidence activates. */
export function loadIntegrations(
  evidence: IntegrationEvidence,
  catalogue: readonly IntegrationAdapter[] = DEFAULT_INTEGRATIONS,
): readonly IntegrationAdapter[] {
  return catalogue.filter((adapter) => adapter.detects(evidence));
}

/**
 * The gates a project must pass: stack-derived, plus whatever its integrations add.
 *
 * Union, not replacement — an integration can add a gate but never remove one, so a project cannot
 * escape `isolation`, `review` or `verification` by looking like something else.
 */
export function gatesForIntegrations(
  profile: StackProfile,
  integrations: readonly IntegrationAdapter[],
): readonly GateKind[] {
  const gates = new Set<GateKind>(requiredGatesFor(profile));
  for (const integration of integrations) {
    for (const gate of integration.extraGates?.(profile) ?? []) gates.add(gate);
  }
  return [...gates];
}

/** Notes for the operator during onboarding, deduplicated and ordered. */
export function integrationNotes(
  profile: StackProfile,
  integrations: readonly IntegrationAdapter[],
): readonly string[] {
  const notes = new Set<string>();
  for (const integration of integrations) {
    for (const note of integration.notes?.(profile) ?? []) notes.add(`${integration.label}: ${note}`);
  }
  return [...notes];
}
