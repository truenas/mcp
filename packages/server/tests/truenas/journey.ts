import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { type CallToolResult, ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, expect, inject, type TaskMeta } from 'vitest';
import { getCurrentTest } from 'vitest/suite';
import { resultsBlock } from '../helpers/results';
import { type Admin, connectAdmin } from './admin';
import { readTarget, skipReason } from './environment';
import { declaredNeeds } from './needs';
import { type Readable, readPairing, rowShowing } from './pairings';
import {
  POOLED_BASELINE,
  onPath,
  resetPlan,
  resetSystem,
  revertAfter,
  revertBefore,
  snapshotSystem,
} from './reset';
import { SYSTEM, assertBuilt, auditHolds, childEnv, collect, distCli, text, writeConfig } from './session';
import { checkResult } from './sweep';
import { CREATED_POOL_KEY, pooledMarker, readTestPool } from './test-pool';
import { type ToolOutcome, recordOutcome } from './tool-coverage';

/**
 * What the tier-4 create journeys share (dataset-create.spec.ts and its
 * siblings): the revert, the test pool and the suite's own client around a
 * spec, teardown by name whether the spec passed or not, and act-then-read:
 * one tool planned without a token, confirmed with the plan's token, and its
 * effect read back through its paired read tool (pairings.ts), all in one
 * session of the built dist/cli.js with `requireElicitation: false`. A
 * journey with `approval: 'elicitation'` takes the default path instead: a
 * client that advertises elicitation, a config that leaves the setting unset,
 * and the plan approved in the one call that executes it. Each tool a
 * journey plans, and each it changes the system with, is recorded on the
 * test, or on the suite whose hook called it, for the run's last lines
 * (tool-coverage.ts).
 */

/**
 * The budget for a call approved by elicitation, which holds the plan, the
 * answer and the execution: the client answers at once, and the longest tool
 * watches its job for a bounded time (packages/base/CLAUDE.md, Jobs and
 * watches). The SDK's own default is 60 seconds.
 */
const ELICITED_CALL_MS = 300_000;

/** The gate's answer to a declined plan, which executes nothing (src/server.ts). */
const DECLINED = 'The user declined the plan (or did not respond) — nothing was executed.';

const read = readTarget();
// Read only once a system is named, so a boot pool fails the file but an
// unconfigured run still skips. A spec that writes declares
// `needs('pool')` (needs.ts), which skips it where this is a skip.
const testPool = skipReason() === null ? readTestPool() : null;

/** The pool the mutating specs write under: TN_TEST_POOL's, or the one this run creates. */
export const testPoolName =
  testPool === null || 'skip' in testPool ? '' : 'pool' in testPool ? testPool.pool : inject(CREATED_POOL_KEY);

/**
 * The marker of the `pooled` snapshot where the run makes its pool on an
 * appliance, or null where there is no such snapshot to revert to.
 */
function pooledSnapshotMarker(): string | null {
  const appliance = 'baseline' in resetPlan(process.env, onPath);
  return appliance && testPool !== null && 'create' in testPool ? pooledMarker(testPoolName) : null;
}

function restoreTls(before: string | undefined): void {
  if (before === undefined) {
    delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  } else {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = before;
  }
}

/**
 * Reverts the appliance (reset.ts): to `pooled` once a spec has snapshotted
 * it with the run's pool on it, so the pool survives, and to `TN_BASELINE`
 * before that; a no-op without an appliance. The login it waits for accepts
 * a self-signed certificate where the target allows one. Close the suite's
 * client first: a connection opened before is stale after.
 */
