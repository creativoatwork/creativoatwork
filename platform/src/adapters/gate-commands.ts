/**
 * Gate commands derived from a discovered stack.
 *
 * The engine never hardcodes `npm`, `pytest` or a script name: it asks the runtime to run a gate, and
 * the runtime asks this module what that gate means for *this* project. That is the whole point of
 * stack detection — a platform that assumed every project is this repository would run `npm test`
 * against a Python service and call the failure a code defect.
 *
 * A gate with no meaning for a stack returns null, and the engine records it as `skipped` with
 * `executed: false`, which fails evaluation. Missing tooling must be visible, never a quiet pass.
 */

import type { GateKind } from '../domain/gates.ts';
import type { StackProfile } from '../domain/stack.ts';

function script(profile: StackProfile, name: string): string | null {
  switch (profile.packageManager) {
    case 'npm':
      return `npm run ${name}`;
    case 'pnpm':
      return `pnpm run ${name}`;
    case 'yarn':
      return `yarn ${name}`;
    default:
      return null;
  }
}

export function gateCommand(profile: StackProfile, gate: GateKind): string | null {
  switch (gate) {
    case 'typecheck':
      return script(profile, 'typecheck');
    case 'build':
      return script(profile, 'build');
    case 'unit-tests':
      if (profile.testRunners.includes('pytest')) return 'python -m pytest -q';
      return profile.packageManager === 'npm' ? 'npm test' : script(profile, 'test');
    case 'e2e':
      return profile.testRunners.includes('playwright') ? 'npx --no-install playwright test' : null;
    case 'rules-tests':
      return script(profile, 'test:rules');
    case 'security':
    case 'isolation':
      // No local scanner exists yet. M4 adds them; until then the gate is unsatisfiable, not skipped
      // as a pass.
      return null;
    case 'review':
    case 'verification':
      // Produced by agents, never by a command.
      return null;
  }
}
