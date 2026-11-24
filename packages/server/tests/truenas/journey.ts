import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, expect, inject } from 'vitest';
import { resultsBlock } from '../helpers/results';
import { type Admin, connectAdmin } from './admin';
import { readTarget, skipReason } from './environment';
import { type Readable, readPairing, rowShowing } from './pairings';
import { POOLED_BASELINE, onPath, resetPlan, resetSystem, snapshotSystem } from './reset';
import { SYSTEM, assertBuilt, auditHolds, childEnv, collect, distCli, text, writeConfig } from './session';
import { checkResult } from './sweep';
import { CREATED_POOL_KEY, pooledMarker, readTestPool } from './test-pool';

/**
 * What the tier-4 create journeys share (dataset-create.spec.ts and its
 * siblings): the reset, the test pool and the suite's own client around a
 * spec, teardown by name whether the spec passed or not, and act-then-read:
 * one tool planned without a token, confirmed with the plan's token, and its
 * effect read back through its paired read tool (pairings.ts), all in one
 * session of the built dist/cli.js with `requireElicitation: false`.
 */

const read = readTarget();
// Read only once a system is named, so a boot pool fails the file but an
// unconfigured run still skips. A spec that writes declares
// `needs('pool')` (needs.ts), which skips it where this is a skip.
const testPool = skipReason() === null ? readTestPool() : null;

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

/**
 * `e2eName` for a virtual machine, `truenas_mcp_e2e_<tag>_<time>`: the
 * middleware takes only letters, digits and `_` in a VM's name, as read from
 * its source (unconfirmed).
 */
export function e2eVmName(tag: string): string {
  return e2eName(tag).replace(/-/g, '_');
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * A cron day of the week three days on in UTC, and its name as the plans
 * spell it. It is neither today nor tomorrow in any timezone, so a task
 * scheduled only on it does not fire during a run.
 */
export function quietWeekday(): { dow: string; name: string } {
  const day = (new Date().getUTCDay() + 3) % 7;
  return { dow: String(day), name: DAY_NAMES[day] ?? '' };
}

/** Something a journey makes, removed in teardown by name. `remove` does
 * nothing where it is already gone; `exists` checks it went. */
export interface Created {
  what: string;
  remove(admin: Admin): Promise<void>;
  exists(admin: Admin): Promise<boolean>;
}

/**
 * Makes the run's test pool where the suite creates one and it is not there,
 * which is on the first spec, and resolves true when it made it. Call it after
 * the reset. `pool_create` is planned without a token, which must name both
 * disks and create nothing, then confirmed with the plan's token through
 * dist/cli.js; `storage_pool_topology` and the suite's own client then both
 * read the pool off the system, on exactly the disks the plan named. It takes
 * the first two unused disks as one mirror.
 */
export async function ensureTestPool(admin: Admin, dir: string): Promise<boolean> {
  if (!('target' in read) || testPool === null || !('create' in testPool)) {
    return false;
  }
  if (await admin.poolExists(testPoolName)) {
    return false;
  }
  const free = await admin.unusedDisks();
  if (free.length < 2) {
    throw new Error(
      `cannot create the test pool: pool_create needs two unused disks for a mirror, and ` +
        `${read.target.host} has ${free.length} (${free.map((disk) => disk.name).join(', ') || 'none'})`,
    );
  }
  const disks = free.slice(0, 2);
  const names = disks.map((disk) => disk.name).sort();
  const { value, row } = await actThenRead(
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
      reads: { name: testPoolName, status: 'ONLINE' },
    },
  );
  expect(value).toMatchObject({ name: testPoolName, ended: true, succeeded: true, pool_lookup: 'FOUND' });
  expect(leafDisks(row['vdevs']).sort()).toEqual(names);
  expect((await admin.poolDisks(testPoolName)).sort()).toEqual(names);
  return true;
}

/** The `disk` of every device in a `storage_pool_topology` vdev tree. */
function leafDisks(vdevs: unknown): string[] {
  if (!Array.isArray(vdevs)) {
    return [];
  }
  return vdevs.flatMap((vdev: { disk?: unknown; devices?: unknown }) => [
    ...(typeof vdev.disk === 'string' ? [vdev.disk] : []),
    ...leafDisks(vdev.devices),
  ]);
}

