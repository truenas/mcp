import { describe, expect, it } from 'vitest';
import { createReset, createSnapshot, type ResetDeps, resetPlan } from './reset';

const TARGET_ENV = { TN_HOST: 'nas.example', TN_USERNAME: 'admin', TN_API_KEY: 'k-secret' };

/** Deps standing in for an appliance; `logins` fail in turn until one is `ok`. */
function fake(env: NodeJS.ProcessEnv, options: { onPath?: boolean; logins?: ('ok' | string)[] } = {}) {
  const calls: string[] = [];
  const warnings: string[] = [];
  const logins = [...(options.logins ?? ['ok'])];
  const deps: ResetDeps = {
    env,
    onPath: () => options.onPath ?? true,
    run: async (command, args) => {
      calls.push(`run ${command} ${args.join(' ')}`);
    },
    login: async (target) => {
      calls.push(`login ${target.host}`);
      const next = logins.shift() ?? 'refused';
      if (next !== 'ok') {
        throw new Error(next);
      }
    },
    warn: (line) => warnings.push(line),
    sleep: async (ms) => {
      calls.push(`sleep ${ms}`);
    },
    attempts: 3,
    intervalMs: 10,
  };
  return { deps, calls, warnings };
}

describe('resetPlan', () => {
  it('reverts to TN_BASELINE when truenas-appliance is on PATH', () => {
    expect(resetPlan({ TN_BASELINE: 'fresh-install' }, () => true)).toEqual({ baseline: 'fresh-install' });
  });

  it('has no reset without a baseline, with "none", or without the command', () => {
    for (const env of [{}, { TN_BASELINE: '' }, { TN_BASELINE: 'none' }]) {
      expect(resetPlan(env, () => true)).toEqual({ unavailable: 'TN_BASELINE is not set to a baseline' });
    }
    expect(resetPlan({ TN_BASELINE: 'fresh-install' }, () => false)).toEqual({
      unavailable: 'truenas-appliance is not on PATH',
    });
  });
});

describe('createReset', () => {
  it('without an appliance does nothing, and warns on the first call only', async () => {
    const { deps, calls, warnings } = fake({ ...TARGET_ENV, TN_BASELINE: 'fresh-install' }, { onPath: false });
    const reset = createReset(deps);
    await reset();
    await reset();
    expect(calls).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('truenas-appliance is not on PATH');
  });

  it('reverts to the baseline, then returns once a login succeeds', async () => {
    const { deps, calls, warnings } = fake(
      { ...TARGET_ENV, TN_BASELINE: 'fresh-install' },
      { logins: ['ECONNREFUSED', 'ok'] },
    );
    await createReset(deps)();
    expect(calls).toEqual([
      'run truenas-appliance revert fresh-install',
      'login nas.example',
      'sleep 10',
      'login nas.example',
    ]);
    expect(warnings).toEqual([]);
  });

  it('reverts to the baseline given instead of TN_BASELINE', async () => {
    const { deps, calls } = fake({ ...TARGET_ENV, TN_BASELINE: 'keyed' });
    await createReset(deps)('pooled');
    expect(calls).toEqual(['run truenas-appliance revert pooled', 'login nas.example']);
  });

  it('fails, pointing at the baseline, when no login succeeds, and never names the key', async () => {
    const { deps, calls } = fake({ ...TARGET_ENV, TN_BASELINE: 'fresh-install' }, { logins: [] });
    const failure = createReset(deps)();
    await expect(failure).rejects.toThrow(/accepted no login.*take the baseline after truenas:key/);
    await expect(failure).rejects.not.toThrow(/k-secret/);
    expect(calls.filter((call) => call.startsWith('login'))).toHaveLength(3);
    expect(calls.filter((call) => call.startsWith('sleep'))).toHaveLength(2);
  });

  it('fails before reverting when no system is named to wait for', async () => {
    const { deps, calls } = fake({ TN_BASELINE: 'fresh-install' });
    await expect(createReset(deps)()).rejects.toThrow(/TN_HOST, TN_USERNAME, TN_API_KEY not set/);
    expect(calls).toEqual([]);
  });

  it('fails when the revert does', async () => {
    const { deps } = fake({ ...TARGET_ENV, TN_BASELINE: 'fresh-install' });
    deps.run = async () => {
      throw new Error('truenas-appliance revert fresh-install exited 1');
    };
    await expect(createReset(deps)()).rejects.toThrow(/exited 1/);
  });
});

describe('createSnapshot', () => {
  it('snapshots the appliance, then returns once a login succeeds', async () => {
    const { deps, calls } = fake({ ...TARGET_ENV, TN_BASELINE: 'keyed' }, { logins: ['ECONNREFUSED', 'ok'] });
    await createSnapshot(deps)('pooled');
    expect(calls).toEqual(['run truenas-appliance snapshot pooled', 'login nas.example', 'sleep 10', 'login nas.example']);
  });

  it('does nothing without an appliance', async () => {
    const { deps, calls, warnings } = fake({ ...TARGET_ENV, TN_BASELINE: 'keyed' }, { onPath: false });
    await createSnapshot(deps)('pooled');
    expect(calls).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('fails when no login succeeds after it', async () => {
    const { deps } = fake({ ...TARGET_ENV, TN_BASELINE: 'keyed' }, { logins: [] });
    await expect(createSnapshot(deps)('pooled')).rejects.toThrow(/after truenas-appliance snapshot pooled.*accepted no login/);
  });
});
