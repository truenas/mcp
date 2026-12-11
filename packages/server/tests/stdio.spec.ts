import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Stream } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ElicitRequestSchema,
  LATEST_PROTOCOL_VERSION,
  type CallToolResult,
  type ElicitResult,
} from '@modelcontextprotocol/sdk/types.js';
import { Client as ModernClient, type StandardSchemaV1 } from '@modelcontextprotocol/client';
import { StdioClientTransport as ModernStdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resultsBlock } from './helpers/results';

/**
 * Tier 2b: a real MCP session, over real stdio pipes, against the built
 * artifact. The fixture runs the exported runServer from
 * dist/ with only the ClientFactory substituted (its injectable seam), so the
 * wiring under test — credential provider, registry, gate, audit, trace — is
 * exactly what the production binary runs.
 */

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = join(root, 'tests', 'fixtures', 'stdio-server.mjs');

beforeAll(() => {
  if (!existsSync(join(root, 'dist', 'index.js'))) {
    throw new Error('dist/index.js not found — run "yarn build" before "yarn test:dist"');
  }
});

/** Env for the child with ambient TrueNAS variables scrubbed. */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('TRUENAS_MCP_')) {
      env[key] = value;
    }
  }
  return env;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tnmcp-stdio-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface ConfigOptions {
  /** Registered systems, in config (and therefore registry) order. The
   * default stays N=1 so single-system coverage remains in CI — a tested
   * configuration, not a promise. */
  systems?: string[];
  requireElicitation?: boolean;
}

function writeConfig(options: ConfigOptions = {}): { configPath: string; auditPath: string } {
  const configPath = join(dir, 'config.json');
  const auditPath = join(dir, 'audit.jsonl');
  writeFileSync(
    configPath,
    JSON.stringify({
      systems: (options.systems ?? ['nas-a']).map((name) => ({
        name,
        host: '192.0.2.1',
        username: 'u',
        apiKey: 'k',
      })),
      auditLog: auditPath,
      ...(options.requireElicitation !== undefined
        ? { requireElicitation: options.requireElicitation }
        : {}),
    }),
    { mode: 0o600 },
  );
  return { configPath, auditPath };
}

/** Connects an SDK client to a freshly spawned fixture; close() ends the
 * session and the child. The session e2e test below keeps its hand-rolled
 * transport because it exercises SIGTERM shutdown and reads stderr. Given
 * `onElicit`, the client advertises elicitation and answers with it. */
async function connectSession(
  args: string[],
  onElicit?: (message: string) => ElicitResult,
): Promise<{ client: Client; close(): Promise<void> }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fixture, ...args],
    env: childEnv(),
    stderr: 'pipe',
  });
  const client = new Client(
    { name: 'tier2-suite', version: '0.0.0' },
    onElicit ? { capabilities: { elicitation: {} } } : {},
  );
  if (onElicit) {
    client.setRequestHandler(ElicitRequestSchema, (request) => onElicit(request.params.message));
  }
  await client.connect(transport);
  // Drain stderr so a chatty child can never stall on a full pipe; the
  // tests using this helper assert nothing on it.
  transport.stderr?.on('data', () => {});
  return { client, close: () => client.close() };
}

function parseResults(result: CallToolResult): unknown {
  const text = (result.content[0] as { type: 'text'; text: string }).text;
  return JSON.parse(resultsBlock(text).json);
}

function collect(stream: Stream | null): { text(): string } {
  const chunks: Buffer[] = [];
  stream?.on('data', (chunk: Buffer) => chunks.push(chunk));
  return { text: () => Buffer.concat(chunks).toString() };
}

/**
 * Polls until `predicate` holds or ~5s pass, then returns either way — the
 * caller's next assertion is what fails if it never held.
 *
 * A predicate that throws ENOENT counts as "not yet", not as a failure. Two
 * callers poll a file the server has not necessarily created yet
 * (`readFileSync` on the trace log and the audit log), and ENOENT is the first
 * symptom of exactly the race this helper exists to absorb — letting it escape
 * aborts the poll on its first iteration, turning the tolerated case into the
 * failure. If the file genuinely never appears, the caller's own read throws
 * the same ENOENT ~5s later, which is the honest failure.
 *
 * Only ENOENT. A bare catch would turn a mistyped predicate's TypeError into
 * 50 silent retries and a 5s stall, and the test would then fail on the next
 * line with a different error and no trace of the real one.
 */
