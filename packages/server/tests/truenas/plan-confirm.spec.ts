import { beforeAll, describe, expect, it } from 'vitest';
import type { Admin } from './admin';
import { e2eName, journeySkipped, useJourney } from './journey';
import { SYSTEM } from './session';

/**
 * Tier 4, the mutating path: snapshots_create planned, confirmed with the
 * token and executed by the built dist/cli.js against a real TrueNAS, the
 * approval-path test in tests/stdio.spec.ts step for step, as a create
 * journey (journey.ts), which also refuses the token a second time. It writes
 * only under a throwaway dataset it creates in the test pool, and destroys
 * it, with its snapshots, in teardown whether the test passed or not. The
 * effect is read back through snapshots_list and the suite's own client.
 */

/** The prefix of every snapshot this spec names; others on the dataset, such
 * as a recursive periodic task's on the pool, are not its business. */
const PREFIX = 'tier4-';

async function ownSnapshots(admin: Admin, dataset: string): Promise<string[]> {
  return (await admin.snapshotsOf(dataset)).filter((name) => name.startsWith(`${dataset}@${PREFIX}`));
}

describe.skipIf(journeySkipped)('a confirmed mutation on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('snap')}`;
  const name = `${PREFIX}${Date.now().toString(36)}`;
  const snapshot = `${dataset}@${name}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
  }, 60_000);

  it('plans, confirms with the token, creates the snapshot, and refuses the token a second time', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'snapshots_create',
      args: { dataset, name },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Create snapshot "${snapshot}"`);
        expect(await ownSnapshots(admin, dataset)).toEqual([]);
      },
      readArgs: { dataset },
      reads: { name: snapshot, dataset },
    });

    expect(value).toEqual({ created: snapshot });
    expect(await ownSnapshots(admin, dataset)).toEqual([snapshot]);
  });
});
