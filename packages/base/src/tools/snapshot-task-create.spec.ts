import { describe, expect, it } from 'vitest';
import { Role } from '@/interfaces';
import { fakeSystem, failingSystem } from '@/testing/fake-systems';
import { snapshotTaskCreate, snapshotTasksList } from '@/tools/index';

/**
 * `snapshot_task_create`'s tests live here rather than in `tasks.spec.ts`, which
 * is #87's split exception checked: `tasks.spec.ts` is 1,426 lines, and this
 * block would take the merged file past 1,500.
 */

/** 02:00 every day, with no window: what an ordinary caller asks for. */
const AT_TWO = { minute: '0', hour: '2', dom: '*', month: '*', dow: '*' };

/** {@link AT_TWO} as it is sent: the whole day filled in as the window. */
const AT_TWO_SENT = { ...AT_TWO, begin: '00:00', end: '23:59' };

const args = (over: Record<string, unknown> = {}) => ({
  dataset: 'tank/media',
  schedule: AT_TWO,
  lifetime_value: 2,
  lifetime_unit: 'WEEK',
  ...over,
});

/** The payload {@link args} becomes. */
const SENT = {
  dataset: 'tank/media',
  recursive: false,
  enabled: true,
  lifetime_value: 2,
  lifetime_unit: 'WEEK',
  schedule: AT_TWO_SENT,
};

/** The task the middleware answers the create with, carrying fields this tool does not report. */
const created = (over: Record<string, unknown> = {}) => ({
  id: 7,
  ...SENT,
  naming_schema: 'auto-%Y-%m-%d_%H-%M',
  exclude: [],
  allow_empty: true,
  vmware_sync: false,
  state: { state: 'PENDING' },
  ...over,
});

const system = (createAnswer: unknown = created(), datasets: unknown = [{ id: 'tank/media' }]) =>
  fakeSystem({ ['pool.dataset.query']: datasets, ['pool.snapshottask.create']: createAnswer });

