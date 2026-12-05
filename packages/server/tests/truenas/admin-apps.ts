import type { DefaultApiDirectory, TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom, lastValueFrom, type Observable } from 'rxjs';
import type { Admin, AppRow, ContainerRow } from './admin';

/**
 * The suite's own reads and writes of applications and containers, for
 * admin.ts: the app engine's pool, the catalog, the applications the app
 * journeys install and remove, the ssh access they borrow to edit the catalog,
 * and the containers the container journeys make.
 * Every lookup is matched on the response, since an unrecognised filter is
 * dropped.
 */

type Client = TrueNasApiClient<DefaultApiDirectory>;

/** `container.*` is on TrueNAS 27 and later only, outside the oldest surface the client is typed for. */
interface LooseApi {
  call(method: string, params?: unknown[]): Observable<unknown>;
  job(method: string, params?: unknown[]): Observable<unknown>;
}

/** The client's `api`, untyped, for the methods its oldest surface lacks. */
export function looseApi(client: Client): LooseApi {
  return client.api as unknown as LooseApi;
}

/** How long the app engine may take to come up once it has a pool. */
const ENGINE_WAIT_MS = 180_000;

/** How long a catalog sync someone else started may hold off the suite's own. */
const CATALOG_WAIT_MS = 300_000;

const POLL_MS = 3_000;

