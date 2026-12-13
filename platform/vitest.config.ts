import { defineConfig } from 'vitest/config';

// Scoped to the platform. The site's own suite lives at the repository root and is untouched.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15_000,
    // The event log adapter touches the filesystem; keeping files sequential makes a failure
    // readable rather than interleaved.
    fileParallelism: false,
  },
});
