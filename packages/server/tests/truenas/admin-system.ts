import type { DefaultApiDirectory, TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom, lastValueFrom } from 'rxjs';
import type { Admin, AlertRow, CertificateRow, DiskSlotRow, JobRow, TaskRow } from './admin';
import { flag, idOf, record, records, taskRow, text } from './admin-tasks';

/**
 * The suite's own reads and writes of alerts, certificates, cloud sync tasks
 * and their credentials, jobs and enclosure slots' locate lights, for
 * admin.ts: what the alert, certificate, cloud sync, job and disk identify
 * journeys change and put back. Every lookup is matched on the response,
 * since an unrecognised filter is dropped.
 */

type Client = TrueNasApiClient<DefaultApiDirectory>;

/** The job states a job does not move out of. */
const ENDED = new Set(['SUCCESS', 'FINISHED', 'FAILED', 'ERROR', 'ABORTED']);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function alerts(
  client: Client,
): Pick<Admin, 'alerts' | 'setAlertDismissed' | 'alertClasses' | 'setAlertClasses'> {
  return {
    async alerts() {
      return records(await firstValueFrom(client.api.call('alert.list', [])))
        .filter((row) => typeof row['uuid'] === 'string')
        .map(
          (row): AlertRow => ({
            uuid: row['uuid'] as string,
            klass: text(row['klass']),
            dismissed: flag(row['dismissed']),
            oneShot: flag(row['one_shot']),
          }),
        );
    },
    async setAlertDismissed(uuid, dismissed) {
      await firstValueFrom(client.api.call(dismissed ? 'alert.dismiss' : 'alert.restore', [uuid]));
    },
    async alertClasses() {
      const classes = record(record(await firstValueFrom(client.api.call('alertclasses.config', [])))?.['classes']);
      if (classes === null) {
        throw new Error('alertclasses.config answered no per-class map');
      }
      return classes;
    },
    async setAlertClasses(classes) {
      await firstValueFrom(client.api.call('alertclasses.update', [{ classes: classes as never }]));
    },
  };
}

export function certificates(client: Client): Pick<Admin, 'certificate' | 'deleteCertificate'> {
  // `select` narrows the read; only `id`, `name` and whether a CSR is held are
  // kept, since a row carries the private key.
  const certificate = async (name: string): Promise<CertificateRow | null> => {
    const row = records(
      await firstValueFrom(
        client.api.query('certificate.query', [['name', '=', name]], { select: ['id', 'name', 'CSR'] }),
      ),
    ).find((candidate) => candidate['name'] === name && typeof candidate['id'] === 'number');
    if (row === undefined) {
      return null;
    }
    const csr = text(row['CSR']);
    return { id: row['id'] as number, name, csr: csr !== null && csr.includes('BEGIN CERTIFICATE REQUEST') };
  };
  return {
    certificate,
    async deleteCertificate(name) {
      const row = await certificate(name);
      if (row !== null) {
        await lastValueFrom(client.api.job('certificate.delete', [row.id]));
      }
    },
  };
}

export function cloudSync(
  client: Client,
): Pick<
  Admin,
  | 'createHttpCredential'
  | 'cloudCredentialId'
  | 'deleteCloudCredential'
  | 'createCloudSync'
  | 'cloudSyncId'
  | 'cloudSyncTask'
  | 'deleteCloudSync'
  | 'runCloudSync'
  | 'fileNames'
