import { beforeAll, describe, expect, it } from 'vitest';

// Run by list-reporter.spec.ts through a nested vitest, never by a tier.

describe('a journey', () => {
  it('passes', () => {
    expect(1).toBe(1);
  });

  it('fails', () => {
    expect(1).toBe(2);
  });

  it('skips with a reason', (context) => {
    context.skip('the scrub had finished before it could be paused');
  });
});

describe('a journey whose setup fails', () => {
  beforeAll(() => {
    throw new Error('pool_create was refused');
  });

  it('never runs', () => {
    expect(true).toBe(true);
  });

  it.skip('lacks its capability', () => {
    expect(true).toBe(true);
  });
});

describe.skip('a journey without its capability', () => {
  it('is skipped', () => {
    expect(true).toBe(true);
  });
});
