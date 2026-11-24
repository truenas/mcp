import { beforeAll, expect, it } from 'vitest';
import type { Admin, DiskSlotRow } from './admin';
import { useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, journeys (journey.ts) for disk_identify, planned, confirmed and
 * read back off a real TrueNAS through disks_list's `identify_light` and the
 * suite's client.
 *
 * The light is turned on and then off again on the first disk whose
 * enclosure slot reads OFF and does not report that it lacks an identify
 * light. A system with no managed enclosure, such as a virtual machine, has
 * no such disk: the journey then says so and skips, and the plan is checked
 * to refuse a disk no slot lists instead. Teardown turns off a light the
 * spec left on.
 */

async function lightOf(admin: Admin, slot: DiskSlotRow): Promise<string | null> {
  const now = (await admin.diskSlots()).find(
    (row) => row.enclosureId === slot.enclosureId && row.slot === slot.slot && row.disk === slot.disk,
  );
  return now?.light ?? null;
}

needs('pool').describe('disk_identify on a real TrueNAS system', () => {
  const journey = useJourney();
  let slot: DiskSlotRow | undefined;
  journey.created({
    what: 'the identify light the spec turned on',
    async remove(admin) {
      if (slot !== undefined && (await lightOf(admin, slot)) === 'ON') {
        await admin.setIdentifyLight(slot, false);
      }
    },
    exists: async (admin) => slot !== undefined && (await lightOf(admin, slot)) === 'ON',
  });

  beforeAll(async () => {
    slot = (await journey.admin().diskSlots()).find((row) => row.supportsIdentify !== false && row.light === 'OFF');
  }, 60_000);

  it('refuses to plan for a disk no enclosure slot lists, and sends nothing', async (context) => {
    const disks = (await journey.read('disks_list', {})) as { name: string; bay_lookup: string }[];
    const unslotted = disks.find((row) => row.bay_lookup === 'NOT_FOUND');
    if (unslotted === undefined) {
      context.skip('every disk disks_list reports sits in an enclosure slot, or the enclosures could not be read');
    }
    const disk = unslotted?.name ?? '';
    expect((await journey.admin().diskSlots()).map((row) => row.disk)).not.toContain(disk);

    const planned = await journey.planOnly('disk_identify', { disk, on: true });

    expect(planned).toEqual({
      failure: expect.stringContaining(`The system reports no managed enclosure slot for disk "${disk}"`),
    });
  });

  it('plans without lighting, turns the light on, then turns it off again', async (context) => {
    if (slot === undefined) {
      context.skip('no disk sits in an enclosure slot that reads OFF and can light, as on a virtual machine');
    }
    const admin = journey.admin();
    const held = slot as DiskSlotRow;
    const { disk } = held;
    const sent = { disk, enclosure_id: held.enclosureId, slot: held.slot };

    const lit = await journey.actThenRead({
      tool: 'disk_identify',
      args: { disk, on: true },
      planned: async (plan) => {
        expect(plan).toContain(`Turn the locate light of slot ${held.slot} of enclosure "${held.enclosureId}"`);
        expect(plan).toContain(`ON. That slot holds disk "${disk}"`);
        expect(plan).toContain('Its locate state reads OFF now.');
        expect(await lightOf(admin, held)).toBe('OFF');
      },
      reads: { name: disk, identify_light: 'ON', bay_lookup: 'FOUND' },
    });
    expect(lit.value).toMatchObject({
      ...sent,
      requested: 'ON',
      previous_light: 'OFF',
      resulting_light: 'ON',
      resulting_lookup: 'FOUND',
      confirmed: true,
    });
    expect(await lightOf(admin, held)).toBe('ON');

    const unlit = await journey.actThenRead({
      tool: 'disk_identify',
      args: { disk, on: false },
      planned: async (plan) => {
        expect(plan).toContain(`OFF. That slot holds disk "${disk}"`);
        expect(plan).toContain('Its locate state reads ON now.');
        expect(await lightOf(admin, held)).toBe('ON');
      },
      reads: { name: disk, identify_light: 'OFF', bay_lookup: 'FOUND' },
    });
    expect(unlit.value).toMatchObject({
      ...sent,
      requested: 'OFF',
      previous_light: 'ON',
      resulting_light: 'OFF',
      resulting_lookup: 'FOUND',
      confirmed: true,
    });
    expect(await lightOf(admin, held)).toBe('OFF');
  });
});
