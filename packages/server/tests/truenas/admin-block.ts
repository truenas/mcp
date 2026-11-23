import type { DefaultApiDirectory, TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import type { Admin, IscsiTargetRow, NvmeofSubsystemRow } from './admin';

/**
 * The suite's own reads and writes of block storage, for admin.ts: the iSCSI
 * portals and targets and the NVMe-oF subsystems the block journeys make,
 * change and remove. Every lookup is matched on the response, since an
 * unrecognised filter is dropped.
 */

type Client = TrueNasApiClient<DefaultApiDirectory>;

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected a list, got ${typeof value}`);
  }
  return value.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null);
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function idOf(created: unknown): number {
  const id = (created as { id?: unknown } | null)?.id;
  if (typeof id !== 'number') {
    throw new Error(`the create answered no id: ${JSON.stringify(created)}`);
  }
  return id;
}

export function iscsi(
  client: Client,
): Pick<
  Admin,
  'iscsiPortal' | 'iscsiPortalId' | 'deleteIscsiPortal' | 'createIscsiTarget' | 'iscsiTarget' | 'deleteIscsiTarget'
> {
  const iscsiPortalId = async (comment: string): Promise<number | null> => {
    const row = records(
      await firstValueFrom(client.api.query('iscsi.portal.query', [['comment', '=', comment]])),
    ).find((candidate) => candidate['comment'] === comment && typeof candidate['id'] === 'number');
    return row === undefined ? null : (row['id'] as number);
  };
  const iscsiTarget = async (name: string): Promise<IscsiTargetRow | null> => {
    const row = records(await firstValueFrom(client.api.query('iscsi.target.query', [['name', '=', name]]))).find(
      (candidate) => candidate['name'] === name && typeof candidate['id'] === 'number',
    );
    return row === undefined
      ? null
      : {
          id: row['id'] as number,
          name,
          alias: text(row['alias']),
          mode: text(row['mode']),
          groups: Array.isArray(row['groups']) ? records(row['groups']) : null,
          auth_networks: Array.isArray(row['auth_networks']) ? (row['auth_networks'] as unknown[]).map(String) : null,
        };
  };
  return {
    async iscsiPortal(comment) {
      // A second portal on an address one already listens on may be refused,
      // so a portal the system has is used as it is.
      const ids = records(await firstValueFrom(client.api.query('iscsi.portal.query', [])))
        .map((row) => row['id'])
        .filter((id): id is number => typeof id === 'number')
        .sort((a, b) => a - b);
      if (ids[0] !== undefined) {
        return ids[0];
      }
      return idOf(await firstValueFrom(client.api.call('iscsi.portal.create', [{ comment, listen: [{ ip: '0.0.0.0' }] }])));
    },
    iscsiPortalId,
    async deleteIscsiPortal(comment) {
      const id = await iscsiPortalId(comment);
      if (id !== null) {
        await firstValueFrom(client.api.call('iscsi.portal.delete', [id]));
      }
    },
    async createIscsiTarget(name, portal) {
      const created: unknown = await firstValueFrom(
        client.api.call('iscsi.target.create', [
          { name, mode: 'ISCSI', groups: [{ portal, initiator: null, authmethod: 'NONE' }], auth_networks: [] },
        ]),
      );
      return idOf(created);
    },
    iscsiTarget,
    async deleteIscsiTarget(name) {
      const row = await iscsiTarget(name);
      if (row !== null) {
        await firstValueFrom(client.api.call('iscsi.target.delete', [row.id, true]));
      }
    },
  };
}

export function nvmeof(
  client: Client,
): Pick<Admin, 'createNvmeofSubsystem' | 'nvmeofSubsystem' | 'deleteNvmeofSubsystem'> {
  const nvmeofSubsystem = async (name: string): Promise<NvmeofSubsystemRow | null> => {
    const row = records(await firstValueFrom(client.api.query('nvmet.subsys.query', [['name', '=', name]]))).find(
      (candidate) => candidate['name'] === name && typeof candidate['id'] === 'number',
    );
    return row === undefined
      ? null
      : {
          id: row['id'] as number,
          name,
          subnqn: text(row['subnqn']),
          allow_any_host: typeof row['allow_any_host'] === 'boolean' ? row['allow_any_host'] : null,
        };
  };
  return {
    async createNvmeofSubsystem(name, allowAnyHost) {
      return idOf(await firstValueFrom(client.api.call('nvmet.subsys.create', [{ name, allow_any_host: allowAnyHost }])));
    },
    nvmeofSubsystem,
    async deleteNvmeofSubsystem(name) {
      const row = await nvmeofSubsystem(name);
      if (row !== null) {
        await firstValueFrom(client.api.call('nvmet.subsys.delete', [row.id]));
      }
    },
  };
}
