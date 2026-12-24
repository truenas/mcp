import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resultsBlock } from '../helpers/results';
import { openConnected } from './connected-session';
import { readTarget, skipReason } from './environment';
import { assertBuilt, childEnv, collect, distCli, SYSTEM, writeConfig } from './session';

/**
 * Tier 4: the built dist/cli.js, over real stdio, against a real TrueNAS
 * system. Nothing is substituted: the binary reads a config this suite writes
 * and connects with the core's own ClientFactory. Every test skips when the
 * environment names no system (see environment.ts).
 */

const read = readTarget();

describe.skipIf(skipReason() !== null)('a real TrueNAS system over stdio', () => {
  let dir: string;

  beforeAll(() => {
    assertBuilt();
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-truenas-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('connects, lists tools and reads system_info from the system, its version spelled as system_update_status spells it', async () => {
    if (!('target' in read)) {
      throw new Error('unreachable: the describe skips without a target');
    }
    const { target } = read;
    const configPath = join(dir, 'config.json');
    const auditPath = join(dir, 'audit.jsonl');
    const tracePath = join(dir, 'trace.jsonl');
    writeConfig(configPath, target, auditPath);

    const args = [distCli, '--config', configPath, '--trace', tracePath];
    const start = async (): Promise<{ client: Client; stderr: { text(): string } }> => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args,
        env: childEnv(),
        stderr: 'pipe',
      });
      const stderr = collect(transport.stderr);
      const client = new Client({ name: 'tier4-suite', version: '0.0.0' }, {});
      try {
        await client.connect(transport);
      } catch (error) {
        await client.close();
        throw error;
      }
      return { client, stderr };
    };
    const { client, stderr } = await openConnected(start, (session) => session.client.close());

    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain('system_info');

      const result = (await client.callTool({
        name: 'system_info',
        arguments: { systems: SYSTEM },
      })) as CallToolResult;
      const text = (result.content[0] as { type: 'text'; text: string }).text;
      // A system that never connected fails the call, and stderr says why;
      // one that connected and then failed is an ERROR entry with the reason.
      expect(result.isError, `${text}\n${stderr.text()}`).toBeUndefined();
      const [entry] = JSON.parse(resultsBlock(text).json) as {
        system: string;
        status: string;
        value: { hostname: unknown; version: unknown };
      }[];
      expect(entry, text).toMatchObject({ system: SYSTEM, status: 'SUCCESS' });
      expect(typeof entry?.value.hostname, text).toBe('string');
      expect(entry?.value.hostname).not.toBe('');

      // The running version is spelled one way, so the two tools compare as text.
      const status = (await client.callTool({
        name: 'system_update_status',
        arguments: { systems: SYSTEM },
      })) as CallToolResult;
      const statusText = (status.content[0] as { type: 'text'; text: string }).text;
      const [update] = JSON.parse(resultsBlock(statusText).json) as {
        status: string;
        value: { current_version: unknown };
      }[];
      expect(update, statusText).toMatchObject({ status: 'SUCCESS' });
      expect(entry?.value.version, text).toEqual(expect.any(String));
      expect(update?.value.current_version, statusText).toBe(entry?.value.version);
    } finally {
      await client.close();
    }

    // The key went into the config file only: not onto the command line, and
    // not into anything the server wrote. Both files must hold the call, so
    // the absence below is checked against something.
    const written = {
      'command line': args.join(' '),
      stderr: stderr.text(),
      trace: readFileSync(tracePath, 'utf8'),
      audit: readFileSync(auditPath, 'utf8'),
    };
    expect(written.trace).toContain('"tools/call"');
    expect(written.audit).toContain('"system_info"');
    for (const [name, content] of Object.entries(written)) {
      expect(content.includes(target.apiKey), `API key found in ${name}`).toBe(false);
    }
  });
});
