import {
  Client,
  InMemoryTransport,
  ProtocolError,
  type CallToolResult,
  type StandardSchemaV1,
} from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { TrueNasApiClient } from '@truenas/api-client';
import {
  ConfirmationService,
  Role,
  SystemRegistry,
  ToolCatalog,
  ToolExecutor,
  poolScrubRun,
  jobAbort,
  type AuditEvent,
  type MutatingTool,
  type SystemHandle,
  type SystemResult,
} from '@truenas/mcp-base';
import { firstValueFrom, of } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resultsBlock } from '../tests/helpers/results';
import { createServer } from '@/server';
import { TASK_POLL_INTERVAL_MS, TASKS_EXTENSION } from '@/tasks';

/** Takes any result as it is: these tests read the wire shape themselves. */
const anyResult: StandardSchemaV1<unknown, Record<string, unknown>> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) => ({ value: value as Record<string, unknown> }),
  },
};

const pool = { id: 1, name: 'tank', topology: { data: [] }, scan: null };

/** A system with one job, 77, a scrub unless said otherwise, whose state the test moves. */
function fakeSystem(started: { method: string; params: unknown[] } = { method: 'pool.scrub.scrub', params: ['tank', 'START'] }) {
  const job = { state: 'RUNNING' };
  const record = (state = job.state): Record<string, unknown> => ({
    id: 77,
    method: started.method,
    arguments: started.params,
    state,
    abortable: true,
    error: null,
    progress: { percent: 12, description: 'Scrubbing' },
    time_started: { $date: 1_756_000_000_000 },
    time_finished: state === 'RUNNING' ? null : { $date: 1_756_000_060_000 },
  });
  const call = vi.fn((method: string) => {
    if (method !== 'core.job_abort') throw new Error(`unexpected call ${method}`);
    job.state = 'ABORTED';
    return of(null);
  });
  const api = {
    query: vi.fn((method: string) => of(method === 'core.get_jobs' ? [record()] : [pool])),
    call,
    callAndGetJobId: vi.fn(() => of(77)),
    // A watch: the job ends within it, or is followed after an abort.
    trackJob: vi.fn(() => of(record(job.state === 'RUNNING' ? 'SUCCESS' : job.state))),
  };
  return { job, call, api, handle: { name: 'nas', client: { api } as unknown as TrueNasApiClient } as SystemHandle };
}

