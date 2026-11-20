import { connectAdmin } from './admin';
import { readTarget } from './environment';
import { onPath, resetPlan } from './reset';

/**
 * The pool the tier-4 mutating specs write under. `TN_TEST_POOL` names one.
 * Without it the suite makes its own with `pool_create` through the server
 * (`ensureTestPool` in journey.ts), which erases the disks it takes, so only
 * where that is allowed: on an appliance, where a reset is available
 * (reset.ts), or anywhere with `TN_CREATE_POOL=1`.
 */

export const CREATE_POOL = 'TN_CREATE_POOL';

/** The key global-setup.ts provides the created pool's name under. */
export const CREATED_POOL_KEY = 'tnCreatedPool';

declare module 'vitest' {
  export interface ProvidedContext {
    [CREATED_POOL_KEY]: string;
  }
}

/** Pools the suite never writes to; a fresh appliance has only its boot pool. */
const BOOT_POOLS: readonly string[] = ['boot-pool', 'freenas-boot'];

/**
 * The pool `TN_TEST_POOL` names; or, where the suite may create one, why it
 * may; or why the mutating specs skip. A boot pool throws rather than skips,
 * so naming one fails the run instead of passing as a skip.
 */
export function readTestPool(
  env: NodeJS.ProcessEnv = process.env,
  isOnPath: (command: string) => boolean = onPath,
): { pool: string } | { create: string } | { skip: string } {
  const pool = env['TN_TEST_POOL'];
  if (pool) {
    if (BOOT_POOLS.includes(pool.split('/')[0] ?? '')) {
      throw new Error(`TN_TEST_POOL names ${pool}: the tier-4 suite never writes to a boot pool`);
    }
    return { pool };
  }
  if ('baseline' in resetPlan(env, isOnPath)) {
    return { create: 'an appliance' };
  }
  if (env[CREATE_POOL] === '1') {
    return { create: `${CREATE_POOL}=1` };
  }
  return {
    skip:
      'tier 4 mutating specs SKIPPED: TN_TEST_POOL not set — no pool to create a throwaway dataset under. ' +
      `The suite creates one, erasing two unused disks, only on an appliance (TN_BASELINE set and ` +
      `truenas-appliance on PATH) or with ${CREATE_POOL}=1. The boot pool is never written to.`,
  };
}

/** A name for the pool a run creates, with the prefix of everything the suite makes. */
export function createdPoolName(now: number = Date.now()): string {
  return `truenas-mcp-e2e-pool-${now.toString(36)}`;
}

/** Exports and destroys the created pool, if it exists, and fails if it is still there. */
export async function destroyCreatedPool(name: string): Promise<void> {
  const read = readTarget();
  if (!('target' in read)) {
    return;
  }
  const tlsBefore = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  if (read.target.allowSelfSigned) {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
  }
  try {
    const admin = await connectAdmin(read.target);
    try {
      await admin.destroyPool(name);
      if (await admin.poolExists(name)) {
        throw new Error(`pool ${name} left behind`);
      }
    } finally {
      admin.close();
    }
  } finally {
    if (tlsBefore === undefined) {
      delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    } else {
      process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = tlsBefore;
    }
  }
}