/** Whether a rejection is the middleware's EBUSY: a job of that method is already running. */
function isBusy(error: unknown): boolean {
  const carrier = record(error) ?? {};
  return carrier['errname'] === 'EBUSY' || (text(carrier['message']) ?? '').includes('[EBUSY]');
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected a list, got ${typeof value}`);
  }
  return value.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Newest first, comparing each dot-separated part as a number where both are one. */
export function newestFirst(versions: string[]): string[] {
  const parts = (version: string): string[] => version.split(/[.-]/);
  return [...versions].sort((a, b) => {
    const [left, right] = [parts(a), parts(b)];
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const [x, y] = [left[i] ?? '', right[i] ?? ''];
      const order = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(y) - Number(x) : y.localeCompare(x);
      if (order !== 0) {
        return order;
      }
    }
    return 0;
  });
}

export function apps(client: Client): Pick<
  Admin,
  | 'appsPool'
  | 'setAppsPool'
  | 'waitForEngine'
  | 'syncCatalog'
  | 'catalogApp'
  | 'app'
  | 'installApp'
  | 'waitForApp'
  | 'deleteApp'
  | 'appConfig'
  | 'appForm'
  | 'updateApp'
> {
  const appsPool = async (): Promise<string | null> => {
    const pool = record(await firstValueFrom(client.api.call('docker.config')))?.['pool'];
    return typeof pool === 'string' && pool !== '' ? pool : null;
  };
  const app = async (name: string): Promise<AppRow | null> => {
    const row = records(await firstValueFrom(client.api.query('app.query', [['name', '=', name]]))).find(
      (candidate) => candidate['name'] === name,
    );
    return row === undefined ? null : { name, state: text(row['state']), version: text(row['version']) };
  };
  const waitForEngine = async (): Promise<void> => {
    let status: string | null = null;
    const end = Date.now() + ENGINE_WAIT_MS;
    while (Date.now() < end) {
      status = text(record(await firstValueFrom(client.api.call('docker.status')))?.['status']);
      if (status === 'RUNNING') {
        return;
      }
      await sleep(POLL_MS);
    }
    throw new Error(`the app engine reads ${status ?? 'no status'}, not RUNNING, after ${ENGINE_WAIT_MS / 1000} s`);
  };
  return {
    appsPool,
    async setAppsPool(pool) {
      await lastValueFrom(client.api.job('docker.update', [{ pool, migrate_applications: false }]));
      if (pool !== null) {
        await waitForEngine();
      }
    },
    waitForEngine,
    async syncCatalog() {
      // Choosing the apps pool starts a sync of its own, and a second is refused while it runs.
      const end = Date.now() + CATALOG_WAIT_MS;
      while (Date.now() < end) {
        try {
          await lastValueFrom(client.api.job('catalog.sync', []));
          return;
        } catch (error) {
          if (!isBusy(error)) {
            throw error;
          }
        }
        await sleep(POLL_MS);
      }
      throw new Error(`catalog.sync was refused as already running for ${CATALOG_WAIT_MS / 1000} s`);
    },
    async catalogApp(name) {
      const trains = record(await firstValueFrom(client.api.call('catalog.apps', [{ retrieve_all_trains: true }]))) ?? {};
      const train = Object.keys(trains).find((candidate) => Object.hasOwn(record(trains[candidate]) ?? {}, name));
      if (train === undefined) {
        throw new Error(`the catalog lists no app "${name}" in any train`);
      }
      const details = record(await firstValueFrom(client.api.call('catalog.get_app_details', [name, { train }])));
      const versions = record(details?.['versions']) ?? {};
      const usable = Object.keys(versions).filter((version) => {
        const entry = record(versions[version]);
        return entry !== null && entry['healthy'] !== false && entry['supported'] !== false;
      });
      return { train, versions: newestFirst(usable) };
    },
    app,
    async installApp(name, catalogApp, train, version) {
      await lastValueFrom(
        client.api.job('app.create', [{ app_name: name, catalog_app: catalogApp, train, version, values: {} }]),
      );
    },
    async waitForApp(name, state, ms) {
      let row: AppRow | null = null;
      const end = Date.now() + ms;
      while (Date.now() < end) {
        row = await app(name);
        if (row?.state === state) {
          return row;
        }
        await sleep(POLL_MS);
      }
      throw new Error(`the application ${name} reads ${JSON.stringify(row)}, not ${state}, after ${ms / 1000} s`);
    },
    async deleteApp(name) {
      if ((await app(name)) !== null) {
        await lastValueFrom(client.api.job('app.delete', [name, { remove_images: true, remove_ix_volumes: true }]));
      }
    },
    async appConfig(name) {
      return record(await firstValueFrom(client.api.call('app.config', [name]))) ?? {};
    },
    async appForm(name) {
      const rows = records(
        await firstValueFrom(client.api.query('app.query', [['id', '=', name]], { extra: { include_app_schema: true } })),
      );
      const details = record(rows.find((candidate) => candidate['id'] === name)?.['version_details']);
      const questions = record(details?.['schema'])?.['questions'];
      return Array.isArray(questions) ? questions : null;
    },
    async updateApp(name, values) {
      const job = record(await lastValueFrom(looseApi(client).job('app.update', [name, { values }])));
      // The client can complete a failed job's stream without raising. Its error is not quoted: it can echo values.
      if (job?.['state'] !== 'SUCCESS') {
        throw new Error(`app.update of ${name} ended ${JSON.stringify(job?.['state'])}, not SUCCESS`);
      }
    },
  };
}

/** The account's ssh access, which the app journeys lend a key of their own to edit the catalog (older-app-version.ts). */
export function sshAccess(client: Client): Pick<Admin, 'sshAccess' | 'setSshAccess'> {
  const row = async (username: string): Promise<Record<string, unknown>> => {
    const found = records(await firstValueFrom(client.api.query('user.query', [['username', '=', username]]))).find(
      (candidate) => candidate['username'] === username && candidate['local'] === true,
    );
    if (found === undefined) {
      throw new Error(`no local account "${username}"`);
    }
    return found;
  };
  return {
    async sshAccess(username) {
      const found = await row(username);
      const sudo = found['sudo_commands_nopasswd'];
      return {
        sshpubkey: text(found['sshpubkey']),
        sudo_commands_nopasswd: Array.isArray(sudo) ? sudo.filter((command) => typeof command === 'string') : [],
      };
    },
    async setSshAccess(username, access) {
      const { id } = await row(username);
      await firstValueFrom(looseApi(client).call('user.update', [id, access]));
    },
  };
}

/**
 * The image and build createContainer asks for: the first image the registry
 * lists, at its newest build. The registry lists builds oldest first, and its
 * oldest can be one upstream has already pruned (#234). The first image is
 * almalinux today; Alpine would not do, since its busybox init ignores the
 * graceful stop and restart container-power runs.
 */
export function containerImage(images: Record<string, unknown>[]): { name: string; version: string } | null {
  const image = images[0];
  const name = text(image?.['name']);
  const builds = records(image?.['versions'] ?? []).flatMap((entry) => text(entry['version']) ?? []);
  const version = newestFirst(builds)[0];
  return name === null || version === undefined ? null : { name, version };
}

export function containers(client: Client): Pick<
  Admin,
  'createContainer' | 'container' | 'startContainer' | 'stopContainer' | 'deleteContainer'
> {
  const api = looseApi(client);
  const query = async (name: string): Promise<Record<string, unknown>[]> =>
    records(await firstValueFrom(api.call('container.query', [[['name', '=', name]]])));
  const named = (rows: Record<string, unknown>[], name: string): Record<string, unknown> | undefined =>
    rows.find((candidate) => candidate['name'] === name && typeof candidate['id'] === 'number');
  const container = async (name: string): Promise<ContainerRow | null> => {
    const row = named(await query(name), name);
    if (row === undefined) {
      return null;
    }
    const status = record(row['status']) ?? {};
    return {
      id: row['id'] as number,
      name,
      state: text(status['state']),
      pid: typeof status['pid'] === 'number' ? status['pid'] : null,
    };
  };
  return {
    async createContainer(name, pool) {
      const images = records(await firstValueFrom(api.call('container.image.query_registry', [])));
      const image = containerImage(images);
      if (image === null) {
        throw new Error(`the container image registry lists no image, or its first has no version:${JSON.stringify(images)}`);
      }
      const job = record(
        await lastValueFrom(api.job('container.create', [{ name, pool, autostart: false, image }])),
      );
      const id = record(job?.['result'])?.['id'];
      if (typeof id === 'number') {
        return id;
      }
      // The client completes a failed job's stream without raising, with the job's last state.
      if (job?.['state'] !== 'SUCCESS') {
        throw new Error(
          `container.create ended ${JSON.stringify(job?.['state'])}, not SUCCESS: ${JSON.stringify(job?.['error'] ?? null)}`,
        );
      }
      // The job sometimes finishes with a null result though the container exists (#232).
      const rows = await query(name);
      const row = named(rows, name);
      if (row === undefined) {
        throw new Error(
          `container.create answered no id: ${JSON.stringify(job?.['result'])}, ` +
            `and container.query lists no "${name}": ${JSON.stringify(rows)}`,
        );
      }
      return row['id'] as number;
    },
    container,
    async startContainer(id) {
      // A plain call, not a job, as the client's own containerStart makes it.
      await firstValueFrom(api.call('container.start', [id]));
    },
    async stopContainer(id) {
      await lastValueFrom(api.job('container.stop', [id, { force: true, force_after_timeout: true }]));
    },
    async deleteContainer(name) {
      const row = await container(name);
      if (row !== null) {
        await lastValueFrom(api.job('container.delete', [row.id, { force: true }]));
      }
    },
  };
}
