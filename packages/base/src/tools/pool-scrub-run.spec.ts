import { describe, expect, it, vi } from 'vitest';
import { concat, EMPTY, NEVER, Observable, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { PlanStep, SystemHandle, ToolContext } from '@/catalog/tool';
import { wireDate } from '@/testing/fake-systems';
import { poolScrubRun, scrubHistory } from '@/tools/index';

describe('pool_scrub_run', () => {
  /** A scan record as a pool row carries one. */
  const scanOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    function: 'SCRUB',
    state: 'FINISHED',
    start_time: wireDate('2026-10-01T00:00:00Z'),
    end_time: wireDate('2026-10-01T02:00:00Z'),
    errors: 0,
    pause: null,
    ...over,
  });

  /** A pool row as `pool.query` answers with one. */
  const pool = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 1,
    name: 'tank',
    topology: { data: [] },
    scan: scanOf(),
    ...over,
  });

  /** A job as the client's tracking emits one. */
  const jobAt = (state: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 77,
    method: 'pool.scrub.scrub',
    state,
    result: null,
    error: null,
    time_finished: { $date: 1_756_000_000_000 },
    ...extra,
  });

  /** One answer to a `pool.query` read: the rows it listed, or the failure that stopped it. */
  type Read = { rows: unknown } | { fails: unknown };

  /** A system answering `pool.query` from a queue and following a started job. */
  function jobSystem(
    options: { reads?: Read[]; started?: Observable<number>; job?: Observable<unknown> } = {},
  ): {
    ctx: ToolContext;
    query: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    track: ReturnType<typeof vi.fn>;
  } {
    const reads = options.reads ?? [{ rows: [pool()] }];
    let index = 0;
    const query = vi.fn(() => {
      const read = reads[Math.min(index, reads.length - 1)];
      index += 1;
      return 'fails' in read ? throwError(() => read.fails) : of(read.rows);
    });
    const start = vi.fn(() => options.started ?? of(77));
    const track = vi.fn(() => options.job ?? of(jobAt('SUCCESS')));
    const system = {
      name: 'nas',
      client: { api: { query, callAndGetJobId: start, trackJob: track } },
    } as unknown as SystemHandle;
    return { ctx: { system }, query, start, track };
  }

  const startArgs = { pool: 'tank', action: 'START' };

  const planSteps = async (
    ctx: ToolContext,
    args: Record<string, unknown> = startArgs,
  ): Promise<PlanStep[]> => {
    const steps = await poolScrubRun.plan(ctx, args);
    expect(steps).toHaveLength(2);
    return steps;
  };

  /** The mutation step's description. */
  const planText = async (
    rows: unknown[],
    args: Record<string, unknown> = startArgs,
  ): Promise<string> => (await planSteps(jobSystem({ reads: [{ rows }] }).ctx, args))[0].description;

  it('is a reversible mutating tool needing the full role', () => {
    expect(poolScrubRun).toMatchObject({
      name: 'pool_scrub_run',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
    });
  });

  it('takes the pool and the action, and offers the three actions the method declares', () => {
    const schema = poolScrubRun.inputSchema as {
      properties: Record<string, { enum?: string[] }>;
      required: string[];
    };
    expect(Object.keys(schema.properties)).toEqual(['pool', 'action']);
    expect(schema.required).toEqual(['pool', 'action']);
    expect(schema.properties['action'].enum).toEqual(['START', 'PAUSE', 'STOP']);
  });

  describe('description', () => {
    it('says STOP discards the progress and PAUSE keeps it', () => {
      expect(poolScrubRun.description).toContain('STOP DISCARDS THE PROGRESS');
      expect(poolScrubRun.description).toContain('PAUSE keeps the scrub\'s progress');
    });

    it('names how to follow a scrub after the watch, in both fields', () => {
      for (const text of [poolScrubRun.description, poolScrubRun.resultGuidance ?? '']) {
        expect(text).toContain('TO FOLLOW A SCRUB AFTERWARDS');
        expect(text).toContain('`storage_scrub_history`');
        expect(text).toContain('`tasks_recent_runs` with this result\'s `job_id`');
      }
    });

    it("accounts for the scrub's progress fields as storage_scrub_history does", () => {
      expect(poolScrubRun.resultGuidance).toContain(scrubHistory.resultGuidance ?? 'no guidance');
    });

    it('does not partition a false ended', () => {
      expect(poolScrubRun.resultGuidance).toContain('FALSE MEANS NOTHING WAS ESTABLISHED AND IS NOT ONE ANSWER');
    });

    it('does not advertise the result guidance it carries', () => {
      expect(poolScrubRun.description).not.toContain('FALSE MEANS NOTHING WAS ESTABLISHED');
    });
  });

  describe('normalizeArgs', () => {
    it('drops the executor arguments and keeps the two it takes', () => {
      expect(poolScrubRun.normalizeArgs?.({ ...startArgs, systems: 'all' })).toEqual(startArgs);
    });

    it.each([{ action: 'START' }, { pool: '', action: 'START' }, { pool: 7, action: 'START' }])(
      'refuses a pool name it cannot read: %o',
      (args) => {
        expect(() => poolScrubRun.normalizeArgs?.(args)).toThrow('"pool" is required');
      },
    );

    it.each([{ pool: 'tank' }, { pool: 'tank', action: 'start' }, { pool: 'tank', action: 'RESUME' }])(
      'refuses an action it does not offer: %o',
      (args) => {
        expect(() => poolScrubRun.normalizeArgs?.(args)).toThrow(
          '"action" is required and must be one of START, PAUSE, STOP',
        );
      },
    );
  });

  describe('plan', () => {
    it('names the job and the read after it, in the order execute makes them', async () => {
      const steps = await planSteps(jobSystem().ctx);
      expect(steps.map((step) => step.method)).toEqual(['pool.scrub.scrub', 'pool.query']);
      expect(steps[0].params).toEqual(['tank', 'START']);
    });

    it('makes the read after the watch with the filter the plan named', async () => {
      // The step names `[filters, {}]`, which is what `api.query(method, filters)`
      // dispatches; this holds the filter half against the call actually made.
      const { ctx, query } = jobSystem();
      const [, read] = await planSteps(ctx);
      await poolScrubRun.execute(ctx, startArgs);
      expect(read.params).toEqual([[['name', '=', 'tank']], {}]);
      expect(query).toHaveBeenLastCalledWith('pool.query', [['name', '=', 'tank']]);
    });

    it('says the read happens when the watch ends and changes nothing', async () => {
      const [, read] = await planSteps(jobSystem().ctx);
      expect(read.description).toContain('WHEN THE WATCH ABOVE ENDS');
      expect(read.description).toContain('Changes nothing');
    });

    it('fails naming a pool the system does not have', async () => {
      const { ctx } = jobSystem({ reads: [{ rows: [pool({ name: 'other' })] }] });
      await expect(poolScrubRun.plan(ctx, { pool: 'tank', action: 'START' })).rejects.toThrow(
        'No pool named "tank" on this system',
      );
    });

    it('does not take the first row of a filter that did not apply', async () => {
      const { ctx } = jobSystem({ reads: [{ rows: [pool({ name: 'other' }), pool()] }] });
      expect((await planSteps(ctx))[0].params).toEqual(['tank', 'START']);
    });

    it("states the pool's last scrub as storage_scrub_history reads it, and that it is not re-checked", async () => {
      const text = await planText([pool()]);
      expect(text).toContain('Its last scrub read as `FINISHED` when this plan was made');
      expect(text).toContain('IS NOT RE-CHECKED');
    });

    it('reads a paused scrub as PAUSED, the way storage_scrub_history does', async () => {
      const text = await planText([pool({ scan: scanOf({ state: 'SCANNING', pause: wireDate('2026-10-01T01:00:00Z') }) })]);
      expect(text).toContain('read as `PAUSED`');
    });

    it('says when the last scrub reported no state it could read', async () => {
      expect(await planText([pool({ scan: scanOf({ state: null }) })])).toContain(
        'a scrub with no state this tool could read',
      );
    });

    it('does not refuse an action whose scrub state it does not apply to, and says so', async () => {
      const text = await planText([pool({ scan: scanOf({ state: 'FINISHED' }) })], {
        pool: 'tank',
        action: 'STOP',
      });
      expect(text).toContain('(unconfirmed)');
      expect(text).toContain('this plan does not refuse it');
    });

    it('states what each action does to the scrub', async () => {
      expect(await planText([pool()])).toContain('It destroys nothing');
      expect(await planText([pool()], { pool: 'tank', action: 'PAUSE' })).toContain(
        "Pausing keeps the scrub's progress",
      );
      expect(await planText([pool()], { pool: 'tank', action: 'STOP' })).toContain(
        'STOPPING CANCELS THE SCRUB AND DISCARDS ITS PROGRESS',
      );
    });

    it('names the watch and says a scrub continues past it', async () => {
      expect(await planText([pool()])).toContain('at most 30 seconds. A scrub continues after that.');
    });

    it('rejects arguments it cannot read before making any call', async () => {
      const { ctx, query } = jobSystem();
      await expect(poolScrubRun.plan(ctx, { pool: 'tank', action: 'RESUME' })).rejects.toThrow(
        '"action" is required',
      );
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe('execute', () => {
    it('starts the job through the job surface with the params the plan named, and reads nothing first', async () => {
      const { ctx, query, start, track } = jobSystem();
      await poolScrubRun.execute(ctx, startArgs);
      expect(start).toHaveBeenCalledWith('pool.scrub.scrub', ['tank', 'START']);
      expect(track).toHaveBeenCalledWith(77);
      expect(query).toHaveBeenCalledTimes(1);
    });

    it("reports the job and the pool's scrub read when the watch ended", async () => {
      const { ctx } = jobSystem({
        reads: [{ rows: [pool({ scan: scanOf({ state: 'CANCELED', end_time: null }) })] }],
      });
      expect(await poolScrubRun.execute(ctx, { pool: 'tank', action: 'STOP' })).toEqual({
        pool: 'tank',
        action: 'STOP',
        scrub_lookup: 'FOUND',
        scrub_read_error: null,
        scrub: {
          state: 'CANCELED',
          started_at: '2026-10-01T00:00:00.000Z',
          finished_at: null,
          duration_seconds: null,
          errors: 0,
          // This scan carries no counters, so each reads as not sent rather than as zero.
          percentage: null,
          bytes_to_process: null,
          bytes_processed: null,
          bytes_issued: null,
          total_secs_left: null,
        },
        watched_seconds: 30,
        job_id: 77,
        ended: true,
        succeeded: true,
        job_state: 'SUCCESS',
        error: null,
        finished_at: '2025-08-24T01:46:40.000Z',
        watch_error: null,
      });
    });

    it("reports a scrub time it cannot read as null, not as the system's value", async () => {
      const { ctx } = jobSystem({
        reads: [{ rows: [pool({ scan: scanOf({ start_time: '2026-10-01T00:00:00Z', end_time: { $date: null } }) })] }],
      });
      expect(await poolScrubRun.execute(ctx, startArgs)).toMatchObject({
        scrub: { started_at: null, finished_at: null, duration_seconds: null },
      });
    });

    it('reports a scrub still running when the watch ran out, without calling it a failure', async () => {
      vi.useFakeTimers();
      try {
        const running = scanOf({
          state: 'SCANNING',
          end_time: null,
          percentage: 40,
          bytes_to_process: 1000,
          bytes_processed: 400,
          bytes_issued: 380,
          total_secs_left: 600,
        });
        const { ctx } = jobSystem({
          reads: [{ rows: [pool({ scan: running })] }],
          job: concat(of(jobAt('RUNNING')), NEVER),
        });
        const pending = poolScrubRun.execute(ctx, startArgs);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await pending).toMatchObject({
          ended: false,
          succeeded: null,
          job_state: 'RUNNING',
          scrub: {
            state: 'SCANNING',
            percentage: 40,
            bytes_to_process: 1000,
            bytes_processed: 400,
            bytes_issued: 380,
            total_secs_left: 600,
          },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('caps a scrub percentage the system sent above 100', async () => {
      const { ctx } = jobSystem({
        reads: [{ rows: [pool({ scan: scanOf({ state: 'SCANNING', end_time: null, percentage: 107 }) })] }],
      });
      expect(await poolScrubRun.execute(ctx, startArgs)).toMatchObject({
        scrub: { state: 'SCANNING', percentage: 100 },
      });
    });

    it('reports a refusal the job recorded as an ended run that did not succeed', async () => {
      const { ctx } = jobSystem({
        job: of(jobAt('FAILED', { error: 'tank is currently being resilvered' })),
      });
      expect(await poolScrubRun.execute(ctx, startArgs)).toMatchObject({
        ended: true,
        succeeded: false,
        error: 'tank is currently being resilvered',
      });
    });

    it('does not fail where the read after the watch could not be made', async () => {
      const { ctx } = jobSystem({ reads: [{ fails: new Error('connection dropped') }] });
      expect(await poolScrubRun.execute(ctx, startArgs)).toMatchObject({
        scrub_lookup: 'UNREADABLE',
        scrub_read_error: 'connection dropped',
        scrub: null,
        ended: true,
      });
    });

    it('does not fail where the read completed and listed no such pool', async () => {
      const { ctx } = jobSystem({ reads: [{ rows: [pool({ name: 'other' })] }] });
      expect(await poolScrubRun.execute(ctx, startArgs)).toMatchObject({
        scrub_lookup: 'NOT_FOUND',
        scrub_read_error: null,
        scrub: null,
      });
    });

    it('keeps the job id where following the job failed after it was seen', async () => {
      const { ctx } = jobSystem({
        job: concat(of(jobAt('RUNNING')), throwError(() => new Error('connection dropped'))),
      });
      expect(await poolScrubRun.execute(ctx, startArgs)).toMatchObject({
        job_id: 77,
        ended: false,
        job_state: 'RUNNING',
      });
    });

    it('establishes nothing from a job it never saw, and still reads the pool', async () => {
      const { ctx, track } = jobSystem({ started: EMPTY });
      expect(await poolScrubRun.execute(ctx, startArgs)).toMatchObject({
        job_id: null,
        ended: false,
        scrub_lookup: 'FOUND',
      });
      expect(track).not.toHaveBeenCalled();
    });

    it('lets a rejected call fail, since there is then no job to report on', async () => {
      const { ctx } = jobSystem({ started: throwError(() => new Error('not authorised')) });
      await expect(poolScrubRun.execute(ctx, startArgs)).rejects.toThrow('not authorised');
    });

    it('rejects arguments it cannot read before making any call', async () => {
      const { ctx, start } = jobSystem();
      await expect(poolScrubRun.execute(ctx, { pool: '', action: 'START' })).rejects.toThrow(
        '"pool" is required',
      );
      expect(start).not.toHaveBeenCalled();
    });
  });

  describe('task', () => {
    const task = poolScrubRun.task;
    if (task === undefined) throw new Error('pool_scrub_run answers as a task');

    it('is for the method execute calls', () => {
      expect(task.method).toBe('pool.scrub.scrub');
    });

    it('starts the job execute starts, and returns its id without following it or reading the pool', async () => {
      const { ctx, query, start, track } = jobSystem();
      expect(await task.start(ctx, startArgs)).toBe(77);
      expect(start).toHaveBeenCalledWith('pool.scrub.scrub', ['tank', 'START']);
      expect(track).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    });

    it('lets a rejected call fail', async () => {
      const { ctx } = jobSystem({ started: throwError(() => new Error('not authorised')) });
      await expect(task.start(ctx, startArgs)).rejects.toThrow('not authorised');
    });

    it('finishes into the result execute returns for the same ended job', async () => {
      const watched = jobSystem();
      const finished = jobSystem();
      const record = jobAt('SUCCESS', { arguments: ['tank', 'START'] });
      expect(await task.finish(finished.ctx, record)).toEqual(
        await poolScrubRun.execute(watched.ctx, startArgs),
      );
      expect(finished.query).toHaveBeenCalledWith('pool.query', [['name', '=', 'tank']]);
    });

    it('reports a failed job as ended and not succeeded, with its error', async () => {
      const { ctx } = jobSystem();
      const record = jobAt('FAILED', { arguments: ['tank', 'START'], error: 'already scrubbing' });
      expect(await task.finish(ctx, record)).toMatchObject({
        ended: true,
        succeeded: false,
        job_state: 'FAILED',
        error: 'already scrubbing',
      });
    });

    it('refuses a job whose arguments are not the pool and action', async () => {
      const { ctx } = jobSystem();
      await expect(task.finish(ctx, jobAt('SUCCESS', { arguments: 'tank' }))).rejects.toThrow('"pool" is required');
    });
  });
});