export async function revertSystem(): Promise<void> {
  const marker = pooledSnapshotMarker();
  const tlsBefore = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  if ('target' in read && read.target.allowSelfSigned) {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
  }
  try {
    await resetSystem(marker !== null && existsSync(marker) ? POOLED_BASELINE : undefined);
  } finally {
    restoreTls(tlsBefore);
  }
}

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
export async function ensureTestPool(admin: Admin, dir: string, owner?: Owner): Promise<boolean> {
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
    { dir, target: read.target, owner },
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
  /** `elicitation` approves the plan in the host's place within one call; by
   * default the plan comes back with a token the journey confirms with. */
  approval?: 'token' | 'elicitation';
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
   * With `approval: 'elicitation'`, one call instead: the elicitation's
   * message goes to `planned` and is accepted, and the call's own answer
   * must hold the one `SUCCESS` and no token. Then, in the same session and
   * after `settle`, calls the tool's paired read tool (pairings.ts, or
   * `through`) and finds the row whose pairing field holds what `reads` gives
   * it, which must match the rest of `reads`, and none for `gone`. Returns the
   * executing call's value and text, and that row. A spec still checks the
   * key field through `admin()`, so a mistake the tool and its read tool
   * share cannot pass.
   */
  actThenRead(call: ActThenRead): Promise<{ value: unknown; text: string; row: Record<string, unknown> }>;
  /**
   * Calls `tool` from a client that advertises elicitation, hands the
   * elicitation's message to `planned` and declines it. Expects the gate's
   * answer that nothing ran, and a `plan` audit event with no `execute`.
   * Returns the answer's text; a spec checks through a read tool and
   * `admin()` that nothing changed.
   */
  decline(tool: string, args: Record<string, unknown>, planned: (plan: string) => Promise<void>): Promise<string>;
  /** Calls `tool` without a token and confirms nothing: the plan's text, or why planning failed. */
  planOnly(tool: string, args: Record<string, unknown>): Promise<{ plan: string } | { failure: string }>;
  /** Calls a read-only tool and returns its value, failing where the tool failed. */
  read(tool: string, args: Record<string, unknown>): Promise<unknown>;
}

/** Removes each item, last registered first, and says what is left; never throws. */
async function removeAll(admin: Admin, items: readonly Created[]): Promise<string[]> {
  const left: string[] = [];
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
  return left;
}

/**
 * Registers the journey's hooks in the calling describe: a revert where
 * `revertBefore` (reset.ts) asks for one, then the suite's client and the
 * test pool; in teardown, everything registered through `created`, then a
 * revert where `revertAfter` asks for one, failing when anything is left.
 */
export function useJourney(): Journey {
  let dir: string | undefined;
  let admin: Admin | undefined;
  let tlsBefore: string | undefined;
  /** Whether beforeAll got to its end; a setup that threw leaves the system unknown. */
  let ready = false;
  const items: Created[] = [];

  beforeAll(async (suite) => {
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
    if (revertBefore({ needs: declaredNeeds(suite) })) {
      await revertSystem();
    }
    admin = await connectAdmin(read.target);
    // On an appliance where the run makes its pool, later reverts go to a
    // snapshot taken with the pool on it, instead of making it again.
    const marker = pooledSnapshotMarker();
    if ((await ensureTestPool(admin, dir, suite)) && marker !== null) {
      admin.close();
      admin = undefined;
      await snapshotSystem(POOLED_BASELINE);
      writeFileSync(marker, '');
      admin = await connectAdmin(read.target);
    }
    ready = true;
  }, 300_000);

  afterAll(async (suite) => {
    const left = admin === undefined ? [] : await removeAll(admin, items);
    admin?.close();
    try {
      if (revertAfter({ needs: declaredNeeds(suite), clean: ready && left.length === 0 })) {
        await revertSystem();
      }
    } finally {
      restoreTls(tlsBefore);
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    expect(left).toEqual([]);
  }, 300_000);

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
    async decline(tool, args, planned) {
      if (!('target' in read) || dir === undefined) {
        throw new Error('unreachable: beforeAll ran');
      }
      return decline({ dir, target: read.target }, tool, args, planned);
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

/** What a tool's outcome is recorded on: the running test, or a suite whose hook made the call. */
type Owner = { meta: TaskMeta };

type Where = { dir: string; target: Parameters<typeof writeConfig>[1]; owner?: Owner };

/** Records on the running test, or `where.owner`, that `tool` was planned or changed the system (tool-coverage.ts). */
function record(where: Where, tool: string, outcome: ToolOutcome): void {
  const owner = where.owner ?? getCurrentTest();
  if (owner !== undefined) {
    owner.meta.tools = recordOutcome(owner.meta.tools, tool, outcome);
  }
}

/**
 * A session of dist/cli.js auditing to `auditPath`: with `requireElicitation:
 * false`, or with `elicitation` a client that advertises it and a config that
 * leaves the setting at its default.
 */
function session(
  where: Where,
  name: string,
  elicitation = false,
): { client: Client; transport: StdioClientTransport; auditPath: string } {
  const configPath = join(where.dir, `${name}.config.json`);
  const auditPath = join(where.dir, `${name}.audit.jsonl`);
  writeConfig(configPath, where.target, auditPath, elicitation ? {} : { requireElicitation: false });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distCli, '--config', configPath],
    env: childEnv(),
    stderr: 'pipe',
  });
  const client = new Client(
    { name: 'tier4-suite', version: '0.0.0' },
    elicitation ? { capabilities: { elicitation: {} } } : {},
  );
  return { client, transport, auditPath };
}

