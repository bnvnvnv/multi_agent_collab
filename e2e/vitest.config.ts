import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/scenarios/**/*.spec.ts'],
    globalSetup: ['./src/harness.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    pool: 'threads',
    poolOptions: { threads: { singleThread: true } },
  },
});
