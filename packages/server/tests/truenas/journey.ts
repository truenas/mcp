import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, expect, inject } from 'vitest';
import { resultsBlock } from '../helpers/results';
import { type Admin, connectAdmin } from './admin';
import { readTarget, skipReason } from './environment';
import { resetSystem } from './reset';
import { SYSTEM, assertBuilt, auditHolds, childEnv, collect, distCli, text, writeConfig } from './session';
import { CREATED_POOL_KEY, readTestPool } from './test-pool';

/**
 * What the tier-4 create journeys share (dataset-create.spec.ts and its
 * siblings): the reset, the test pool and the suite's own client around a
 * spec, teardown by name whether the spec passed or not, and one tool planned
 * without a token, then confirmed with the plan's token through the built
 * dist/cli.js with `requireElicitation: false`.
 */

const read = readTarget();
// Read only once a system is named, so a boot pool fails the file but an
// unconfigured run still skips.
const testPool = skipReason() === null ? readTestPool() : null;

/** Why a mutating spec skips: no system, or no pool it may write under or create. */
export const journeySkipped = skipReason() !== null || testPool === null || 'skip' in testPool;

/** The pool the mutating specs write under: TN_TEST_POOL's, or the one this run creates. */
export const testPoolName =
  testPool === null || 'skip' in testPool ? '' : 'pool' in testPool ? testPool.pool : inject(CREATED_POOL_KEY);

/** The prefix of everything a journey creates, so a long-lived VM can be
 * cleaned up by name. */
export const E2E_PREFIX = 'truenas-mcp-e2e-';

/**
 * A name unique to this run, `truenas-mcp-e2e-<tag>-<time>`. Kept to 29
 * characters with a tag of four or fewer, under the 32 TrueNAS allows a
 * username (unconfirmed).
 */
export function e2eName(tag: string): string {
  return `${E2E_PREFIX}${tag}-${Date.now().toString(36)}`;
}

/** Something a journey makes, removed in teardown by name. `remove` does
 * nothing where it is already gone; `exists` checks it went. */
export interface Created {
  what: string;
  remove(admin: Admin): Promise<void>;
  exists(admin: Admin): Promise<boolean>;
}

/**
 * Makes the run's test pool where the suite creates one and it is not there:
 * on the first spec, or after a reset reverted it. Call it after the reset.
 * `pool_create` is planned without a token, which must name both disks and
 * create nothing, then confirmed with the plan's token through dist/cli.js;
 * the suite's own client then reads the pool off the system, on exactly the
 * disks the plan named. It takes the first two unused disks as one mirror.
 */
