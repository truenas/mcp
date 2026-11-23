import { rmSync } from 'node:fs';
import type { TestProject } from 'vitest/node';
import { withAdmin } from './admin';
import { CAPABILITIES_KEY, type Capabilities, checkRequired, detectCapabilities, readRequired } from './capabilities';
import { readTarget, skipReason } from './environment';
import { onPath } from './reset';
import { CREATED_POOL_KEY, createdPoolName, destroyCreatedPool, pooledMarker, readTestPool } from './test-pool';

/**
 * Works out the system's capabilities and fails the run where `TN_REQUIRE`
 * names one that is missing (capabilities.ts); says why tests skip; and names
 * the pool the mutating specs create where TN_TEST_POOL is unset and they
 * may. That pool is destroyed in teardown, pass or fail.
 */
export default async function setup(project: TestProject): Promise<(() => Promise<void>) | undefined> {
  const required = readRequired(process.env);
  const capabilities = await workOut();
  project.provide(CAPABILITIES_KEY, capabilities);
  checkRequired(capabilities, required);

  // Printed here rather than in a spec so it reaches the terminal whatever
  // the reporter does with a skipped file's console output.
  const reason = skipReason();
  if (reason !== null) {
    console.warn(reason);
    return undefined;
  }
  const pool = readTestPool();
  if ('skip' in pool || 'pool' in pool) {
    return undefined;
  }
  const name = createdPoolName();
  project.provide(CREATED_POOL_KEY, name);
  console.warn(
    `tier 4: TN_TEST_POOL not set; the mutating specs write under pool ${name}, which pool_create ` +
      `makes on two unused disks, erasing them (allowed: ${pool.create})`,
  );
  return async () => {
    rmSync(pooledMarker(name), { force: true });
    await destroyCreatedPool(name);
  };
}

/** The capabilities, read off the system where one is named and answers. */
async function workOut(): Promise<Capabilities> {
  const options = { env: process.env, isOnPath: onPath };
  const read = readTarget();
  if (!('target' in read)) {
    return detectCapabilities({ ...options, reads: null });
  }
  let signedIn = false;
  try {
    return await withAdmin(read.target, (admin) => {
      signedIn = true;
      return detectCapabilities({ ...options, reads: admin });
    });
  } catch (error) {
    // Only a failure to sign in leaves the system's capabilities missing;
    // anything after it, such as a boot pool in TN_TEST_POOL, fails the run.
    if (signedIn) {
      throw error;
    }
    const unreachable = `could not sign in to ${read.target.host}: ${error instanceof Error ? error.message : String(error)}`;
    return detectCapabilities({ ...options, reads: null, unreachable });
  }
}