describe('snapshot_task_create', () => {
  it('is a reversible mutating tool needing the full role', () => {
    expect(snapshotTaskCreate).toMatchObject({
      name: 'snapshot_task_create',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
    });
  });

  it("takes scheduled_task_set_schedule's schedule shape and requires the retention", () => {
    const schema = snapshotTaskCreate.inputSchema as {
      properties: {
        schedule: { required: string[]; properties: Record<string, unknown> };
        lifetime_unit: { enum: string[] };
      };
      required: string[];
    };
    expect(schema.required).toEqual(['dataset', 'schedule', 'lifetime_value', 'lifetime_unit']);
    expect(schema.properties.schedule.required).toEqual(['minute', 'hour', 'dom', 'month', 'dow']);
    expect(Object.keys(schema.properties.schedule.properties)).toEqual([
      'minute',
      'hour',
      'dom',
      'month',
      'dow',
      'begin',
      'end',
    ]);
    expect(schema.properties.lifetime_unit.enum).toEqual(['HOUR', 'DAY', 'WEEK', 'MONTH', 'YEAR']);
  });

  it('states the automatic removal, the defaults it leaves alone, and that nothing here deletes a task', () => {
    const { description } = snapshotTaskCreate;
    expect(description).toContain('SNAPSHOTS OLDER THAN THE RETENTION PERIOD ARE REMOVED AUTOMATICALLY');
    expect(description).toContain("left to the system's defaults");
    expect(description).toContain('NO TOOL IN THIS CATALOG DELETES A PERIODIC SNAPSHOT TASK');
    expect(description).toContain('WITHOUT THEM THE WHOLE DAY, 00:00 TO 23:59, IS SENT');
  });

  it('delivers the result account with the result, and still carries it in the description', () => {
    const guidance = snapshotTaskCreate.resultGuidance ?? '';
    expect(guidance).toContain('FALSE IS NOT A SUCCESS');
    expect(snapshotTaskCreate.description.endsWith(guidance)).toBe(true);
  });

  it('normalizes args to the payload sent, dropping unknown keys', () => {
    expect(snapshotTaskCreate.normalizeArgs?.({ ...args(), systems: 'all' })).toEqual(SENT);
    expect(
      snapshotTaskCreate.normalizeArgs?.(
        args({ recursive: true, schedule: { ...AT_TWO, begin: '09:00', end: '17:00' } }),
      ),
    ).toEqual({ ...SENT, recursive: true, schedule: { ...AT_TWO, begin: '09:00', end: '17:00' } });
  });

  describe('argument validation', () => {
    const plan = (over: Record<string, unknown>) => snapshotTaskCreate.plan(system().ctx, args(over));

    it('requires a dataset name', async () => {
      for (const bad of [undefined, '', 3]) {
        await expect(plan({ dataset: bad })).rejects.toThrow('"dataset" is required');
      }
    });

    it('requires a whole-number retention of at least 1', async () => {
      for (const bad of [undefined, 0, -1, 1.5, '2']) {
        await expect(plan({ lifetime_value: bad })).rejects.toThrow(
          '"lifetime_value" is required and must be a whole number of at least 1',
        );
      }
    });

    it('requires a retention unit the client declares', async () => {
      for (const bad of [undefined, 'week', 'FORTNIGHT', 'constructor', 2]) {
        await expect(plan({ lifetime_unit: bad })).rejects.toThrow(
          '"lifetime_unit" is required and must be one of HOUR, DAY, WEEK, MONTH, YEAR',
        );
      }
    });

    it('refuses a recursive flag that is not a boolean', async () => {
      await expect(plan({ recursive: 'false' })).rejects.toThrow('"recursive" must be a boolean');
    });

    it("refuses a schedule as scheduled_task_set_schedule refuses one", async () => {
      await expect(plan({ schedule: undefined })).rejects.toThrow('"schedule" is required and must be an object');
      await expect(plan({ schedule: { ...AT_TWO, hour: '' } })).rejects.toThrow('"schedule.hour" is required');
      await expect(plan({ schedule: { ...AT_TWO, start: '09:00' } })).rejects.toThrow(
        '"schedule" takes only minute, hour, dom, month, dow, begin and end — not start',
      );
      await expect(plan({ schedule: { ...AT_TWO, begin: '09:00' } })).rejects.toThrow(
        'must be given together, each as HH:MM',
      );
    });
  });

  describe('plan', () => {
    it('is the one create call, with every field it decides sent', async () => {
      const steps = await snapshotTaskCreate.plan(system().ctx, args());
      expect(steps).toHaveLength(1);
      expect(steps[0].method).toBe('pool.snapshottask.create');
      expect(steps[0].params).toEqual([SENT]);
    });

    it('checks the dataset by name, on the response', async () => {
      const { ctx, query } = system();
      await snapshotTaskCreate.plan(ctx, args());
      expect(query).toHaveBeenCalledWith('pool.dataset.query', [['id', '=', 'tank/media']], {
        extra: { retrieve_children: false, properties: ['used'] },
      });
      // A filter that did not apply answers with every dataset; the first row
      // of that is a different one.
      await expect(
        snapshotTaskCreate.plan(system(created(), [{ id: 'tank/other' }]).ctx, args()),
      ).rejects.toThrow('No dataset "tank/media" on this system — `storage_list_datasets` lists them by name');
      await expect(snapshotTaskCreate.plan(system(created(), 'nope').ctx, args())).rejects.toThrow(
        'No dataset "tank/media"',
      );
    });

    it('lets a failed dataset read fail the plan', async () => {
      const { ctx } = failingSystem({}, { ['pool.dataset.query']: new Error('middleware is down') });
      await expect(snapshotTaskCreate.plan(ctx, args())).rejects.toThrow('middleware is down');
    });

    it('names the dataset, the schedule in words, the retention, and the automatic removal', async () => {
      const [step] = await snapshotTaskCreate.plan(system().ctx, args());
      expect(step.description).toContain(
        'Create a periodic snapshot task for dataset "tank/media" (that dataset only, not its children), ' +
          'at 02:00, every day, keeping each snapshot for 2 WEEK. It is created enabled.',
      );
      expect(step.description).toContain(
        'SNAPSHOTS OLDER THAN THE RETENTION PERIOD ARE REMOVED AUTOMATICALLY: each snapshot this task ' +
          'takes is destroyed once it is older than 2 WEEK',
      );
      expect(step.description).toContain('That pass is system-wide');
      expect(step.description).toContain("may fall under its retention too, and be destroyed once older than the period (unconfirmed)");
      expect(step.description).toContain("the system's defaults apply to them");
    });

    it('says so when the children are snapshotted too, and names a window that restricts the day', async () => {
      const [step] = await snapshotTaskCreate.plan(
        system().ctx,
        args({ recursive: true, schedule: { ...AT_TWO, hour: '*/4', begin: '09:00', end: '17:00' } }),
      );
      expect(step.description).toContain(
        '(AND ITS CHILDREN), every 4 hours at :00, every day, between 09:00 and 17:00,',
      );
    });

    it('quotes a schedule it does not render in words exactly as sent', async () => {
      const [step] = await snapshotTaskCreate.plan(system().ctx, args({ schedule: { ...AT_TWO, month: '1-6' } }));
      expect(step.description).toContain(
        '(not rendered in words here) minute "0", hour "2", dom "*", month "1-6", dow "*", begin "00:00", end "23:59"',
      );
    });
  });

  describe('execute', () => {
    it('makes the create call alone, with the payload the plan named', async () => {
      const { ctx, call, query } = system();
      await snapshotTaskCreate.execute(ctx, args());
      expect(call).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith('pool.snapshottask.create', [SENT]);
      expect(query).not.toHaveBeenCalled();
    });

    it("reports the created task through snapshot_tasks_list's fields and nothing else", async () => {
      const result = (await snapshotTaskCreate.execute(system().ctx, args())) as {
        task: Record<string, unknown>;
      };
      expect(result).toEqual({
        requested: SENT,
        task: {
          id: 7,
          dataset: 'tank/media',
          enabled: true,
          recursive: false,
          schedule: AT_TWO_SENT,
          schedule_description: 'at 02:00, every day',
          lifetime_value: 2,
          lifetime_unit: 'WEEK',
        },
        confirmed: true,
      });
      const listed = (await snapshotTasksList.handler(
        fakeSystem({ ['pool.snapshottask.query']: [created()] }).ctx,
        {},
      )) as Record<string, unknown>[];
      expect(Object.keys(result.task)).toEqual(Object.keys(listed[0]));
      expect(result.task).toEqual(listed[0]);
    });

    it('reads every field back through a guard, so an unreadable one is null rather than passed through', async () => {
      const result = await snapshotTaskCreate.execute(
        system(created({ id: '7', lifetime_unit: 3, enabled: 'yes', schedule: 'daily' })).ctx,
        args(),
      );
      expect(result).toMatchObject({
        task: { id: null, lifetime_unit: null, enabled: null, schedule: null, schedule_description: null },
        confirmed: null,
      });
    });

    it('is not confirmed where the system stored something other than what was sent', async () => {
      for (const over of [
        { lifetime_value: 3 },
        { recursive: true },
        { enabled: false },
        { dataset: 'tank/other' },
        { schedule: { ...AT_TWO_SENT, hour: '02' } },
        { schedule: { ...AT_TWO_SENT, end: '23:00' } },
      ]) {
        expect(await snapshotTaskCreate.execute(system(created(over)).ctx, args())).toMatchObject({
          confirmed: false,
        });
      }
    });

    it('reports a null task and no confirmation where the response is not a record', async () => {
      expect(await snapshotTaskCreate.execute(system(null).ctx, args())).toEqual({
        requested: SENT,
        task: null,
        confirmed: null,
      });
    });

    it('lets a rejected create fail the call', async () => {
      const { ctx } = failingSystem({}, { ['pool.snapshottask.create']: new Error('dataset is locked') });
      await expect(snapshotTaskCreate.execute(ctx, args())).rejects.toThrow('dataset is locked');
    });
  });
});