async function until(predicate: () => boolean): Promise<void> {
  const holds = (): boolean => {
    try {
      return predicate();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return false;
    }
  };
  for (let i = 0; i < 50 && !holds(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('stdio session (SDK-driven)', () => {
  it('handshake, tools/list, read-only round-trip, default mutating refusal, banner, trace, audit survives shutdown', async () => {
    const { configPath, auditPath } = writeConfig();
    const tracePath = join(dir, 'trace.jsonl');

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fixture, '--config', configPath, '--trace', tracePath],
      env: childEnv(),
      stderr: 'pipe',
    });
    const stderr = collect(transport.stderr);
    const closed = new Promise<void>((resolve) => {
      transport.onclose = resolve;
    });
    const client = new Client({ name: 'tier2-suite', version: '0.0.0' }, {});

    try {
      // Initialize handshake — connect() resolves only after it completes.
      await client.connect(transport);
      expect(client.getServerVersion()?.name).toBe('truenas-mcp');

      // tools/list advertises the real default catalog.
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toContain('storage_pool_status');
      expect(names).toContain('snapshots_create');

      // Read-only round-trip through registry, executor and the fake client.
      const result = await client.callTool({
        name: 'storage_pool_status',
        arguments: { systems: 'all' },
      });
      expect((result as CallToolResult).isError).toBeUndefined();
      expect(parseResults(result as CallToolResult)).toEqual([
        {
          system: 'nas-a',
          status: 'SUCCESS',
          value: [
            {
              name: 'tank',
              status: 'ONLINE',
              healthy: true,
              size_bytes: 100,
              allocated_bytes: 40,
              free_bytes: 60,
              // The fixture answers no feature-flag read, and the core reports
              // "not established" as null rather than as false.
              feature_flags_current: null,
            },
          ],
        },
      ]);

      // Mutating call refused under the default: this SDK client does not
      // advertise elicitation, and the config leaves requireElicitation unset.
      const refused = await client.callTool({
        name: 'snapshots_create',
        arguments: { dataset: 'tank/data', name: 'before', systems: 'all' },
      });
      expect((refused as CallToolResult).isError).toBe(true);
      const refusal = ((refused as CallToolResult).content[0] as { text: string }).text;
      expect(refusal).toContain('does not support form elicitation');
      expect(refusal).not.toContain('Confirmation token');

      // The startup banner went to stderr, never stdout.
      await until(() => stderr.text().includes('serving nas-a'));
      expect(stderr.text()).toMatch(/truenas-mcp \d+\.\d+\.\d+: serving nas-a/);
      expect(stderr.text()).toContain(`Tracing MCP frames to ${tracePath}`);

      // --trace captured both directions, including the initialize handshake
      // (the no-await-after-connect invariant; deterministic over real stdio).
      await until(() => readFileSync(tracePath, 'utf8').includes('"initialize"'));
      const frames = readFileSync(tracePath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { dir: 'recv' | 'send'; message: { method?: string } });
      expect(frames.some((f) => f.dir === 'recv' && f.message.method === 'initialize')).toBe(true);
      expect(frames.some((f) => f.dir === 'recv' && f.message.method === 'tools/call')).toBe(true);
      expect(frames.some((f) => f.dir === 'send')).toBe(true);
    } finally {
      // SIGTERM (not transport close) so the shutdown path under test runs.
      if (transport.pid !== null) {
        process.kill(transport.pid, 'SIGTERM');
      }
      await closed;
      await client.close();
    }

    // Audit events survive to disk across a SIGTERM shutdown: the read
    // fan-out and the refused call's plan phase are both present. This does
    // NOT exercise shutdown's drain of an in-flight write — after several
    // round-trips both events landed long before the signal, and forcing a
    // write to be in flight at signal time would be a racy test. The drain
    // logic itself is unit-tested in shutdown.spec.ts.
    const audit = readFileSync(auditPath, 'utf8').split('\n').filter(Boolean);
    const events = audit.map((line) => JSON.parse(line) as { tool: string; phase: string });
    expect(events.some((e) => e.tool === 'storage_pool_status' && e.phase === 'read')).toBe(true);
    expect(events.some((e) => e.tool === 'snapshots_create' && e.phase === 'plan')).toBe(true);
  }, 30_000);
});

