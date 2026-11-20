import { beforeAll, describe, expect, it } from 'vitest';
import { e2eName, journeySkipped, useJourney } from './journey';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): nfs_share_create planned, confirmed
 * and read back off a real TrueNAS through the suite's own client, exporting
 * a dataset the spec creates under TN_TEST_POOL. The export is read-only and
 * admits only 192.0.2.0/24, a documentation range, so nobody can mount it.
 * Teardown removes the export and the dataset.
 */

const NETWORKS = ['192.0.2.0/24'];

describe.skipIf(journeySkipped)('nfs_share_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('nfsd')}`;
  const path = `/mnt/${dataset}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  journey.created({
    what: `NFS export of ${path}`,
    remove: (admin) => admin.deleteNfsShares(path),
    exists: async (admin) => (await admin.nfsShares(path)).length > 0,
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
  }, 60_000);

  it('plans without creating, then creates the export the plan named', async () => {
    const admin = journey.admin();
    const args = { path, networks: NETWORKS, ro: true };
    const value = await journey.planAndConfirm('nfs_share_create', args, async (plan) => {
      expect(plan).toContain(`- [${SYSTEM}] Create an NFS export, `);
      expect(plan).toContain(`sharing.nfs.create [${JSON.stringify(args)}]`);
      expect(await admin.nfsShares(path)).toEqual([]);
    });

    expect(value).toMatchObject({ share: { path, networks: NETWORKS, ro: true }, confirmed: true });
    expect(await admin.nfsShares(path)).toEqual([expect.objectContaining({ path, networks: NETWORKS, ro: true })]);
  });
});