/** A cloud-sync-shaped tool: its jobs are ones `job_abort` aborts, which a scrub's are not. */
const syncRun: MutatingTool = {
  name: 'sync_run',
  description: 'runs a sync',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  singleSystem: true,
  plan: () => Promise.resolve([{ method: 'cloudsync.sync', params: [4], description: 'Run cloud sync 4.' }]),
  execute: () => Promise.resolve({ watched: true }),
  task: {
    method: 'cloudsync.sync',
    start: ({ system }) => firstValueFrom(system.client.api.callAndGetJobId('cloudsync.sync', [4])),
    finish: (_ctx, record) => Promise.resolve({ state: record['state'] }),
  },
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function connect(options: {
  tasks: boolean;
  system?: ReturnType<typeof fakeSystem>;
  manual?: boolean;
  allowlist?: string[];
  /** A client without elicitation, approving through the plan and token. */
  fallback?: boolean;
}) {
  const system = options.system ?? fakeSystem();
  const registry = new SystemRegistry();
  registry.add(system.handle);
  const catalog = new ToolCatalog();
  catalog.register(poolScrubRun);
  catalog.register(syncRun);
  catalog.register(jobAbort);
  const confirmations = new ConfirmationService();
  const audit: AuditEvent[] = [];
  const executor = new ToolExecutor({ catalog, registry, confirmations, audit: { record: (event) => void audit.push(event) } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const served = serveStdio(
    () =>
      createServer({
        catalog,
        executor,
        confirmations,
        ...(options.allowlist === undefined ? {} : { toolAllowlist: options.allowlist }),
        ...(options.fallback === true ? { requireElicitation: false } : {}),
      }),
    { transport: serverTransport },
  );
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    {
      capabilities: options.fallback === true ? {} : { elicitation: { form: {} } },
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      // Manual: the test sends each round itself.
      ...(options.manual === true ? { inputRequired: { autoFulfill: false } } : {}),
      ...(options.tasks
        ? { extensions: [{ id: TASKS_EXTENSION, setup: (ctx) => ctx.acceptResultType('tools/call', 'task') }] }
        : {}),
    },
  );
  if (options.fallback !== true) {
    client.setRequestHandler('elicitation/create', () => ({ action: 'accept' as const, content: {} }));
  }
  await client.connect(clientTransport);
  closers.push(async () => {
    await client.close();
    await served.close();
  });
  const request = (method: string, params: Record<string, unknown>) =>
    client.request({ method, params }, anyResult);
  const scrub = () => request('tools/call', { name: 'pool_scrub_run', arguments: { pool: 'tank', action: 'START' } });
  const sync = () => request('tools/call', { name: 'sync_run', arguments: {} });
  return { client, request, scrub, sync, system, audit };
}

function results(result: unknown): SystemResult<unknown>[] {
  const content = (result as CallToolResult).content[0] as { text: string };
  return JSON.parse(resultsBlock(content.text).json) as SystemResult<unknown>[];
}

describe('the Tasks extension, on revision 2026-07-28', () => {
  it('advertises the extension', async () => {
    const { client } = await connect({ tasks: true });
    const capabilities = client.getServerCapabilities() as { extensions?: Record<string, unknown> } | undefined;
    expect(capabilities?.extensions).toEqual({ [TASKS_EXTENSION]: {} });
  });

  it('answers an approved scrub with a task once the job is named, then completes it with the watch\'s result', async () => {
    const { request, scrub, system } = await connect({ tasks: true });
    const started = await scrub();
    expect(started).toMatchObject({
      resultType: 'task',
      taskId: 'nas:77',
      status: 'working',
      ttlMs: null,
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
    });
    expect(system.api.trackJob).not.toHaveBeenCalled();

    expect(await request('tasks/get', { taskId: 'nas:77' })).toMatchObject({
      taskId: 'nas:77',
      status: 'working',
      statusMessage: 'Scrubbing (12%)',
      // When the task was issued, on every answer.
      createdAt: started['createdAt'],
    });

    system.job.state = 'SUCCESS';
    const done = await request('tasks/get', { taskId: 'nas:77' });
    expect(done).toMatchObject({ status: 'completed', result: { content: [{ type: 'text' }] } });
    expect((done['result'] as CallToolResult).isError).toBeUndefined();

    const watched = await connect({ tasks: false, system: fakeSystem() });
    expect(results(done['result'])).toEqual(results(await watched.scrub()));
  });

  it('answers the confirmed call of the plan-and-token fallback with a task', async () => {
    const { request, system } = await connect({ tasks: true, fallback: true });
    const params = { name: 'pool_scrub_run', arguments: { pool: 'tank', action: 'START' } };
    const planned = (await request('tools/call', params)) as CallToolResult;
    const token = /Confirmation token \(single-use, expires\): (\S+)/.exec((planned.content[0] as { text: string }).text)?.[1];
    expect(token).toBeTruthy();
    expect(system.api.callAndGetJobId).not.toHaveBeenCalled();
    const confirmed = { ...params, arguments: { ...params.arguments, confirmation_token: token } };
    expect(await request('tools/call', confirmed)).toMatchObject({ resultType: 'task', taskId: 'nas:77', status: 'working' });
  });

  it('completes a failed job as an error result carrying its error', async () => {
    const { request, scrub, system } = await connect({ tasks: true });
    await scrub();
    system.job.state = 'FAILED';
    const done = await request('tasks/get', { taskId: 'nas:77' });
    expect(done).toMatchObject({ status: 'completed', result: { isError: true } });
    expect(results(done['result'])[0]).toMatchObject({ jobFailures: ['Job 77 ended FAILED'] });
  });

  it('cancels by aborting the job as job_abort does, and then reads it as cancelled', async () => {
    const system = fakeSystem({ method: 'cloudsync.sync', params: [4] });
    const { request, sync, audit } = await connect({ tasks: true, system });
    expect(await sync()).toMatchObject({ resultType: 'task', taskId: 'nas:77' });
    await request('tasks/cancel', { taskId: 'nas:77' });
    expect(system.call).toHaveBeenCalledWith('core.job_abort', [77]);
    expect(await request('tasks/get', { taskId: 'nas:77' })).toMatchObject({ status: 'cancelled' });
    expect(audit.at(-1)).toMatchObject({ tool: 'job_abort', phase: 'execute', args: { id: 77 } });
  });

  it('refuses to cancel where job_abort is not offered, sending nothing', async () => {
    const system = fakeSystem({ method: 'cloudsync.sync', params: [4] });
    const { request, sync } = await connect({ tasks: true, system, allowlist: ['sync_run'] });
    await sync();
    await expect(request('tasks/cancel', { taskId: 'nas:77' })).rejects.toThrow(/"job_abort" is not in this server's "tools" allowlist/);
    expect(system.call).not.toHaveBeenCalled();
  });

  it("refuses to cancel a job job_abort does not abort, sending nothing", async () => {
    const { request, scrub, system } = await connect({ tasks: true });
    await scrub();
    await expect(request('tasks/cancel', { taskId: 'nas:77' })).rejects.toThrow(/which this tool does not abort/);
    expect(system.call).not.toHaveBeenCalled();
    expect(await request('tasks/get', { taskId: 'nas:77' })).toMatchObject({ status: 'working' });
  });

  it('refuses a task id it did not issue, and a job the system no longer holds, with -32602', async () => {
    const system = fakeSystem();
    const { request, scrub } = await connect({ tasks: true, system });
    for (const taskId of ['nope', 'other:77', 'nas:77']) {
      await expect(request('tasks/get', { taskId })).rejects.toMatchObject({ code: -32602 });
    }
    await scrub();
    system.api.query.mockReturnValue(of([]));
    await expect(request('tasks/get', { taskId: 'nas:77' })).rejects.toBeInstanceOf(ProtocolError);
  });

  it('runs an approval once: the same accepted round sent again executes nothing', async () => {
    const { client, system } = await connect({ tasks: false, manual: true });
    const params = { name: 'pool_scrub_run', arguments: { pool: 'tank', action: 'START' } };
    const asked = await client.request({ method: 'tools/call', params }, anyResult, { allowInputRequired: true });
    expect(asked).toMatchObject({ resultType: 'input_required', inputRequests: { approve: expect.anything() } });
    const answer = {
      ...params,
      inputResponses: { approve: { action: 'accept', content: {} } },
      requestState: asked['requestState'],
    };
    const first = await client.request({ method: 'tools/call', params: answer }, anyResult);
    expect(results(first)[0]).toMatchObject({ status: 'SUCCESS' });
    const again = (await client.request({ method: 'tools/call', params: answer }, anyResult)) as CallToolResult;
    expect(again.isError).toBe(true);
    expect((again.content[0] as { text: string }).text).toContain('already been answered');
    expect(system.api.callAndGetJobId).toHaveBeenCalledTimes(1);
  });

  it('watches as before for a client that does not declare the extension', async () => {
    const { scrub, system } = await connect({ tasks: false });
    const result = await scrub();
    expect(result['resultType']).not.toBe('task');
    expect(system.api.trackJob).toHaveBeenCalledWith(77);
    expect(results(result)[0]).toMatchObject({ status: 'SUCCESS', value: { ended: true, job_state: 'SUCCESS' } });
  });
});
