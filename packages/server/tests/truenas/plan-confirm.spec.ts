import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resultsBlock } from '../helpers/results';
import { type Admin, connectAdmin } from './admin';
import { readTarget, readTestPool, skipReason } from './environment';
import { resetSystem } from './reset';
import { SYSTEM, assertBuilt, childEnv, collect, distCli } from './session';

/**
 * Tier 4, the mutating path: snapshots_create planned, confirmed with the
 * token and executed by the built dist/cli.js against a real TrueNAS, the
 * approval-path test in tests/stdio.spec.ts step for step. It writes only
 * under a throwaway dataset it creates in TN_TEST_POOL and destroys, with its
 * snapshots, in teardown whether the test passed or not. On an appliance it
 * first reverts to the baseline (reset.ts). The effect is checked through
 * the suite's own client (admin.ts), not the server.
 */

const read = readTarget();
// Read only once a system is named, so a boot pool fails the file but an
// unconfigured run still skips.
const testPool = skipReason() === null ? readTestPool() : null;
/** The prefix of every snapshot this spec names; others on the dataset, such
 * as a recursive periodic task's on the pool, are not its business. */
const PREFIX = 'tier4-';

function text(result: CallToolResult): string {
  return (result.content[0] as { type: 'text'; text: string }).text;
}

/** Polls the audit log until it holds `needle` or ~5s pass, then returns it;
 * the caller's assertion fails if it never held, and the read throws ENOENT
 * if the server never wrote the file. */
async function auditHolds(path: string, needle: string): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (existsSync(path) && readFileSync(path, 'utf8').includes(needle)) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return readFileSync(path, 'utf8');
}

async function ownSnapshots(admin: Admin, dataset: string): Promise<string[]> {
  return (await admin.snapshotsOf(dataset)).filter((name) => name.startsWith(`${dataset}@${PREFIX}`));
}

describe.skipIf(skipReason() !== null || testPool === null || 'skip' in testPool)(
  'a confirmed mutation on a real TrueNAS system',
  () => {
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-').toLowerCase();
    let dir: string;
    let admin: Admin | undefined;
    let dataset: string;
    let tlsBefore: string | undefined;

    beforeAll(async () => {
      if (!('target' in read) || testPool === null || !('pool' in testPool)) {
        throw new Error('unreachable: the describe skips without a target and a pool');
      }
      assertBuilt();
      dir = mkdtempSync(join(tmpdir(), 'tnmcp-truenas-'));
      dataset = `${testPool.pool}/truenas-mcp-e2e-${stamp}`;
      // The server sets this itself from allowSelfSigned; the suite's own
      // client in this worker needs the same, and afterAll restores it.
      tlsBefore = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
      if (read.target.allowSelfSigned) {
        process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
      }
      await resetSystem();
      admin = await connectAdmin(read.target);
      await admin.createDataset(dataset);
    }, 150_000);

    afterAll(async () => {
      try {
        if (admin !== undefined) {
          // Also after a failed create: an answer lost after the dataset was
          // made would otherwise leave it behind.
          await admin.destroyDataset(dataset);
          expect(await admin.datasetExists(dataset), `${dataset} left behind`).toBe(false);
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
    }, 60_000);

    it('plans, confirms with the token, creates the snapshot, and refuses the token a second time', async () => {
      if (!('target' in read) || admin === undefined) {
        throw new Error('unreachable: beforeAll connected or threw');
      }
      const { target } = read;
      const snapshot = `${dataset}@${PREFIX}${stamp}`;
      const args = { dataset, name: `${PREFIX}${stamp}`, systems: SYSTEM };
      const configPath = join(dir, 'config.json');
      const auditPath = join(dir, 'audit.jsonl');
      writeFileSync(
        configPath,
        JSON.stringify({
          systems: [
            { name: SYSTEM, host: target.host, username: target.username, apiKey: target.apiKey },
          ],
          auditLog: auditPath,
          requireElicitation: false,
          ...(target.allowSelfSigned ? { allowSelfSigned: true } : {}),
        }),
        { mode: 0o600 },
      );

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [distCli, '--config', configPath],
        env: childEnv(),
        stderr: 'pipe',
      });
      const stderr = collect(transport.stderr);
      const client = new Client({ name: 'tier4-suite', version: '0.0.0' }, {});

      try {
        await client.connect(transport);

        const planned = (await client.callTool({ name: 'snapshots_create', arguments: args })) as CallToolResult;
        const planText = text(planned);
        expect(planned.isError, `${planText}\n${stderr.text()}`).toBeUndefined();
        expect(planText).toContain(`Target systems: ${SYSTEM}`);
        expect(planText).toContain(`- [${SYSTEM}] Create snapshot "${snapshot}"`);
        // A plan changes nothing on the system.
        expect(await ownSnapshots(admin, dataset)).toEqual([]);

        const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(planText)?.[1];
        expect(token, planText).toBeDefined();
        const confirmed = (await client.callTool({
          name: 'snapshots_create',
          arguments: { ...args, confirmation_token: token },
        })) as CallToolResult;
        expect(confirmed.isError, `${text(confirmed)}\n${stderr.text()}`).toBeUndefined();
        expect(JSON.parse(resultsBlock(text(confirmed)).json)).toEqual([
          { system: SYSTEM, status: 'SUCCESS', value: { created: snapshot } },
        ]);

        const audit = (await auditHolds(auditPath, '"execute"'))
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { tool: string; phase: string });
        expect(audit.some((e) => e.tool === 'snapshots_create' && e.phase === 'execute')).toBe(true);

        // The effect, read from the system rather than from the server.
        expect(await ownSnapshots(admin, dataset)).toEqual([snapshot]);

        const reused = (await client.callTool({
          name: 'snapshots_create',
          arguments: { ...args, confirmation_token: token },
        })) as CallToolResult;
        expect(reused.isError).toBe(true);
        expect(text(reused)).toContain('Unknown confirmation token');
        expect(await ownSnapshots(admin, dataset)).toEqual([snapshot]);
        expect(await auditHolds(auditPath, '"denied"')).toContain('"denied"');
      } finally {
        await client.close();
      }
    }, 60_000);
  },
);
