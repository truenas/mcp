/**
 * The specs under tests/truenas/ that need no system. `yarn test` runs them
 * (vitest.config.ts) and `yarn test:truenas` leaves them out
 * (vitest.truenas.config.ts), so the tier-4 tally counts only specs that talk
 * to a system. Both configs read this one list so the two cannot drift.
 *
 * They check how the tier-4 key bootstrap hands the key over, which
 * capabilities a run has and requires, how the run's output reads, how the
 * catalog gets an older app version, that every mutating tool has a read tool
 * and a tier-4 spec or a reason, when the appliance reset reverts, what the
 * read-only sweep calls, skips and counts as passing, that the suite refuses
 * to write to a boot pool and when it may create a pool, what the run did to
 * each mutating tool, which container image the suite
 * asks for, how it finds a container it created, and how its login and the
 * login of the server under test wait out the middleware's rate limit.
 */
export const SYSTEM_FREE_SPECS = [
  'tests/truenas/admin-apps.spec.ts',
  'tests/truenas/api-key.spec.ts',
  'tests/truenas/capabilities.spec.ts',
  'tests/truenas/connected-session.spec.ts',
  'tests/truenas/container-image.spec.ts',
  'tests/truenas/list-reporter.spec.ts',
  'tests/truenas/older-app-version.spec.ts',
  'tests/truenas/pairings.spec.ts',
  'tests/truenas/rate-limit.spec.ts',
  'tests/truenas/reset.spec.ts',
  'tests/truenas/sweep.spec.ts',
  'tests/truenas/test-pool.spec.ts',
  'tests/truenas/tool-coverage.spec.ts',
];
