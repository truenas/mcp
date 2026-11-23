import { beforeAll, expect, it } from 'vitest';
import type { ScrubTaskRow } from './admin';
import { e2eName, quietWeekday, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, journeys (journey.ts) on the test pool's scrubs, each planned,
 * confirmed and read back off a real TrueNAS through its paired read tool and
 * the suite's client.
 *
 * pool_scrub_task_create, then pool_scrub_task_update on the task it made:
 * TrueNAS allows one scrub task per pool, so the spec first removes the one
 * the pool has, and teardown puts it back after removing its own.
 *
 * pool_scrub_run starts a scrub, read back through storage_scrub_history as a
 * scrub newer than the one before. Where it is still running, it is paused
 * and then stopped; a pool this small usually finishes first, before the
 * pause or as it lands, and the spec then says so and skips those two.
 * Teardown stops a scrub still under way.
 */

const quiet = quietWeekday();
const FIRST = { minute: '0', hour: '3', dom: '*', month: '*', dow: quiet.dow };
const SECOND = { minute: '30', hour: '4', dom: '*', month: '*', dow: quiet.dow };

needs('pool').describe('pool_scrub_task_create and pool_scrub_task_update on a real TrueNAS system', () => {
  const journey = useJourney();
  const description = e2eName('scrb');
  let pool = 0;
  let own: ScrubTaskRow[] = [];
  let id = 0;
  journey.created({
    what: `the removal of pool ${journey.pool}'s own scrub task`,
    async remove(admin) {
      if ((await admin.scrubTasks(pool)).length === 0) {
        for (const task of own) {
          await admin.createScrubTask(task);
        }
      }
    },
    exists: async (admin) => own.length > 0 && (await admin.scrubTasks(pool)).length === 0,
  });
  journey.created({
    what: `scrub task ${description}`,
    async remove(admin) {
      for (const task of await admin.scrubTasks(pool)) {
        if (task.description === description) {
          await admin.deleteScrubTask(task.id);
        }
      }
    },
    exists: async (admin) => (await admin.scrubTasks(pool)).some((task) => task.description === description),
  });

  beforeAll(async () => {
    const admin = journey.admin();
    const found = await admin.poolId(journey.pool);
    if (found === null) {
      throw new Error(`the suite's client lists no pool ${journey.pool}`);
    }
    pool = found;
    own = await admin.scrubTasks(pool);
    for (const task of own) {
      await admin.deleteScrubTask(task.id);
    }
  }, 60_000);

  it('plans without creating, then creates the task the plan named', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'pool_scrub_task_create',
      args: { pool: journey.pool, schedule: FIRST, threshold: 35, enabled: true, description },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Create a scrub task for pool "${journey.pool}" with schedule minute "0", hour "3", ` +
            `dom "*", month "*", dow "${quiet.dow}" (at 03:00, on ${quiet.name}), threshold 35, enabled, ` +
            `description "${description}". No unit is reported for the threshold and none is applied. ` +
            `Pool "${journey.pool}" has no scrub task now.`,
        );
        expect(await admin.scrubTasks(pool)).toEqual([]);
      },
      reads: (confirmed) => ({
        id: (confirmed as { task: { id: number } }).task.id,
        pool_name: journey.pool,
        enabled: true,
        threshold: 35,
        description,
        schedule: FIRST,
      }),
    });

    expect(value).toMatchObject({ pool: journey.pool, pool_id: pool, confirmed: true });
    id = (value as { task: { id: number } }).task.id;
    expect(await admin.scrubTasks(pool)).toEqual([
      expect.objectContaining({ id, enabled: true, threshold: 35, description, schedule: expect.objectContaining(FIRST) }),
    ]);
  });

  it('plans each change beside the value held now, then sends them', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'pool_scrub_task_update',
      args: { id, schedule: SECOND, enabled: false },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Change the scrub task with id ${id} on pool "${journey.pool}": schedule minute "30", ` +
            `hour "4", dom "*", month "*", dow "${quiet.dow}" (at 04:30, on ${quiet.name}) (now schedule ` +
            `minute "0", hour "3", dom "*", month "*", dow "${quiet.dow}" (at 03:00, on ${quiet.name})); ` +
            'disabled (now enabled). Only these fields are sent, and no unit is reported for the threshold.',
        );
        expect(await admin.scrubTasks(pool)).toEqual([expect.objectContaining({ id, enabled: true })]);
      },
      reads: { id, enabled: false, schedule: SECOND },
    });

    expect(value).toMatchObject({ id, lookup: 'FOUND', changed: true, confirmed: true });
    expect(await admin.scrubTasks(pool)).toEqual([
      expect.objectContaining({ id, enabled: false, schedule: expect.objectContaining(SECOND) }),
    ]);
  });
});

