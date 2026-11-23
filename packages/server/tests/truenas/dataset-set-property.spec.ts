import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a change journey (journey.ts): dataset_set_property sets
 * `compression` on a dataset the spec makes in the test pool, and the change
 * is read back through storage_list_datasets, asking for the property, and
 * through the suite's own client. ZFS reports the value in its own letter
 * case, so the value is compared ignoring it. Teardown destroys the dataset.
 */

const ZSTD = /^zstd$/i;

needs('pool').describe('dataset_set_property on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('prop')}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
  }, 60_000);

  it('plans without changing it, then sets the property the plan named on this dataset', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'dataset_set_property',
      args: { dataset, property: 'compression', value: 'ZSTD' },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Set compression on ${dataset} to ZSTD (`);
        expect((await admin.datasetProperty(dataset, 'compression'))?.source).not.toBe('LOCAL');
      },
      readArgs: { pool: journey.pool, properties: ['compression'] },
      reads: { id: dataset, properties: { compression: { value: expect.stringMatching(ZSTD), source: 'LOCAL' } } },
    });

    expect(value).toMatchObject({
      dataset,
      property: 'compression',
      requested: 'ZSTD',
      lookup: 'FOUND',
      resulting_source: 'LOCAL',
      changed: true,
      confirmed: true,
    });
    expect(await admin.datasetProperty(dataset, 'compression')).toMatchObject({
      value: expect.stringMatching(ZSTD),
      source: 'LOCAL',
    });
  });
});
