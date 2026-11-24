import { beforeAll, expect, it } from 'vitest';
import type { AlertRow } from './admin';
import { useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, journeys (journey.ts) on alerts, each planned, confirmed and read
 * back off a real TrueNAS through its paired read tool and the suite's client.
 *
 * alerts_dismiss, then alerts_restore, on an alert the system has raised. No
 * API call raises one on demand, so the spec takes the first alert
 * `alert.list` reports as not one-shot, restoring it first where it is
 * dismissed, and skips, saying so, where the system has raised none. A
 * one-shot alert is deleted when dismissed, so neither the restore nor
 * teardown could put it back. Teardown puts the alert back as it found it.
 *
 * alert_class_set sets one class's level and policy. Teardown writes the
 * whole per-class map back as it was read before.
 */

needs('pool').describe('alerts_dismiss and alerts_restore on a real TrueNAS system', () => {
  const journey = useJourney();
  let alert: AlertRow | undefined;
  journey.created({
    what: 'the dismissed state of the alert the spec took',
    async remove(admin) {
      const now = (await admin.alerts()).find((row) => row.uuid === alert?.uuid);
      if (alert?.dismissed != null && now !== undefined && now.dismissed !== alert.dismissed) {
        await admin.setAlertDismissed(alert.uuid, alert.dismissed);
      }
    },
    async exists(admin) {
      const now = (await admin.alerts()).find((row) => row.uuid === alert?.uuid);
      return alert?.dismissed != null && now !== undefined && now.dismissed !== alert.dismissed;
    },
  });

  beforeAll(async () => {
    const admin = journey.admin();
    alert = (await admin.alerts()).find((row) => row.oneShot === false);
    if (alert?.dismissed === true) {
      await admin.setAlertDismissed(alert.uuid, false);
    }
  }, 60_000);

  function taken(context: { skip: (note: string) => void }): AlertRow {
    if (alert === undefined) {
      context.skip(
        'the system has raised no alert it reports as not one-shot, and no API call raises one on demand',
      );
    }
    return alert as AlertRow;
  }

  it('plans a dismissal without dismissing, then dismisses the alert', async (context) => {
    const { uuid } = taken(context);
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'alerts_dismiss',
      args: { uuid },
      planned: async (plan) => {
        expect(plan).toContain(`(uuid ${uuid}). It is not dismissed, so this will dismiss it.`);
        expect((await admin.alerts()).find((row) => row.uuid === uuid)?.dismissed).toBe(false);
      },
      reads: { uuid, dismissed: true },
    });

    expect(value).toMatchObject({ uuid, lookup: 'FOUND', previously_dismissed: false, changed: true });
    expect((await admin.alerts()).find((row) => row.uuid === uuid)?.dismissed).toBe(true);
  });

  it('plans a restore without restoring, then restores the alert', async (context) => {
    const { uuid } = taken(context);
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'alerts_restore',
      args: { uuid },
      planned: async (plan) => {
        expect(plan).toContain(`(uuid ${uuid}). It is dismissed, so this will restore it.`);
        expect((await admin.alerts()).find((row) => row.uuid === uuid)?.dismissed).toBe(true);
      },
      reads: { uuid, dismissed: false },
    });

    expect(value).toMatchObject({ uuid, lookup: 'FOUND', previously_dismissed: true, changed: true });
    expect((await admin.alerts()).find((row) => row.uuid === uuid)?.dismissed).toBe(false);
  });
});

/** A class every TrueNAS lists, raised when a pool passes its capacity threshold. */
const CLASS = 'ZpoolCapacityWarning';

needs('pool').describe('alert_class_set on a real TrueNAS system', () => {
  const journey = useJourney();
  let stored: Record<string, unknown> | undefined;
  journey.created({
    what: `alert class ${CLASS}'s stored setting`,
    async remove(admin) {
      if (stored !== undefined) {
        await admin.setAlertClasses(stored);
      }
    },
    exists: async (admin) =>
      stored !== undefined && JSON.stringify((await admin.alertClasses())[CLASS]) !== JSON.stringify(stored[CLASS]),
  });

  beforeAll(async () => {
    stored = await journey.admin().alertClasses();
  }, 60_000);

  it("plans the class's new level and policy without sending them, then sends them", async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'alert_class_set',
      args: { class: CLASS, level: 'CRITICAL', policy: 'DAILY' },
      planned: async (plan) => {
        expect(plan).toContain(`Change alert class "${CLASS}" (`);
        expect(plan).toContain(' This sets level CRITICAL and policy DAILY.');
        expect(await admin.alertClasses()).toEqual(stored);
      },
      reads: { class: CLASS, level: 'CRITICAL', policy: 'DAILY' },
    });

    expect(value).toMatchObject({ class: CLASS, after: { stored: true, level: 'CRITICAL', policy: 'DAILY' }, confirmed: true });
    expect((await admin.alertClasses())[CLASS]).toMatchObject({ level: 'CRITICAL', policy: 'DAILY' });
  });
});
