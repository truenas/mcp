import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a change journey (journey.ts): snapshot_set_hold places TrueNAS's
 * hold on a snapshot of a dataset the spec makes in the test pool, then
 * releases it, each read back through snapshots_list with `report_held` and
 * through the suite's own client, which reads every hold tag. Then, in a
 * describe of its own, the same recursively, on a dataset with a child and a
 * snapshot of each under one name: snapshots_list on the child shows the
 * recursion reached it. A held snapshot cannot be destroyed, so teardown
 * releases the holds before the dataset goes.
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

needs('pool').describe('snapshot_set_hold, recursive, on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('hldr')}`;
  const child = `${dataset}/child`;
  const name = e2eName('held');
  const snapshot = `${dataset}@${name}`;
  const childSnapshot = `${child}@${name}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  for (const held of [snapshot, childSnapshot]) {
    journey.created({
      what: `the holds on ${held}`,
      remove: (admin) => admin.releaseSnapshot(held),
      exists: async (admin) => ((await admin.snapshotHolds(held)) ?? []).length > 0,
    });
  }

  beforeAll(async () => {
    const admin = journey.admin();
    await admin.createDataset(dataset);
    await admin.createDataset(child);
    await admin.createSnapshot(dataset, name);
    await admin.createSnapshot(child, name);
  }, 60_000);

  it('plans a recursive hold that reaches the child, places it on both, then releases both', async () => {
    const admin = journey.admin();
    const held = await journey.actThenRead({
      tool: 'snapshot_set_hold',
      args: { snapshot, held: true, recursive: true },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Place TrueNAS's hold on snapshot "${snapshot}". RECURSIVELY: this is applied to the ` +
            "snapshot's children as well as to it, so it reaches more than the one snapshot named. The snapshot " +
            "named carries no `truenas` tag, so this will place one. Its children's hold state was not read",
        );
        expect(await admin.snapshotHolds(snapshot)).toEqual([]);
        expect(await admin.snapshotHolds(childSnapshot)).toEqual([]);
      },
      // The child's snapshot, which only the recursion reaches.
      readArgs: { dataset: child, report_held: true },
      reads: { name: childSnapshot, dataset: child, held: true },
    });
    expect(held.value).toMatchObject({ recursive: true, previously_held: false, resulting_held: true, changed: true });
    expect(await admin.snapshotHolds(snapshot)).toEqual(['truenas']);
    expect(await admin.snapshotHolds(childSnapshot)).toEqual(['truenas']);

    const released = await journey.actThenRead({
      tool: 'snapshot_set_hold',
      args: { snapshot, held: false, recursive: true },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Remove the holds on snapshot "${snapshot}".`);
        expect(plan).toContain('RECURSIVELY: this is applied to the snapshot\'s children as well as to it');
        expect(plan).toContain('The snapshot named carries that tag, so this will remove it');
        expect(await admin.snapshotHolds(childSnapshot)).toEqual(['truenas']);
      },
      readArgs: { dataset: child, report_held: true },
      reads: { name: childSnapshot, dataset: child, held: false },
    });
    expect(released.value).toMatchObject({ recursive: true, previously_held: true, resulting_held: false, changed: true });
    expect(await admin.snapshotHolds(snapshot)).toEqual([]);
    expect(await admin.snapshotHolds(childSnapshot)).toEqual([]);
  });
});
