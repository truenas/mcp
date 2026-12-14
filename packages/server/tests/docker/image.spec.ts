import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * The Docker image, run the way the README tells a host to: `docker run -i
 * --rm --init`, the config's directory mounted at /config, as the user who
 * owns it.
 * Needs the image's name in TRUENAS_MCP_IMAGE, and skips without it.
 */

const image = process.env['TRUENAS_MCP_IMAGE'];
const docker = promisify(execFile);

type Frame = { id?: number; result?: { tools?: unknown[] } };

interface Container {
  name: string;
  write(message: Record<string, unknown>): void;
  endInput(): void;
  stdout(): string;
  stderr(): string;
  frames(): Frame[];
  exited: Promise<number | null>;
}

// Rootless Docker maps the container's root to the user running it, so
// that is who owns the config there; elsewhere it is the same uid.
let user: string;
beforeAll(async () => {
  if (image === undefined) {
    return;
  }
  const { stdout } = await docker('docker', ['info', '--format', '{{json .SecurityOptions}}']);
  user = stdout.includes('name=rootless') ? '0:0' : `${process.getuid?.()}:${process.getgid?.()}`;
});

let dir: string;
const started: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tnmcp-docker-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ systems: [] }), { mode: 0o600 });
});

afterEach(async () => {
  for (const name of started.splice(0)) {
    await docker('docker', ['rm', '--force', name]).catch(() => undefined);
  }
  rmSync(dir, { recursive: true, force: true });
});

function start(): Container {
  const name = `truenas-mcp-test-${process.pid}-${started.length}-${Date.now()}`;
  started.push(name);
  const child = spawn('docker', ['run', '-i', '--rm', '--init', '--name', name, '--user', user, '-v', `${dir}:/config`, image ?? '']);
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
  const stdout = (): string => Buffer.concat(out).toString();
  return {
    name,
    write: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
    endInput: () => child.stdin.end(),
    stdout,
    stderr: () => Buffer.concat(err).toString(),
    // The complete lines so far; a trailing partial line is not a frame yet.
    frames: () =>
      stdout()
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line) as Frame),
    exited: new Promise((resolve) => child.on('close', (code) => resolve(code))),
  };
}

async function until(condition: () => boolean, report: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out; ${report()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The handshake and `tools/list`; returns the tools listed. */
async function handshake(container: Container): Promise<unknown[]> {
  container.write({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'docker-spec', version: '0' } },
  });
  container.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
  container.write({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const report = (): string => `stdout: ${container.stdout()}\nstderr: ${container.stderr()}`;
  await until(() => container.frames().some((frame) => frame.id === 2), report);
  return container.frames().find((frame) => frame.id === 2)?.result?.tools ?? [];
}

describe.skipIf(image === undefined)('the Docker image', () => {
  it('completes the handshake and tools/list over docker run -i, and exits cleanly on SIGTERM', async () => {
    const container = start();
    expect((await handshake(container)).length).toBeGreaterThan(0);
    expect(container.stderr()).toContain('serving no systems');

    await docker('docker', ['kill', '--signal', 'TERM', container.name]);
    expect(await container.exited).toBe(0);
    // Every byte on stdout belongs to a JSON-RPC frame: no TTY, no banner.
    for (const line of container.stdout().split('\n').slice(0, -1)) {
      expect((JSON.parse(line) as { jsonrpc?: string }).jsonrpc, line).toBe('2.0');
    }
    expect(container.stdout().endsWith('\n')).toBe(true);
  }, 60_000);

  it('exits cleanly when the host closes stdin', async () => {
    const container = start();
    await handshake(container);
    container.endInput();
    expect(await container.exited).toBe(0);
  }, 60_000);
});

if (image === undefined) {
  console.error('TRUENAS_MCP_IMAGE is not set, so the Docker image specs skip.');
}
