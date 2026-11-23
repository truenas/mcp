import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a change journey (journey.ts): dataset_rename renames a dataset the
 * spec makes in the test pool, and storage_list_datasets and the suite's own
 * client then list the new name and not the old one. Teardown destroys it
 * under either name.
 */

needs('pool').describe('dataset_rename on a real TrueNAS system', () => {
  const journey = useJourney();
  const from = `${journey.pool}/${e2eName('rnfr')}`;
  const to = `${journey.pool}/${e2eName('rnto')}`;
  for (const name of [from, to]) {
    journey.created({
      what: `dataset ${name}`,
      remove: (admin) => admin.destroyDataset(name),
      exists: (admin) => admin.datasetExists(name),
    });
  }

  beforeAll(async () => {
    await journey.admin().createDataset(from);
  }, 60_000);

  it('plans without renaming, then renames the dataset to the name the plan named', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'dataset_rename',
      args: { dataset: from, new_name: to },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Rename dataset "${from}" to "${to}". No descendant of it was listed`);
        expect(await admin.datasetExists(from)).toBe(true);
        expect(await admin.datasetExists(to)).toBe(false);
      },
      readArgs: { pool: journey.pool },
      reads: { id: to, pool: journey.pool, mountpoint: `/mnt/${to}` },
      gone: { id: from },
    });

    expect(value).toMatchObject({ old_name_listed: false, new_name_listed: true, renamed: true });
    expect(await admin.datasetExists(from)).toBe(false);
    expect(await admin.datasetExists(to)).toBe(true);
  });
});
