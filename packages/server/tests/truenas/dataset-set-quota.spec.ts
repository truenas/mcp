import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a change journey (journey.ts): dataset_set_quota puts a 1 GiB
 * `quota` on an empty dataset the spec makes in the test pool, far above what
 * it holds, and the limit is read back through datasets_quota_report and the
 * suite's own client. Teardown destroys the dataset.
 */

const GIB = 1024 ** 3;

needs('pool').describe('dataset_set_quota on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('quot')}`;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });

  beforeAll(async () => {
    await journey.admin().createDataset(dataset);
  }, 60_000);

  it('plans without changing it, then sets the quota the plan named', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'dataset_set_quota',
      args: { dataset, quota_bytes: GIB },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Set limits on dataset "${dataset}". Only quota is sent.`);
        expect(plan).toContain('`quota` (caps ');
        expect((await admin.datasetProperty(dataset, 'quota'))?.parsed).not.toBe(GIB);
      },
      reads: { id: dataset, pool: journey.pool, quota_bytes: GIB },
    });

    expect(value).toMatchObject({ dataset, quota_bytes: GIB, confirmed: true });
    expect((await admin.datasetProperty(dataset, 'quota'))?.parsed).toBe(GIB);
  });
});
