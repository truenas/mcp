import { beforeAll, expect, it } from 'vitest';
import { readTarget } from './environment';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, an update journey (journey.ts): user_set_locked locking and then
 * unlocking an account the spec makes through the suite's client, each
 * planned, confirmed and read back off a real TrueNAS through users_list
 * (`locked`) and the suite's client. Then the refusal: asked to lock the
 * account the suite signs in as, the plan fails and nothing is locked. It
 * writes nothing in the test pool but skips without one, as every journey
 * does. Teardown removes the account, then its group.
 */

const read = readTarget();

needs('pool').describe('user_set_locked on a real TrueNAS system', () => {
  const journey = useJourney();
  const username = e2eName('ulck');
  let id = 0;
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
    id = await journey.admin().createUser(username);
  }, 60_000);

  it('plans without locking, then locks the account the plan named', async () => {
    const admin = journey.admin();
    expect(await admin.user(username)).toMatchObject({ id, locked: false });
    const { value } = await journey.actThenRead({
      tool: 'user_set_locked',
      args: { id, locked: true },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Lock local user "${username}" (full name "${username}", id ${id}). ` +
            'Only the locked flag is sent. It is unlocked, so this will lock it.',
        );
        expect(await admin.user(username)).toMatchObject({ id, locked: false });
      },
      readArgs: { limit: 1000 },
      reads: { id, username, locked: true },
    });

    expect(value).toMatchObject({
      id,
      requested_locked: true,
      previously_locked: false,
      resulting_locked: true,
      changed: true,
      confirmed: true,
    });
    expect(await admin.user(username)).toMatchObject({ id, locked: true });
  });

  it('plans without unlocking, then unlocks it', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'user_set_locked',
      args: { id, locked: false },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Unlock local user "${username}" (full name "${username}", id ${id}). ` +
            'Only the locked flag is sent. It is locked, so this will unlock it.',
        );
        expect(await admin.user(username)).toMatchObject({ id, locked: true });
      },
      readArgs: { limit: 1000 },
      reads: { id, username, locked: false },
    });

    expect(value).toMatchObject({ id, previously_locked: true, resulting_locked: false, confirmed: true });
    expect(await admin.user(username)).toMatchObject({ id, locked: false });
  });

  it("refuses to lock the account the suite signs in as, and locks nothing", async () => {
    if (!('target' in read)) {
      throw new Error('unreachable: the describe skips without a target');
    }
    const admin = journey.admin();
    const own = await admin.user(read.target.username);
    if (own === null) {
      throw new Error(`the suite's client lists no local account ${read.target.username}`);
    }
    expect(own.locked).toBe(false);

    const planned = await journey.planOnly('user_set_locked', { id: own.id, locked: true });

    // A builtin or immutable account, such as root, is refused before the
    // own-account check is reached.
    const label = `"${read.target.username}" (full name ${JSON.stringify(own.full_name)}, id ${own.id})`;
    const field = own.builtin === true ? 'builtin' : own.immutable === true ? 'immutable' : null;
    const refusal =
      field === null
        ? `Account ${label} is the account this catalog is signed in to this system as (auth.me)`
        : `Account ${label} is ${field} (${field} true), and this tool does not lock or unlock it`;
    expect(planned).toEqual({ failure: expect.stringContaining(refusal) });
    expect(await admin.user(read.target.username)).toMatchObject({ id: own.id, locked: false });
  });
});
