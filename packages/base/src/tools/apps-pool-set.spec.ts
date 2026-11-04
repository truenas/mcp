import { afterEach, describe, expect, it, vi } from 'vitest';
import { concat, NEVER, Observable, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { SystemHandle, ToolContext } from '@/catalog/tool';
import { appsPoolSet } from '@/tools/apps';

/*
 * `apps_pool_set` has its own spec because `apps.spec.ts` is within a block of
 * the 1,500-line trigger. The fake system is local, as the other job-backed
 * specs' are: a job is a stream, and the tool reads three different calls.
 */

type Answer = { value: unknown } | { fails: unknown };

const answer = (a: Answer): Observable<unknown> => ('fails' in a ? throwError(() => a.fails) : of(a.value));

/** The app engine's settings as `docker.config` and the job answer with them. */
const settings = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 1,
  pool: null,
  dataset: null,
  enable_image_updates: true,
  nvidia: false,
  address_pools: [{ base: '172.17.0.0/12', size: 24 }],
  cidr_v6: 'fdd0::/64',
  secure_registry_mirrors: [],
  insecure_registry_mirrors: [],
  ...extra,
});

const job = (state: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 91,
  state,
  result: state === 'SUCCESS' ? settings({ pool: 'tank', dataset: 'tank/ix-apps' }) : null,
  error: null,
  time_finished: { $date: 1_756_000_000_000 },
  ...extra,
});

function system(
  options: {
    config?: Answer | Answer[];
    pools?: Answer;
    engine?: Answer;
    started?: Observable<number>;
    tracked?: Observable<unknown>;
  } = {},
): {
  ctx: ToolContext;
  query: ReturnType<typeof vi.fn>;
  call: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
} {
  // One answer per `docker.config` read, in order; the last repeats.
  const configs = Array.isArray(options.config) ? options.config : [options.config ?? { value: settings() }];
  let read = 0;
  const query = vi.fn(() => answer(options.pools ?? { value: [{ id: 1, name: 'tank' }] }));
  const call = vi.fn((method: string) => {
    if (method === 'docker.config') return answer(configs[Math.min(read++, configs.length - 1)]);
    if (method === 'docker.status') {
      return answer(options.engine ?? { value: { status: 'RUNNING', description: 'Docker is running' } });
    }
    return throwError(() => new Error(`unexpected ${method}`));
  });
  const start = vi.fn(() => options.started ?? of(91));
  const track = vi.fn(() => options.tracked ?? of(job('SUCCESS')));
  const handle = {
    name: 'nas',
    client: { api: { query, call, callAndGetJobId: start, trackJob: track } },
  } as unknown as SystemHandle;
  return { ctx: { system: handle }, query, call, start };
}

const ARGS = { pool: 'tank' };

