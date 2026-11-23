import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, an update journey (journey.ts): nfs_share_update planned, confirmed
 * and read back off a real TrueNAS through shares_list and the suite's own
 * client, on an export the spec makes through the suite's client of a
 * dataset in the test pool. The export admits only 192.0.2.0/25 and the
 * update widens it to 192.0.2.0/24, both in a documentation range, so nobody
 * can mount it before or after. shares_list shows the comment; the networks
 * and the read-only flag it does not, so those are checked through the
 * suite's client alone. Teardown removes the export and the dataset.
 */

const COMMENT = 'truenas-mcp tier 4';
const NETWORKS = ['192.0.2.0/24'];

needs('pool').describe('nfs_share_update on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('nfud')}`;
  const path = `/mnt/${dataset}`;
  let id = 0;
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
    id = await journey.admin().createNfsShare(path, ['192.0.2.0/25'], false);
  }, 60_000);

  it('plans without changing, then changes the networks, ro and comment the plan named', async () => {
    const admin = journey.admin();
    const before = await admin.nfsShares(path);
    expect(before).toEqual([expect.objectContaining({ id, networks: ['192.0.2.0/25'], ro: false })]);
    const { value } = await journey.actThenRead({
      tool: 'nfs_share_update',
      args: { id, comment: COMMENT, networks: NETWORKS, ro: true },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Change the NFS export with path "${path}", no aliases (id ${id}): `);
        expect(plan).toContain(`networks ${JSON.stringify(NETWORKS)} (now ["192.0.2.0/25"])`);
        expect(plan).toContain('ro true (now false)');
        expect(await admin.nfsShares(path)).toEqual(before);
      },
      reads: { id, protocol: 'NFS', path, comment: COMMENT },
    });

    expect(value).toMatchObject({
      id,
      lookup: 'FOUND',
      resulting: { networks: NETWORKS, ro: true },
      changed: true,
      confirmed: true,
    });
    expect(await admin.nfsShares(path)).toEqual([expect.objectContaining({ id, networks: NETWORKS, ro: true })]);
  });
});
