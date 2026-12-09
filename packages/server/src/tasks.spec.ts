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
  SystemRegistry,
  ToolCatalog,
  ToolExecutor,
  poolScrubRun,
  jobAbort,
  type AuditEvent,
  type SystemHandle,
  type SystemResult,
} from '@truenas/mcp-base';
import { of } from 'rxjs';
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

/** A system with one scrub job, 77, whose state the test moves. */
function fakeSystem() {
  const job = { state: 'RUNNING' };
  const record = (state = job.state): Record<string, unknown> => ({
    id: 77,
    method: 'pool.scrub.scrub',
    arguments: ['tank', 'START'],
    state,
    error: null,
    progress: { percent: 12, description: 'Scrubbing' },
    time_started: { $date: 1_756_000_000_000 },
    time_finished: state === 'RUNNING' ? null : { $date: 1_756_000_060_000 },
  });
  const call = vi.fn((method: string) => {
    if (method === 'core.job_abort') {
      job.state = 'ABORTED';
      return of(null);
    }
    return of([record()]);
  });
  const api = {
    query: vi.fn(() => of([pool])),
    call,
    callAndGetJobId: vi.fn(() => of(77)),
    // The watch a client without the extension gets: the job ends within it.
    trackJob: vi.fn(() => of(record('SUCCESS'))),
  };
  return { job, call, api, handle: { name: 'nas', client: { api } as unknown as TrueNasApiClient } as SystemHandle };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function connect(options: { tasks: boolean; system?: ReturnType<typeof fakeSystem> }) {
  const system = options.system ?? fakeSystem();
  const registry = new SystemRegistry();
  registry.add(system.handle);
  const catalog = new ToolCatalog();
  catalog.register(poolScrubRun);
  catalog.register(jobAbort);
  const confirmations = new ConfirmationService();
  const audit: AuditEvent[] = [];
  const executor = new ToolExecutor({ catalog, registry, confirmations, audit: { record: (event) => void audit.push(event) } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const served = serveStdio(() => createServer({ catalog, executor, confirmations }), { transport: serverTransport });
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      ...(options.tasks
        ? { extensions: [{ id: TASKS_EXTENSION, setup: (ctx) => ctx.acceptResultType('tools/call', 'task') }] }
        : {}),
    },
  );
  client.setRequestHandler('elicitation/create', () => ({ action: 'accept' as const, content: {} }));
  await client.connect(clientTransport);
  closers.push(async () => {
    await client.close();
    await served.close();
  });
  const request = (method: string, params: Record<string, unknown>) =>
    client.request({ method, params }, anyResult);
  const scrub = () => request('tools/call', { name: 'pool_scrub_run', arguments: { pool: 'tank', action: 'START' } });
  return { client, request, scrub, system, audit };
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
      createdAt: '2025-08-24T01:46:40.000Z',
    });

    system.job.state = 'SUCCESS';
    const done = await request('tasks/get', { taskId: 'nas:77' });
    expect(done).toMatchObject({ status: 'completed', result: { content: [{ type: 'text' }] } });
    expect((done['result'] as CallToolResult).isError).toBeUndefined();

    const watched = await connect({ tasks: false, system: fakeSystem() });
    expect(results(done['result'])).toEqual(results(await watched.scrub()));
  });

  it('completes a failed job as an error result carrying its error', async () => {
    const { request, scrub, system } = await connect({ tasks: true });
    await scrub();
    system.job.state = 'FAILED';
    const done = await request('tasks/get', { taskId: 'nas:77' });
    expect(done).toMatchObject({ status: 'completed', result: { isError: true } });
    expect(results(done['result'])[0]).toMatchObject({ jobFailures: ['Job 77 ended FAILED'] });
  });

  it('cancels by aborting the job, and then reads it as cancelled', async () => {
    const { request, scrub, system, audit } = await connect({ tasks: true });
    await scrub();
    expect(await request('tasks/cancel', { taskId: 'nas:77' })).toMatchObject({});
    expect(system.call).toHaveBeenCalledWith('core.job_abort', [77]);
    expect(await request('tasks/get', { taskId: 'nas:77' })).toMatchObject({ status: 'cancelled' });
    expect(audit.at(-1)).toMatchObject({ tool: 'job_abort', phase: 'execute', args: { id: 77 } });
  });

  it('refuses a task id it did not issue, and a job it no longer holds, with -32602', async () => {
    const system = fakeSystem();
    const { request } = await connect({ tasks: true, system });
    for (const taskId of ['nope', 'other:77']) {
      await expect(request('tasks/get', { taskId })).rejects.toMatchObject({ code: -32602 });
    }
    system.call.mockReturnValue(of([]));
    await expect(request('tasks/get', { taskId: 'nas:77' })).rejects.toBeInstanceOf(ProtocolError);
  });

  it('watches as before for a client that does not declare the extension', async () => {
    const { scrub, system } = await connect({ tasks: false });
    const result = await scrub();
    expect(result['resultType']).not.toBe('task');
    expect(system.api.trackJob).toHaveBeenCalledWith(77);
    expect(results(result)[0]).toMatchObject({ status: 'SUCCESS', value: { ended: true, job_state: 'SUCCESS' } });
  });
});
