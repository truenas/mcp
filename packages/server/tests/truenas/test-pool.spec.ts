import { describe, expect, it } from 'vitest';
import { createdPoolName, readTestPool } from './test-pool';

const onPath = (): boolean => true;
const offPath = (): boolean => false;

describe('readTestPool', () => {
  it('names the pool TN_TEST_POOL sets, ahead of creating one', () => {
    expect(readTestPool({ TN_TEST_POOL: 'tank' }, offPath)).toEqual({ pool: 'tank' });
    expect(readTestPool({ TN_TEST_POOL: 'tank', TN_BASELINE: 'fresh', TN_CREATE_POOL: '1' }, onPath)).toEqual({
      pool: 'tank',
    });
  });

  it('creates a pool on an appliance: a baseline and truenas-appliance on PATH', () => {
    expect(readTestPool({ TN_BASELINE: 'fresh' }, onPath)).toEqual({ create: 'an appliance' });
  });

  it('creates a pool elsewhere only with TN_CREATE_POOL=1', () => {
    expect(readTestPool({ TN_CREATE_POOL: '1' }, offPath)).toEqual({ create: 'TN_CREATE_POOL=1' });
    expect(readTestPool({ TN_BASELINE: 'fresh', TN_CREATE_POOL: '1' }, offPath)).toEqual({
      create: 'TN_CREATE_POOL=1',
    });
  });

  it('skips, and says why, with no pool named and no permission to create one', () => {
    const cases: [NodeJS.ProcessEnv, (command: string) => boolean][] = [
      [{}, onPath],
      [{ TN_TEST_POOL: '' }, onPath],
      [{ TN_CREATE_POOL: 'yes' }, offPath],
      [{ TN_BASELINE: 'none' }, onPath],
      [{ TN_BASELINE: 'fresh' }, offPath],
    ];
    for (const [env, isOnPath] of cases) {
      const read = readTestPool(env, isOnPath);
      expect(read).toHaveProperty('skip');
      expect('skip' in read && read.skip).toContain('TN_TEST_POOL not set');
      expect('skip' in read && read.skip).toContain('TN_CREATE_POOL=1');
    }
  });

  it('refuses a boot pool, or a dataset in one, rather than skipping', () => {
    for (const pool of ['boot-pool', 'freenas-boot', 'boot-pool/ROOT']) {
      expect(() => readTestPool({ TN_TEST_POOL: pool }, onPath)).toThrow(/never writes to a boot pool/);
    }
  });
});

describe('createdPoolName', () => {
  it('carries the prefix of everything the suite makes, and differs by time', () => {
    expect(createdPoolName(0)).toBe('truenas-mcp-e2e-pool-0');
    expect(createdPoolName(1_700_000_000_000)).not.toBe(createdPoolName(1_700_000_000_001));
  });
});
