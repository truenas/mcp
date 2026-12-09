import { describe, expect, it, vi } from 'vitest';
import { TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom, Observable, of, throwError } from 'rxjs';
import { ToolCatalog } from '@/catalog/catalog';
import { MutatingTool, SystemHandle } from '@/catalog/tool';
import { ConfirmationService, planKey } from '@/execution/confirmation';
import { ToolExecutor } from '@/execution/executor';
import { jobTaskId, parseJobTaskId, progressText } from '@/execution/job-tasks';
import { AuditEvent, Role } from '@/interfaces';
import { SystemRegistry } from '@/registry/system-registry';
import { jobAbort } from '@/tools/tasks';

/** A job as `core.get_jobs` lists it. */
const job = (state: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 41,
  method: 'thing.run',
  arguments: ['tank'],
  state,
  error: null,
  progress: { percent: 40, description: 'Reading blocks' },
  ...over,
});

function setup(options: { jobs?: unknown[] | Error; role?: Role; abort?: Error } = {}) {
  const call = vi.fn((method: string): Observable<unknown> => {
    if (method === 'core.job_abort') {
      return options.abort === undefined ? of(null) : throwError(() => options.abort);
    }
    const jobs = options.jobs ?? [job('RUNNING')];
    return jobs instanceof Error ? throwError(() => jobs) : of(jobs);
  });
  const callAndGetJobId = vi.fn(() => of(41));
  const registry = new SystemRegistry();
  registry.add({ name: 'nas', client: { api: { call, callAndGetJobId } } as unknown as TrueNasApiClient } as SystemHandle);
  registry.add({ name: 'other', client: {} as TrueNasApiClient } as SystemHandle);

  const execute = vi.fn(async () => ({ watched: true }));
  const finish = vi.fn(async (_ctx: unknown, record: Record<string, unknown>) => ({
    finished: record['state'],
  }));
  const tool: MutatingTool = {
    name: 'thing_run',
    description: 'test',
    resultGuidance: 'read it so',
    inputSchema: { type: 'object', properties: {} },
    requiredRole: Role.Full,
    mutating: true,
    destructiveness: 'reversible',
    plan: async () => [{ method: 'thing.run', params: [], description: 'run' }],
    execute,
    task: {
      method: 'thing.run',
      start: async ({ system }) => firstValueFrom(system.client.api.callAndGetJobId('pool.scrub.scrub', ['tank', 'START'])),
      finish,
    },
  };
  const catalog = new ToolCatalog();
  catalog.register(tool);
  catalog.register(jobAbort);
  const confirmations = new ConfirmationService();
  const events: AuditEvent[] = [];
  const executor = new ToolExecutor({
    catalog,
    registry,
    confirmations,
    audit: { record: (event) => void events.push(event) },
    now: () => 1,
    ...(options.role === undefined ? {} : { roleMapper: { roleFor: async () => options.role as Role } }),
  });
  const confirmed = (systems: string[] = ['nas']): Record<string, unknown> => ({
    systems,
    confirmation_token: confirmations.mint(planKey({ tool: 'thing_run', args: {}, systems: [...systems].sort() })),
  });
  return { executor, events, call, callAndGetJobId, execute, finish, confirmed };
}

const ref = { system: 'nas', jobId: 41 };

describe('task ids', () => {
  it('are the system and the job id, and read back', () => {
    expect(jobTaskId(ref)).toBe('nas:41');
    expect(parseJobTaskId('nas:41')).toEqual(ref);
    expect(parseJobTaskId('a:b:7')).toEqual({ system: 'a:b', jobId: 7 });
  });

  it('refuses anything else', () => {
    for (const id of ['nas', ':41', 'nas:', 'nas:4x', 'nas:-1', 'nas:1.5']) {
      expect(parseJobTaskId(id)).toBeNull();
    }
  });
});

