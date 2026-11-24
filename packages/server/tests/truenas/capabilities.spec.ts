import { describe, expect, it } from 'vitest';
import type { CapabilityReads } from './admin';
import {
  type Capabilities,
  checkRequired,
  detectCapabilities,
  formatCapabilities,
  missingFrom,
  readRequired,
} from './capabilities';

const TARGET_ENV = { TN_HOST: 'nas.example', TN_USERNAME: 'admin', TN_API_KEY: 'k-secret' };
const onPath = (): boolean => true;
const offPath = (): boolean => false;

/** A system that answers every read as a capable, licensed, connected one would. */
function reads(overrides: Partial<CapabilityReads> = {}): CapabilityReads {
  return {
    virtualizationDetails: async () => ({ supported: true, error: null }),
    failoverLicensed: async () => true,
    nvmetGlobalConfig: async () => ({ id: 1 }),
    dockerHubRateLimit: async () => ({ total_pull_limit: 100, remaining_pull_limit: 99, error: null }),
    containerQuery: async () => [],
    ...overrides,
  };
}

const PRESENT = { present: true, how: 'test' } as const;
const ALL_PRESENT: Capabilities = {
  appliance: PRESENT,
  pool: PRESENT,
  virtualization: PRESENT,
  ha: PRESENT,
  nvmeof: PRESENT,
  egress: PRESENT,
  containers: PRESENT,
  'older-app-version': PRESENT,
};

const NO_OLDER_APP_VERSION = {
  present: false,
  why: expect.stringContaining('the TrueNAS catalog (truenas/apps) keeps only the newest version of each app'),
};

describe('readRequired', () => {
  it('requires nothing without TN_REQUIRE', () => {
    expect(readRequired({})).toEqual([]);
    expect(readRequired({ TN_REQUIRE: '' })).toEqual([]);
    expect(readRequired({ TN_REQUIRE: ' , ' })).toEqual([]);
  });

  it('reads a comma-separated list, once each', () => {
    expect(readRequired({ TN_REQUIRE: 'appliance' })).toEqual(['appliance']);
    expect(readRequired({ TN_REQUIRE: ' appliance, egress,appliance ' })).toEqual(['appliance', 'egress']);
  });

  it('fails on an unknown name, naming it and the known ones', () => {
    expect(() => readRequired({ TN_REQUIRE: 'appliance,gpu' })).toThrow(
      /TN_REQUIRE names "gpu", which is no capability; known: appliance, pool, virtualization, ha, nvmeof, egress, containers, older-app-version/,
    );
  });
});

describe('a required capability that is missing', () => {
  it('fails the run, naming each one missing and why', () => {
    const capabilities: Capabilities = {
      ...ALL_PRESENT,
      appliance: { present: false, why: 'truenas-appliance is not on PATH' },
      ha: { present: false, why: 'failover.licensed is false, not true' },
    };
    expect(() => checkRequired(capabilities, ['appliance', 'virtualization', 'ha'])).toThrow(
      'tier 4: TN_REQUIRE requires what this system lacks: appliance (truenas-appliance is not on PATH); ' +
        'ha (failover.licensed is false, not true)',
    );
  });

  it('passes when every required capability is present', () => {
    expect(() => checkRequired(ALL_PRESENT, ['appliance', 'pool'])).not.toThrow();
  });
});

describe('a missing capability nobody required', () => {
  const capabilities: Capabilities = {
    ...ALL_PRESENT,
    virtualization: { present: false, why: 'vm.virtualization_details does not report supported' },
  };

  it('does not fail the run', () => {
    expect(() => checkRequired(capabilities, [])).not.toThrow();
    expect(() => checkRequired(capabilities, ['appliance'])).not.toThrow();
  });

  it('skips a test that needs it, naming the capability and why', () => {
    expect(missingFrom(capabilities, ['pool', 'virtualization'])).toBe(
      'needs virtualization: vm.virtualization_details does not report supported',
    );
    expect(missingFrom(capabilities, ['pool'])).toBeNull();
  });
});

