import { defineConfig } from 'vitest/config';

/**
 * Emulator-backed tests only. Run with `npm run test:emulator`, which starts the Firestore emulator
 * and exports FIRESTORE_EMULATOR_HOST. `npm test` never runs these: a test suite that silently needs
 * Java and a 20-second emulator boot is not a suite anybody runs before committing.
 */
export default defineConfig({
  test: {
    include: ['tests/integration/emulator/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