describe('progressText', () => {
  it('is the description and the percentage, either alone, or null', () => {
    expect(progressText(job('RUNNING'))).toBe('Reading blocks (40%)');
    expect(progressText({ progress: { description: 'x' } })).toBe('x');
    expect(progressText({ progress: { percent: 12.6 } })).toBe('13%');
    expect(progressText({ progress: null })).toBeNull();
  });
});

describe('ToolExecutor — tasks', () => {
  it('starts the job instead of watching it where asked, and audits the execute', async () => {
    const { executor, events, execute, confirmed } = setup();
    expect(await executor.execute('thing_run', confirmed(), { asTask: true })).toEqual({
      type: 'TASK',
      tool: 'thing_run',
      task: ref,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(events.map((event) => [event.tool, event.phase, event.outcomes])).toEqual([
      ['thing_run', 'execute', [{ system: 'nas', outcome: 'ok' }]],
    ]);
  });

  it('watches as before where not asked', async () => {
    const { executor, execute, confirmed } = setup();
    expect(await executor.execute('thing_run', confirmed())).toMatchObject({ type: 'RESULTS' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('watches a call over more than one system, since a task names one', async () => {
    const { executor, execute, confirmed } = setup();
    const outcome = await executor.execute('thing_run', confirmed(['nas', 'other']), { asTask: true });
    expect(outcome.type).toBe('RESULTS');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('still plans a call without a token, task or not', async () => {
    const { executor } = setup();
    expect((await executor.execute('thing_run', { systems: 'nas' }, { asTask: true })).type).toBe('PLAN');
  });

  it('reports a start that failed as the tool result', async () => {
    const { executor, callAndGetJobId, confirmed } = setup();
    callAndGetJobId.mockReturnValue(throwError(() => new Error('refused')));
    expect(await executor.execute('thing_run', confirmed(), { asTask: true })).toMatchObject({
      type: 'RESULTS',
      results: [{ system: 'nas', status: 'ERROR', error: { message: 'refused' } }],
    });
  });

  it('reads a running job as working, with its progress', async () => {
    const { executor, call, finish } = setup();
    expect(await executor.taskState(ref)).toEqual({
      status: 'working',
      tool: 'thing_run',
      startedAt: null,
      message: 'Reading blocks (40%)',
    });
    expect(call).toHaveBeenCalledWith('core.get_jobs', [[['id', '=', 41]]]);
    expect(finish).not.toHaveBeenCalled();
  });

  it('reads a waiting job, and a state it does not know, as working', async () => {
    for (const state of ['WAITING', 'PAUSED_SOMEHOW']) {
      expect((await setup({ jobs: [job(state)] }).executor.taskState(ref)).status).toBe('working');
    }
  });

  it('finishes an ended job through its tool, with the guidance once', async () => {
    const { executor, finish } = setup({ jobs: [job('SUCCESS')] });
    expect(await executor.taskState(ref)).toEqual({
      status: 'completed',
      tool: 'thing_run',
      startedAt: null,
      failed: false,
      outcome: {
        type: 'RESULTS',
        tool: 'thing_run',
        results: [{ system: 'nas', status: 'SUCCESS', value: { finished: 'SUCCESS' } }],
        guidance: 'read it so',
      },
    });
    expect(finish.mock.calls[0]?.[1]).toEqual(job('SUCCESS'));
    expect((await executor.taskState(ref)).status).toBe('completed');
  });

  it('reads FINISHED as completed too', async () => {
    expect(await setup({ jobs: [job('FINISHED')] }).executor.taskState(ref)).toMatchObject({
      status: 'completed',
      failed: false,
    });
  });

  it('completes a failed job as failed, carrying its error', async () => {
    const { executor } = setup({ jobs: [job('FAILED', { error: 'disk gone' })] });
    expect(await executor.taskState(ref)).toMatchObject({
      status: 'completed',
      failed: true,
      outcome: { results: [{ status: 'SUCCESS', jobFailures: ['Job 41 ended FAILED: disk gone'] }] },
    });
  });

  it('completes as failed where the tool could not build the result', async () => {
    const { executor, finish } = setup({ jobs: [job('SUCCESS')] });
    finish.mockRejectedValue(new Error('bad arguments'));
    expect(await executor.taskState(ref)).toMatchObject({
      status: 'completed',
      failed: true,
      outcome: { results: [{ status: 'ERROR', error: { message: 'bad arguments' } }] },
    });
  });

  it('reads an aborted job as cancelled', async () => {
    expect(await setup({ jobs: [job('ABORTED')] }).executor.taskState(ref)).toEqual({
      status: 'cancelled',
      tool: 'thing_run',
      startedAt: null,
    });
  });

  it('reports when the job started', async () => {
    const started = job('RUNNING', { time_started: { $date: 1_756_000_000_000 } });
    expect(await setup({ jobs: [started] }).executor.taskState(ref)).toMatchObject({
      startedAt: '2025-08-24T01:46:40.000Z',
    });
  });

  it('knows no task on a system it does not have, a job the system does not list, or a job no tool starts', async () => {
    expect(await setup().executor.taskState({ system: 'gone', jobId: 41 })).toMatchObject({ status: 'unknown' });
    expect(await setup().executor.taskState({ system: 'all', jobId: 41 })).toMatchObject({ status: 'unknown' });
    expect(await setup({ jobs: [job('RUNNING', { id: 40 })] }).executor.taskState(ref)).toEqual({
      status: 'unknown',
      message: 'No task nas:41: the system no longer lists job 41',
    });
    expect(await setup({ jobs: [job('RUNNING', { method: 'other.run' })] }).executor.taskState(ref)).toEqual({
      status: 'unknown',
      message: 'No task nas:41: job 41 is not one a tool here starts',
    });
  });

  it("knows no task where the system's role does not allow its tool", async () => {
    expect(await setup({ role: Role.ReadOnly }).executor.taskState(ref)).toMatchObject({
      status: 'unknown',
      message: expect.stringContaining('requires role "full"'),
    });
  });

  it('reports a failed read as still working, since nothing ended', async () => {
    expect(await setup({ jobs: new Error('socket closed') }).executor.taskState(ref)).toEqual({
      status: 'working',
      tool: null,
      startedAt: null,
      message: 'The job could not be read just now: socket closed',
    });
  });

  it("cancels by aborting the job, audited as job_abort's execute", async () => {
    const { executor, call, events } = setup();
    call.mockImplementation((method: string) =>
      of(method === 'core.job_abort' ? null : [job(call.mock.calls.length > 2 ? 'ABORTED' : 'RUNNING')]),
    );
    expect(await executor.cancelTask(ref)).toMatchObject({ status: 'cancelled' });
    expect(call).toHaveBeenCalledWith('core.job_abort', [41]);
    expect(events).toEqual([
      expect.objectContaining({ tool: 'job_abort', phase: 'execute', args: { id: 41 }, outcomes: [{ system: 'nas', outcome: 'ok' }] }),
    ]);
  });

  it('sends nothing to a job that has already ended', async () => {
    const { executor, call } = setup({ jobs: [job('SUCCESS')] });
    expect((await executor.cancelTask(ref)).status).toBe('completed');
    expect(call).not.toHaveBeenCalledWith('core.job_abort', [41]);
  });

  it('throws where the abort is refused, after auditing it', async () => {
    const { executor, events } = setup({ abort: new Error('not abortable') });
    await expect(executor.cancelTask(ref)).rejects.toThrow('not abortable');
    expect(events[0]?.outcomes).toEqual([{ system: 'nas', outcome: 'not abortable' }]);
  });

  it('cancels nothing it knows no task for', async () => {
    const { executor, call } = setup({ role: Role.ReadOnly });
    expect((await executor.cancelTask(ref)).status).toBe('unknown');
    expect(call).not.toHaveBeenCalledWith('core.job_abort', [41]);
  });
});
