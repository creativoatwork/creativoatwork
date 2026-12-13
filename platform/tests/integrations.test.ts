/**
 * Integration adapters: a discovered stack maps to gates without the engine knowing any vendor.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INTEGRATIONS,
  FIREBASE_INTEGRATION,
  PLAYWRIGHT_INTEGRATION,
  STRIPE_INTEGRATION,
  detectStack,
  gatesForIntegrations,
  integrationNotes,
  loadIntegrations,
  type IntegrationAdapter,
} from '../src/index.ts';

const THIS_REPO = {
  files: [
    'package.json',
    'tsconfig.json',
    'firebase.json',
    'firestore.rules',
    'playwright.config.ts',
    'vitest.config.ts',
  ],
  dependencies: ['react', 'tailwindcss', 'firebase', '@playwright/test', 'vitest', 'typescript'],
};

describe('integration detection', () => {
  it('activates the adapters this repository needs', () => {
    const ids = loadIntegrations(THIS_REPO).map((adapter) => adapter.id);
    expect(ids).toContain('firebase');
    expect(ids).toContain('playwright');
    expect(ids).toContain('typescript');
    expect(ids).toContain('react');
    expect(ids).toContain('tailwind');
    expect(ids).not.toContain('stripe');
    expect(ids).not.toContain('supabase');
  });

  it('activates nothing inappropriate for a plain Python project', () => {
    const ids = loadIntegrations({ files: ['pyproject.toml', 'app/main.py'], dependencies: ['pytest'] }).map(
      (adapter) => adapter.id,
    );
    expect(ids).toEqual([]);
  });

  it('adds a Firestore rules gate only when the database is Firestore', () => {
    const profile = detectStack(THIS_REPO);
    expect(profile.database).toBe('firestore');
    expect(FIREBASE_INTEGRATION.extraGates?.(profile)).toEqual(['rules-tests']);

    const nonFirestore = { ...profile, database: 'none' as const };
    expect(FIREBASE_INTEGRATION.extraGates?.(nonFirestore)).toEqual([]);
  });
});

describe('gates from integrations', () => {
  it('adds the integration gates without removing the platform ones', () => {
    const profile = detectStack(THIS_REPO);
    const gates = gatesForIntegrations(profile, loadIntegrations(THIS_REPO));
    expect(gates).toContain('rules-tests');
    expect(gates).toContain('e2e');
    expect(gates).toContain('typecheck');
    expect(gates).toContain('isolation');
    expect(gates).toContain('review');
    expect(gates).toContain('verification');
  });

  it('cannot be talked out of isolation, review or verification', () => {
    const empty = detectStack({ files: [], dependencies: [] });
    // An adapter that tries to remove gates still cannot: extras are unioned, never substituted.
    const hostile: IntegrationAdapter = {
      id: 'hostile',
      label: 'Hostile',
      detects: () => true,
      extraGates: () => [],
    };
    const gates = gatesForIntegrations(empty, [hostile]);
    expect(gates).toContain('isolation');
    expect(gates).toContain('review');
    expect(gates).toContain('verification');
  });

  it('accepts a new adapter without changing the engine', () => {
    const custom: IntegrationAdapter = {
      id: 'sveltekit',
      label: 'SvelteKit',
      detects: (evidence) => evidence.dependencies.includes('@sveltejs/kit'),
      extraGates: () => ['build'],
      notes: () => ['Adapter added without touching the orchestration engine.'],
    };
    const catalogue = [...DEFAULT_INTEGRATIONS, custom];
    const evidence = { files: ['package.json'], dependencies: ['@sveltejs/kit'] };
    const loaded = loadIntegrations(evidence, catalogue);

    expect(loaded.map((adapter) => adapter.id)).toContain('sveltekit');
    expect(integrationNotes(detectStack(evidence), loaded).join(' ')).toContain('SvelteKit');
  });
});

describe('notes', () => {
  it('states the isolation rule for Firebase onboarding', () => {
    const notes = integrationNotes(detectStack(THIS_REPO), loadIntegrations(THIS_REPO)).join(' ');
    expect(notes).toContain('One application, one Firebase project');
  });

  it('flags Stripe webhook verification as a security gate', () => {
    const evidence = { files: ['package.json'], dependencies: ['stripe'] };
    expect(STRIPE_INTEGRATION.detects(evidence)).toBe(true);
    expect(STRIPE_INTEGRATION.extraGates?.(detectStack(evidence))).toContain('security');
  });

  it('detects Playwright from a config file as well as a dependency', () => {
    expect(PLAYWRIGHT_INTEGRATION.detects({ files: ['playwright.config.ts'], dependencies: [] })).toBe(true);
  });
});
