import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { connectAdmin } from './admin';
import type { Capability } from './capabilities';
import { readTarget, type TrueNasTarget } from './environment';

/**
 * Putting the system back to a clean state around a spec that needs it, where
 * the runner can. On an appliance booted by `truenas-appliance-runner` with a
 * baseline, `truenas-appliance` is on PATH and `TN_BASELINE` names a snapshot
 * of the running VM; reverting to it takes seconds. Anywhere else the reset
 * does nothing, says so once, and the specs' own teardown is the only cleanup.
 *
 * The revert also reverts the API key unless the key is in the baseline, so
 * the baseline must be taken after `truenas:key` (docs/testing-plan.md).
 * Once the run has made its test pool, it snapshots the appliance again as
 * `pooled` and reverts there instead, so the pool survives a reset.
 */

export const APPLIANCE_COMMAND = 'truenas-appliance';

/** The snapshot taken once the run's test pool exists (journey.ts). */
export const POOLED_BASELINE = 'pooled';

/**
 * Capabilities whose specs change the system itself, which only a revert
 * undoes: `appliance` (a reboot, a boot environment, a pool's device) and
 * `older-app-version` (the catalog, edited over ssh).
 */
const CHANGES_SYSTEM: readonly Capability[] = ['appliance', 'older-app-version'];

/** A spec the suite may revert around: what it or any of its tests declares it needs (needs.ts). */
export interface RevertedSpec {
  needs: readonly Capability[];
}

function changesSystem(spec: RevertedSpec): boolean {
  return spec.needs.some((name) => CHANGES_SYSTEM.includes(name));
}

/**
 * Whether to revert before a spec: before one that changes the system
 * itself, and before the read-only sweep, which reads the whole system. A
 * journey that writes only in the test pool and removes what it made by name
 * runs without one.
 */
export function revertBefore(spec: RevertedSpec | 'sweep'): boolean {
  return spec === 'sweep' || changesSystem(spec);
}

/**
 * Whether to revert after a spec: after one that changes the system itself,
 * and after one whose setup or teardown threw or left something behind
 * (`clean` false), so the next spec starts where the baseline does.
 */
export function revertAfter(spec: RevertedSpec & { clean: boolean }): boolean {
  return !spec.clean || changesSystem(spec);
}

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
 * A reset function over `deps`, reverting to `baseline` when given and to
 * `TN_BASELINE` otherwise. It warns about a missing reset only on its first
 * call. A self-signed target needs NODE_TLS_REJECT_UNAUTHORIZED set before
 * the call, as for connectAdmin, and a connection opened before the reset is
 * stale after it.
 */
export function createReset(deps: ResetDeps): (baseline?: string) => Promise<void> {
  let warned = false;
  return async (baseline) => {
    const plan = resetPlan(deps.env, deps.onPath);
    if ('unavailable' in plan) {
      if (!warned) {
        warned = true;
        deps.warn(`tier 4: no appliance reset (${plan.unavailable}); specs rely on their own teardown`);
      }
      return;
    }
    await runThenLogin(deps, ['revert', baseline ?? plan.baseline]);
  };
}

/**
 * A snapshot function over `deps`: on an appliance, snapshots the running VM
 * as `name` and waits for a login; elsewhere it does nothing. Close
 * connections before it, as for the reset.
 */
export function createSnapshot(deps: ResetDeps): (name: string) => Promise<void> {
  return async (name) => {
    if ('unavailable' in resetPlan(deps.env, deps.onPath)) {
      return;
    }
    await runThenLogin(deps, ['snapshot', name]);
  };
}

/** Runs `truenas-appliance <args>`, then retries a login until one succeeds. */
async function runThenLogin(deps: ResetDeps, args: [string, string]): Promise<void> {
  const read = readTarget(deps.env);
  if (!('target' in read)) {
    throw new Error(`cannot wait for the system after a ${args[0]}: ${read.missing.join(', ')} not set`);
  }
  await deps.run(APPLIANCE_COMMAND, args);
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
  const advice = args[0] === 'revert' ? ' The key must be in the baseline: take the baseline after truenas:key.' : '';
  throw new Error(
    `after ${APPLIANCE_COMMAND} ${args.join(' ')}, ${read.target.host} accepted no login with TN_API_KEY ` +
      `(${last instanceof Error ? last.message : String(last)}).${advice}`,
  );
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

const appliance: ResetDeps = {
  env: process.env,
  onPath,
  run,
  login: async (target) => (await connectAdmin(target)).close(),
  warn: (line) => console.warn(line),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts: 30,
  intervalMs: 2_000,
};

/**
 * Reverts the appliance to the baseline given, or to `TN_BASELINE`, and
 * returns once the API takes a login again, about a minute at most; a no-op
 * without an appliance. Give the calling hook a timeout to match.
 */
export const resetSystem = createReset(appliance);

/** Snapshots the appliance, waiting as resetSystem does; a no-op without one. */
export const snapshotSystem = createSnapshot(appliance);
