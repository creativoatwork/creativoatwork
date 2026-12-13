import { describe, expect, it } from 'vitest';
import { detectStack, requiredGatesFor } from '../src/index.ts';

/**
 * The evidence below is this repository's own root listing. Detecting the platform's host
 * repository is the first real onboarding test: if `detectStack` cannot recognise this repo, it
 * will not recognise the next one either.
 */
const THIS_REPO = {
  files: [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'vite.config.ts',
    'vitest.config.ts',
    'playwright.config.ts',
    'firebase.json',
    'firestore.rules',
    'index.html',
    'src/main.tsx',
    'worker/wrangler.toml',
  ],
  dependencies: [
    'react',
    'react-dom',
    'firebase',
    'vite',
    'vitest',
    '@playwright/test',
    'typescript',
  ],
};

const PLAIN_NODE = {
  files: ['package.json', 'tsconfig.json', 'src/index.ts'],
  dependencies: ['typescript'],
};

const EMPTY = { files: [], dependencies: [] };

describe('stack detection', () => {
  it('recognises this repository', () => {
    const profile = detectStack(THIS_REPO);
    expect(profile.frontend).toBe('react');
    expect(profile.language).toBe('typescript');
    expect(profile.packageManager).toBe('npm');
    expect(profile.hosting).toBe('firebase');
    expect(profile.database).toBe('firestore');
    expect(profile.testRunners).toContain('vitest');
    expect(profile.testRunners).toContain('playwright');
    expect(profile.confidence).toBe('high');
  });

  it('does not assume a framework that is not in evidence', () => {
    const profile = detectStack(PLAIN_NODE);
    expect(profile.frontend).toBe('unknown');
    expect(profile.hosting).toBe('unknown');
    expect(profile.database).toBe('none');
    expect(profile.testRunners).toEqual(['none']);
  });

  it('admits low confidence instead of guessing', () => {
    expect(detectStack(EMPTY).confidence).toBe('low');
    expect(detectStack(PLAIN_NODE).confidence).toBe('low');
  });

  it('detects a Next.js project on Vercel with Postgres', () => {
    const profile = detectStack({
      files: ['package.json', 'pnpm-lock.yaml', 'vercel.json'],
      dependencies: ['next', 'react', '@prisma/client', 'vitest'],
    });
    expect(profile.frontend).toBe('next');
    expect(profile.packageManager).toBe('pnpm');
    expect(profile.hosting).toBe('vercel');
    expect(profile.database).toBe('postgres');
  });

  it('detects a Python project without a package manager', () => {
    const profile = detectStack({
      files: ['pyproject.toml', 'src/app.py'],
      dependencies: ['pytest'],
    });
    expect(profile.language).toBe('python');
    expect(profile.packageManager).toBe('none');
    expect(profile.testRunners).toContain('pytest');
  });

  it('records the signals behind the verdict', () => {
    const profile = detectStack(THIS_REPO);
    expect(profile.signals).toContain('firebase.json');
    expect(profile.signals).toContain('tsconfig.json');
  });
});

describe('gate selection by stack', () => {
  it('requires typecheck, build, tests and e2e for this repository', () => {
    const gates = requiredGatesFor(detectStack(THIS_REPO));
    expect(gates).toEqual([
      'typecheck',
      'build',
      'unit-tests',
      'e2e',
      'isolation',
      'review',
      'verification',
    ]);
  });

  it('never drops isolation, review or verification, whatever the stack', () => {
    for (const evidence of [THIS_REPO, PLAIN_NODE, EMPTY]) {
      const gates = requiredGatesFor(detectStack(evidence));
      expect(gates).toContain('isolation');
      expect(gates).toContain('review');
      expect(gates).toContain('verification');
    }
  });

  it('does not require a runner the stack does not have', () => {
    const gates = requiredGatesFor(detectStack(PLAIN_NODE));
    expect(gates).not.toContain('unit-tests');
    expect(gates).not.toContain('e2e');
  });
});
