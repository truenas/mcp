import { beforeAll, describe, expect, it } from 'vitest';
import { e2eName, journeySkipped, useJourney } from './journey';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): user_create planned, confirmed and
 * read back off a real TrueNAS through users_list and the suite's own client.
 * user_create
 * creates no group, so the spec makes the primary group first. The account
 * gets no password and no SMB access, as the tool always creates it. It
 * writes nothing in the test pool but skips without one, as every journey
 * does. Teardown removes the account, then the group.
 */

describe.skipIf(journeySkipped)('user_create on a real TrueNAS system', () => {
  const journey = useJourney();
  const group = e2eName('ugrp');
  const username = e2eName('user');
  journey.created({
    what: `group ${group}`,
    remove: (admin) => admin.deleteGroup(group),
    exists: async (admin) => (await admin.group(group)) !== null,
  });
  journey.created({
    what: `user ${username}`,
    remove: (admin) => admin.deleteUser(username),
    exists: async (admin) => (await admin.user(username)) !== null,
  });

  beforeAll(async () => {
    await journey.admin().createGroup(group);
  }, 60_000);

  it('plans without creating, then creates the account the plan named', async () => {
    const admin = journey.admin();
    const args = { username, full_name: 'truenas-mcp tier 4', group };
    const { value } = await journey.actThenRead({
      tool: 'user_create',
      args,
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create user ${username}, with no password yet`);
        expect(plan).toContain(
          `Create local user "${username}", full name "truenas-mcp tier 4", with primary group "${group}"`,
        );
        expect(await admin.user(username)).toBeNull();
      },
      readArgs: { limit: 1000 },
      reads: {
        username,
        full_name: 'truenas-mcp tier 4',
        local: true,
        password_disabled: true,
        smb: false,
        primary_group: { name: group },
      },
    });

    expect(value).toMatchObject({
      user: { username, full_name: 'truenas-mcp tier 4', password_disabled: true, smb: false },
      confirmed: true,
    });
    expect(await admin.user(username)).toMatchObject({
      username,
      full_name: 'truenas-mcp tier 4',
      group,
      password_disabled: true,
      smb: false,
    });
  });
});
