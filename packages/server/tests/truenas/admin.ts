import { randomBytes } from 'node:crypto';
import { createTrueNasClient, type DefaultApiDirectory, type TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import type { TrueNasTarget } from './environment';

/**
 * The suite's own connection to the system, through `@truenas/api-client`
 * rather than the server under test: it sets up and tears down what a
 * mutating spec writes, and checks the effect from outside the server.
 * Everything is found by name, so a teardown can remove what a create made
 * even when the create's answer was lost.
 */

export interface UserRow {
  id: number;
  username: string;
  full_name: string;
  /** The primary group's name. */
  group: string | null;
  smb: boolean | null;
  password_disabled: boolean | null;
}

export interface GroupRow {
  id: number;
  gid: number;
  name: string;
  smb: boolean | null;
}

export interface SmbShareRow {
  id: number;
  name: string;
  path: string;
}

export interface NfsShareRow {
  id: number;
  path: string;
  networks: string[];
  ro: boolean | null;
}

export interface Admin {
  /** Creates a filesystem dataset by its full name. */
  createDataset(name: string): Promise<void>;
  /** Destroys the dataset with its children and snapshots, if it exists. */
  destroyDataset(name: string): Promise<void>;
  datasetExists(name: string): Promise<boolean>;
  /** The dataset's type (`FILESYSTEM`, `VOLUME`), or null where it does not exist. */
  datasetType(name: string): Promise<string | null>;
  /** The full names (`dataset@snap`) of the dataset's own snapshots. */
  snapshotsOf(dataset: string): Promise<string[]>;
  /** Creates a local group with no members and returns its id. */
  createGroup(name: string): Promise<number>;
  group(name: string): Promise<GroupRow | null>;
  /** Deletes the local group, if it exists. */
  deleteGroup(name: string): Promise<void>;
  /**
   * Creates a local account with SMB access and a random password nobody
   * keeps, in a new primary group of the same name: TrueNAS refuses an SMB
   * share until such an account exists.
   */
  createSmbUser(username: string): Promise<void>;
  user(username: string): Promise<UserRow | null>;
  /** Deletes the local account, not its primary group, if it exists. */
  deleteUser(username: string): Promise<void>;
  smbShare(name: string): Promise<SmbShareRow | null>;
  deleteSmbShare(name: string): Promise<void>;
  /** Every NFS export of exactly this path. */
  nfsShares(path: string): Promise<NfsShareRow[]>;
  deleteNfsShares(path: string): Promise<void>;
  close(): void;
}

type Client = TrueNasApiClient<DefaultApiDirectory>;

/** Signs in with the target's API key. Fails fast on an unreachable host,
 * which the client would otherwise retry forever. */
export async function connectAdmin(target: TrueNasTarget): Promise<Admin> {
  try {
    await fetch(`https://${target.host}/api/versions`, { signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    throw new Error(`cannot reach https://${target.host}/api/versions: ${String(cause)}`);
  }
  const client = await createTrueNasClient<DefaultApiDirectory>({
    uuid: 'tier4-admin',
    hostnames: [target.host],
    enabled: true,
    systemName: 'tier4-admin',
  });
  try {
    const login = await firstValueFrom(
      client.authenticator.loginWithApiKey({ username: target.username, key: target.apiKey }),
    );
    if (String(login.response_type) !== 'SUCCESS') {
      throw new Error(`authentication failed (${login.response_type})`);
    }
  } catch (error) {
    client.close();
    throw error;
  }
  return { ...datasets(client), ...accounts(client), ...shares(client), close: () => client.close() };
}

// Every lookup below is matched on the response: an unrecognised filter is
// dropped, not refused.

function datasets(client: Client): Pick<
  Admin,
  'createDataset' | 'destroyDataset' | 'datasetExists' | 'datasetType' | 'snapshotsOf'
> {
  const datasetRow = async (name: string): Promise<{ type?: unknown } | null> => {
    const rows = await firstValueFrom(
      client.api.query('pool.dataset.query', [['id', '=', name]], { extra: { retrieve_children: false } }),
    );
    return rows.find((row) => row.id === name) ?? null;
  };
  const datasetExists = async (name: string): Promise<boolean> => (await datasetRow(name)) !== null;
  return {
    async createDataset(name) {
      await firstValueFrom(client.api.call('pool.dataset.create', [{ name, type: 'FILESYSTEM' }]));
    },
    async destroyDataset(name) {
      if (await datasetExists(name)) {
        await firstValueFrom(client.api.call('pool.dataset.delete', [name, { recursive: true }]));
      }
    },
    datasetExists,
    async datasetType(name) {
      const row = await datasetRow(name);
      return row === null ? null : String(row.type ?? null);
    },
    async snapshotsOf(dataset) {
      const rows = await firstValueFrom(client.api.query('pool.snapshot.query', [['dataset', '=', dataset]]));
      return rows
        .map((row) => row.name)
        .filter((name): name is string => typeof name === 'string' && name.startsWith(`${dataset}@`));
    },
  };
}

function accounts(client: Client): Pick<
  Admin,
  'createGroup' | 'group' | 'deleteGroup' | 'createSmbUser' | 'user' | 'deleteUser'
> {
  const group = async (name: string): Promise<GroupRow | null> => {
    const rows = await firstValueFrom(client.api.query('group.query', [['name', '=', name]]));
    const row = rows.find((candidate) => candidate.name === name && candidate.local === true);
    return row === undefined ? null : { id: row.id, gid: row.gid, name: row.name, smb: row.smb ?? null };
  };
  const user = async (username: string): Promise<UserRow | null> => {
    const rows = await firstValueFrom(client.api.query('user.query', [['username', '=', username]]));
    const row = rows.find((candidate) => candidate.username === username && candidate.local === true);
    if (row === undefined) {
      return null;
    }
    const primary = (row.group as { bsdgrp_group?: unknown } | null)?.bsdgrp_group;
    return {
      id: row.id,
      username: row.username,
      full_name: row.full_name,
      group: typeof primary === 'string' ? primary : null,
      smb: row.smb ?? null,
      password_disabled: row.password_disabled ?? null,
    };
  };
  return {
    async createGroup(name) {
      return firstValueFrom(client.api.call('group.create', [{ name, smb: false }]));
    },
    group,
    async deleteGroup(name) {
      const row = await group(name);
      if (row !== null) {
        await firstValueFrom(client.api.call('group.delete', [row.id]));
      }
    },
    async createSmbUser(username) {
      await firstValueFrom(
        client.api.call('user.create', [
          {
            username,
            full_name: username,
            group_create: true,
            smb: true,
            password: randomBytes(24).toString('base64url'),
          },
        ]),
      );
    },
    user,
    async deleteUser(username) {
      const row = await user(username);
      if (row !== null) {
        await firstValueFrom(client.api.call('user.delete', [row.id, { delete_group: false }]));
      }
    },
  };
}

function shares(client: Client): Pick<Admin, 'smbShare' | 'deleteSmbShare' | 'nfsShares' | 'deleteNfsShares'> {
  const smbShare = async (name: string): Promise<SmbShareRow | null> => {
    const rows = await firstValueFrom(client.api.query('sharing.smb.query', [['name', '=', name]]));
    const row = rows.find((candidate) => candidate.name === name);
    return row === undefined ? null : { id: row.id, name: row.name, path: row.path };
  };
  const nfsShares = async (path: string): Promise<NfsShareRow[]> => {
    const rows = await firstValueFrom(client.api.query('sharing.nfs.query', [['path', '=', path]]));
    return rows
      .filter((row) => row.path === path)
      .map((row) => ({ id: row.id, path: row.path, networks: row.networks ?? [], ro: row.ro ?? null }));
  };
  return {
    smbShare,
    async deleteSmbShare(name) {
      const row = await smbShare(name);
      if (row !== null) {
        await firstValueFrom(client.api.call('sharing.smb.delete', [row.id]));
      }
    },
    nfsShares,
    async deleteNfsShares(path) {
      for (const row of await nfsShares(path)) {
        await firstValueFrom(client.api.call('sharing.nfs.delete', [row.id]));
      }
    },
  };
}
