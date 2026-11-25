import type { DefaultApiDirectory, TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import type { Admin, BootEnvironmentRow, PoolDeviceRow, TaskRow } from './admin';
import { flag, idOf, record, records, taskRow, text } from './admin-tasks';

/**
 * The suite's own reads and writes for the disruptive journeys, for admin.ts:
 * boot environments, a local replication task, a pool device's state, and
 * when the system booted. Safe only on an appliance, where the revert after
 * each such spec undoes what these leave. Every lookup is matched on the response,
 * since an unrecognised filter is dropped.
 */

type Client = TrueNasApiClient<DefaultApiDirectory>;

export function bootEnvironments(
  client: Client,
): Pick<Admin, 'bootEnvironments' | 'cloneBootEnvironment' | 'activateBootEnvironment' | 'destroyBootEnvironment'> {
  const list = async (): Promise<BootEnvironmentRow[]> =>
    records(await firstValueFrom(client.api.query('boot.environment.query', [])))
      .filter((row) => typeof row['id'] === 'string')
      .map((row) => ({ name: row['id'] as string, active: flag(row['active']), activated: flag(row['activated']) }));
  return {
    bootEnvironments: list,
    async cloneBootEnvironment(source, target) {
      await firstValueFrom(client.api.call('boot.environment.clone', [{ id: source, target }]));
    },
    async activateBootEnvironment(name) {
      await firstValueFrom(client.api.call('boot.environment.activate', [{ id: name }]));
    },
    async destroyBootEnvironment(name) {
      if ((await list()).some((row) => row.name === name)) {
        await firstValueFrom(client.api.call('boot.environment.destroy', [{ id: name }]));
      }
    },
  };
}

export function replication(
  client: Client,
): Pick<
  Admin,
  'createLocalReplication' | 'scheduleReplication' | 'replicationId' | 'replicationTask' | 'deleteReplication'
> {
  const replicationTask = async (name: string): Promise<TaskRow | null> =>
    taskRow(
      records(await firstValueFrom(client.api.query('replication.query', [['name', '=', name]]))).find(
        (candidate) => candidate['name'] === name && typeof candidate['id'] === 'number',
      ),
    );
  const replicationId = async (name: string): Promise<number | null> => (await replicationTask(name))?.id ?? null;
  return {
    async createLocalReplication(name, source, target, schema) {
      const created: unknown = await firstValueFrom(
        client.api.call('replication.create', [
          {
            name,
            direction: 'PUSH',
            transport: 'LOCAL',
            source_datasets: [source],
            target_dataset: target,
            recursive: false,
            also_include_naming_schema: [schema],
            auto: false,
            retention_policy: 'NONE',
            enabled: true,
          } as never,
        ]),
      );
      return idOf(created);
    },
    async scheduleReplication(id, schedule) {
      await firstValueFrom(client.api.call('replication.update', [id, { auto: true, schedule } as never]));
    },
    replicationId,
    replicationTask,
    async deleteReplication(name) {
      const id = await replicationId(name);
      if (id !== null) {
        await firstValueFrom(client.api.call('replication.delete', [id]));
      }
    },
  };
}

/** The leaf whose `disk` is `disk`, anywhere in the pool's topology. */
function findDisk(nodes: unknown, disk: string): Record<string, unknown> | null {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const held = record(node);
    if (held === null) {
      continue;
    }
    if (held['disk'] === disk) {
      return held;
    }
    const nested = findDisk(held['children'], disk);
    if (nested !== null) {
      return nested;
    }
  }
  return null;
}

export function poolDevices(client: Client): Pick<Admin, 'poolDevice' | 'setPoolDeviceOnline'> {
  const pool = async (name: string): Promise<Record<string, unknown> | null> =>
    records(await firstValueFrom(client.api.query('pool.query', [['name', '=', name]]))).find(
      (row) => row['name'] === name,
    ) ?? null;
  const poolDevice = async (name: string, disk: string): Promise<PoolDeviceRow | null> => {
    const topology = record((await pool(name))?.['topology']);
    for (const category of Object.values(topology ?? {})) {
      const found = findDisk(category, disk);
      if (found !== null && typeof found['guid'] === 'string') {
        return { disk, guid: found['guid'], status: text(found['status']) };
      }
    }
    return null;
  };
  return {
    poolDevice,
    async setPoolDeviceOnline(name, disk, online) {
      const [row, device] = await Promise.all([pool(name), poolDevice(name, disk)]);
      const id = row?.['id'];
      if (typeof id !== 'number' || device === null) {
        throw new Error(`pool ${name} lists no disk ${disk}`);
      }
      const params: [number, { label: string }] = [id, { label: device.guid }];
      await firstValueFrom(online ? client.api.call('pool.online', params) : client.api.call('pool.offline', params));
    },
  };
}

export function boot(client: Client): Pick<Admin, 'bootedAt'> {
  return {
    async bootedAt() {
      const seconds = record(await firstValueFrom(client.api.call('system.info', [])))?.['uptime_seconds'];
      if (typeof seconds !== 'number') {
        throw new Error(`system.info reports no uptime_seconds: ${JSON.stringify(seconds)}`);
      }
      return Date.now() - seconds * 1000;
    },
  };
}