/** One act-then-read call (see {@link Journey.actThenRead}). */
export interface ActThenRead {
  tool: string;
  args: Record<string, unknown>;
  /** Checks the plan's text, and that nothing changed yet. */
  planned: (plan: string) => Promise<void>;
  /** The paired read tool's arguments, beside `systems`; or worked out from
   * the confirmed call's value, as a job's id. */
  readArgs?: Record<string, unknown> | ((value: unknown) => Record<string, unknown>);
  /** What the change's row must hold in the read tool's value, including the
   * pairing's field, by which the row is found; or worked out from the
   * confirmed call's value, as a created task's id. */
  reads: Record<string, unknown> | ((value: unknown) => Record<string, unknown>);
  /** A row the same read must no longer show, found the same way, as a rename's old name. */
  gone?: Record<string, unknown>;
  /** A read tool in place of the pairing's, where the pairing's note names
   * another for this kind of change, as a cron job's `automated_tasks_list`. */
  through?: Pick<Readable, 'read' | 'field' | 'key'>;
  /** Runs after the confirmed call and before the read, given the confirmed
   * call's value and a way to call a tool in the same session, as a reboot
   * waits there for the system to come back. */
  settle?: (value: unknown, call: SessionCall) => Promise<void>;
}

/** Calls a tool on {@link SYSTEM} in a journey's session. */
export type SessionCall = (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;

export interface Journey {
  /** The pool the specs write under: TN_TEST_POOL's, or the one this run creates. */
  pool: string;
  /** The suite's own client, once the shared beforeAll has run. */
  admin(): Admin;
  /** Registers something to remove in teardown, last registered first. Register
   * before creating it, so a create whose answer was lost is still removed. */
  created(item: Created): void;
  /**
   * Calls `tool` without a token and hands the plan's text to `planned`. Then
   * confirms with the plan's token, expects one `SUCCESS` and an `execute`
   * audit event for the tool, and that the token is refused a second time.
   * Then, in the same session and after `settle`, calls the tool's paired read tool
   * (pairings.ts, or `through`) and finds the row whose pairing field holds what `reads`
   * gives it, which must match the rest of `reads`, and none for `gone`. Returns the confirmed
   * call's value and that row. A spec still checks the key field through
   * `admin()`, so a mistake the tool and its read tool share cannot pass.
   */
  actThenRead(call: ActThenRead): Promise<{ value: unknown; row: Record<string, unknown> }>;
  /** Calls `tool` without a token and confirms nothing: the plan's text, or why planning failed. */
  planOnly(tool: string, args: Record<string, unknown>): Promise<{ plan: string } | { failure: string }>;
  /** Calls a read-only tool and returns its value, failing where the tool failed. */
  read(tool: string, args: Record<string, unknown>): Promise<unknown>;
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
    // On an appliance where the run makes its pool, later specs revert to a
    // snapshot taken with the pool on it, instead of making it again.
    const appliance = 'baseline' in resetPlan(process.env, onPath);
    const marker = appliance && testPool !== null && 'create' in testPool ? pooledMarker(testPoolName) : null;
    await resetSystem(marker !== null && existsSync(marker) ? POOLED_BASELINE : undefined);
    admin = await connectAdmin(read.target);
    if ((await ensureTestPool(admin, dir)) && marker !== null) {
      admin.close();
      admin = undefined;
      await snapshotSystem(POOLED_BASELINE);
      writeFileSync(marker, '');
      admin = await connectAdmin(read.target);
    }
  }, 300_000);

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
    async actThenRead(call) {
      if (!('target' in read) || dir === undefined) {
        throw new Error('unreachable: beforeAll ran');
      }
      return actThenRead({ dir, target: read.target }, call);
    },
    async planOnly(tool, args) {
      if (!('target' in read) || dir === undefined) {
        throw new Error('unreachable: beforeAll ran');
      }
      return planOnly({ dir, target: read.target }, tool, args);
    },
    async read(tool, args) {
      if (!('target' in read) || dir === undefined) {
        throw new Error('unreachable: beforeAll ran');
      }
      return readTool({ dir, target: read.target }, tool, args);
    },
  };
}

