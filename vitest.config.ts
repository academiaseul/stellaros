import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    // Spikes use the public testnet; they run by hand, never in the unit tests.
    exclude: ['spikes/**', 'node_modules/**'],
    // Many test files each boot PGlite (PostgreSQL in WASM); under load a boot can take seconds.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
