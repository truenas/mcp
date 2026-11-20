import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Stream } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resultsBlock } from '../helpers/results';
import { readTarget, skipReason } from './environment';

/**
 * Tier 4: the built dist/cli.js, over real stdio, against a real TrueNAS
 * system. Nothing is substituted: the binary reads a config this suite writes
 * and connects with the core's own ClientFactory. Every test skips when the
 * environment names no system (see environment.ts).
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const distCli = join(root, 'dist', 'cli.js');
const read = readTarget();
const SYSTEM = 'tier4';

/** Env for the child with the suite's own and the server's variables
 * scrubbed: the credential reaches the server only through its config file. */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('TRUENAS_MCP_') && !key.startsWith('TN_')) {
      env[key] = value;
    }
  }
  return env;
}

function collect(stream: Stream | null): { text(): string } {
  const chunks: Buffer[] = [];
  stream?.on('data', (chunk: Buffer) => chunks.push(chunk));
  return { text: () => Buffer.concat(chunks).toString() };
}

describe.skipIf(skipReason() !== null)('a real TrueNAS system over stdio', () => {
  let dir: string;

  beforeAll(() => {
    if (!existsSync(distCli)) {
      throw new Error('dist/cli.js not found — run "yarn build" before "yarn test:truenas"');
    }
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-truenas-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('connects, lists tools and reads system_info from the system', async () => {
    if (!('target' in read)) {
      throw new Error('unreachable: the describe skips without a target');
    }
    const { target } = read;
    const configPath = join(dir, 'config.json');
    const auditPath = join(dir, 'audit.jsonl');
    const tracePath = join(dir, 'trace.jsonl');
    writeFileSync(
      configPath,
      JSON.stringify({
        systems: [
          { name: SYSTEM, host: target.host, username: target.username, apiKey: target.apiKey },
        ],
        auditLog: auditPath,
        ...(target.allowSelfSigned ? { allowSelfSigned: true } : {}),
      }),
      { mode: 0o600 },
    );

    const args = [distCli, '--config', configPath, '--trace', tracePath];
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
        value: { hostname: unknown };
      }[];
      expect(entry, text).toMatchObject({ system: SYSTEM, status: 'SUCCESS' });
      expect(typeof entry?.value.hostname, text).toBe('string');
      expect(entry?.value.hostname).not.toBe('');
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
