import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, an update journey (journey.ts): smb_share_update planned, confirmed
 * and read back off a real TrueNAS through shares_list and the suite's own
 * client, on a share the spec makes through the suite's client of a dataset
 * in the test pool, after an account with SMB access, which TrueNAS needs
 * first. shares_list shows the comment; readonly and browsable it does not,
 * so those are checked through the suite's client alone. Teardown removes
 * the share, the account, its group and the dataset.
 */

const COMMENT = 'truenas-mcp tier 4';

needs('pool').describe('smb_share_update on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('smud')}`;
  const path = `/mnt/${dataset}`;
  const share = e2eName('smbu');
  const smbUser = e2eName('smuu');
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

  it('plans without changing, then changes the comment, readonly and browsable the plan named', async () => {
    const admin = journey.admin();
    const before = await admin.smbShare(share);
    expect(before).toMatchObject({ id, comment: '', readonly: false, browsable: true });
    const { value } = await journey.actThenRead({
      tool: 'smb_share_update',
      args: { id, comment: COMMENT, readonly: true, browsable: false },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Change the SMB share with name "${share}", path "${path}" (id ${id}): `);
        expect(plan).toContain(`comment "${COMMENT}" (now "")`);
        expect(plan).toContain('readonly true (now false)');
        expect(plan).toContain('browsable false (now true)');
        expect(await admin.smbShare(share)).toEqual(before);
      },
      reads: { id, protocol: 'SMB', name: share, path, comment: COMMENT },
    });

    expect(value).toMatchObject({
      id,
      lookup: 'FOUND',
      resulting: { comment: COMMENT, readonly: true, browsable: false },
      changed: true,
      confirmed: true,
    });
    expect(await admin.smbShare(share)).toMatchObject({ id, comment: COMMENT, readonly: true, browsable: false });
  });
});
