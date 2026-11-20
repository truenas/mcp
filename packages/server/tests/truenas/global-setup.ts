import type { TestProject } from 'vitest/node';
import { skipReason } from './environment';
import { CREATED_POOL_KEY, createdPoolName, destroyCreatedPool, readTestPool } from './test-pool';

/**
 * Says why tests skip, and names the pool the mutating specs create where
 * TN_TEST_POOL is unset and they may. That pool is destroyed in teardown,
 * pass or fail.
 */
export default function setup(project: TestProject): (() => Promise<void>) | undefined {
  // Printed here rather than in a spec so it reaches the terminal whatever
  // the reporter does with a skipped file's console output.
  const reason = skipReason();
  if (reason !== null) {
    console.warn(reason);
    return undefined;
  }
  const pool = readTestPool();
  if ('skip' in pool) {
    console.warn(pool.skip);
    return undefined;
  }
  if ('pool' in pool) {
    return undefined;
  }
  const name = createdPoolName();
  project.provide(CREATED_POOL_KEY, name);
  console.warn(
    `tier 4: TN_TEST_POOL not set; the mutating specs write under pool ${name}, which pool_create ` +
      `makes on two unused disks, erasing them (allowed: ${pool.create})`,
  );
  return () => destroyCreatedPool(name);
}
