import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a change journey (journey.ts): snapshot_set_hold places TrueNAS's
 * hold on a snapshot of a dataset the spec makes in the test pool, then
 * releases it, each read back through snapshots_list with `report_held` and
 * through the suite's own client, which reads every hold tag. A held snapshot
 * cannot be destroyed, so teardown releases the hold before the dataset goes.
 */

needs('pool').describe('snapshot_set_hold on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('hold')}`;
  const snapshot = `${dataset}@${e2eName('held')}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  journey.created({
    what: `the holds on ${snapshot}`,
    remove: (admin) => admin.releaseSnapshot(snapshot),
    exists: async (admin) => ((await admin.snapshotHolds(snapshot)) ?? []).length > 0,
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
    await journey.admin().createSnapshot(dataset, snapshot.slice(dataset.length + 1));
  }, 60_000);

  it('plans without holding, places the hold, then releases it', async () => {
    const admin = journey.admin();
    const held = await journey.actThenRead({
      tool: 'snapshot_set_hold',
      args: { snapshot, held: true },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Place TrueNAS's hold on snapshot "${snapshot}".`);
        expect(plan).toContain('carries no `truenas` tag, so this will place one.');
        expect(await admin.snapshotHolds(snapshot)).toEqual([]);
      },
      readArgs: { dataset, report_held: true },
      reads: { name: snapshot, dataset, held: true },
    });
    expect(held.value).toMatchObject({ previously_held: false, resulting_held: true, changed: true });
    expect(await admin.snapshotHolds(snapshot)).toEqual(['truenas']);

    const released = await journey.actThenRead({
      tool: 'snapshot_set_hold',
      args: { snapshot, held: false },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Remove the holds on snapshot "${snapshot}".`);
        expect(plan).toContain('carries that tag, so this will remove it');
        expect(await admin.snapshotHolds(snapshot)).toEqual(['truenas']);
      },
      readArgs: { dataset, report_held: true },
      reads: { name: snapshot, dataset, held: false },
    });
    expect(released.value).toMatchObject({ previously_held: true, resulting_held: false, changed: true });
    expect(await admin.snapshotHolds(snapshot)).toEqual([]);
  });
});
