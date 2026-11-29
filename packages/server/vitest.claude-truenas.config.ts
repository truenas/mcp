import { defineConfig } from 'vitest/config';

// Tier-5 suite: Claude Code's interactive interface as the MCP host of the
// built dist/cli.js against the tier-4 system, approving plans by
// elicitation (tests/claude-truenas/). Runs AFTER `yarn build`. Needs the
// system in TN_* as tier 4 does, `claude` on PATH and a Claude credential;
// without them every test skips and global setup says why. Spends model
// tokens, so it is its own entry point (`yarn test:claude-truenas`), never
// part of `yarn test`, `yarn verify` or ci.yml; the `tier5` job of
// truenas-appliance.yml runs it.
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    // transcript.spec.ts needs no host and also runs in `yarn test`.
    include: ['tests/claude-truenas/**/*.spec.ts'],
    // node-pty's helper on macOS, then tier 4's capabilities, test pool and
    // its teardown, then why tier 5 skips, if it does.
    globalSetup: [
      'tests/hosts/global-setup.ts',
      'tests/truenas/global-setup.ts',
      'tests/claude-truenas/global-setup.ts',
    ],
    // One host session against the system at a time.
    fileParallelism: false,
    // Must exceed a test's chained waits (tests/claude-truenas/claude.ts):
    // 120s to the input box, 300s to the plan, 120s to the dialog, about 27s
    // of resent keys, 420s to the answer and 60s to the transcript = 1047s,
    // plus the reads. A job's timeout-minutes follows from
    // this times the test count.
    testTimeout: 1_200_000,
    hookTimeout: 60_000,
    // Tier 4's global teardown destroys the pool the run created.
    teardownTimeout: 120_000,
  },
});
