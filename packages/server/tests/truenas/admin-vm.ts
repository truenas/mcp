import type { DefaultApiDirectory, TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom, lastValueFrom } from 'rxjs';
import type { Admin, VmDeviceRow, VmRow } from './admin';

/**
 * The suite's own reads and writes of virtual machines, for admin.ts: the
 * machines the VM journeys make, start, change and remove, and the zvols and
 * disk images beside them. Every lookup is matched on the response, since an
 * unrecognised filter is dropped.
 */

type Client = TrueNasApiClient<DefaultApiDirectory>;

/** What a machine the suite makes is given: no operating system needs more. */
export const VM_MEMORY_MIB = 256;

/** The size of the disk the suite gives a machine, and of a zvol it makes: 16 MiB. */
export const SMALL_VOLSIZE = 16 * 1024 * 1024;

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected a list, got ${typeof value}`);
  }
  return value.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null);
}

function numberOr(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function idOf(created: unknown): number {
  const id = (created as { id?: unknown } | null)?.id;
  if (typeof id !== 'number') {
    throw new Error(`the create answered no id: ${JSON.stringify(created)}`);
  }
  return id;
}

export function vms(
  client: Client,
): Pick<
  Admin,
  | 'nicInterface'
  | 'createVm'
  | 'vm'
  | 'startVm'
  | 'vmDiskPaths'
  | 'vmDevices'
  | 'deleteVm'
  | 'createVolume'
  | 'convertDisk'
> {
  const vm = async (name: string): Promise<VmRow | null> => {
    const row = records(await firstValueFrom(client.api.query('vm.query', [['name', '=', name]]))).find(
      (candidate) => candidate['name'] === name && typeof candidate['id'] === 'number',
    );
    if (row === undefined) {
      return null;
    }
    const status = (row['status'] ?? {}) as Record<string, unknown>;
    return {
      id: row['id'] as number,
      name,
      state: typeof status['state'] === 'string' ? status['state'] : null,
      pid: numberOr(status['pid']),
      vcpus: numberOr(row['vcpus']),
      cores: numberOr(row['cores']),
      threads: numberOr(row['threads']),
      memory: numberOr(row['memory']),
      cpuMode: typeof row['cpu_mode'] === 'string' ? row['cpu_mode'] : null,
      cpuModel: typeof row['cpu_model'] === 'string' ? row['cpu_model'] : null,
      autostart: typeof row['autostart'] === 'boolean' ? row['autostart'] : null,
    };
  };
  return {
    async nicInterface() {
      const names = records(await firstValueFrom(client.api.query('interface.query', [])))
        .map((row) => row['name'])
        .filter((name): name is string => typeof name === 'string' && name !== '')
        .sort();
      if (names[0] === undefined) {
        throw new Error('the system lists no network interface to attach a NIC to');
      }
      return names[0];
    },
    async createVm(name, zvol) {
      // Stopped, with no display and nothing to boot; it waits 10 seconds for
      // an ACPI shutdown, which nothing in it answers, before a restart forces it.
      const id = idOf(
        await firstValueFrom(
          client.api.call('vm.create', [
            {
              name,
              vcpus: 1,
              cores: 1,
              threads: 1,
              memory: VM_MEMORY_MIB,
              autostart: false,
              ensure_display_device: false,
              shutdown_timeout: 10,
            },
          ]),
        ),
      );
      await firstValueFrom(
        client.api.call('vm.device.create', [
          { vm: id, attributes: { dtype: 'DISK', create_zvol: true, zvol_name: zvol, zvol_volsize: SMALL_VOLSIZE } },
        ]),
      );
      return id;
    },
    vm,
    async startVm(id) {
      await firstValueFrom(client.api.call('vm.start', [id, { overcommit: false }]));
    },
    async vmDiskPaths(id) {
      return records(await firstValueFrom(client.api.query('vm.device.query', [['vm', '=', id]])))
        .filter((row) => row['vm'] === id)
        .map((row) => (row['attributes'] ?? {}) as Record<string, unknown>)
        .filter((attributes) => attributes['dtype'] === 'DISK' && typeof attributes['path'] === 'string')
        .map((attributes) => attributes['path'] as string);
    },
    async vmDevices(id): Promise<VmDeviceRow[]> {
      return records(await firstValueFrom(client.api.query('vm.device.query', [['vm', '=', id]])))
        .filter((row) => row['vm'] === id && typeof row['id'] === 'number')
        .map((row) => {
          const attributes = (row['attributes'] ?? {}) as Record<string, unknown>;
          return {
            id: row['id'] as number,
            dtype: typeof attributes['dtype'] === 'string' ? attributes['dtype'] : null,
            order: numberOr(row['order']),
            path: typeof attributes['path'] === 'string' ? attributes['path'] : null,
          };
        });
    },
    async deleteVm(name) {
      const row = await vm(name);
      if (row !== null) {
        await firstValueFrom(client.api.call('vm.delete', [row.id, { zvols: true, force: true }]));
      }
    },
    async createVolume(name, volsize) {
      await firstValueFrom(client.api.call('pool.dataset.create', [{ name, type: 'VOLUME', volsize }]));
    },
    async convertDisk(source, destination) {
      await lastValueFrom(client.api.job('vm.device.convert', [{ source, destination }]));
    },
  };
}
