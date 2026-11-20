import { createTrueNasClient, type DefaultApiDirectory } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import type { TrueNasTarget } from './environment';

/**
 * The suite's own connection to the system, through `@truenas/api-client`
 * rather than the server under test: it sets up and tears down what a
 * mutating spec writes, and checks the effect from outside the server.
 */

export interface Admin {
  /** Creates a filesystem dataset by its full name. */
  createDataset(name: string): Promise<void>;
  /** Destroys the dataset with its children and snapshots, if it exists. */
  destroyDataset(name: string): Promise<void>;
  datasetExists(name: string): Promise<boolean>;
  /** The full names (`dataset@snap`) of the dataset's own snapshots. */
  snapshotsOf(dataset: string): Promise<string[]>;
  close(): void;
}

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

  // Matched on the response: an unrecognised filter is dropped, not refused.
  const datasetExists = async (name: string): Promise<boolean> => {
    const rows = await firstValueFrom(
      client.api.query('pool.dataset.query', [['id', '=', name]], { extra: { retrieve_children: false } }),
    );
    return rows.some((row) => row.id === name);
  };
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
    async snapshotsOf(dataset) {
      const rows = await firstValueFrom(client.api.query('pool.snapshot.query', [['dataset', '=', dataset]]));
      return rows
        .map((row) => row.name)
        .filter((name): name is string => typeof name === 'string' && name.startsWith(`${dataset}@`));
    },
    close: () => client.close(),
  };
}
