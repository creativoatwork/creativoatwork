#!/usr/bin/env node
/**
 * A secret scan over the platform's tracked files.
 *
 * Not a replacement for a real scanner, and it says so: this catches the shapes that get committed
 * by accident — a key pasted into a config, a private key left in a fixture — which is the failure
 * this repository is most exposed to. It scans `git ls-files`, so untracked scratch files are out
 * of scope by construction, and it exits non-zero on a finding so a gate can depend on it.
 *
 * Scope is `platform/`. The root website has a deliberately public Firebase API key and no CI of its
 * own; extending this scan there is a separate change, and pretending to cover it now would be worse
 * than saying so.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'platform';
const MAX_BYTES = 512 * 1024;

/** Obvious credential shapes. Each entry is { id, pattern, note }. */
const RULES = [
  {
    id: 'aws-access-key',
    pattern: /AKIA[0-9A-Z]{16}/,
    note: 'AWS access key id',
  },
  {
    id: 'private-key-block',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
    note: 'private key material',
  },
  {
    id: 'github-token',
    pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/,
    note: 'GitHub installation/access token',
  },
  {
    id: 'google-api-key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
    note: 'Google API key',
  },
  {
    id: 'slack-token',
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}/,
    note: 'Slack token',
  },
  {
    id: 'openai-style-key',
    pattern: /\bsk-[A-Za-z0-9]{32,}\b/,
    note: 'provider API key (sk-…)',
  },
  {
    id: 'assigned-secret',
    pattern:
      /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|client[_-]?secret|password)\b\s*[:=]\s*['"][^'"\s]{24,}['"]/i,
    note: 'a long literal assigned to a secret-looking name',
  },
];

const IGNORED_PATHS = [
  'node_modules/',
  'dist/',
  'package-lock.json',
  'firestore-debug.log',
  '.firebase/',
];

function trackedFiles() {
  // Resolve the repository root rather than assuming the working directory: CI runs this from
  // `platform/`, where `git ls-files -- platform` would match `platform/platform/…` and find nothing.
  const repository = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const output = execFileSync('git', ['-C', repository, 'ls-files', '--', ROOT], { encoding: 'utf8' });
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((file) => !IGNORED_PATHS.some((ignored) => file.includes(ignored)));
}

const findings = [];
const repositoryRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
for (const file of trackedFiles()) {
  let contents;
  try {
    // `git ls-files` returns paths relative to the repository root, which is not necessarily the
    // working directory — reading `file` directly silently skipped every file when run from
    // platform/. The self-test in the README depends on this being right.
    const stat = readFileSync(join(repositoryRoot, file));
    if (stat.length > MAX_BYTES) continue;
    contents = stat.toString('utf8');
  } catch {
    continue;
  }
  const lines = contents.split('\n');
  for (const rule of RULES) {
    lines.forEach((line, index) => {
      if (rule.pattern.test(line)) {
        findings.push({ file, line: index + 1, rule: rule.id, note: rule.note });
      }
    });
  }
}

if (findings.length === 0) {
  console.log(`secret scan: ${trackedFiles().length} tracked files under ${ROOT}/, no findings.`);
  process.exit(0);
}

console.error(`secret scan: ${findings.length} finding(s)`);
for (const finding of findings) {
  // The matched value is deliberately not printed: a CI log is a place secrets leak from.
  console.error(`  ${finding.file}:${finding.line}  ${finding.rule} (${finding.note})`);
}
process.exit(1);
