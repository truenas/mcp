import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): snapshot_clone clones a snapshot of
 * a dataset the spec makes in the test pool into a new dataset beside it, read
 * back through storage_list_datasets and the suite's own client. The clone
 * pins its snapshot, so teardown destroys the clone before the dataset.
 */

needs('pool').describe('snapshot_clone on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('csrc')}`;
  const snapshot = `${dataset}@${e2eName('csnp')}`;
  const clone = `${journey.pool}/${e2eName('cln')}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  journey.created({
    what: `clone ${clone}`,
    remove: (admin) => admin.destroyDataset(clone),
    exists: (admin) => admin.datasetExists(clone),
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
    await journey.admin().createSnapshot(dataset, snapshot.slice(dataset.length + 1));
  }, 60_000);

  it('plans without cloning, then creates the clone the plan named', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'snapshot_clone',
      args: { snapshot, destination: clone },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Clone snapshot "${snapshot}" into a new dataset "${clone}".`);
        expect(await admin.datasetExists(clone)).toBe(false);
      },
      readArgs: { pool: journey.pool },
      reads: { id: clone, pool: journey.pool, type: 'FILESYSTEM' },
    });

    expect(value).toMatchObject({ snapshot, destination: clone, destination_found: true });
    expect(await admin.datasetType(clone)).toBe('FILESYSTEM');
    expect(await admin.snapshotsOf(dataset)).toContain(snapshot);
  });
});
