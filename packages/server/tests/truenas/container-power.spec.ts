import { beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, the container power journeys (journey.ts): container_start,
 * container_restart and container_stop, in that order, each planned,
 * confirmed and read back off a real TrueNAS through container_list and the
 * suite's client. They act on the incus container stack, not an app's
 * containers, so the spec makes one container in the test pool through the
 * suite's client from the image registry's alpine image, which the system
 * downloads (admin-apps.ts), and stops it where it came up running. That
 * client calls `container.*`, which TrueNAS 26 added, so the spec needs
 * `containers` and skips before then. The restart runs forced and then
 * graceful, and the suite's client sees the restarted container in a new
 * process each time; the stop runs graceful and then, once the suite's client
 * has started the container again, forced. Teardown deletes the container.
 */

/** The sentence a plan with `force: false` carries, on TrueNAS 26 and later as on 25.10. */
const GRACEFUL =
  'Force is false for this call, so the container is asked to stop and is given the chance to go on its own.';

needs('pool', 'egress', 'containers').describe('container_start, container_restart and container_stop on a real TrueNAS system', () => {
  const journey = useJourney();
  const name = e2eName('ctr');
  let created: number | undefined;
  journey.created({
    what: `container ${name}`,
    remove: (admin) => admin.deleteContainer(name),
    exists: async (admin) => (await admin.container(name)) !== null,
  });

  beforeAll(async () => {
    const admin = journey.admin();
    created = await admin.createContainer(name, journey.pool);
    if ((await admin.container(name))?.state !== 'STOPPED') {
      await admin.stopContainer(created);
    }
  }, 600_000);

  /** The id the power tools take: the decimal container id, as a string. */
  function id(): string {
    if (created === undefined) {
      throw new Error('unreachable: beforeAll made the container or threw');
    }
    return String(created);
  }

  it('container_start plans without starting, then starts the stopped container', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'container_start',
      args: { id: id() },
      planned: async (plan) => {
        expect(plan).toContain(`Start the container "${name}" (id \`${id()}\`).`);
        expect(plan).toContain('Its state read as `STOPPED` when this plan was made.');
        expect(await admin.container(name)).toMatchObject({ state: 'STOPPED' });
      },
      reads: { id: id(), status: 'RUNNING' },
    });

    expect(value).toMatchObject({
      container_id: id(),
      previously_status: 'STOPPED',
      resulting_status: 'RUNNING',
      changed: true,
    });
    expect(await admin.container(name)).toMatchObject({ state: 'RUNNING', pid: expect.any(Number) });
  });

  it('container_restart plans without restarting, then brings the container back in a new process', async () => {
    const admin = journey.admin();
    const before = await admin.container(name);
    expect(before).toMatchObject({ state: 'RUNNING', pid: expect.any(Number) });
    const { value } = await journey.actThenRead({
      tool: 'container_restart',
      args: { id: id(), force: true },
      planned: async (plan) => {
        expect(plan).toContain(`Restart the container "${name}" (id \`${id()}\`).`);
        expect(plan).toContain('FORCE IS TRUE FOR THIS CALL.');
        expect(await admin.container(name)).toEqual(before);
      },
      reads: { id: id(), status: 'RUNNING' },
    });

    expect(value).toMatchObject({
      container_id: id(),
      previously_status: 'RUNNING',
      resulting_status: 'RUNNING',
      requested_force: true,
      operation_ended: true,
    });
    const after = await admin.container(name);
    expect(after).toMatchObject({ state: 'RUNNING', pid: expect.any(Number) });
    expect(after?.pid).not.toBe(before?.pid);
  });

  it('container_restart plans a graceful restart, then the container comes back in a new process', async () => {
    const admin = journey.admin();
    const before = await admin.container(name);
    expect(before).toMatchObject({ state: 'RUNNING', pid: expect.any(Number) });
    const { value } = await journey.actThenRead({
      tool: 'container_restart',
      args: { id: id(), force: false },
      planned: async (plan) => {
        expect(plan).toContain(`Restart the container "${name}" (id \`${id()}\`).`);
        expect(plan).toContain(GRACEFUL);
        expect(plan).not.toContain('FORCE IS TRUE');
        expect(await admin.container(name)).toEqual(before);
      },
      reads: { id: id(), status: 'RUNNING' },
    });

    expect(value).toMatchObject({
      container_id: id(),
      previously_status: 'RUNNING',
      resulting_status: 'RUNNING',
      requested_force: false,
      operation_ended: true,
    });
    const after = await admin.container(name);
    expect(after).toMatchObject({ state: 'RUNNING', pid: expect.any(Number) });
    expect(after?.pid).not.toBe(before?.pid);
  });

  it('container_stop plans a graceful stop, then the container goes off on its own', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'container_stop',
      args: { id: id(), force: false },
      planned: async (plan) => {
        expect(plan).toContain(`Stop the container "${name}" (id \`${id()}\`).`);
        expect(plan).toContain(GRACEFUL);
        expect(plan).not.toContain('FORCE IS TRUE');
        expect(await admin.container(name)).toMatchObject({ state: 'RUNNING' });
      },
      reads: { id: id(), status: 'STOPPED' },
    });

    expect(value).toMatchObject({
      container_id: id(),
      previously_status: 'RUNNING',
      resulting_status: 'STOPPED',
      changed: true,
      requested_force: false,
      operation_ended: true,
      job_succeeded: true,
    });
    expect(await admin.container(name)).toMatchObject({ state: 'STOPPED' });
  });

  it('container_stop plans without stopping, then forces the running container off', async () => {
    const admin = journey.admin();
    await admin.startContainer(Number(id()));
    expect(await admin.container(name)).toMatchObject({ state: 'RUNNING' });
    const { value } = await journey.actThenRead({
      tool: 'container_stop',
      args: { id: id(), force: true },
      planned: async (plan) => {
        expect(plan).toContain(`Stop the container "${name}" (id \`${id()}\`).`);
        expect(plan).toContain('FORCE IS TRUE FOR THIS CALL.');
        expect(await admin.container(name)).toMatchObject({ state: 'RUNNING' });
      },
      reads: { id: id(), status: 'STOPPED' },
    });

    expect(value).toMatchObject({
      container_id: id(),
      previously_status: 'RUNNING',
      resulting_status: 'STOPPED',
      changed: true,
      requested_force: true,
      operation_ended: true,
      job_succeeded: true,
    });
    expect(await admin.container(name)).toMatchObject({ state: 'STOPPED' });
  });
});