> {
  const cloudCredentialId = async (name: string): Promise<number | null> => {
    const row = records(
      await firstValueFrom(client.api.query('cloudsync.credentials.query', [['name', '=', name]], { select: ['id', 'name'] })),
    ).find((candidate) => candidate['name'] === name && typeof candidate['id'] === 'number');
    return row === undefined ? null : (row['id'] as number);
  };
  const cloudSyncTask = async (description: string): Promise<TaskRow | null> =>
    taskRow(
      records(await firstValueFrom(client.api.query('cloudsync.query', [['description', '=', description]]))).find(
        (candidate) => candidate['description'] === description && typeof candidate['id'] === 'number',
      ),
    );
  const cloudSyncId = async (description: string): Promise<number | null> =>
    (await cloudSyncTask(description))?.id ?? null;
  return {
    async createHttpCredential(name, url) {
      return idOf(
        await firstValueFrom(client.api.call('cloudsync.credentials.create', [{ name, provider: { type: 'HTTP', url } }])),
      );
    },
    cloudCredentialId,
    async deleteCloudCredential(name) {
      const id = await cloudCredentialId(name);
      if (id !== null) {
        await firstValueFrom(client.api.call('cloudsync.credentials.delete', [id]));
      }
    },
    async createCloudSync(description, credentials, path, preScript) {
      const created: unknown = await firstValueFrom(
        client.api.call('cloudsync.create', [
          {
            description,
            path,
            credentials,
            attributes: { folder: '' },
            direction: 'PULL',
            transfer_mode: 'COPY',
            pre_script: preScript,
            snapshot: false,
            // Its schedule fires on 1 January only; the spec starts it by hand.
            schedule: { minute: '0', hour: '0', dom: '1', month: '1', dow: '*' },
            enabled: true,
          },
        ]),
      );
      return idOf(created);
    },
    cloudSyncId,
    cloudSyncTask,
    async deleteCloudSync(description) {
      const id = await cloudSyncId(description);
      if (id !== null) {
        await firstValueFrom(client.api.call('cloudsync.delete', [id]));
      }
    },
    async runCloudSync(id) {
      return firstValueFrom(client.api.callAndGetJobId('cloudsync.sync', [id]));
    },
    async fileNames(path) {
      return records(await firstValueFrom(client.api.call('filesystem.listdir', [path])))
        .map((row) => text(row['name']))
        .filter((name): name is string => name !== null);
    },
  };
}

const DISK_SLOT_ELEMENT = 'Array Device Slot';

export function enclosures(client: Client): Pick<Admin, 'diskSlots' | 'setIdentifyLight'> {
  return {
    async diskSlots() {
      return records(await firstValueFrom(client.api.query('enclosure2.query'))).flatMap((enclosure) => {
        const enclosureId = text(enclosure['id']);
        const slots = record(record(enclosure['elements'])?.[DISK_SLOT_ELEMENT]);
        if (enclosureId === null || slots === null) {
          return [];
        }
        return Object.entries(slots).flatMap(([key, value]): DiskSlotRow[] => {
          const element = record(value);
          const disk = text(element?.['dev']);
          if (element === null || disk === null || disk === '' || !/^\d+$/.test(key)) {
            return [];
          }
          return [
            {
              disk,
              enclosureId,
              slot: Number(key),
              supportsIdentify: flag(element['supports_identify_light']),
              light: text(element['drive_bay_light_status']),
            },
          ];
        });
      });
    },
    async setIdentifyLight({ enclosureId, slot }, on) {
      await firstValueFrom(
        client.api.call('enclosure2.set_slot_status', [{ enclosure_id: enclosureId, slot, status: on ? 'ON' : 'OFF' }]),
      );
    },
  };
}

export function jobs(client: Client): Pick<Admin, 'job' | 'abortJob'> {
  const job = async (id: number): Promise<JobRow | null> => {
    const row = records(
      await firstValueFrom(
        client.api.query('core.get_jobs', [['id', '=', id]], { select: ['id', 'method', 'state'] }),
      ),
    ).find((candidate) => candidate['id'] === id);
    return row === undefined ? null : { id, method: text(row['method']), state: text(row['state']) };
  };
  return {
    job,
    async abortJob(id) {
      const before = await job(id);
      if (before === null || ENDED.has(before.state ?? '')) {
        return;
      }
      await firstValueFrom(client.api.call('core.job_abort', [id]));
      for (let waited = 0; waited < 30_000; waited += 1_000) {
        if (ENDED.has((await job(id))?.state ?? '')) {
          return;
        }
        await sleep(1_000);
      }
    },
  };
}

/** Whether the job is in a state it does not move out of. */
export function jobEnded(row: JobRow | null): boolean {
  return row !== null && ENDED.has(row.state ?? '');
}