export async function ensureTestPool(admin: Admin, dir: string): Promise<void> {
  if (!('target' in read) || testPool === null || !('create' in testPool)) {
    return;
  }
  if (await admin.poolExists(testPoolName)) {
    return;
  }
  const free = await admin.unusedDisks();
  if (free.length < 2) {
    throw new Error(
      `cannot create the test pool: pool_create needs two unused disks for a mirror, and ` +
        `${read.target.host} has ${free.length} (${free.map((disk) => disk.name).join(', ') || 'none'})`,
    );
  }
  const disks = free.slice(0, 2);
  const value = await planAndConfirm(
    { dir, target: read.target },
    {
      tool: 'pool_create',
      args: { name: testPoolName, layout: 'MIRROR', vdevs: [disks] },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create pool ${testPoolName}: MIRROR across 2 disks`);
        expect(plan).toContain(`Create data pool "${testPoolName}". THIS ERASES EVERYTHING ON 2 DISKS`);
        for (const disk of disks) {
          expect(plan).toContain(`"${disk.name}" (serial "${disk.serial}"`);
        }
        expect(await admin.poolExists(testPoolName)).toBe(false);
      },
    },
  );
  expect(value).toMatchObject({ name: testPoolName, ended: true, succeeded: true, pool_lookup: 'FOUND' });
  expect((await admin.poolDisks(testPoolName)).sort()).toEqual(disks.map((disk) => disk.name).sort());
}

export interface Journey {
  /** The pool the specs write under: TN_TEST_POOL's, or the one this run creates. */
  pool: string;
  /** The suite's own client, once the shared beforeAll has run. */
  admin(): Admin;
  /** Registers something to remove in teardown, last registered first. Register
   * before creating it, so a create whose answer was lost is still removed. */
  created(item: Created): void;
  /**
   * Calls `tool` without a token and hands the plan's text to `planned`, which
   * checks it and that nothing changed. Then confirms with the plan's token,
   * expects one `SUCCESS` and an `execute` audit event for the tool, and
   * returns that system's value.
   */
  planAndConfirm(
    tool: string,
    args: Record<string, unknown>,
    planned: (plan: string) => Promise<void>,
  ): Promise<unknown>;
}

/**
 * Registers the journey's hooks in the calling describe: a reset first, as
 * plan-confirm.spec.ts does, then the suite's client and the test pool; in
 * teardown, everything registered through `created`, failing when any of it
 * is left.
 */
export function useJourney(): Journey {
  let dir: string | undefined;
  let admin: Admin | undefined;
  let tlsBefore: string | undefined;
  const items: Created[] = [];

  beforeAll(async () => {
    if (!('target' in read)) {
      throw new Error('unreachable: the describe skips without a target');
    }
    assertBuilt();
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-truenas-'));
    // The server sets this itself from allowSelfSigned; the suite's own
    // client in this worker needs the same, and afterAll restores it.
    tlsBefore = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    if (read.target.allowSelfSigned) {
      process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    }
    await resetSystem();
    admin = await connectAdmin(read.target);
    await ensureTestPool(admin, dir);
  }, 240_000);

  afterAll(async () => {
    const left: string[] = [];
    try {
      if (admin !== undefined) {
        for (const item of [...items].reverse()) {
          try {
            await item.remove(admin);
            if (await item.exists(admin)) {
              left.push(`${item.what} left behind`);
            }
          } catch (error) {
            left.push(`${item.what} not removed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    } finally {
      admin?.close();
      if (tlsBefore === undefined) {
        delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
      } else {
        process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = tlsBefore;
      }
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    expect(left).toEqual([]);
  }, 60_000);

  return {
    pool: testPoolName,
    admin() {
      if (admin === undefined) {
        throw new Error('unreachable: beforeAll connected or threw');
      }
      return admin;
    },
    created(item) {
      items.push(item);
    },
    async planAndConfirm(tool, args, planned) {
      if (!('target' in read) || dir === undefined) {
        throw new Error('unreachable: beforeAll ran');
      }
      return planAndConfirm({ dir, target: read.target }, { tool, args, planned });
    },
  };
}

async function planAndConfirm(
  where: { dir: string; target: Parameters<typeof writeConfig>[1] },
  call: { tool: string; args: Record<string, unknown>; planned: (plan: string) => Promise<void> },
): Promise<unknown> {
  const configPath = join(where.dir, `${call.tool}.config.json`);
  const auditPath = join(where.dir, `${call.tool}.audit.jsonl`);
  writeConfig(configPath, where.target, auditPath, { requireElicitation: false });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distCli, '--config', configPath],
    env: childEnv(),
    stderr: 'pipe',
  });
  const stderr = collect(transport.stderr);
  const client = new Client({ name: 'tier4-suite', version: '0.0.0' }, {});
  const args = { ...call.args, systems: SYSTEM };
  try {
    await client.connect(transport);

    const plannedResult = (await client.callTool({ name: call.tool, arguments: args })) as CallToolResult;
    const plan = text(plannedResult);
    expect(plannedResult.isError, `${plan}\n${stderr.text()}`).toBeUndefined();
    expect(plan).toContain(`Target systems: ${SYSTEM}`);
    expect(plan).not.toContain('planning failed');
    await call.planned(plan);

    const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(plan)?.[1];
    expect(token, plan).toBeDefined();
    const confirmed = (await client.callTool({
      name: call.tool,
      arguments: { ...args, confirmation_token: token },
    })) as CallToolResult;
    expect(confirmed.isError, `${text(confirmed)}\n${stderr.text()}`).toBeUndefined();
    const rows = JSON.parse(resultsBlock(text(confirmed)).json) as { system: string; status: string; value: unknown }[];
    expect(
      rows.map(({ system, status }) => ({ system, status })),
      text(confirmed),
    ).toEqual([{ system: SYSTEM, status: 'SUCCESS' }]);

    const audit = (await auditHolds(auditPath, '"execute"'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { tool: string; phase: string });
    expect(audit.some((e) => e.tool === call.tool && e.phase === 'execute')).toBe(true);
    return rows[0]?.value;
  } finally {
    await client.close();
  }
}
