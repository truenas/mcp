import { beforeAll, describe, expect, it } from 'vitest';
import { e2eName, useJourney } from '../truenas/journey';
import { needs } from '../truenas/needs';
import { SYSTEM } from '../truenas/session';
import { claudeMissing } from './available';
import { answer, expectNoTokenAndRecord, useClaude } from './claude';
import { expectApproved, expectDeclined, promptFor, readBack } from './journeys';

/**
 * Tier 5, the storage journeys: Claude Code, driven through its interactive
 * interface, is the MCP host of dist/cli.js against a real TrueNAS, with
 * `requireElicitation` unset. A person's keypress in Claude Code's approval
 * dialog approves snapshots_create and dataset_create, each changing the
 * system in the call that asked, and declines a second snapshots_create,
 * which changes nothing. Each is read back through its paired read tool and
 * the suite's own client, and no confirmation token reaches the model.
 * The reset, the test pool and teardown are tier 4's (tests/truenas/journey.ts).
 */

describe.skipIf(claudeMissing() !== null)('tier 5: Claude Code approves storage changes', () => {
  needs('pool').describe('snapshots_create and dataset_create on a real TrueNAS system', () => {
    const journey = useJourney();
    const claude = useClaude();
    const dataset = `${journey.pool}/${e2eName('t5sn')}`;
    const made = `${journey.pool}/${e2eName('t5ds')}`;
    const stamp = Date.now().toString(36);
    const accepted = `tier5-accepted-${stamp}`;
    const declined = `tier5-declined-${stamp}`;
    for (const name of [dataset, made]) {
      journey.created({
        what: `dataset ${name}`,
        remove: (admin) => admin.destroyDataset(name),
        exists: (admin) => admin.datasetExists(name),
      });
    }

    beforeAll(async () => {
      await journey.admin().createDataset(dataset);
    }, 60_000);

    it('snapshots_create, accepted in Claude Code, creates the snapshot in the same call', async () => {
      const admin = journey.admin();
      const snapshot = `${dataset}@${accepted}`;
      const args = { dataset, name: accepted };
      const session = await claude.ask(['snapshots_create'], promptFor('snapshots_create', args));
      expect(session.call).toMatchObject({ name: 'snapshots_create', arguments: args });
      expect(session.plan).toContain(`- [${SYSTEM}] Create snapshot "${snapshot}"`);
      expect(await admin.snapshotsOf(dataset)).not.toContain(snapshot);

      const { text } = await answer(session, 'accept');
      expect(await expectApproved(session, text)).toEqual({ created: snapshot });
      const row = await readBack(journey, 'snapshots_create', { dataset }, { name: snapshot });
      expect(row).toMatchObject({ name: snapshot, dataset });
      expect(await admin.snapshotsOf(dataset)).toContain(snapshot);
      await expectNoTokenAndRecord(session, 'snapshots_create accepted');
    });

    it('dataset_create, accepted in Claude Code, creates the dataset in the same call', async () => {
      const admin = journey.admin();
      const session = await claude.ask(['dataset_create'], promptFor('dataset_create', { name: made }));
      expect(session.call).toMatchObject({ name: 'dataset_create', arguments: { name: made } });
      expect(session.plan).toContain(`- [${SYSTEM}] Create dataset ${made}`);
      expect(await admin.datasetExists(made)).toBe(false);

      const { text } = await answer(session, 'accept');
      expect(await expectApproved(session, text)).toMatchObject({ name: made, created: { id: made } });
      const row = await readBack(journey, 'dataset_create', { pool: journey.pool }, { id: made });
      expect(row).toMatchObject({ id: made, type: 'FILESYSTEM' });
      expect(await admin.datasetType(made)).toBe('FILESYSTEM');
      await expectNoTokenAndRecord(session, 'dataset_create accepted');
    });

    it('snapshots_create, declined in Claude Code, changes nothing', async () => {
      const admin = journey.admin();
      const snapshot = `${dataset}@${declined}`;
      const args = { dataset, name: declined };
      const session = await claude.ask(['snapshots_create'], promptFor('snapshots_create', args));
      expect(session.call).toMatchObject({ name: 'snapshots_create', arguments: args });
      expect(session.plan).toContain(`- [${SYSTEM}] Create snapshot "${snapshot}"`);

      const { text } = await answer(session, 'decline');
      await expectDeclined(session, text);
      expect(await readBack(journey, 'snapshots_create', { dataset }, { name: snapshot })).toBeUndefined();
      expect(await admin.snapshotsOf(dataset)).not.toContain(snapshot);
      await expectNoTokenAndRecord(session, 'snapshots_create declined');
    });
  });
});
