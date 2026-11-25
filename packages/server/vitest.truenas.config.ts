import { configDefaults, defineConfig } from 'vitest/config';
import { SYSTEM_FREE_SPECS } from './tests/truenas/system-free';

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
    // The specs that need no system run in `yarn test` instead, so the tally
    // counts only specs that talk to one (tests/truenas/system-free.ts).
    exclude: [...configDefaults.exclude, ...SYSTEM_FREE_SPECS],
    globalSetup: ['tests/truenas/global-setup.ts'],
    // One line per test in truenas/webui's e2e list format, then the
    // failures, the capability summary and the tally (list-reporter.ts).
    reporters: ['./tests/truenas/list-reporter.ts'],
    // file:line:col on each test's line.
    includeTaskLocation: true,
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
