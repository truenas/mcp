import { describe, expect, it } from 'vitest';
import { Role } from '@/interfaces';
import { fakeSystem, wireDate } from '@/testing/fake-systems';
import { poolResilverConfig, poolResilverStatus, scrubHistory } from '@/tools/index';

describe('pool_resilver_status', () => {
  /**
   * A resilver's scan record, with every field the middleware sends. As on a
   * real system, `bytes_processed` is the total and `bytes_to_process` the
   * amount scanned so far.
   */
  const scan = (over: Record<string, unknown> = {}) => ({
    function: 'RESILVER',
    state: 'SCANNING',
    start_time: wireDate('2026-11-29T10:00:00Z'),
    end_time: null,
    percentage: 42.5,
    bytes_to_process: 1800000000000,
    bytes_processed: 4000000000000,
    bytes_issued: 1700000000000,
    pause: null,
    errors: 0,
    total_secs_left: 5400,
    ...over,
  });

  const pool = (over: Record<string, unknown> = {}) => ({
    id: 1,
    name: 'tank',
    status: 'DEGRADED',
    healthy: false,
    // Present on every pool the system is reading, and null on one it is not.
    topology: { data: [{ name: 'sda2', type: 'DISK' }] },
    scan: scan(),
    ...over,
  });

  /** A row from a middleware that did not send one of the keys. */
  const without = (key: string, row: Record<string, unknown>): Record<string, unknown> => {
    const copy = { ...row };
    delete copy[key];
    return copy;
  };

  const read = async (...pools: unknown[]) => {
    const { ctx } = fakeSystem({ ['pool.query']: pools });
    return (await poolResilverStatus.handler(ctx, {})) as Record<string, unknown>[];
  };

  /** Every field but `pool` and `state`, as a pool that reports no resilver carries them. */
  const NO_RESILVER = {
    started_at: null,
    finished_at: null,
    duration_seconds: null,
    errors: null,
    percentage: null,
    bytes_to_process: null,
    bytes_processed: null,
    bytes_issued: null,
    total_secs_left: null,
  };

  it('is a read-only tool a read-only credential can call', () => {
    expect(poolResilverStatus.name).toBe('pool_resilver_status');
    expect(poolResilverStatus.mutating).toBe(false);
    expect(poolResilverStatus.requiredRole).toBe(Role.ReadOnly);
  });

  it('reports a running resilver with its progress and estimate', async () => {
    const { ctx, query } = fakeSystem({ ['pool.query']: [pool()] });
    expect(await poolResilverStatus.handler(ctx, {})).toEqual([
      {
        pool: 'tank',
        state: 'SCANNING',
        started_at: '2026-11-29T10:00:00.000Z',
        finished_at: null,
        duration_seconds: null,
        errors: 0,
        percentage: 42.5,
        bytes_to_process: 1800000000000,
        bytes_processed: 4000000000000,
        bytes_issued: 1700000000000,
        total_secs_left: 5400,
      },
    ]);
    expect(query.mock.calls).toEqual([['pool.query']]);
  });

  it('reports a finished resilver with its duration and no estimate', async () => {
    // A finished resilver's counters are where it ended, and an estimate left
    // on the record would read as time still to go.
    const [result] = await read(
      pool({
        scan: scan({
          state: 'FINISHED',
          end_time: wireDate('2026-11-29T13:30:00Z'),
          percentage: 100,
          bytes_to_process: 4000000000000,
          bytes_issued: 4000000000000,
          errors: 2,
          total_secs_left: 0,
        }),
      }),
    );
    expect(result).toEqual({
      pool: 'tank',
      state: 'FINISHED',
      started_at: '2026-11-29T10:00:00.000Z',
      finished_at: '2026-11-29T13:30:00.000Z',
      duration_seconds: 12600,
      errors: 2,
      percentage: 100,
      bytes_to_process: 4000000000000,
      bytes_processed: 4000000000000,
      bytes_issued: 4000000000000,
      total_secs_left: null,
    });
  });

  it('caps a percentage the system sent above 100, and keeps the resilver running', async () => {
    const [result] = await read(pool({ scan: scan({ percentage: 107, bytes_issued: 4280000000000 }) }));
    expect(result).toMatchObject({ state: 'SCANNING', percentage: 100, bytes_issued: 4280000000000 });
    expect(poolResilverStatus.resultGuidance).toContain('CAPS `percentage` AT 100');
  });

  it('reports a canceled resilver as CANCELED, with where it got to', async () => {
    const [result] = await read(
      pool({
        scan: scan({ state: 'CANCELED', end_time: wireDate('2026-11-29T10:30:00Z'), percentage: 12 }),
      }),
    );
    expect(result['state']).toBe('CANCELED');
    expect(result['duration_seconds']).toBe(1800);
    expect(result['percentage']).toBe(12);
    expect(result['total_secs_left']).toBeNull();
  });

  it('reports a paused resilver as PAUSED, with no live estimate', async () => {
    // ZFS keeps a paused scan's state at SCANNING with the time it paused.
    const [result] = await read(
      pool({ scan: scan({ pause: wireDate('2026-11-29T11:00:00Z') }) }),
    );
    expect(result['state']).toBe('PAUSED');
    expect(result['percentage']).toBe(42.5);
    expect(result['total_secs_left']).toBeNull();
  });

  it('reads a pause time it cannot parse as paused rather than as progress', async () => {
    const [result] = await read(pool({ scan: scan({ pause: { $date: 1764414000000 } }) }));
    expect(result['state']).toBe('PAUSED');
  });

  it('does not report a scrub as a resilver', async () => {
    // The scrub replaced the resilver's record; nothing about that resilver,
    // or whether one is needed, is readable from it.
    const results = await read(
      pool({ scan: scan({ function: 'SCRUB', state: 'FINISHED', errors: 7 }) }),
    );
    expect(results).toEqual([{ pool: 'tank', state: 'LAST_SCAN_WAS_SCRUB', ...NO_RESILVER }]);
  });

  it('reports a pool never scanned, with the scan null or its key absent', async () => {
    const results = await read(
      pool({ name: 'fresh', scan: null }),
      without('scan', pool({ name: 'silent' })),
    );
    expect(results).toEqual([
      { pool: 'fresh', state: 'NEVER_SCANNED', ...NO_RESILVER },
      { pool: 'silent', state: 'NEVER_SCANNED', ...NO_RESILVER },
    ]);
  });

  it('does not answer for a pool the system is not reading', async () => {
    // A null topology is an unimported pool: its scan, stale or missing, is no
    // evidence of a resilver or of the lack of one.
    const results = await read(
      pool({ name: 'exported', topology: null, scan: null }),
      pool({ name: 'stale', topology: null }),
    );
    expect(results).toEqual([
      { pool: 'exported', state: 'UNKNOWN', ...NO_RESILVER },
      { pool: 'stale', state: 'UNKNOWN', ...NO_RESILVER },
    ]);
  });

  it('reports an unreadable scan record as UNKNOWN', async () => {
    const results = await read(
      pool({ name: 'string', scan: 'RESILVER' }),
      pool({ name: 'list', scan: [scan()] }),
      pool({ name: 'no-function', scan: without('function', scan()) }),
      pool({ name: 'new-function', scan: scan({ function: 'ERRORSCRUB' }) }),
    );
    expect(results.map((p) => [p['pool'], p['state']])).toEqual([
      ['string', 'UNKNOWN'],
      ['list', 'UNKNOWN'],
      ['no-function', 'UNKNOWN'],
      ['new-function', 'UNKNOWN'],
    ]);
    for (const result of results) expect(result).toMatchObject(NO_RESILVER);
  });

  it('normalizes a resilver whose keys an older middleware did not send', async () => {
    // A resilver with no state is still a resilver on record, so what was sent stands.
    let record: Record<string, unknown> = scan();
    for (const key of ['state', 'percentage', 'bytes_issued', 'total_secs_left', 'errors']) {
      record = without(key, record);
    }
    const [result] = await read(pool({ scan: record }));
    expect(result).toEqual({
      pool: 'tank',
      state: null,
      started_at: '2026-11-29T10:00:00.000Z',
      finished_at: null,
      duration_seconds: null,
      errors: null,
      percentage: null,
      bytes_to_process: 1800000000000,
      bytes_processed: 4000000000000,
      bytes_issued: null,
      total_secs_left: null,
    });
    expect(Object.keys(result)).toContain('percentage');
    expect(Object.keys(result)).toContain('total_secs_left');
  });

  it('reads the times off the envelope the system sends on a real resilver', async () => {
    // A running resilver's scan as `pool.query` answered it on a real system.
    const [result] = await read(
      pool({ scan: scan({ start_time: { $date: 1795976928000 }, end_time: null }) }),
    );
    expect(result).toMatchObject({
      state: 'SCANNING',
      started_at: new Date(1795976928000).toISOString(),
      finished_at: null,
      duration_seconds: null,
    });
  });

  it('nulls a time it cannot read rather than passing it through', async () => {
    const results = await read(
      pool({ name: 'string', scan: scan({ start_time: '2026-11-29T10:00:00+00:00' }) }),
      pool({ name: 'malformed', scan: scan({ end_time: { $date: 'later' }, state: 'FINISHED' }) }),
    );
    expect(results.map((p) => [p['pool'], p['started_at'], p['finished_at'], p['duration_seconds']])).toEqual([
      ['string', null, null, null],
      ['malformed', '2026-11-29T10:00:00.000Z', null, null],
    ]);
  });

  it('nulls a counter or a time that is not the type it should be', async () => {
    const [result] = await read(
      pool({
        scan: scan({
          start_time: 1764410400,
          percentage: '42%',
          bytes_processed: Number.NaN,
          total_secs_left: 'soon',
        }),
      }),
    );
    expect(result).toMatchObject({
      state: 'SCANNING',
      started_at: null,
      percentage: null,
      bytes_processed: null,
      total_secs_left: null,
    });
  });

  it('passes through a state word it does not know', async () => {
    const [result] = await read(pool({ scan: scan({ state: 'VERIFYING' }) }));
    expect(result['state']).toBe('VERIFYING');
    expect(result['total_secs_left']).toBeNull();
  });

  it('surfaces no field a later release adds', async () => {
    const [result] = await read(
      pool({ scan: scan({ future_field: 'added later' }), future_field: 'added later' }),
    );
    expect(Object.keys(result)).toEqual([
      'pool',
      'state',
      'started_at',
      'finished_at',
      'duration_seconds',
      'errors',
      'percentage',
      'bytes_to_process',
      'bytes_processed',
      'bytes_issued',
      'total_secs_left',
    ]);
  });

  it('passes a real running resilver\'s counters through under their own names', async () => {
    // `zpool status` read "7.83T / 11.0T scanned, 5.28T / 10.9T issued, 48.23% done" (#203).
    const counters = {
      percentage: 48.23528865758347,
      bytes_to_process: 8608857874432,
      bytes_processed: 12040813092864,
      bytes_issued: 5804054650880,
      total_secs_left: 10946,
    };
    const [result] = await read(pool({ scan: scan(counters) }));
    expect(result).toMatchObject(counters);
  });

  it('says what each counter means as zpool status reports it', () => {
    for (const tool of [poolResilverStatus, scrubHistory]) {
      expect(tool.description).toContain(
        '`bytes_processed` is the total and `bytes_to_process` the amount scanned so far',
      );
      expect(tool.resultGuidance).toContain('`bytes_processed` is the TOTAL the scan has to examine');
      expect(tool.resultGuidance).toContain('`bytes_to_process` is the amount SCANNED SO FAR');
      expect(tool.resultGuidance).toContain('`bytes_issued` and `percentage` are the progress');
      expect(tool.resultGuidance).toContain('from 0 to 100');
      expect(tool.resultGuidance).not.toContain('(unconfirmed) `percentage`');
    }
    expect(poolResilverStatus.resultGuidance).toContain('"resilvered") is in no field');
  });

  it('points to and from the scrub history and the resilver window', () => {
    expect(poolResilverStatus.description).toContain('`storage_scrub_history`');
    expect(poolResilverStatus.description).toContain('`pool_resilver_config`');
    expect(scrubHistory.description).toContain('`pool_resilver_status`');
    expect(poolResilverConfig.description).toContain('`pool_resilver_status`');
  });

  it('returns [] for a system with no pools', async () => {
    expect(await read()).toEqual([]);
  });
});
