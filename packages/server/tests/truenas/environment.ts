/**
 * The real TrueNAS system the tier-4 suite runs against, read from the
 * environment. `TN_HOST`, `TN_USERNAME` and `TN_API_KEY` name it; the core
 * accepts API keys only. `TN_ALLOW_SELF_SIGNED=1` writes `allowSelfSigned`
 * on the system in the suite's config, for a VM or appliance with its own
 * certificate, and lets the suite's own client accept it.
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
