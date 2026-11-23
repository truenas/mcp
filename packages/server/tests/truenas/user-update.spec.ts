import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, an update journey (journey.ts): user_update planned, confirmed and
 * read back off a real TrueNAS through users_list and the suite's own client,
 * on an account the spec makes through the suite's client, in a primary group
 * of its own, and a second group with no privilege that the update puts it
 * in. It writes nothing in the test pool but skips without one, as every
 * journey does. Teardown removes the account, then both groups.
 */

const FULL_NAME = 'truenas-mcp tier 4';

needs('pool').describe('user_update on a real TrueNAS system', () => {
  const journey = useJourney();
  const username = e2eName('uupd');
  const extra = e2eName('uupg');
  let id = 0;
  journey.created({
    what: `group ${extra}`,
    remove: (admin) => admin.deleteGroup(extra),
    exists: async (admin) => (await admin.group(extra)) !== null,
  });
  journey.created({
    what: `group ${username}`,
    remove: (admin) => admin.deleteGroup(username),
    exists: async (admin) => (await admin.group(username)) !== null,
  });
  journey.created({
    what: `user ${username}`,
    remove: (admin) => admin.deleteUser(username),
    exists: async (admin) => (await admin.user(username)) !== null,
  });

  beforeAll(async () => {
    await journey.admin().createGroup(extra);
    id = await journey.admin().createUser(username);
  }, 60_000);

  it('plans without changing, then changes the full name, shell and groups the plan named', async () => {
    const admin = journey.admin();
    const before = await admin.user(username);
    const group = await admin.group(extra);
    if (before === null || group === null) {
      throw new Error(`the suite's client lists no ${before === null ? `user ${username}` : `group ${extra}`}`);
    }
    // A shell the account does not have yet, so the plan states a change.
    const shell = before.shell === '/usr/bin/bash' ? '/usr/bin/zsh' : '/usr/bin/bash';
    const { value } = await journey.actThenRead({
      tool: 'user_update',
      args: { id, full_name: FULL_NAME, shell, groups: [extra] },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Change local user "${username}" (full name "${username}", id ${id}).`);
        expect(plan).toContain(`Full name: "${username}" → "${FULL_NAME}".`);
        expect(plan).toContain(`Login shell: ${JSON.stringify(before.shell)} → "${shell}".`);
        expect(plan).toContain(`Adds "${extra}" (id ${group.id}, gid ${group.gid}).`);
        expect(await admin.user(username)).toEqual(before);
      },
      readArgs: { limit: 1000 },
      reads: { id, username, full_name: FULL_NAME, shell, auxiliary_groups: [{ id: group.id, name: extra }] },
    });

    expect(value).toMatchObject({
      id,
      user: { full_name: FULL_NAME, shell, groups: [group.id] },
      confirmed: true,
    });
    expect(await admin.user(username)).toMatchObject({ full_name: FULL_NAME, shell, groups: [group.id] });
  });
});
