import { describe, expect, it } from 'vitest';
import { e2eName, journeySkipped, useJourney } from './journey';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): group_create planned, confirmed and
 * read back off a real TrueNAS through users_list and the suite's own
 * client; users_list does not show a group's SMB flag, so only the suite's
 * client checks it. It writes nothing in the test pool but skips without
 * one, as every journey does.
 * Teardown removes the group.
 */

describe.skipIf(journeySkipped)('group_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const group = e2eName('grp');
  journey.created({
    what: `group ${group}`,
    remove: (admin) => admin.deleteGroup(group),
    exists: async (admin) => (await admin.group(group)) !== null,
  });

  it('plans without creating, then creates the group the plan named', async () => {
    const admin = journey.admin();
    const { value, row } = await journey.actThenRead({
      tool: 'group_create',
      args: { name: group },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create local group "${group}" with no members. SMB is off (smb false).`);
        expect(await admin.group(group)).toBeNull();
      },
      readArgs: { limit: 1000 },
      reads: { name: group, local: true },
    });

    expect(value).toMatchObject({ group: { name: group, smb: false, users: [] }, confirmed: true });
    const made = await admin.group(group);
    expect(made).toMatchObject({ name: group, smb: false });
    expect(value).toMatchObject({ group_id: made?.id, group: { gid: made?.gid } });
    expect(row).toMatchObject({ id: made?.id, gid: made?.gid });
  });
});