describe('result guidance', () => {
  it('arrives with the first data-bearing result of a real catalog tool, after the JSON, and only once', async () => {
    const { configPath } = writeConfig();
    const session = await connectSession(['--config', configPath]);
    try {
      const call = async (): Promise<string> => {
        const result = (await session.client.callTool({
          name: 'share_access',
          arguments: { share: '/mnt/tank/data', systems: 'all' },
        })) as CallToolResult;
        expect(result.isError).toBeUndefined();
        return (result.content[0] as { type: 'text'; text: string }).text;
      };

      const first = await call();
      // The data is intact and parses as before: the guidance follows it.
      expect(parseResults({ content: [{ type: 'text', text: first }] })).toMatchObject([
        {
          system: 'nas-a',
          status: 'SUCCESS',
          value: { protocol: 'NFS', id: 1, name: null, path: '/mnt/tank/data', failures: [] },
        },
      ]);
      const heading = '\n\nHow to read share_access results (sent once per session';
      expect(first).toContain(heading);
      // Exactly at the block's end, not merely after it: `heading` opens with
      // the blank line the server puts between the data and the guidance, so
      // this also pins that nothing is interposed between them.
      expect(first.indexOf(heading)).toBe(resultsBlock(first).end);
      // The opening of the base's own guidance for this tool, so a base
      // revision that stops attaching it — or attaches something else — fails
      // here rather than leaving the tolerant parser green.
      expect(first.slice(first.indexOf(heading))).toContain(
        '`failures` reports a protocol whose share list could not be read',
      );

      const second = await call();
      expect(second).not.toContain('How to read');
      expect(second).not.toContain('`failures` reports a protocol');
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe('file content', () => {
  it('vm_logs reads a log through the content reader the server gives each system', async () => {
    const { configPath } = writeConfig();
    const session = await connectSession(['--config', configPath]);
    try {
      const result = (await session.client.callTool({
        name: 'vm_logs',
        arguments: { vm: 'web', systems: 'all' },
      })) as CallToolResult;
      expect(result.isError).toBeUndefined();
      // The fixture serves the log only at the URL its core.download minted,
      // on the host its connection reports, so READ means the server resolved
      // the download against the connected host and fetched it.
      expect(parseResults(result)).toEqual([
        {
          system: 'nas-a',
          status: 'SUCCESS',
          value: {
            source: 'vm',
            id: 1,
            name: 'web',
            log_path: '/var/log/libvirt/qemu/1_web.log',
            log_status: 'READ',
            log_error: null,
            requested_lines: 100,
            lines: ['boot started', 'kernel loaded', 'vm ready'],
            truncated: false,
          },
        },
      ]);
      // The download URL carries a single-use token, and no part of it may
      // reach a tool result.
      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).not.toContain('fixture-token');
      expect(text).not.toContain('_download');
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe('multi-system fan-out', () => {
  it('partial fan-out failure crosses stdio as data: per-system entries in registry order, ERROR alongside SUCCESS', async () => {
    const { configPath } = writeConfig({ systems: ['nas-a', 'nas-b'] });
    const session = await connectSession(['--config', configPath, '--fail-pool-query', 'nas-b']);
    try {
      const result = (await session.client.callTool({
        name: 'storage_pool_status',
        arguments: { systems: 'all' },
      })) as CallToolResult;
      // One system down is data, not a failed call — raising it as a call
      // failure would throw away the healthy system's answer.
      expect(result.isError).toBeUndefined();
      // errname/errno below are fabricated by the fixture: the real
      // api-client currently flattens API failures to a plain message before
      // they reach the core (both arrive null in production). This asserts
      // the transport preserves them when present — not that production
      // populates them.
      expect(parseResults(result)).toEqual([
        {
          system: 'nas-a',
          status: 'SUCCESS',
          value: [
            {
              name: 'tank',
              status: 'ONLINE',
              healthy: true,
              size_bytes: 100,
              allocated_bytes: 40,
              free_bytes: 60,
              // The fixture answers no feature-flag read, and the core reports
              // "not established" as null rather than as false.
              feature_flags_current: null,
            },
          ],
        },
        {
          system: 'nas-b',
          status: 'ERROR',
          error: {
            message: 'fixture: pool.query configured to fail on nas-b',
            errname: 'EFAULT',
            errno: 14,
          },
        },
      ]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it('approval path: the plan names every system, and the confirmed execution returns one result per system', async () => {
    const { configPath, auditPath } = writeConfig({
      systems: ['nas-a', 'nas-b'],
      requireElicitation: false,
    });
    const session = await connectSession(['--config', configPath]);
    try {
      const planned = (await session.client.callTool({
        name: 'snapshots_create',
        arguments: { dataset: 'tank/data', name: 'before', systems: 'all' },
      })) as CallToolResult;
      expect(planned.isError).toBeUndefined();
      const planText = (planned.content[0] as { text: string }).text;

      // The serialization half of what tier 3 asserts on a screen: the plan
      // that crossed real stdio names both systems, one step each.
      expect(planText).toContain('Target systems: nas-a, nas-b');
      expect(planText).toContain('- [nas-a] Create snapshot "tank/data@before"');
      expect(planText).toContain('- [nas-b] Create snapshot "tank/data@before"');

      const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(planText)?.[1];
      expect(token, planText).toBeDefined();
      const confirmed = (await session.client.callTool({
        name: 'snapshots_create',
        arguments: {
          dataset: 'tank/data',
          name: 'before',
          systems: 'all',
          confirmation_token: token,
        },
      })) as CallToolResult;
      expect(confirmed.isError).toBeUndefined();
      // A mutating fan-out EXECUTION crossing real stdio, one result per
      // system — the only test that reaches the fixture's
      // pool.snapshot.create handler.
      expect(parseResults(confirmed)).toEqual([
        { system: 'nas-a', status: 'SUCCESS', value: { created: 'tank/data@before' } },
        { system: 'nas-b', status: 'SUCCESS', value: { created: 'tank/data@before' } },
      ]);

      // The audit sink writes per event, so no shutdown is needed here.
      await until(() => readFileSync(auditPath, 'utf8').includes('"execute"'));
      const events = readFileSync(auditPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { tool: string; phase: string });
      expect(events.some((e) => e.tool === 'snapshots_create' && e.phase === 'execute')).toBe(true);
    } finally {
      await session.close();
    }
  }, 30_000);
});

interface AuditLine {
  tool: string;
  phase: string;
  outcomes: { system: string; outcome: string }[];
}

function readAudit(auditPath: string): AuditLine[] {
  return readFileSync(auditPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AuditLine);
}

describe('elicitation over stdio', () => {
  const snapshot = { dataset: 'tank/data', name: 'before', systems: 'all' };

  it('an accepted elicitation runs the change on every system within the same call, with no token in the result', async () => {
    // requireElicitation left unset: the default, which this path must satisfy.
    const { configPath, auditPath } = writeConfig({ systems: ['nas-a', 'nas-b'] });
    const elicitations: string[] = [];
    const session = await connectSession(['--config', configPath], (message) => {
      elicitations.push(message);
      return { action: 'accept', content: {} };
    });
    try {
      const result = (await session.client.callTool({
        name: 'snapshots_create',
        arguments: snapshot,
      })) as CallToolResult;

      // One elicitation/create crossed the pipe, naming both systems' steps.
      expect(elicitations).toHaveLength(1);
      expect(elicitations[0]).toContain('Target systems: nas-a, nas-b');
      expect(elicitations[0]).toContain('- [nas-a] Create snapshot "tank/data@before"');
      expect(elicitations[0]).toContain('- [nas-b] Create snapshot "tank/data@before"');

      expect(result.isError).toBeUndefined();
      expect(parseResults(result)).toEqual([
        { system: 'nas-a', status: 'SUCCESS', value: { created: 'tank/data@before' } },
        { system: 'nas-b', status: 'SUCCESS', value: { created: 'tank/data@before' } },
      ]);
      // The token is minted for the server's own use and never reaches the model.
      const body = (result.content[0] as { text: string }).text;
      expect(body).not.toContain('Confirmation token');
      expect(body).not.toContain('confirmation_token');

      // One execute event, carrying one outcome per system.
      await until(() => readFileSync(auditPath, 'utf8').includes('"execute"'));
      const executes = readAudit(auditPath).filter(
        (e) => e.tool === 'snapshots_create' && e.phase === 'execute',
      );
      expect(executes).toHaveLength(1);
      expect(executes[0].outcomes).toEqual([
        { system: 'nas-a', outcome: 'ok' },
        { system: 'nas-b', outcome: 'ok' },
      ]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it('a declined elicitation runs nothing and writes no execute event', async () => {
    const { configPath, auditPath } = writeConfig({ systems: ['nas-a', 'nas-b'] });
    let asked = 0;
    const session = await connectSession(['--config', configPath], () => {
      asked += 1;
      return { action: 'decline' };
    });
    try {
      const result = (await session.client.callTool({
        name: 'snapshots_create',
        arguments: snapshot,
      })) as CallToolResult;
      expect(asked).toBe(1);
      const body = (result.content[0] as { text: string }).text;
      expect(body).toContain('nothing was executed');
      expect(body).not.toContain('"created"');
      expect(body).not.toContain('Confirmation token');

      // The call answers only after any execution it ran, so an execute event
      // would already be recorded; the wait is for the sink's writes to land.
      await until(() => readFileSync(auditPath, 'utf8').includes('"plan"'));
      const events = readAudit(auditPath).filter((e) => e.tool === 'snapshots_create');
      expect(events.some((e) => e.phase === 'plan')).toBe(true);
      expect(events.some((e) => e.phase === 'execute')).toBe(false);
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe('revision 2026-07-28 over stdio', () => {
  it('approves by an input-required round, answers the scrub with a task, and completes it with tasks/get', async () => {
    const { configPath, auditPath } = writeConfig();
    const transport = new ModernStdioClientTransport({
      command: process.execPath,
      args: [fixture, '--config', configPath],
      env: childEnv(),
      stderr: 'pipe',
    });
    transport.stderr?.on('data', () => {});
    const client = new ModernClient(
      { name: 'tier2-suite', version: '0.0.0' },
      {
        capabilities: { elicitation: { form: {} } },
        versionNegotiation: { mode: { pin: '2026-07-28' } },
        extensions: [{ id: 'io.modelcontextprotocol/tasks', setup: (ctx) => ctx.acceptResultType('tools/call', 'task') }],
      },
    );
    const elicitations: string[] = [];
    client.setRequestHandler('elicitation/create', (request) => {
      elicitations.push(request.params.message);
      return { action: 'accept', content: {} };
    });
    await client.connect(transport);
    try {
      const anyResult: StandardSchemaV1<unknown, Record<string, unknown>> = {
        '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value: value as Record<string, unknown> }) },
      };
      const started = await client.request(
        { method: 'tools/call', params: { name: 'pool_scrub_run', arguments: { pool: 'tank', action: 'START' } } },
        anyResult,
      );
      expect(elicitations).toHaveLength(1);
      expect(elicitations[0]).toContain('START a scrub on pool "tank"');
      expect(started).toMatchObject({ resultType: 'task', taskId: 'nas-a:5', status: 'working' });

      const done = await client.request({ method: 'tasks/get', params: { taskId: 'nas-a:5' } }, anyResult);
      expect(done).toMatchObject({ status: 'completed', result: { content: [{ type: 'text' }] } });
      expect(parseResults(done['result'] as CallToolResult)).toEqual([
        expect.objectContaining({ system: 'nas-a', status: 'SUCCESS', value: expect.objectContaining({ job_id: 5, job_state: 'SUCCESS' }) }),
      ]);
      await until(() => readFileSync(auditPath, 'utf8').includes('"execute"'));
      // When the job started, and when the task saw it end.
      await until(() => readAudit(auditPath).filter((e) => e.phase === 'execute').length === 2);
      expect(readAudit(auditPath).filter((e) => e.phase === 'execute')).toEqual([
        expect.objectContaining({ tool: 'pool_scrub_run', outcomes: [{ system: 'nas-a', outcome: 'ok' }] }),
        expect.objectContaining({ tool: 'pool_scrub_run', outcomes: [{ system: 'nas-a', outcome: 'ok' }] }),
      ]);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe('stdout purity (raw pipes)', () => {
  it('stdout carries nothing but JSON-RPC frames for the whole session, an elicitation exchange included', async () => {
    const { configPath } = writeConfig();
    const child = spawn(process.execPath, [fixture, '--config', configPath], {
      env: childEnv(),
    });
    const killer = setTimeout(() => child.kill('SIGKILL'), 25_000);
    const out: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    const stderr = collect(child.stderr);
    const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));
    const stdout = (): string => Buffer.concat(out).toString();
    // The complete frames so far; a trailing partial line is not one yet.
    type Frame = { id?: number | string; method?: string; result?: unknown };
    const frames = (): Frame[] =>
      stdout()
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line) as Frame);

    // Hand-rolled frames: this test must see the raw byte stream, which the
    // SDK transport would consume.
    const frame = (message: Record<string, unknown>): string => `${JSON.stringify(message)}\n`;
    await until(() => stderr.text().includes('serving nas-a'));
    child.stdin.write(
      frame({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: { elicitation: {} },
          clientInfo: { name: 'raw', version: '0' },
        },
      }),
    );
    child.stdin.write(frame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    child.stdin.write(frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    await until(() => stdout().includes('"id":2'));

    // A mutating call: the server asks over stdout, the client accepts, and
    // the call's result follows on the same pipe.
    child.stdin.write(
      frame({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'snapshots_create',
          arguments: { dataset: 'tank/data', name: 'before', systems: 'all' },
        },
      }),
    );
    await until(() => frames().some((f) => f.method === 'elicitation/create'));
    const request = frames().find((f) => f.method === 'elicitation/create');
    expect(request, stdout()).toBeDefined();
    child.stdin.write(
      frame({ jsonrpc: '2.0', id: request?.id, result: { action: 'accept', content: {} } }),
    );
    await until(() => frames().some((f) => f.id === 3 && f.result !== undefined));
    const called = frames().find((f) => f.id === 3 && f.result !== undefined);
    expect(JSON.stringify(called?.result)).toContain('tank/data@before');

    child.kill('SIGTERM');
    await exited;
    clearTimeout(killer);

    // THE tier-2 assertion: every stdout byte belongs to a JSON-RPC frame.
    // A single stray console.log would break every MCP client at once.
    const lines = stdout().split('\n');
    expect(lines.length).toBeGreaterThan(1);
    const last = lines.pop();
    expect(last).toBe(''); // stream ends with a newline-terminated frame
    for (const line of lines) {
      const message = JSON.parse(line) as { jsonrpc?: string };
      expect(message.jsonrpc, line).toBe('2.0');
    }
    // Every response, and the elicitation request, arrived through the pipe
    // we audited.
    expect(stdout()).toContain('"id":1');
    expect(stdout()).toContain('"id":2');
    expect(stdout()).toContain('"method":"elicitation/create"');
    expect(called).toBeDefined();
  }, 30_000);
});