/**
 * Calls `tool` once, answering the one elicitation it sends with `answer`
 * once `planned` has passed on its message; a check that fails declines it
 * and is thrown after the call returns. Register before connecting.
 */
function answering(
  client: Client,
  answer: 'accept' | 'decline',
  planned: (plan: string) => Promise<void>,
): (tool: string, args: Record<string, unknown>) => Promise<{ result: CallToolResult; plan: string }> {
  const plans: string[] = [];
  let failed: { error: unknown } | undefined;
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    plans.push(request.params.message);
    try {
      await planned(request.params.message);
    } catch (error) {
      failed ??= { error };
      return { action: 'decline' };
    }
    return { action: answer };
  });
  return async (tool, args) => {
    const result = (await client.callTool({ name: tool, arguments: args }, undefined, {
      timeout: ELICITED_CALL_MS,
    })) as CallToolResult;
    if (failed !== undefined) {
      throw failed.error;
    }
    expect(plans, `${tool} sent ${plans.length} elicitations: ${text(result)}`).toHaveLength(1);
    const plan = plans[0] ?? '';
    expect(plan).toContain(`Target systems: ${SYSTEM}`);
    expect(plan).not.toContain('planning failed');
    return { result, plan };
  };
}

async function decline(
  where: Where,
  tool: string,
  args: Record<string, unknown>,
  planned: (plan: string) => Promise<void>,
): Promise<string> {
  const { client, transport, auditPath } = session(where, `${tool}.decline`, true);
  const stderr = collect(transport.stderr);
  const call = answering(client, 'decline', planned);
  try {
    await client.connect(transport);
    const { result } = await call(tool, { ...args, systems: SYSTEM });
    expect(result.isError, `${text(result)}\n${stderr.text()}`).toBeUndefined();
    expect(text(result)).toBe(DECLINED);
    const audit = await auditHolds(auditPath, '"plan"');
    expect(audit).toContain('"plan"');
    expect(audit).not.toContain('"execute"');
    record(where, tool, 'planned');
    return text(result);
  } finally {
    await client.close();
  }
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
      record(where, tool, 'planned');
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

/**
 * The token path's two calls: the plan, checked by `planned`, then the call
 * confirmed with its token. Returns the confirmed call and its token.
 */
async function planThenConfirm(
  client: Client,
  call: ActThenRead,
  args: Record<string, unknown>,
  stderr: { text(): string },
): Promise<{ confirmed: CallToolResult; token: string }> {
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
  return { confirmed, token: token ?? '' };
}

async function actThenRead(
  where: Where,
  call: ActThenRead,
): Promise<{ value: unknown; text: string; row: Record<string, unknown> }> {
  const pairing = call.through ?? readPairing(call.tool);
  const elicited = call.approval === 'elicitation';
  const { client, transport, auditPath } = session(where, call.tool, elicited);
  const stderr = collect(transport.stderr);
  const args = { ...call.args, systems: SYSTEM };
  const approve = elicited ? answering(client, 'accept', call.planned) : undefined;
  try {
    await client.connect(transport);

    const { confirmed, token } =
      approve === undefined
        ? await planThenConfirm(client, call, args, stderr)
        : { confirmed: (await approve(call.tool, args)).result, token: undefined };
    record(where, call.tool, 'planned');
    const answer = text(confirmed);
    expect(confirmed.isError, `${answer}\n${stderr.text()}`).toBeUndefined();
    if (elicited) {
      expect(answer).toMatch(/^Approved by the user in the client UI\./);
      expect(answer).not.toContain('Confirmation token');
    }
    const rows = JSON.parse(resultsBlock(answer).json) as { system: string; status: string; value: unknown }[];
    expect(
      rows.map(({ system, status }) => ({ system, status })),
      answer,
    ).toEqual([{ system: SYSTEM, status: 'SUCCESS' }]);
    record(where, call.tool, 'changed');

    const audit = (await auditHolds(auditPath, '"execute"'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { tool: string; phase: string });
    expect(audit.some((e) => e.tool === call.tool && e.phase === 'execute')).toBe(true);

    if (token !== undefined) {
      const reused = (await client.callTool({
        name: call.tool,
        arguments: { ...args, confirmation_token: token },
      })) as CallToolResult;
      expect(reused.isError).toBe(true);
      expect(text(reused)).toContain('Unknown confirmation token');
      expect(await auditHolds(auditPath, '"denied"')).toContain('"denied"');
    }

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
    return { value, text: answer, row: row ?? {} };
  } finally {
    await client.close();
  }
}
