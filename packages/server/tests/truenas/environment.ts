/**
 * The real TrueNAS system the tier-4 suite runs against, read from the
 * environment. `TN_HOST`, `TN_USERNAME` and `TN_API_KEY` name it; the core
 * accepts API keys only. `TN_ALLOW_SELF_SIGNED=1` writes `allowSelfSigned`
 * into the suite's config, for a VM or appliance with its own certificate.
 */
export interface TrueNasTarget {
  host: string;
  username: string;
  apiKey: string;
  allowSelfSigned: boolean;
}

const REQUIRED = ['TN_HOST', 'TN_USERNAME', 'TN_API_KEY'] as const;

/** The target, or the names of the variables that are unset or empty. */
export function readTarget(
  env: NodeJS.ProcessEnv = process.env,
): { target: TrueNasTarget } | { missing: string[] } {
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    return { missing };
  }
  return {
    target: {
      host: env['TN_HOST'] as string,
      username: env['TN_USERNAME'] as string,
      apiKey: env['TN_API_KEY'] as string,
      allowSelfSigned: env['TN_ALLOW_SELF_SIGNED'] === '1',
    },
  };
}

/** Pools the suite never writes to; a fresh appliance has only its boot pool. */
const BOOT_POOLS: readonly string[] = ['boot-pool', 'freenas-boot'];

/**
 * The pool `TN_TEST_POOL` names, under which the mutating specs create and
 * destroy a throwaway dataset, or why they skip. A boot pool throws rather
 * than skips, so naming one fails the run instead of passing as a skip.
 */
export function readTestPool(env: NodeJS.ProcessEnv = process.env): { pool: string } | { skip: string } {
  const pool = env['TN_TEST_POOL'];
  if (!pool) {
    return {
      skip:
        'tier 4 mutating specs SKIPPED: TN_TEST_POOL not set — no pool to create a throwaway ' +
        'dataset under. The boot pool is never written to.',
    };
  }
  if (BOOT_POOLS.includes(pool.split('/')[0] ?? '')) {
    throw new Error(`TN_TEST_POOL names ${pool}: the tier-4 suite never writes to a boot pool`);
  }
  return { pool };
}

/** Why every tier-4 test skips, or null when a system is configured. */
export function skipReason(env: NodeJS.ProcessEnv = process.env): string | null {
  const read = readTarget(env);
  if ('target' in read) {
    return null;
  }
  return (
    `tier 4 SKIPPED: ${read.missing.join(', ')} not set — no TrueNAS system to run against. ` +
    'A skipped run is not a passing one.'
  );
}