describe('detectCapabilities', () => {
  it('finds each capability but older-app-version present on an appliance that answers every read', async () => {
    const found = await detectCapabilities({
      env: { ...TARGET_ENV, TN_BASELINE: 'keyed', TN_NVMEOF: '1' },
      isOnPath: onPath,
      reads: reads(),
    });
    expect(Object.entries(found).filter(([, verdict]) => !verdict.present)).toEqual([
      ['older-app-version', NO_OLDER_APP_VERSION],
    ]);
    expect(found.appliance).toEqual({ present: true, how: 'it reverts to TN_BASELINE keyed' });
    expect(found.pool).toEqual({ present: true, how: 'the run creates one (an appliance)' });
  });

  it('says why each is missing on a plain VM', async () => {
    const found = await detectCapabilities({
      env: TARGET_ENV,
      isOnPath: offPath,
      reads: reads({
        virtualizationDetails: async () => ({ supported: false, error: 'nested virtualization is off' }),
        failoverLicensed: async () => false,
        dockerHubRateLimit: async () => ({ error: 'Name or service not known' }),
        containerQuery: async () => {
          throw new Error('[ENOMETHOD] Method "query" not found in "container"');
        },
      }),
    });
    expect(found).toEqual({
      appliance: { present: false, why: 'TN_BASELINE is not set to a baseline' },
      pool: { present: false, why: expect.stringContaining('TN_TEST_POOL not set') },
      virtualization: {
        present: false,
        why: 'vm.virtualization_details does not report supported: nested virtualization is off',
      },
      ha: { present: false, why: 'failover.licensed is false, not true' },
      nvmeof: { present: false, why: expect.stringContaining('TN_NVMEOF=1 not set') },
      egress: { present: false, why: 'the system did not reach Docker Hub: Name or service not known' },
      containers: { present: false, why: 'container.query failed: [ENOMETHOD] Method "query" not found in "container"' },
      'older-app-version': NO_OLDER_APP_VERSION,
    });
  });

  it('makes a capability missing, not the run failed, where its read fails', async () => {
    const refused = async (): Promise<never> => {
      throw new Error('Method not found');
    };
    const found = await detectCapabilities({
      env: { ...TARGET_ENV, TN_TEST_POOL: 'tank', TN_NVMEOF: '1' },
      isOnPath: offPath,
      reads: {
        virtualizationDetails: refused,
        failoverLicensed: refused,
        nvmetGlobalConfig: refused,
        dockerHubRateLimit: refused,
        containerQuery: refused,
      },
    });
    expect(found.pool).toEqual({ present: true, how: 'TN_TEST_POOL names tank' });
    expect(found.virtualization).toEqual({ present: false, why: 'vm.virtualization_details failed: Method not found' });
    expect(found.ha).toEqual({ present: false, why: 'failover.licensed failed: Method not found' });
    expect(found.nvmeof).toEqual({ present: false, why: 'TN_NVMEOF=1, but nvmet.global.config failed: Method not found' });
    expect(found.egress).toEqual({ present: false, why: 'app.image.dockerhub_rate_limit failed: Method not found' });
    expect(found.containers).toEqual({ present: false, why: 'container.query failed: Method not found' });
  });

  it('reads nothing without a system, and gives the reason for each', async () => {
    const found = await detectCapabilities({
      env: { TN_BASELINE: 'keyed' },
      isOnPath: onPath,
      reads: null,
    });
    expect(found.appliance.present).toBe(true);
    for (const name of ['pool', 'virtualization', 'ha', 'nvmeof', 'egress', 'containers', 'older-app-version'] as const) {
      expect(found[name]).toEqual({ present: false, why: 'no TrueNAS system named' });
    }
    const unreachable = await detectCapabilities({
      env: TARGET_ENV,
      isOnPath: offPath,
      reads: null,
      unreachable: 'could not sign in to nas.example: ECONNREFUSED',
    });
    expect(unreachable.egress).toEqual({ present: false, why: 'could not sign in to nas.example: ECONNREFUSED' });
  });

  it('fails the run on a boot pool in TN_TEST_POOL', async () => {
    await expect(
      detectCapabilities({ env: { ...TARGET_ENV, TN_TEST_POOL: 'boot-pool' }, isOnPath: offPath, reads: reads() }),
    ).rejects.toThrow(/never writes to a boot pool/);
  });
});

describe('formatCapabilities', () => {
  it('prints each capability, and how many tests each missing one skipped', () => {
    const capabilities: Capabilities = {
      ...ALL_PRESENT,
      virtualization: { present: false, why: 'not supported' },
      egress: { present: false, why: 'no internet' },
    };
    const text = formatCapabilities(capabilities, [['virtualization'], ['virtualization', 'egress'], [], ['pool']]);
    expect(text.split('\n')).toEqual([
      'tier 4 capabilities:',
      '  present  appliance — test',
      '  present  pool — test',
      '  MISSING  virtualization — not supported; 2 tests skipped for it',
      '  present  ha — test',
      '  present  nvmeof — test',
      '  MISSING  egress — no internet; 1 test skipped for it',
      '  present  containers — test',
      '  present  older-app-version — test',
    ]);
  });
});
