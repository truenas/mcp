import { defineConfig } from 'vitest/config';

// Tier-4 suite: the built dist/cli.js over real stdio against a real TrueNAS
// system named in the environment (tests/truenas/environment.ts). Runs AFTER
// `yarn build`. Without a system every test skips and global-setup says why.
// Its own entry point (`yarn test:truenas`), never part of `yarn test`,
// `yarn verify` or ci.yml; truenas-appliance.yml runs it on an appliance.
// Like tier 2 it carries no coverage block.
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['tests/truenas/**/*.spec.ts'],
    globalSetup: ['tests/truenas/global-setup.ts'],
    // The last lines: each capability, and the tests a missing one skipped.
    reporters: ['default', './tests/truenas/capability-reporter.ts'],
    // One session against the system at a time.
    fileParallelism: false,
    // A real system over the network: connecting and logging in can take far
    // longer than a fixture does.
    testTimeout: 120_000,
    hookTimeout: 60_000,
    // Global teardown destroys the pool the run created (test-pool.ts).
    teardownTimeout: 120_000,
  },
});
