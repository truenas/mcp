import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): smb_share_create planned, confirmed
 * and read back off a real TrueNAS through shares_list and the suite's own
 * client, sharing a
 * dataset the spec creates in the test pool. TrueNAS refuses an SMB share
 * until a local account has SMB access, so the spec makes one first. It
 * passes `start_service: false`, leaving the SMB service as it found it.
 * share_access then reports the share it made, weighing that account.
 * Teardown removes the share, the account, its group and the dataset.
 */

needs('pool').describe('smb_share_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('smbd')}`;
  const path = `/mnt/${dataset}`;
  const share = e2eName('smb');
  const smbUser = e2eName('smbu');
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
  }, 60_000);

  it('plans without creating, then creates the share the plan named', async () => {
    const admin = journey.admin();
    const args = { name: share, path, start_service: false };
    const { value } = await journey.actThenRead({
      tool: 'smb_share_create',
      args,
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Share ${path} over SMB as "${share}"`);
        expect(await admin.smbShare(share)).toBeNull();
      },
      reads: { protocol: 'SMB', name: share, path },
    });

    expect(value).toMatchObject({ share: { name: share, path }, confirmed: true });
    expect(await admin.smbShare(share)).toMatchObject({ name: share, path });
  });

  it('share_access reports the new share and its ACL, weighing the account', async () => {
    const access = await journey.read('share_access', { share, protocol: 'SMB', account: smbUser });
    expect(access).toMatchObject({
      protocol: 'SMB',
      name: share,
      path,
      enabled: true,
      acl: { entries: expect.any(Array) },
      acl_error: null,
      account: {
        username: smbUser,
        access: expect.stringMatching(/^(NONE|READ|READ_WRITE|WRITE_ONLY|UNKNOWN)$/),
      },
    });
  });
});
