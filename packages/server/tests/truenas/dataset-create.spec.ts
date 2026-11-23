import { describe, expect, it } from 'vitest';
import { e2eName, journeySkipped, useJourney } from './journey';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): dataset_create planned, confirmed
 * and read back off a real TrueNAS through storage_list_datasets and the
 * suite's own client. It writes one dataset in the test pool and destroys it
 * in teardown.
 */

describe.skipIf(journeySkipped)('dataset_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('ds')}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });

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
});
