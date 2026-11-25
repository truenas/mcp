import { expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, create journeys (journey.ts): dataset_create planned, confirmed and
 * read back off a real TrueNAS through storage_list_datasets and the suite's
 * own client, three ways: with the name alone; with every setting it takes
 * but `share_type`, each read back as set on the dataset (`comments` through
 * the suite's client only, since no read tool reports it); and with
 * `share_type` SMB. It writes three datasets in the test pool and destroys
 * them in teardown.
 */

const GIB = 1024 ** 3;
const COMMENT = 'made by the truenas-mcp tier-4 suite';
const SETTINGS = {
  comments: COMMENT,
  compression: 'ZSTD',
  atime: 'OFF',
  recordsize: '64K',
  quota_bytes: 2 * GIB,
  // TrueNAS refuses a refquota under 1 GiB other than 0.
  refquota_bytes: GIB,
};

needs('pool').describe('dataset_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('ds')}`;
  const settled = `${journey.pool}/${e2eName('dset')}`;
  const shared = `${journey.pool}/${e2eName('dsmb')}`;
  for (const made of [dataset, settled, shared]) {
    journey.created({
      what: `dataset ${made}`,
      remove: (admin) => admin.destroyDataset(made),
      exists: (admin) => admin.datasetExists(made),
    });
  }

  it('plans without creating, then creates the filesystem dataset the plan named', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'dataset_create',
      args: { name: dataset },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create dataset ${dataset}`);
        expect(plan).toContain(`Create filesystem dataset "${dataset}" under "${journey.pool}".`);
        expect(await admin.datasetExists(dataset)).toBe(false);
      },
      readArgs: { pool: journey.pool },
      reads: { id: dataset, pool: journey.pool, type: 'FILESYSTEM', mountpoint: `/mnt/${dataset}` },
    });

    expect(value).toMatchObject({ name: dataset, created: { id: dataset, type: 'FILESYSTEM' } });
    expect(await admin.datasetType(dataset)).toBe('FILESYSTEM');
  });

  it('plans every setting it takes but share_type, then creates the dataset with each set on it', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'dataset_create',
      args: { name: settled, ...SETTINGS },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create dataset ${settled}\n`);
        expect(plan).toContain(
          `Set on it: \`comments\` "${COMMENT}"; \`compression\` ZSTD; \`atime\` OFF; \`recordsize\` 64K; ` +
            `\`quota\` ${2 * GIB} bytes (2 GiB); \`refquota\` ${GIB} bytes (1 GiB). Every other property is ` +
            "inherited from the parent or is ZFS's default.",
        );
        expect(await admin.datasetExists(settled)).toBe(false);
      },
      readArgs: { pool: journey.pool, properties: ['compression', 'atime', 'recordsize', 'quota', 'refquota'] },
      reads: {
        id: settled,
        type: 'FILESYSTEM',
        properties: {
          compression: { value: expect.stringMatching(/^zstd$/i), source: 'LOCAL' },
          atime: { value: expect.stringMatching(/^off$/i), source: 'LOCAL' },
          recordsize: { value: expect.stringMatching(/^64K$/i), source: 'LOCAL' },
          quota: { source: 'LOCAL' },
          refquota: { source: 'LOCAL' },
        },
      },
    });

    expect(value).toMatchObject({ name: settled, requested: { name: settled, ...SETTINGS } });
    expect((await admin.datasetProperty(settled, 'quota'))?.parsed).toBe(2 * GIB);
    expect((await admin.datasetProperty(settled, 'refquota'))?.parsed).toBe(GIB);
    expect(await admin.datasetComments(settled)).toBe(COMMENT);
  });

  it('plans an SMB dataset, then creates it with the SMB preset', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'dataset_create',
      args: { name: shared, share_type: 'SMB' },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create dataset ${shared}, set up for SMB sharing\n`);
        expect(plan).toContain(`Create filesystem dataset "${shared}" under "${journey.pool}".`);
        expect(plan).toContain('`share_type` SMB is sent. Who can reach it');
        expect(await admin.datasetExists(shared)).toBe(false);
      },
      readArgs: { pool: journey.pool },
      reads: { id: shared, type: 'FILESYSTEM', mountpoint: `/mnt/${shared}` },
    });

    expect(value).toMatchObject({ name: shared, requested: { name: shared, share_type: 'SMB' } });
    // The SMB preset makes names case-insensitive, which GENERIC does not (read from the TrueNAS source).
    expect((await admin.datasetProperty(shared, 'casesensitivity'))?.value).toMatch(/^insensitive$/i);
  });
});