describe('apps_pool_set', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is a reversible mutating tool needing the full role, taking the pool and nothing else', () => {
    expect(appsPoolSet).toMatchObject({
      name: 'apps_pool_set',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
    });
    const schema = appsPoolSet.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(['pool']);
    expect(schema.required).toEqual(['pool']);
    expect(appsPoolSet.normalizeArgs?.({ pool: 'tank', systems: ['nas'], nvidia: true })).toEqual({ pool: 'tank' });
  });

  it('requires a pool name', () => {
    expect(() => appsPoolSet.normalizeArgs?.({})).toThrow('"pool" is required');
    expect(() => appsPoolSet.normalizeArgs?.({ pool: '' })).toThrow('"pool" is required');
  });

  it.each([true, false])('refuses migrate_applications %s by name', (value) => {
    expect(() => appsPoolSet.normalizeArgs?.({ pool: 'tank', migrate_applications: value })).toThrow(
      '"migrate_applications" is not accepted',
    );
  });

  it('says in its description that moving applications is not in this catalog and nothing here undoes it', () => {
    expect(appsPoolSet.description).toContain('MOVING APPLICATIONS TO ANOTHER POOL IS NOT IN THIS CATALOG');
    expect(appsPoolSet.description).toContain('NO TOOL HERE UNDOES IT');
  });

  it('fails the plan where applications already use a pool, naming it', async () => {
    const { ctx, query } = system({ config: { value: settings({ pool: 'fast', dataset: 'fast/ix-apps' }) } });
    await expect(appsPoolSet.plan(ctx, ARGS)).rejects.toThrow('already use the pool "fast"');
    expect(query).not.toHaveBeenCalled();
  });

  it('fails the plan where applications already use the very pool named', async () => {
    const { ctx } = system({ config: { value: settings({ pool: 'tank' }) } });
    await expect(appsPoolSet.plan(ctx, ARGS)).rejects.toThrow('already use the pool "tank"');
  });

  it('fails the plan where which pool applications use could not be read', async () => {
    await expect(
      appsPoolSet.plan(system({ config: { fails: new Error('socket closed') } }).ctx, ARGS),
    ).rejects.toThrow('docker.config failed: socket closed');
    for (const value of [null, 'tank', settings({ pool: undefined }), settings({ pool: 7 }), settings({ pool: '' })]) {
      await expect(appsPoolSet.plan(system({ config: { value } }).ctx, ARGS)).rejects.toThrow(
        'did not report which pool applications use',
      );
    }
  });

  it('fails the plan on a pool the system does not list, matched on the response', async () => {
    const { ctx, query } = system({ pools: { value: [{ id: 2, name: 'other' }] } });
    await expect(appsPoolSet.plan(ctx, ARGS)).rejects.toThrow('No pool named "tank"');
    expect(query).toHaveBeenCalledWith('pool.query', [['name', '=', 'tank']]);
    await expect(appsPoolSet.plan(system({ pools: { value: null } }).ctx, ARGS)).rejects.toThrow(
      'No pool named "tank"',
    );
  });

  it('fails the plan where the pools could not be read', async () => {
    const { ctx } = system({ pools: { fails: new Error('pools unavailable') } });
    await expect(appsPoolSet.plan(ctx, ARGS)).rejects.toThrow('pool.query failed: pools unavailable');
  });

  it('plans the check again, the update with migrate_applications false, then the engine read', async () => {
    const steps = await appsPoolSet.plan(system().ctx, ARGS);
    expect(steps.map((step) => step.method)).toEqual(['docker.config', 'docker.update', 'docker.status']);
    expect(steps[0].description).toContain('the call is refused and nothing is sent');
    expect(steps[1].params).toEqual([{ pool: 'tank', migrate_applications: false }]);
    expect(steps[1].description).toContain('Choose the pool "tank"');
    expect(steps[1].description).toContain('for at most 30 seconds');
    expect(steps[2].description).toContain('WHEN THE WATCH ENDS');
  });

  it('summarises the update as the one change, between two checks', async () => {
    const steps = await appsPoolSet.plan(system().ctx, ARGS);
    expect(steps.map(({ summary, kind }) => ({ summary, kind }))).toEqual([
      { summary: 'Check no pool has been chosen for apps since, right before it runs', kind: 'check' },
      { summary: 'Use pool tank for apps', kind: 'change' },
      { summary: 'Check the app engine is ready', kind: 'check' },
    ]);
  });

  it('starts the job with the planned params and reports the job, its answer and the engine', async () => {
    const { ctx, start } = system();
    const steps = await appsPoolSet.plan(ctx, ARGS);
    const result = (await appsPoolSet.execute(ctx, ARGS)) as Record<string, unknown>;
    expect(start).toHaveBeenCalledWith('docker.update', steps[1].params);
    expect(result).toEqual({
      requested_pool: 'tank',
      watched_seconds: 30,
      job_id: 91,
      ended: true,
      succeeded: true,
      job_state: 'SUCCESS',
      error: null,
      finished_at: new Date(1_756_000_000_000).toISOString(),
      watch_error: null,
      answered: { pool: 'tank', dataset: 'tank/ix-apps' },
      engine: { unavailable: null, running: true, status: 'RUNNING', description: 'Docker is running' },
    });
  });

  it('refuses the call where a pool was chosen between the plan and the call, sending nothing', async () => {
    const { ctx, start } = system({ config: [{ value: settings() }, { value: settings({ pool: 'fast' }) }] });
    await appsPoolSet.plan(ctx, ARGS);
    await expect(appsPoolSet.execute(ctx, ARGS)).rejects.toThrow('already use the pool "fast"');
    expect(start).not.toHaveBeenCalled();
  });

  it('refuses the call where the setting could not be read again, sending nothing', async () => {
    const { ctx, start } = system({ config: [{ value: settings() }, { fails: new Error('socket closed') }] });
    await appsPoolSet.plan(ctx, ARGS);
    await expect(appsPoolSet.execute(ctx, ARGS)).rejects.toThrow('docker.config failed: socket closed');
    expect(start).not.toHaveBeenCalled();
  });

  it('reports an engine still coming up, and one that could not be read, without failing the call', async () => {
    const coming = (await appsPoolSet.execute(
      system({ engine: { value: { status: 'INITIALIZING', description: null } } }).ctx,
      ARGS,
    )) as Record<string, unknown>;
    expect(coming).toMatchObject({
      ended: true,
      engine: { unavailable: null, running: false, status: 'INITIALIZING', description: null },
    });
    const unread = (await appsPoolSet.execute(
      system({ engine: { fails: new Error('no docker') } }).ctx,
      ARGS,
    )) as Record<string, unknown>;
    expect(unread).toMatchObject({
      ended: true,
      engine: { unavailable: 'no docker', running: null, status: null, description: null },
    });
  });

  it('reports only the pool and dataset of the job answer, and none where the job did not answer with settings', async () => {
    const result = await appsPoolSet.execute(system().ctx, ARGS);
    expect(JSON.stringify(result)).not.toContain('address_pools');
    expect(JSON.stringify(result)).not.toContain('172.17.0.0');
    const failed = (await appsPoolSet.execute(
      system({ tracked: of(job('FAILED', { error: 'Pool not found.' })) }).ctx,
      ARGS,
    )) as Record<string, unknown>;
    expect(failed).toMatchObject({ ended: true, succeeded: false, error: 'Pool not found.', answered: null });
  });

  it('reports ended false, the job id and no answer where the watch ends first', async () => {
    vi.useFakeTimers();
    const pending = appsPoolSet.execute(system({ tracked: concat(of(job('RUNNING')), NEVER) }).ctx, ARGS);
    await vi.advanceTimersByTimeAsync(30_000);
    const result = (await pending) as Record<string, unknown>;
    expect(result).toMatchObject({ ended: false, succeeded: null, job_id: 91, answered: null, finished_at: null });
  });

  it('fails where the call fails before any job was named', async () => {
    const started = throwError(() => new Error('[EINVAL] docker_update.pool: Pool not found.'));
    await expect(appsPoolSet.execute(system({ started }).ctx, ARGS)).rejects.toThrow('EINVAL');
  });
});
