import { describe, expect, it } from 'vitest';
import { readTestPool } from './environment';

describe('readTestPool', () => {
  it('names the pool TN_TEST_POOL sets', () => {
    expect(readTestPool({ TN_TEST_POOL: 'tank' })).toEqual({ pool: 'tank' });
  });

  it('skips, and says why, when TN_TEST_POOL is unset or empty', () => {
    for (const env of [{}, { TN_TEST_POOL: '' }]) {
      const read = readTestPool(env);
      expect(read).toHaveProperty('skip');
      expect('skip' in read && read.skip).toContain('TN_TEST_POOL not set');
    }
  });

  it('refuses a boot pool, or a dataset in one, rather than skipping', () => {
    for (const pool of ['boot-pool', 'freenas-boot', 'boot-pool/ROOT']) {
      expect(() => readTestPool({ TN_TEST_POOL: pool })).toThrow(/never writes to a boot pool/);
    }
  });
});