type Where = { dir: string; target: Parameters<typeof writeConfig>[1] };

/** A session of dist/cli.js with `requireElicitation: false`, auditing to `auditPath`. */
function session(where: Where, name: string): { client: Client; transport: StdioClientTransport; auditPath: string } {
  const configPath = join(where.dir, `${name}.config.json`);
  const auditPath = join(where.dir, `${name}.audit.jsonl`);
  writeConfig(configPath, where.target, auditPath, { requireElicitation: false });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distCli, '--config', configPath],
    env: childEnv(),
    stderr: 'pipe',
  });
  return { client: new Client({ name: 'tier4-suite', version: '0.0.0' }, {}), transport, auditPath };
}

async function planOnly(
  where: Where,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ plan: string } | { failure: string }> {
  const { client, transport } = session(where, `${tool}.plan`);
  const stderr = collect(transport.stderr);
  try {
    await client.connect(transport);
    const result = (await client.callTool({ name: tool, arguments: { ...args, systems: SYSTEM } })) as CallToolResult;
    const plan = text(result);
    if (plan.includes('Confirmation token (single-use, expires)')) {
      return { plan };
    }
    const outcome = checkResult(result, SYSTEM, false);
    if (!('failure' in outcome)) {
      throw new Error(`${tool} without a token neither planned nor failed: ${plan}\n${stderr.text()}`);
    }
    return outcome;
  } finally {
    await client.close();
  }
}

async function readTool(where: Where, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const { client, transport } = session(where, `${tool}.read`);
  const stderr = collect(transport.stderr);
  try {
    await client.connect(transport);
    const result = (await client.callTool({ name: tool, arguments: { ...args, systems: SYSTEM } })) as CallToolResult;
    const outcome = checkResult(result, SYSTEM, false);
    if ('failure' in outcome) {
      throw new Error(`${tool}: ${outcome.failure}\n${stderr.text()}`);
    }
    return outcome.value;
  } finally {
    await client.close();
  }
}

async function actThenRead(
  where: Where,
  call: ActThenRead,
): Promise<{ value: unknown; row: Record<string, unknown> }> {
  const pairing = call.through ?? readPairing(call.tool);
  const { client, transport, auditPath } = session(where, call.tool);
  const stderr = collect(transport.stderr);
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

    const reused = (await client.callTool({
      name: call.tool,
      arguments: { ...args, confirmation_token: token },
    })) as CallToolResult;
    expect(reused.isError).toBe(true);
    expect(text(reused)).toContain('Unknown confirmation token');
    expect(await auditHolds(auditPath, '"denied"')).toContain('"denied"');

    const value = rows[0]?.value;
    await call.settle?.(value, async (tool, toolArgs) =>
      (await client.callTool({ name: tool, arguments: { ...toolArgs, systems: SYSTEM } })) as CallToolResult,
    );
    const readArgs = typeof call.readArgs === 'function' ? call.readArgs(value) : call.readArgs;
    const reads = typeof call.reads === 'function' ? call.reads(value) : call.reads;
    const readResult = (await client.callTool({
      name: pairing.read,
      arguments: { ...readArgs, systems: SYSTEM },
    })) as CallToolResult;
    const readBack = checkResult(readResult, SYSTEM, false);
    if ('failure' in readBack) {
      throw new Error(`${pairing.read} after ${call.tool}: ${readBack.failure}`);
    }
    const row = rowShowing(readBack.value, pairing, reads);
    expect(row, `${pairing.read} shows no row for ${pairing.field}: ${JSON.stringify(readBack.value)}`).toBeDefined();
    expect(row).toMatchObject(reads);
    if (call.gone !== undefined) {
      expect(rowShowing(readBack.value, pairing, call.gone), `${pairing.read} still shows it`).toBeUndefined();
    }
    return { value, row: row ?? {} };
  } finally {
    await client.close();
  }
}
