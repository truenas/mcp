import { beforeAll, expect, it } from 'vitest';
import type { ServiceRow } from './admin';
import { useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, update journeys (journey.ts) on the FTP service, which nothing in the
 * suite uses (SSH and SMB are: the diagnostics step and the SMB journey):
 * service_control starting, restarting and stopping it, and service_set_start_on_boot
 * turning start at boot on and off, each planned, confirmed and read back off
 * a real TrueNAS through services_status and the suite's client. The spec
 * first stops the service and turns start at boot off where they are not, and
 * teardown puts back what it found. It writes nothing in the test pool but
 * skips without one, as every journey does.
 */

const SERVICE = 'ftp';

needs('pool').describe('service_control and service_set_start_on_boot on a real TrueNAS system', () => {
  const journey = useJourney();
  let found: ServiceRow | null = null;
  journey.created({
    what: `a change to the ${SERVICE} service`,
    async remove(admin) {
      if (found === null) {
        return;
      }
      const now = await admin.service(SERVICE);
      if (found.state === 'RUNNING' && now?.state !== 'RUNNING') {
        await admin.controlService('START', SERVICE);
      }
      if (found.state !== 'RUNNING' && now?.state === 'RUNNING') {
        await admin.controlService('STOP', SERVICE);
      }
      if (found.enable !== null && now?.enable !== found.enable) {
        await admin.setServiceEnable(SERVICE, found.enable);
      }
    },
    async exists(admin) {
      const now = await admin.service(SERVICE);
      return (
        found !== null &&
        ((found.state === 'RUNNING') !== (now?.state === 'RUNNING') || (found.enable !== null && now?.enable !== found.enable))
      );
    },
  });

  beforeAll(async () => {
    const admin = journey.admin();
    found = await admin.service(SERVICE);
    if (found === null) {
      throw new Error(`the suite's client lists no service ${SERVICE}`);
    }
    if (found.state !== 'STOPPED') {
      await admin.controlService('STOP', SERVICE);
    }
    if (found.enable !== false) {
      await admin.setServiceEnable(SERVICE, false);
    }
  }, 60_000);

  it('plans a start without starting, then starts the service', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'service_control',
      args: { service: SERVICE, verb: 'START' },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Start the FTP service\n` +
            "    Caution: It won't start again after a reboot unless start-on-boot is on\n" +
            `    START the service "${SERVICE}" on this system. Its state read as \`STOPPED\` when this plan was made.`,
        );
        expect(await admin.service(SERVICE)).toMatchObject({ state: 'STOPPED' });
      },
      reads: { service: SERVICE, state: 'RUNNING', start_on_boot: false },
    });

    expect(value).toMatchObject({
      service: SERVICE,
      verb: 'START',
      previously_state: 'STOPPED',
      resulting_state: 'RUNNING',
      changed: true,
      ended: true,
      succeeded: true,
    });
    expect(await admin.service(SERVICE)).toMatchObject({ state: 'RUNNING', enable: false });
  });

  it('plans a restart without restarting, then restarts the running service', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'service_control',
      args: { service: SERVICE, verb: 'RESTART' },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Restart the FTP service\n` +
            '    Caution: Disconnects everyone using the FTP service\n' +
            `    RESTART the service "${SERVICE}" on this system. Its state read as \`RUNNING\` when this plan was made.`,
        );
        expect(plan).toContain('A RESTART STOPS THE SERVICE AND STARTS IT AGAIN');
        expect(plan).not.toContain('ALREADY READ AS');
        expect(await admin.service(SERVICE)).toMatchObject({ state: 'RUNNING' });
      },
      reads: { service: SERVICE, state: 'RUNNING', start_on_boot: false },
    });

    // RUNNING on both sides is what a restart that worked reads as.
    expect(value).toMatchObject({
      verb: 'RESTART',
      expected_state: 'RUNNING',
      previously_state: 'RUNNING',
      resulting_state: 'RUNNING',
      changed: false,
      ended: true,
      succeeded: true,
    });
    expect(await admin.service(SERVICE)).toMatchObject({ state: 'RUNNING', enable: false });
  });

  it('plans a stop without stopping, then stops the service', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'service_control',
      args: { service: SERVICE, verb: 'STOP' },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Stop the FTP service\n` +
            '    Caution: Disconnects everyone using the FTP service\n' +
            `    STOP the service "${SERVICE}" on this system. Its state read as \`RUNNING\` when this plan was made.`,
        );
        expect(await admin.service(SERVICE)).toMatchObject({ state: 'RUNNING' });
      },
      reads: { service: SERVICE, state: 'STOPPED' },
    });

    expect(value).toMatchObject({ previously_state: 'RUNNING', resulting_state: 'STOPPED', changed: true, succeeded: true });
    expect(await admin.service(SERVICE)).toMatchObject({ state: 'STOPPED' });
  });

  it('plans start at boot without starting it now, then sets it', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'service_set_start_on_boot',
      args: { service: SERVICE, start_on_boot: true },
      planned: async (plan) => {
        expect(plan).toContain(
          `- [${SYSTEM}] Start the FTP service at boot\n` +
            "    Caution: Doesn't start the FTP service now, only at the next boot\n" +
            `    Set the service "${SERVICE}" on this system to start at boot. It read as not set to start at ` +
            'boot when this plan was made, and this call changes that. THIS DOES NOT START OR STOP THE SERVICE NOW',
        );
        expect(await admin.service(SERVICE)).toMatchObject({ enable: false });
      },
      reads: { service: SERVICE, start_on_boot: true, state: 'STOPPED' },
    });

    expect(value).toMatchObject({
      requested_start_on_boot: true,
      previously_start_on_boot: false,
      resulting_start_on_boot: true,
      changed: true,
      confirmed: true,
      state_changed: false,
    });
    expect(await admin.service(SERVICE)).toMatchObject({ enable: true, state: 'STOPPED' });
  });

  it('plans start at boot off, then turns it off', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'service_set_start_on_boot',
      args: { service: SERVICE, start_on_boot: false },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Stop starting the FTP service at boot\n`);
        expect(plan).toContain('It read as set to start at boot when this plan was made, and this call changes that.');
        expect(plan).not.toContain('Caution:');
      },
      reads: { service: SERVICE, start_on_boot: false },
    });

    expect(value).toMatchObject({ previously_start_on_boot: true, resulting_start_on_boot: false, confirmed: true });
    expect(await admin.service(SERVICE)).toMatchObject({ enable: false });
  });
});