interface ScrubReport {
  pool: string;
  state: string | null;
  started_at: unknown;
}

needs('pool').describe('pool_scrub_run on a real TrueNAS system', () => {
  const journey = useJourney();
  let running = false;
  journey.created({
    what: `a scrub of pool ${journey.pool} under way`,
    async remove(admin) {
      if ((await admin.scrubUnderWay(journey.pool)) !== null) {
        await admin.stopScrub(journey.pool);
      }
    },
    exists: async (admin) => (await admin.scrubUnderWay(journey.pool)) !== null,
  });

  async function lastScrub(): Promise<ScrubReport | undefined> {
    const history = (await journey.read('storage_scrub_history', {})) as ScrubReport[];
    return history.find((row) => row.pool === journey.pool);
  }

  it('plans a start without starting, then starts a scrub newer than the last', async () => {
    const before = await lastScrub();
    expect(before).toBeDefined();
    const { value, row } = await journey.actThenRead({
      tool: 'pool_scrub_run',
      args: { pool: journey.pool, action: 'START' },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] START a scrub on pool "${journey.pool}". A scrub reads every block of the pool and ` +
            'checks it against its checksum. It destroys nothing',
        );
        expect(plan).toContain(`Its last scrub read as \`${before?.state}\` when this plan was made`);
        expect(await lastScrub()).toEqual(before);
      },
      // By start time alone: a scrub still running when the start returned can
      // have finished by the time this is read.
      reads: (confirmed) => ({
        pool: journey.pool,
        started_at: (confirmed as { scrub: { started_at: unknown } }).scrub.started_at,
      }),
    });

    const { scrub } = value as { scrub: { state: string; started_at: unknown } };
    expect(value).toMatchObject({ pool: journey.pool, action: 'START', scrub_lookup: 'FOUND' });
    expect(['SCANNING', 'FINISHED']).toContain(scrub.state);
    expect(['SCANNING', 'FINISHED']).toContain(row['state']);
    expect(scrub.started_at).not.toBeNull();
    expect(scrub.started_at).not.toEqual(before?.started_at);
    running = scrub.state === 'SCANNING';
  });

  it('pauses the running scrub, then stops it', async (context) => {
    if (!running || (await journey.admin().scrubUnderWay(journey.pool)) !== 'SCANNING') {
      context.skip('the scrub had finished before it could be paused, so there was none to pause or stop');
    }
    // Read back as whatever the pause found: the scrub can still finish
    // between the check above and the call.
    const paused = await journey.actThenRead({
      tool: 'pool_scrub_run',
      args: { pool: journey.pool, action: 'PAUSE' },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] PAUSE a scrub on pool "${journey.pool}". Pausing keeps`);
      },
      reads: (confirmed) => ({
        pool: journey.pool,
        state: (confirmed as { scrub: { state: string } }).scrub.state,
      }),
    });
    const pause = paused.value as { scrub: { state: string }; error: unknown };
    if (pause.scrub.state === 'FINISHED') {
      context.skip(`the scrub finished before the pause reached it (${String(pause.error)})`);
    }
    expect(paused.value).toMatchObject({ action: 'PAUSE', scrub: { state: 'PAUSED' } });

    const stopped = await journey.actThenRead({
      tool: 'pool_scrub_run',
      args: { pool: journey.pool, action: 'STOP' },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] STOP a scrub on pool "${journey.pool}". STOPPING CANCELS THE SCRUB AND DISCARDS ITS PROGRESS`,
        );
        expect(plan).toContain('Its last scrub read as `PAUSED`');
      },
      reads: { pool: journey.pool, state: 'CANCELED' },
    });
    expect(stopped.value).toMatchObject({ action: 'STOP', scrub: { state: 'CANCELED' } });
  });
});
