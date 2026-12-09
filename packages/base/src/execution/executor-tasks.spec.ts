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

/** A job as `core.get_jobs` lists it: a cloud sync, which `job_abort` aborts. */
const job = (state: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 41,
  method: 'cloudsync.sync',
  arguments: [4],
  state,
  abortable: true,
  error: null,
  progress: { percent: 40, description: 'Reading blocks' },
  ...over,
});

interface Options {
  jobs?: unknown[] | Error;
  /** Read on each call, so a test can change it. */
  roles?: { role: Role };
  abort?: Error;
  /** Leave `job_abort` out of the catalog. */
  noAbort?: boolean;
}

function setup(options: Options = {}) {
  let jobs = options.jobs;
  const query = vi.fn((): Observable<unknown> => {
    const listed = jobs ?? [job('RUNNING')];
    return listed instanceof Error ? throwError(() => listed) : of(listed);
  });
  const call = vi.fn((): Observable<unknown> => {
    if (options.abort !== undefined) return throwError(() => options.abort);
    jobs = [job('ABORTED')];
    return of(null);
  });
  const callAndGetJobId = vi.fn((): Observable<number> => of(41));
  const trackJob = vi.fn(() => of(job('ABORTED')));
  const registry = new SystemRegistry();
  const api = { query, call, callAndGetJobId, trackJob };
  registry.add({ name: 'nas', client: { api } as unknown as TrueNasApiClient } as SystemHandle);
  registry.add({ name: 'other', client: { api } as unknown as TrueNasApiClient } as SystemHandle);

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
    plan: async () => [{ method: 'cloudsync.sync', params: [], description: 'run' }],
    execute,
    task: {
      method: 'cloudsync.sync',
      start: async ({ system }) => firstValueFrom(system.client.api.callAndGetJobId('cloudsync.sync', [4])),
      finish,
    },
  };
  const catalog = new ToolCatalog();
  catalog.register(tool);
  if (options.noAbort !== true) catalog.register(jobAbort);
  const confirmations = new ConfirmationService();
  const events: AuditEvent[] = [];
  const executor = new ToolExecutor({
    catalog,
    registry,
    confirmations,
    audit: { record: (event) => void events.push(event) },
    now: () => 1,
    ...(options.roles === undefined ? {} : { roleMapper: { roleFor: async () => (options.roles as { role: Role }).role } }),
  });
  const confirmed = (systems: string[] = ['nas']): Record<string, unknown> => ({
    systems,
    confirmation_token: confirmations.mint(planKey({ tool: 'thing_run', args: {}, systems: [...systems].sort() })),
  });
  /** Starts the task the way a confirmed call does, so the executor answers for it. */
  const issue = async (): Promise<void> => {
    expect((await executor.execute('thing_run', confirmed(), { asTask: true })).type).toBe('TASK');
  };
  /** What the system lists from now on. */
  const list = (listed: unknown[]): void => {
    jobs = listed;
  };
  return { executor, events, query, call, callAndGetJobId, execute, finish, confirmed, issue, list };
}

