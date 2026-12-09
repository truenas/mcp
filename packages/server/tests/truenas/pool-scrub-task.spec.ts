import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, type CallToolResult, type StandardSchemaV1 } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { resultsBlock } from '../helpers/results';
import { readTarget } from './environment';
import { useJourney } from './journey';
import { needs } from './needs';
import { childEnv, collect, distCli, SYSTEM, writeConfig } from './session';

/**
 * Tier 4, the MCP Tasks extension on a real TrueNAS: a client on revision
 * 2026-07-28 that declares the extension starts a scrub on the test pool,
 * approves it by elicitation, gets a task back, and follows it with
 * `tasks/get` until the job ends. Teardown stops a scrub still under way.
 */

const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
const POLL_MS = 2_000;
const LIMIT_MS = 10 * 60_000;

/** Takes any result as it is: the spec reads the task's wire shape itself. */
const anyResult: StandardSchemaV1<unknown, Record<string, unknown>> = {
  '~standard': { version: 1, vendor: 'tier4', validate: (value) => ({ value: value as Record<string, unknown> }) },
};

needs('pool').describe('pool_scrub_run as a task on a real TrueNAS system', () => {
  const journey = useJourney();
  journey.created({
    what: `a scrub of pool ${journey.pool} under way`,
    async remove(admin) {
      if ((await admin.scrubUnderWay(journey.pool)) !== null) {
        await admin.stopScrub(journey.pool);
      }
    },
    exists: async (admin) => (await admin.scrubUnderWay(journey.pool)) !== null,
  });

  let dir = '';
  let client: Client | undefined;
  let stderr: { text(): string } = { text: () => '' };

  beforeAll(async () => {
    const read = readTarget();
    if (!('target' in read)) throw new Error('unreachable: the describe skips without a target');
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-task-'));
    const configPath = join(dir, 'config.json');
    writeConfig(configPath, read.target, join(dir, 'audit.jsonl'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [distCli, '--config', configPath],
      env: childEnv(),
      stderr: 'pipe',
    });
    stderr = collect(transport.stderr);
    client = new Client(
      { name: 'tier4-tasks', version: '0.0.0' },
      {
        capabilities: { elicitation: { form: {} } },
        versionNegotiation: { mode: { pin: '2026-07-28' } },
        extensions: [{ id: TASKS_EXTENSION, setup: (ctx) => ctx.acceptResultType('tools/call', 'task') }],
      },
    );
    client.setRequestHandler('elicitation/create', () => ({ action: 'accept', content: {} }));
    await client.connect(transport);
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
  });

  it('starts a scrub as a task and follows it to completion', async () => {
    const session = client as Client;
    const started = await session.request(
      { method: 'tools/call', params: { name: 'pool_scrub_run', arguments: { pool: journey.pool, action: 'START' } } },
      anyResult,
    );
    expect(started, stderr.text()).toMatchObject({ resultType: 'task', status: 'working', ttlMs: null });
    const taskId = started['taskId'] as string;
    expect(taskId).toMatch(new RegExp(`^${SYSTEM}:[0-9]+$`));

    let task = started;
    for (const deadline = Date.now() + LIMIT_MS; task['status'] === 'working' && Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      task = await session.request({ method: 'tasks/get', params: { taskId } }, anyResult);
    }
    expect(task, stderr.text()).toMatchObject({ taskId, status: 'completed' });
    const result = task['result'] as CallToolResult;
    expect(result.isError).toBeUndefined();
    const text = (result.content[0] as { text: string }).text;
    const [row] = JSON.parse(resultsBlock(text).json) as { status: string; value: Record<string, unknown> }[];
    expect(row).toMatchObject({
      status: 'SUCCESS',
      value: { pool: journey.pool, action: 'START', ended: true, succeeded: true, scrub_lookup: 'FOUND' },
    });
    expect(`${SYSTEM}:${String(row?.value['job_id'])}`).toBe(taskId);
  }, LIMIT_MS + 60_000);
});
