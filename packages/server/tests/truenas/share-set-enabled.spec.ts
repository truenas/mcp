import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, an update journey (journey.ts): share_set_enabled switching off an
 * SMB share and an NFS export the spec makes through the suite's client, each
 * planned, confirmed and read back off a real TrueNAS through shares_list
 * (`enabled`) and the suite's client. One describe per protocol, so only one
 * of the two exists at a time: shares_list finds the row by `id`, which an
 * SMB share and an NFS export can share. The NFS export admits only
 * 192.0.2.0/24, a documentation range. Teardown removes what each made.
 */

needs('pool').describe('share_set_enabled on an SMB share of a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('ssed')}`;
  const path = `/mnt/${dataset}`;
  const share = e2eName('sse');
  const smbUser = e2eName('sseu');
  let id = 0;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });
  journey.created({
    what: `group ${smbUser}`,
    remove: (admin) => admin.deleteGroup(smbUser),
    exists: async (admin) => (await admin.group(smbUser)) !== null,
  });
  journey.created({
    what: `user ${smbUser}`,
    remove: (admin) => admin.deleteUser(smbUser),
    exists: async (admin) => (await admin.user(smbUser)) !== null,
  });
  journey.created({
    what: `SMB share ${share}`,
    remove: (admin) => admin.deleteSmbShare(share),
    exists: async (admin) => (await admin.smbShare(share)) !== null,
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
    await journey.admin().createSmbUser(smbUser);
    id = await journey.admin().createSmbShare(share, path);
  }, 60_000);

  it('plans without switching, then switches off the share the plan named', async () => {
    const admin = journey.admin();
    expect(await admin.smbShare(share)).toMatchObject({ id, enabled: true });
    const { value } = await journey.actThenRead({
      tool: 'share_set_enabled',
      args: { protocol: 'SMB', id, enabled: false },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Disable the SMB share with name "${share}", path "${path}" (id ${id}). ` +
            'Only the enabled flag is sent.',
        );
        expect(await admin.smbShare(share)).toMatchObject({ id, enabled: true });
      },
      reads: { id, protocol: 'SMB', name: share, enabled: false },
    });

    expect(value).toMatchObject({
      protocol: 'SMB',
      id,
      requested_enabled: false,
      previously_enabled: true,
      resulting_enabled: false,
      changed: true,
      confirmed: true,
    });
    expect(await admin.smbShare(share)).toMatchObject({ id, enabled: false });
  });
});

needs('pool').describe('share_set_enabled on an NFS export of a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('sned')}`;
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
    id = await journey.admin().createNfsShare(path, ['192.0.2.0/24'], true);
  }, 60_000);

  it('plans without switching, then switches off the export the plan named', async () => {
    const admin = journey.admin();
    expect(await admin.nfsShares(path)).toEqual([expect.objectContaining({ id, enabled: true })]);
    const { value } = await journey.actThenRead({
      tool: 'share_set_enabled',
      args: { protocol: 'NFS', id, enabled: false },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Disable the NFS export with path "${path}", no aliases (id ${id}). ` +
            'Only the enabled flag is sent.',
        );
        expect(await admin.nfsShares(path)).toEqual([expect.objectContaining({ id, enabled: true })]);
      },
      reads: { id, protocol: 'NFS', path, enabled: false },
    });

    expect(value).toMatchObject({
      protocol: 'NFS',
      id,
      requested_enabled: false,
      previously_enabled: true,
      resulting_enabled: false,
      changed: true,
      confirmed: true,
    });
    expect(await admin.nfsShares(path)).toEqual([expect.objectContaining({ id, enabled: false })]);
  });
});
