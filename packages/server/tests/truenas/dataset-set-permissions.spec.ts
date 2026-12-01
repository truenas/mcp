import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, change journeys (journey.ts): dataset_set_permissions gives a
 * dataset the spec makes in the test pool to an account the spec makes, with
 * mode 750, and dataset_create makes a second dataset owned the same way. Each
 * is read back through dataset_permissions and the suite's own client.
 * Teardown destroys both datasets, then the account and its primary group.
 */

needs('pool').describe('dataset_set_permissions on a real TrueNAS system', () => {
  const journey = useJourney();
  const username = e2eName('perm');
  const dataset = `${journey.pool}/${e2eName('perm')}`;
  const created = `${journey.pool}/${e2eName('pcre')}`;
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
  for (const made of [dataset, created]) {
    journey.created({
      what: `dataset ${made}`,
      remove: (admin) => admin.destroyDataset(made),
      exists: (admin) => admin.datasetExists(made),
    });
  }

  beforeAll(async () => {
    await journey.admin().createUser(username);
    await journey.admin().createDataset(dataset);
  }, 60_000);

  it('plans without changing it, then sets the owner, group and mode the plan named', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'dataset_set_permissions',
      args: { dataset, user: username, group: username, mode: '750' },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Set user ${username}, group ${username} and mode 750 on ${dataset}`);
        expect(plan).toContain('It is now owned by user "root" (uid 0)');
        expect((await admin.datasetOwnership(dataset))?.user).toBe('root');
      },
      readArgs: { dataset },
      reads: { dataset: { id: dataset, ownership: { user: username, group: username, mode_octal: '0750' } } },
    });

    expect(value).toMatchObject({ dataset, ended: true, succeeded: true, confirmed: true, changed: true });
    expect(await admin.datasetOwnership(dataset)).toEqual({ user: username, group: username, mode: '750' });
  });

  it('creates a dataset and sets its owner, group and mode after the create', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'dataset_create',
      args: { name: created, user: username, group: username, mode: '750' },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Set user ${username}, group ${username} and mode 750 on it`);
        expect(await admin.datasetExists(created)).toBe(false);
      },
      through: { read: 'dataset_permissions', field: 'dataset' },
      readArgs: { dataset: created },
      reads: { dataset: { id: created, ownership: { user: username, group: username, mode_octal: '0750' } } },
    });

    expect(value).toMatchObject({ name: created, permissions: { setperm_error: null, confirmed: true }, complete: true });
    expect(await admin.datasetOwnership(created)).toEqual({ user: username, group: username, mode: '750' });
  });
});
