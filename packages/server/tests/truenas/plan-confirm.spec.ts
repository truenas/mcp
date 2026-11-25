import { beforeAll, expect, it } from 'vitest';
import type { Admin } from './admin';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, the approval paths for snapshots_create against a real TrueNAS,
 * through the built dist/cli.js as journeys (journey.ts). The default path:
 * a client that advertises elicitation declines one plan, and nothing is
 * created, then accepts another, which runs in that one call with no token in
 * anything the model sees. The fallback: planned without a token, confirmed
 * with it, and the token refused a second time, the approval-path test in
 * tests/stdio.spec.ts step for step. It writes only under a throwaway dataset
 * it creates in the test pool, and destroys it, with its snapshots, in
 * teardown whether the tests passed or not. Each effect is read back through
 * snapshots_list and the suite's own client. Unlike the other journeys, each
 * call starts dist/cli.js afresh, so the server's startup and first connection
 * stay covered ahead of a mutating call.
 */

/** The prefix of every snapshot this spec names; others on the dataset, such
 * as a recursive periodic task's on the pool, are not its business. */
const PREFIX = 'tier4-';

/** A token is a UUID (ConfirmationService in packages/base). */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function ownSnapshots(admin: Admin, dataset: string): Promise<string[]> {
  return (await admin.snapshotsOf(dataset)).filter((name) => name.startsWith(`${dataset}@${PREFIX}`));
}

needs('pool').describe('the approval paths on a real TrueNAS system', () => {
  const journey = useJourney({ freshProcess: true });
  const dataset = `${journey.pool}/${e2eName('snap')}`;
  const stamp = Date.now().toString(36);
  const declined = `${PREFIX}declined-${stamp}`;
  const accepted = `${PREFIX}accepted-${stamp}`;
  const confirmed = `${PREFIX}${stamp}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
  }, 60_000);

  it('asks by elicitation, and a declined plan creates nothing', async () => {
    const admin = journey.admin();
    const answer = await journey.decline('snapshots_create', { dataset, name: declined }, async (plan) => {
      expect(plan).toContain(`- [${SYSTEM}] Create snapshot "${dataset}@${declined}"`);
      expect(await ownSnapshots(admin, dataset)).toEqual([]);
    });

    expect(answer).not.toMatch(UUID);
    const listed = (await journey.read('snapshots_list', { dataset })) as { snapshots: { name: string }[] };
    expect(listed.snapshots.map((row) => row.name)).not.toContain(`${dataset}@${declined}`);
    expect(await ownSnapshots(admin, dataset)).toEqual([]);
  });

  it('asks by elicitation, and an accepted plan creates the snapshot in the same call', async () => {
    const admin = journey.admin();
    const snapshot = `${dataset}@${accepted}`;
    const { value, text } = await journey.actThenRead({
      tool: 'snapshots_create',
      args: { dataset, name: accepted },
      approval: 'elicitation',
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create snapshot "${snapshot}"`);
        expect(await ownSnapshots(admin, dataset)).toEqual([]);
      },
      readArgs: { dataset },
      reads: { name: snapshot, dataset },
    });

    expect(value).toEqual({ created: snapshot });
    expect(text).not.toMatch(UUID);
    expect(await ownSnapshots(admin, dataset)).toEqual([snapshot]);
  });

  it('plans, confirms with the token, creates the snapshot, and refuses the token a second time', async () => {
    const admin = journey.admin();
    const snapshot = `${dataset}@${confirmed}`;
    const before = await ownSnapshots(admin, dataset);
    const { value } = await journey.actThenRead({
      tool: 'snapshots_create',
      args: { dataset, name: confirmed },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create snapshot "${snapshot}"`);
        expect(await ownSnapshots(admin, dataset)).toEqual(before);
      },
      readArgs: { dataset },
      reads: { name: snapshot, dataset },
    });

    expect(value).toEqual({ created: snapshot });
    expect((await ownSnapshots(admin, dataset)).sort()).toEqual([...before, snapshot].sort());
  });
});
