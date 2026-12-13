import { defineConfig } from 'vitest/config';

// The default suite: unit + local integration. No emulator, no network, no cloud.
// Emulator-backed tests are excluded here and run with `npm run test:emulator`.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/integration/emulator/**'],
    environment: 'node',
    testTimeout: 30_000,
    // The integration tests spawn real processes and run npm; sequential files keep failures legible
    // and stop several node processes competing for the same temporary directories.
    fileParallelism: false,
  },
});
