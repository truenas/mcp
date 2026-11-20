import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { connectAdmin } from './admin';
import { readTarget, type TrueNasTarget } from './environment';

/**
 * Putting the system back to a clean state before a destructive spec, where
 * the runner can. On an appliance booted by `truenas-appliance-runner` with a
 * baseline, `truenas-appliance` is on PATH and `TN_BASELINE` names a snapshot
 * of the running VM; reverting to it takes seconds. Anywhere else the reset
 * does nothing, says so once, and the specs' own teardown is the only cleanup.
 *
 * The revert also reverts the API key unless the key is in the baseline, so
 * the baseline must be taken after `truenas:key` (docs/testing-plan.md).
 */

export const APPLIANCE_COMMAND = 'truenas-appliance';

/** The baseline to revert to, or why there is no reset. */
export function resetPlan(
  env: NodeJS.ProcessEnv,
  onPath: (command: string) => boolean,
): { baseline: string } | { unavailable: string } {
  const baseline = env['TN_BASELINE'];
  if (!baseline || baseline === 'none') {
    return { unavailable: 'TN_BASELINE is not set to a baseline' };
  }
  if (!onPath(APPLIANCE_COMMAND)) {
    return { unavailable: `${APPLIANCE_COMMAND} is not on PATH` };
  }
  return { baseline };
}

export interface ResetDeps {
  env: NodeJS.ProcessEnv;
  onPath(command: string): boolean;
  /** Runs a command to completion; rejects unless it exits 0. */
  run(command: string, args: readonly string[]): Promise<void>;
  /** One login to the target; rejects when the system refuses or is unreachable. */
  login(target: TrueNasTarget): Promise<void>;
  warn(line: string): void;
  sleep(ms: number): Promise<void>;
  /** Login attempts after the revert, `intervalMs` apart, before giving up. */
  attempts: number;
  intervalMs: number;
}

/**
 * A reset function over `deps`. It warns about a missing reset only on its
 * first call. A self-signed target needs NODE_TLS_REJECT_UNAUTHORIZED set
 * before the call, as for connectAdmin, and a connection opened before the
 * reset is stale after it.
 */
export function createReset(deps: ResetDeps): () => Promise<void> {
  let warned = false;
  return async () => {
    const plan = resetPlan(deps.env, deps.onPath);
    if ('unavailable' in plan) {
      if (!warned) {
        warned = true;
        deps.warn(`tier 4: no appliance reset (${plan.unavailable}); specs rely on their own teardown`);
      }
      return;
    }
    const read = readTarget(deps.env);
    if (!('target' in read)) {
      throw new Error(`cannot wait for the system after a revert: ${read.missing.join(', ')} not set`);
    }
    await deps.run(APPLIANCE_COMMAND, ['revert', plan.baseline]);
    let last: unknown;
    for (let attempt = 1; attempt <= deps.attempts; attempt += 1) {
      try {
        await deps.login(read.target);
        return;
      } catch (error) {
        last = error;
      }
      if (attempt < deps.attempts) {
        await deps.sleep(deps.intervalMs);
      }
    }
    throw new Error(
      `after reverting to ${plan.baseline}, ${read.target.host} accepted no login with TN_API_KEY ` +
        `(${last instanceof Error ? last.message : String(last)}). The key must be in the baseline: ` +
        'take the baseline after truenas:key.',
    );
  };
}

export function onPath(command: string): boolean {
  return (process.env['PATH'] ?? '').split(delimiter).some((dir) => {
    if (!dir) {
      return false;
    }
    try {
      accessSync(join(dir, command), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function run(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} ${args.join(' ')} exited ${signal ?? code}`));
      }
    });
  });
}

/**
 * Reverts the appliance to `TN_BASELINE` and returns once the API takes a
 * login again, about a minute at most; a no-op without an appliance. Give
 * the calling hook a timeout to match.
 */
export const resetSystem = createReset({
  env: process.env,
  onPath,
  run,
  login: async (target) => (await connectAdmin(target)).close(),
  warn: (line) => console.warn(line),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts: 30,
  intervalMs: 2_000,
});
