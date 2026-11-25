import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): nfs_share_create planned, confirmed
 * and read back off a real TrueNAS through shares_list and the suite's own
 * client, exporting a dataset the spec creates in the test pool. The export
 * is read-only and admits only 192.0.2.0/24, a documentation range, so nobody
 * can mount it. shares_list shows neither, so the networks and read-only flag
 * are checked through the suite's client, and then through share_access,
 * which reports them for the export with the ACL on its path.
 * Teardown removes the export and the dataset.
 */

const NETWORKS = ['192.0.2.0/24'];

needs('pool').describe('nfs_share_create on a real TrueNAS system', () => {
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
    const { value } = await journey.actThenRead({
      tool: 'nfs_share_create',
      args,
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create an NFS export, `);
        expect(plan).toContain(`sharing.nfs.create [${JSON.stringify(args)}]`);
        expect(await admin.nfsShares(path)).toEqual([]);
      },
      reads: { protocol: 'NFS', path, name: null },
    });

    expect(value).toMatchObject({ share: { path, networks: NETWORKS, ro: true }, confirmed: true });
    expect(await admin.nfsShares(path)).toEqual([expect.objectContaining({ path, networks: NETWORKS, ro: true })]);
  });

  it('share_access reports the new export, its networks, read-only switch and ACL', async () => {
    const access = await journey.read('share_access', { share: path, protocol: 'NFS' });
    expect(access).toMatchObject({
      protocol: 'NFS',
      name: null,
      path,
      read_only: true,
      nfs: { networks: NETWORKS },
      acl: { entries: expect.any(Array) },
      acl_error: null,
      account: null,
    });
  });
});
