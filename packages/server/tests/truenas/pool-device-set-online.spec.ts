import { expect, it } from 'vitest';
import { useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, a journey (journey.ts) for pool_device_set_online, on an appliance
 * only: one member of a mirror in the test pool is taken offline, then
 * brought back online, each read back through storage_pool_topology (the
 * device's `status`) and the suite's client. The member is the first disk of
 * the first data mirror whose members are all ONLINE, which the pool the run
 * makes is; a test pool with none skips, saying so. Teardown brings the disk
 * back online where it is not, and the revert before the next spec undoes
 * the resilver that follows.
 */

interface Device {
  type: string | null;
  status: string | null;
  disk: string | null;
  devices: Device[];
}

interface Vdev extends Device {
  category: string;
}

/** The device whose disk is `disk`, anywhere beneath `nodes`. */
function deviceOf(nodes: Device[], disk: string): Device | undefined {
  for (const node of nodes) {
    const found = node.disk === disk ? node : deviceOf(node.devices, disk);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

needs('appliance', 'pool').describe('pool_device_set_online on a real TrueNAS system', () => {
  const journey = useJourney();
  let disk = '';
  journey.created({
    what: `the offline disk of pool ${journey.pool}`,
    async remove(admin) {
      if (disk !== '' && (await admin.poolDevice(journey.pool, disk))?.status !== 'ONLINE') {
        await admin.setPoolDeviceOnline(journey.pool, disk, true);
      }
    },
    exists: async (admin) => disk !== '' && (await admin.poolDevice(journey.pool, disk))?.status === 'OFFLINE',
  });

  it('plans without changing it, then takes one mirror member offline', async (context) => {
    const admin = journey.admin();
    const topology = (await journey.read('storage_pool_topology', {})) as { name: string; vdevs: Vdev[] }[];
    const mirror = topology
      .find((pool) => pool.name === journey.pool)
      ?.vdevs.find(
        (vdev) =>
          vdev.category === 'data' &&
          vdev.type === 'MIRROR' &&
          vdev.devices.length >= 2 &&
          vdev.devices.every((device) => device.status === 'ONLINE' && device.disk !== null),
      );
    if (mirror === undefined) {
      context.skip(`test pool ${journey.pool} has no data mirror whose members are all ONLINE`);
    }
    disk = mirror?.devices[0]?.disk ?? '';

    const { value, row } = await journey.actThenRead({
      tool: 'pool_device_set_online',
      args: { pool: journey.pool, disk, online: false },
      planned: async (plan) => {
        expect(plan).toContain(`Take disk "${disk}" offline in pool "${journey.pool}"`);
        expect(plan).toContain(`Disk "${disk}" is in a MIRROR vdev in the \`data\` category, now ONLINE`);
        expect(plan).toContain('Its vdev runs with less redundancy than it has now');
        expect(await admin.poolDevice(journey.pool, disk)).toMatchObject({ status: 'ONLINE' });
      },
      reads: { name: journey.pool },
    });

    expect(value).toMatchObject({
      pool: journey.pool,
      disk,
      requested_online: false,
      category: 'data',
      previous_status: 'ONLINE',
      resulting_lookup: 'FOUND',
      resulting_status: 'OFFLINE',
      changed: true,
    });
    expect(deviceOf(row['vdevs'] as Device[], disk)).toMatchObject({ status: 'OFFLINE' });
    expect(await admin.poolDevice(journey.pool, disk)).toMatchObject({ status: 'OFFLINE' });
  });

  it('plans without changing it, then brings the member back online', async (context) => {
    if (disk === '') {
      context.skip('no disk was taken offline');
    }
    const admin = journey.admin();
    const { value, row } = await journey.actThenRead({
      tool: 'pool_device_set_online',
      args: { pool: journey.pool, disk, online: true },
      planned: async (plan) => {
        expect(plan).toContain(`Bring disk "${disk}" online in pool "${journey.pool}"`);
        expect(plan).toContain('A RESILVER FOLLOWS');
        expect(await admin.poolDevice(journey.pool, disk)).toMatchObject({ status: 'OFFLINE' });
      },
      reads: { name: journey.pool },
    });

    expect(value).toMatchObject({
      disk,
      requested_online: true,
      previous_status: 'OFFLINE',
      resulting_lookup: 'FOUND',
      resulting_status: 'ONLINE',
      changed: true,
    });
    expect(deviceOf(row['vdevs'] as Device[], disk)).toMatchObject({ status: 'ONLINE' });
    expect(await admin.poolDevice(journey.pool, disk)).toMatchObject({ status: 'ONLINE' });
  });
});
