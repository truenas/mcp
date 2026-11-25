import type { DefaultApiDirectory, TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom, lastValueFrom } from 'rxjs';
import type { Admin, CronJobRow, InitScriptRow, ScrubTaskRow, ServiceRow, SnapshotTaskRow, TaskRow } from './admin';

/**
 * The suite's own reads and writes of tasks and services, for admin.ts: the
 * periodic snapshot tasks, scrub tasks, cron jobs, rsync tasks, init/shutdown
 * scripts and services the task journeys make, change and put back. Every lookup is
 * matched on the response, since an unrecognised filter is dropped.
 */

type Client = TrueNasApiClient<DefaultApiDirectory>;

/** What the cron jobs and init/shutdown scripts here run: `true`, with an
 * argument it ignores that a plan repeating the command would show. */
export const E2E_COMMAND = 'true truenas-mcp-e2e-command';

export function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected a list, got ${typeof value}`);
  }
  return value.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null);
}

export function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function flag(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function number(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

export function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

/** A task row's id, switch and schedule; null where the row carries no numeric id. */
export function taskRow(row: Record<string, unknown> | undefined): TaskRow | null {
  return row === undefined || typeof row['id'] !== 'number'
    ? null
    : { id: row['id'], enabled: flag(row['enabled']), schedule: record(row['schedule']) };
}

export function idOf(created: unknown): number {
  const id = (created as { id?: unknown } | null)?.id;
  if (typeof id !== 'number') {
    throw new Error(`the create answered no id: ${JSON.stringify(created)}`);
  }
  return id;
}

export function snapshotTasks(
  client: Client,
): Pick<Admin, 'createSnapshotTask' | 'snapshotTasks' | 'deleteSnapshotTasks'> {
  const tasksOf = async (dataset: string): Promise<SnapshotTaskRow[]> =>
    records(await firstValueFrom(client.api.query('pool.snapshottask.query', [['dataset', '=', dataset]])))
      .filter((row) => row['dataset'] === dataset && typeof row['id'] === 'number')
      .map((row) => ({
        id: row['id'] as number,
        dataset,
        enabled: flag(row['enabled']),
        lifetime_value: number(row['lifetime_value']),
        lifetime_unit: text(row['lifetime_unit']),
        schedule: record(row['schedule']),
      }));
  return {
    async createSnapshotTask(dataset, retention, cron) {
      const created: unknown = await firstValueFrom(
        client.api.call('pool.snapshottask.create', [
          {
            dataset,
            recursive: false,
            enabled: true,
            ...retention,
            schedule: { ...cron, begin: '00:00', end: '23:59' },
          },
        ]),
      );
      return idOf(created);
    },
    snapshotTasks: tasksOf,
    async deleteSnapshotTasks(dataset) {
      for (const task of await tasksOf(dataset)) {
        await firstValueFrom(client.api.call('pool.snapshottask.delete', [task.id]));
      }
    },
  };
}

export function scrubTasks(
  client: Client,
): Pick<Admin, 'poolId' | 'scrubTasks' | 'createScrubTask' | 'deleteScrubTask' | 'scrubUnderWay' | 'stopScrub'> {
  return {
    async poolId(name) {
      const rows = records(await firstValueFrom(client.api.query('pool.query', [['name', '=', name]])));
      return number(rows.find((row) => row['name'] === name)?.['id']);
    },
    async scrubTasks(pool) {
      return records(await firstValueFrom(client.api.query('pool.scrub.query', [['pool', '=', pool]])))
        .filter((row): row is Record<string, unknown> & { id: number } => row['pool'] === pool && typeof row['id'] === 'number')
        .map(
          (row): ScrubTaskRow => ({
            id: row.id,
            pool,
            enabled: flag(row['enabled']),
            threshold: number(row['threshold']),
            description: text(row['description']),
            schedule: record(row['schedule']),
          }),
        );
    },
    async createScrubTask(task) {
      const payload = {
        pool: task.pool,
        ...(task.enabled === null ? {} : { enabled: task.enabled }),
        ...(task.threshold === null ? {} : { threshold: task.threshold }),
        ...(task.description === null ? {} : { description: task.description }),
        ...(task.schedule === null ? {} : { schedule: task.schedule }),
      };
      return idOf(await firstValueFrom(client.api.call('pool.scrub.create', [payload as never])));
    },
    async deleteScrubTask(id) {
      await firstValueFrom(client.api.call('pool.scrub.delete', [id]));
    },
    async scrubUnderWay(name) {
      const rows = records(await firstValueFrom(client.api.query('pool.query', [['name', '=', name]])));
      const scan = record(rows.find((row) => row['name'] === name)?.['scan']);
      if (scan?.['function'] !== 'SCRUB' || scan['state'] !== 'SCANNING') {
        return null;
      }
      // As storage_scrub_history reads it: a paused scrub stays SCANNING with a pause time.
      return scan['pause'] ? 'PAUSED' : 'SCANNING';
    },
    async stopScrub(name) {
      await lastValueFrom(client.api.job('pool.scrub.scrub', [name, 'STOP']));
    },
  };
}

export function automatedTasks(
  client: Client,
): Pick<
  Admin,
  | 'createCronJob'
  | 'cronJob'
  | 'deleteCronJob'
  | 'createRsyncTask'
  | 'rsyncTask'
  | 'deleteRsyncTask'
  | 'createInitScript'
  | 'initScript'
  | 'deleteInitScript'
> {
  const rsyncTask = async (description: string): Promise<TaskRow | null> =>
    taskRow(
      records(await firstValueFrom(client.api.query('rsynctask.query', [['desc', '=', description]]))).find(
        (candidate) => candidate['desc'] === description && typeof candidate['id'] === 'number',
      ),
    );
  const cronJob = async (description: string): Promise<CronJobRow | null> => {
    const row = records(
      await firstValueFrom(client.api.query('cronjob.query', [['description', '=', description]])),
    ).find((candidate) => candidate['description'] === description && typeof candidate['id'] === 'number');
    return row === undefined
      ? null
      : {
          id: row['id'] as number,
          description,
          user: text(row['user']),
          enabled: flag(row['enabled']),
          schedule: record(row['schedule']),
        };
  };
  const initScript = async (comment: string): Promise<InitScriptRow | null> => {
    const row = records(
      await firstValueFrom(client.api.query('initshutdownscript.query', [['comment', '=', comment]])),
    ).find((candidate) => candidate['comment'] === comment && typeof candidate['id'] === 'number');
    return row === undefined
      ? null
      : {
          id: row['id'] as number,
          comment,
          type: text(row['type']),
          when: text(row['when']),
          enabled: flag(row['enabled']),
        };
  };
  return {
    async createCronJob(description, cron) {
      const created: unknown = await firstValueFrom(
        client.api.call('cronjob.create', [
          { description, command: E2E_COMMAND, user: 'root', enabled: false, schedule: cron },
        ]),
      );
      return idOf(created);
    },
    cronJob,
    async deleteCronJob(description) {
      const row = await cronJob(description);
      if (row !== null) {
        await firstValueFrom(client.api.call('cronjob.delete', [row.id]));
      }
    },
    async createRsyncTask(description, path, schedule) {
      // MODULE mode names a host and a module and takes no credential; the
      // task is never run, so nothing listens there.
      const created: unknown = await firstValueFrom(
        client.api.call('rsynctask.create', [
          {
            desc: description,
            path,
            user: 'root',
            mode: 'MODULE',
            remotehost: '127.0.0.1',
            remotemodule: 'truenas-mcp-e2e',
            direction: 'PUSH',
            delete: false,
            enabled: false,
            schedule,
          },
        ]),
      );
      return idOf(created);
    },
    rsyncTask,
    async deleteRsyncTask(description) {
      const row = await rsyncTask(description);
      if (row !== null) {
        await firstValueFrom(client.api.call('rsynctask.delete', [row.id]));
      }
    },
    async createInitScript(comment) {
      const created: unknown = await firstValueFrom(
        client.api.call('initshutdownscript.create', [
          { comment, type: 'COMMAND', command: E2E_COMMAND, when: 'POSTINIT', enabled: false },
        ]),
      );
      return idOf(created);
    },
    initScript,
    async deleteInitScript(comment) {
      const row = await initScript(comment);
      if (row !== null) {
        await firstValueFrom(client.api.call('initshutdownscript.delete', [row.id]));
      }
    },
  };
}

export function services(client: Client): Pick<Admin, 'service' | 'controlService' | 'setServiceEnable'> {
  return {
    async service(name) {
      const row = records(await firstValueFrom(client.api.query('service.query', [['service', '=', name]]))).find(
        (candidate) => candidate['service'] === name,
      );
      return row === undefined
        ? null
        : ({ service: name, state: text(row['state']), enable: flag(row['enable']) } satisfies ServiceRow);
    },
    async controlService(verb, name) {
      await lastValueFrom(client.api.job('service.control', [verb, name]));
    },
    async setServiceEnable(name, enable) {
      await firstValueFrom(client.api.call('service.update', [name, { enable }]));
    },
  };
}
