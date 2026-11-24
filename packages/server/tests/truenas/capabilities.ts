import type { CapabilityReads } from './admin';
import { readTarget } from './environment';
import { resetPlan } from './reset';
import { readTestPool } from './test-pool';

/**
 * What the system under test can do, and what a run requires of it, as
 * truenas/webui's environment contract has it. Global setup works each
 * capability out once and provides the answers to every spec. A spec or test
 * declares what it needs (needs.ts) and skips, naming the capability, where
 * one is missing. A run declares what it requires in `TN_REQUIRE`, and a
 * required capability that is missing fails global setup, so a nightly cannot
 * keep skipping coverage it should have and still show green. The run ends by
 * printing each capability and how many tests skipped for each missing one
 * (capability-reporter.ts).
 *
 * This file needs no system and imports nothing from vitest's runtime, so
 * capabilities.spec.ts checks it in `yarn test`.
 */

export const CAPABILITIES = [
  'appliance',
  'pool',
  'virtualization',
  'ha',
  'nvmeof',
  'egress',
  'containers',
  'older-app-version',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** Present, with how that was established; or missing, with why. */
export type Verdict = { present: true; how: string } | { present: false; why: string };

export type Capabilities = Record<Capability, Verdict>;

/** The key global-setup.ts provides the capabilities under. */
export const CAPABILITIES_KEY = 'tnCapabilities';

declare module 'vitest' {
  export interface ProvidedContext {
    [CAPABILITIES_KEY]: Capabilities;
  }
  export interface TaskMeta {
    /** What a suite or test declared it needs (needs.ts). */
    needs?: Capability[];
  }
}

export const REQUIRE = 'TN_REQUIRE';

/** Declares NVMe-oF usable: nothing the middleware reports says so. */
export const NVMEOF = 'TN_NVMEOF';

/** How long one read may take before its capability counts as missing. */
const READ_TIMEOUT_MS = 20_000;

function isCapability(name: string): name is Capability {
  return (CAPABILITIES as readonly string[]).includes(name);
}

/** The capabilities `TN_REQUIRE` lists, comma-separated; none when unset. An unknown name throws. */
export function readRequired(env: NodeJS.ProcessEnv): Capability[] {
  const names = (env[REQUIRE] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const unknown = names.filter((name) => !isCapability(name));
  if (unknown.length > 0) {
    throw new Error(
      `${REQUIRE} names ${unknown.map((name) => `"${name}"`).join(', ')}, which is no capability; ` +
        `known: ${CAPABILITIES.join(', ')}`,
    );
  }
  return [...new Set(names as Capability[])];
}

/** Throws naming every required capability that is missing, and why. */
export function checkRequired(capabilities: Capabilities, required: readonly Capability[]): void {
  const lacking = required.flatMap((name) => {
    const verdict = capabilities[name];
    return verdict.present ? [] : [`${name} (${verdict.why})`];
  });
  if (lacking.length > 0) {
    throw new Error(`tier 4: ${REQUIRE} requires what this system lacks: ${lacking.join('; ')}`);
  }
}

/** Why a test needing `names` skips, naming each missing capability; null when none is. */
export function missingFrom(capabilities: Capabilities, names: readonly Capability[]): string | null {
  const lacking = names.flatMap((name) => {
    const verdict = capabilities[name];
    return verdict.present ? [] : [`needs ${name}: ${verdict.why}`];
  });
  return lacking.length > 0 ? lacking.join('; ') : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The read's answer, or its failure: a rejection, or no answer in time. */
async function attempt(read: () => Promise<unknown>): Promise<{ value: unknown } | { failed: string }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${READ_TIMEOUT_MS / 1000} s`)), READ_TIMEOUT_MS);
  });
  try {
    return { value: await Promise.race([read(), timeout]) };
  } catch (error) {
    return { failed: errorText(error) };
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function virtualization(reads: CapabilityReads): Promise<Verdict> {
  const read = await attempt(() => reads.virtualizationDetails());
  if ('failed' in read) {
    return { present: false, why: `vm.virtualization_details failed: ${read.failed}` };
  }
  const details = isRecord(read.value) ? read.value : {};
  if (details['supported'] === true) {
    return { present: true, how: 'vm.virtualization_details reports supported' };
  }
  const error = typeof details['error'] === 'string' ? `: ${details['error']}` : '';
  return { present: false, why: `vm.virtualization_details does not report supported${error}` };
}

async function ha(reads: CapabilityReads): Promise<Verdict> {
  const read = await attempt(() => reads.failoverLicensed());
  if ('failed' in read) {
    return { present: false, why: `failover.licensed failed: ${read.failed}` };
  }
  return read.value === true
    ? { present: true, how: 'failover.licensed is true' }
    : { present: false, why: `failover.licensed is ${JSON.stringify(read.value)}, not true` };
}

/**
 * No middleware read says whether NVMe-oF works on a system: the methods are
 * there on one where it cannot run. So the environment declares it, and the
 * middleware is asked only whether it has the methods.
 */
async function nvmeof(env: NodeJS.ProcessEnv, reads: CapabilityReads): Promise<Verdict> {
  if (env[NVMEOF] !== '1') {
    return { present: false, why: `${NVMEOF}=1 not set; nothing the middleware reports says NVMe-oF works here` };
  }
  const read = await attempt(() => reads.nvmetGlobalConfig());
  return 'failed' in read
    ? { present: false, why: `${NVMEOF}=1, but nvmet.global.config failed: ${read.failed}` }
    : { present: true, how: `${NVMEOF}=1, and nvmet.global.config answers` };
}

/**
 * The system asks Docker Hub for its pull limits, so an answer with no error
 * means it reached an image registry over the internet. The app catalog is
 * on GitHub, on the same internet, and is not checked separately.
 */
async function egress(reads: CapabilityReads): Promise<Verdict> {
  const read = await attempt(() => reads.dockerHubRateLimit());
  if ('failed' in read) {
    return { present: false, why: `app.image.dockerhub_rate_limit failed: ${read.failed}` };
  }
  if (!isRecord(read.value)) {
    return { present: false, why: 'app.image.dockerhub_rate_limit answered no record' };
  }
  const error = read.value['error'];
  return error === undefined || error === null
    ? { present: true, how: 'the system reached Docker Hub (app.image.dockerhub_rate_limit)' }
    : { present: false, why: `the system did not reach Docker Hub: ${String(error)}` };
}

/** The suite makes and removes containers through `container.*`, which TrueNAS 26 added. */
async function containers(reads: CapabilityReads): Promise<Verdict> {
  const read = await attempt(() => reads.containerQuery());
  return 'failed' in read
    ? { present: false, why: `container.query failed: ${read.failed}` }
    : { present: true, how: 'container.query answers' };
}

/**
 * An app installed below the catalog's newest version, for app_upgrade and
 * app_rollback to move between. No system offers one: the official catalog
 * keeps one version per app, and the middleware neither pins its catalog to an
 * older commit nor creates an app at a version the catalog does not list.
 */
const OLDER_APP_VERSION: Verdict = {
  present: false,
  why:
    'the TrueNAS catalog (truenas/apps) keeps only the newest version of each app, and the middleware can neither ' +
    'pin it to an older commit nor create an app at a version it does not list, so no app can start below the newest',
};

function fromEnvironment(env: NodeJS.ProcessEnv, isOnPath: (command: string) => boolean): Pick<Capabilities, 'appliance' | 'pool'> {
  const plan = resetPlan(env, isOnPath);
  const appliance: Verdict =
    'baseline' in plan
      ? { present: true, how: `it reverts to TN_BASELINE ${plan.baseline}` }
      : { present: false, why: plan.unavailable };
  if ('missing' in readTarget(env)) {
    return { appliance, pool: { present: false, why: 'no TrueNAS system named' } };
  }
  // A boot pool in TN_TEST_POOL throws here, failing the run.
  const pool = readTestPool(env, isOnPath);
  return {
    appliance,
    pool:
      'pool' in pool
        ? { present: true, how: `TN_TEST_POOL names ${pool.pool}` }
        : 'create' in pool
          ? { present: true, how: `the run creates one (${pool.create})` }
          : { present: false, why: pool.skip },
  };
}

/**
 * Works out every capability: `appliance` and `pool` from the environment,
 * `older-app-version` as missing on every system, the rest from the system
 * through `reads`, which is null where no system is named or it could not be
 * reached (`unreachable` says why). A read that fails makes its capability
 * missing, naming the failure; it never fails the run.
 */
export async function detectCapabilities(options: {
  env: NodeJS.ProcessEnv;
  isOnPath: (command: string) => boolean;
  reads: CapabilityReads | null;
  unreachable?: string;
}): Promise<Capabilities> {
  const { env, isOnPath, reads } = options;
  const local = fromEnvironment(env, isOnPath);
  if (reads === null) {
    const why = options.unreachable ?? 'no TrueNAS system named';
    const none: Verdict = { present: false, why };
    return {
      ...local,
      virtualization: none,
      ha: none,
      nvmeof: none,
      egress: none,
      containers: none,
      'older-app-version': none,
    };
  }
  const [virt, pair, nvme, out, incus] = await Promise.all([
    virtualization(reads),
    ha(reads),
    nvmeof(env, reads),
    egress(reads),
    containers(reads),
  ]);
  return {
    ...local,
    virtualization: virt,
    ha: pair,
    nvmeof: nvme,
    egress: out,
    containers: incus,
    'older-app-version': OLDER_APP_VERSION,
  };
}

/**
 * One line per capability, present or missing, and how many tests skipped for
 * each missing one. `skipped` is the `needs` of every skipped test; a test
 * needing two missing capabilities counts under both.
 */
export function formatCapabilities(capabilities: Capabilities, skipped: readonly (readonly Capability[])[]): string {
  const lines = CAPABILITIES.map((name) => {
    const verdict = capabilities[name];
    if (verdict.present) {
      return `  present  ${name} — ${verdict.how}`;
    }
    const count = skipped.filter((needs) => needs.includes(name)).length;
    return `  MISSING  ${name} — ${verdict.why}; ${count} test${count === 1 ? '' : 's'} skipped for it`;
  });
  return ['tier 4 capabilities:', ...lines].join('\n');
}