/** A set-up executor that has issued the task. */
async function issued(options: Options = {}) {
  const set = setup(options);
  await set.issue();
  set.events.length = 0;
  return set;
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

describe('ToolExecutor — starting a task', () => {
  it('starts the job instead of watching it where asked, and audits the execute', async () => {
    const { executor, events, execute, confirmed } = setup();
    expect(await executor.execute('thing_run', confirmed(), { asTask: true })).toEqual({
      type: 'TASK',
      tool: 'thing_run',
      task: ref,
      createdAt: '1970-01-01T00:00:00.001Z',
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

  it('reports a start that failed as the tool result, and issues no task', async () => {
    const { executor, callAndGetJobId, confirmed } = setup();
    callAndGetJobId.mockReturnValue(throwError(() => new Error('refused')));
    expect(await executor.execute('thing_run', confirmed(), { asTask: true })).toMatchObject({
      type: 'RESULTS',
      results: [{ system: 'nas', status: 'ERROR', error: { message: 'refused' } }],
    });
    expect(await executor.taskState(ref)).toMatchObject({ status: 'unknown' });
  });
});

/** When the test executor, whose clock reads 1, issued the task. */
const CREATED = '1970-01-01T00:00:00.001Z';

describe('ToolExecutor — reading a task', () => {
  it('reads a running job as working, with its progress', async () => {
    const { executor, query, finish } = await issued();
    expect(await executor.taskState(ref)).toEqual({
      status: 'working',
      tool: 'thing_run',
      createdAt: CREATED,
      message: 'Reading blocks (40%)',
    });
    expect(query).toHaveBeenCalledWith('core.get_jobs', [['id', '=', 41]]);
    expect(finish).not.toHaveBeenCalled();
  });

  it('reads a waiting job, and a state it does not know, as working', async () => {
    for (const state of ['WAITING', 'PAUSED_SOMEHOW']) {
      expect((await (await issued({ jobs: [job(state)] })).executor.taskState(ref)).status).toBe('working');
    }
  });

  it('finishes an ended job through its tool, with the guidance once', async () => {
    const { executor, finish } = await issued({ jobs: [job('SUCCESS')] });
    expect(await executor.taskState(ref)).toEqual({
      status: 'completed',
      tool: 'thing_run',
      createdAt: CREATED,
      failed: false,
      outcome: {
        type: 'RESULTS',
        tool: 'thing_run',
        results: [{ system: 'nas', status: 'SUCCESS', value: { finished: 'SUCCESS' } }],
        guidance: 'read it so',
      },
    });
    expect(finish.mock.calls[0]?.[1]).toEqual(job('SUCCESS'));
    const again = await executor.taskState(ref);
    expect(again.status === 'completed' && 'guidance' in again.outcome).toBe(false);
  });

  it('reads FINISHED as completed too', async () => {
    expect(await (await issued({ jobs: [job('FINISHED')] })).executor.taskState(ref)).toMatchObject({
      status: 'completed',
      failed: false,
    });
  });

  it('completes a failed job as failed, carrying its error, and audits how it ended once', async () => {
    const { executor, events } = await issued({ jobs: [job('FAILED', { error: 'disk gone' })] });
    expect(await executor.taskState(ref)).toMatchObject({
      status: 'completed',
      failed: true,
      outcome: { results: [{ status: 'SUCCESS', jobFailures: ['Job 41 ended FAILED: disk gone'] }] },
    });
    await executor.taskState(ref);
    expect(events.map((event) => [event.tool, event.phase, event.outcomes])).toEqual([
      ['thing_run', 'execute', [{ system: 'nas', outcome: 'Job 41 ended FAILED: disk gone' }]],
    ]);
  });

  it('completes as failed where the tool could not build the result', async () => {
    const { executor, finish } = await issued({ jobs: [job('SUCCESS')] });
    finish.mockRejectedValue(new Error('bad arguments'));
    expect(await executor.taskState(ref)).toMatchObject({
      status: 'completed',
      failed: true,
      outcome: { results: [{ status: 'ERROR', error: { message: 'bad arguments' } }] },
    });
  });

  it('reads an aborted job as cancelled', async () => {
    expect(await (await issued({ jobs: [job('ABORTED')] })).executor.taskState(ref)).toEqual({
      status: 'cancelled',
      tool: 'thing_run',
      createdAt: CREATED,
    });
  });

  it('knows no task it did not start, whatever the system lists, and reads nothing for it', async () => {
    const { executor, query } = setup();
    expect(await executor.taskState(ref)).toEqual({
      status: 'unknown',
      message: 'No task nas:41: this server did not issue it',
    });
    expect(await executor.taskState({ system: 'nas', jobId: 40 })).toMatchObject({ status: 'unknown' });
    expect(query).not.toHaveBeenCalled();
  });

  it('knows no task whose job the system no longer lists, or lists as running another method', async () => {
    const gone = { status: 'unknown', message: 'No task nas:41: the system no longer lists the job this task started' };
    for (const listed of [[job('RUNNING', { id: 40 })], [job('RUNNING', { method: 'other.run' })]]) {
      const set = await issued();
      set.list(listed);
      expect(await set.executor.taskState(ref)).toEqual(gone);
    }
  });

  it('takes no job that holds the id after a middleware restart for the one it started', async () => {
    const set = await issued({ jobs: [job('RUNNING', { time_started: { $date: 1_756_000_000_000 } })] });
    expect((await set.executor.taskState(ref)).status).toBe('working');
    set.list([job('RUNNING', { time_started: { $date: 1_757_000_000_000 } })]);
    expect(await set.executor.taskState(ref)).toMatchObject({ status: 'unknown' });
  });

  it("knows no task where the system's role no longer allows its tool", async () => {
    const roles = { role: Role.Full };
    const { executor } = await issued({ roles });
    roles.role = Role.ReadOnly;
    expect(await executor.taskState(ref)).toMatchObject({
      status: 'unknown',
      message: expect.stringContaining('requires role "full"'),
    });
  });

  it('reports a failed read as still working, since nothing ended', async () => {
    const set = await issued();
    set.query.mockReturnValue(throwError(() => new Error('socket closed')));
    expect(await set.executor.taskState(ref)).toEqual({
      status: 'working',
      tool: 'thing_run',
      createdAt: CREATED,
      message: 'The job could not be read just now: socket closed',
    });
  });

  it('still issues the task where the read just after the start fails', async () => {
    const set = setup();
    set.query.mockReturnValueOnce(throwError(() => new Error('socket closed')));
    await set.issue();
    expect((await set.executor.taskState(ref)).status).toBe('working');
  });
});

describe('ToolExecutor — cancelling a task', () => {
  it("cancels through job_abort's execute, audited as it", async () => {
    const { executor, call, events } = await issued();
    expect(await executor.cancelTask(ref)).toMatchObject({ status: 'cancelled' });
    expect(call).toHaveBeenCalledWith('core.job_abort', [41]);
    expect(events).toEqual([
      expect.objectContaining({
        tool: 'job_abort',
        phase: 'execute',
        args: { id: 41 },
        outcomes: [{ system: 'nas', outcome: 'ok' }],
      }),
    ]);
  });

  it('refuses, sending nothing, a job job_abort does not abort', async () => {
    const { executor, call, events } = await issued({ jobs: [job('RUNNING', { abortable: false })] });
    await expect(executor.cancelTask(ref)).rejects.toThrow('reports itself as not abortable');
    expect(call).not.toHaveBeenCalled();
    expect(events).toEqual([expect.objectContaining({ tool: 'job_abort', phase: 'execute' })]);
  });

  it('sends nothing to a job that has already ended', async () => {
    const { executor, call } = await issued({ jobs: [job('SUCCESS')] });
    expect((await executor.cancelTask(ref)).status).toBe('completed');
    expect(call).not.toHaveBeenCalled();
  });

  it('reports the job still working where core.job_abort rejects, as job_abort reports it', async () => {
    const { executor, events } = await issued({ abort: new Error('not now') });
    expect(await executor.cancelTask(ref)).toMatchObject({ status: 'working' });
    expect(events[0]?.outcomes).toEqual([{ system: 'nas', outcome: 'ok' }]);
  });

  it('cancels nothing it knows no task for', async () => {
    const { executor, call } = setup();
    expect((await executor.cancelTask(ref)).status).toBe('unknown');
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses where the catalog has no job_abort', async () => {
    const { executor, call } = await issued({ noAbort: true });
    await expect(executor.cancelTask(ref)).rejects.toThrow('Unknown tool "job_abort"');
    expect(call).not.toHaveBeenCalled();
  });
});
