import { expect, it } from 'vitest';
import { useJourney } from './journey';
import { needs } from './needs';

/**
 * Tier 4, system_update_apply planned and never confirmed, on an appliance
 * that reaches the internet: the plan names the version system_update_status
 * reports as available, and nothing is installed. Where no update is
 * available, or whether one is could not be established, the plan's refusal
 * says which, and the test then skips, saying so.
 */

interface UpdateStatus {
  update_available: boolean | null;
  current_version: string | null;
  new_version: string | null;
  train: string | null;
  check_error: string | null;
}

needs('appliance', 'egress').describe('system_update_apply on a real TrueNAS system', () => {
  const journey = useJourney();

  it('plans the update system_update_status reports, and installs nothing', async (context) => {
    const admin = journey.admin();
    const status = (await journey.read('system_update_status', {})) as UpdateStatus;
    const before = await admin.bootEnvironments();
    const planned = await journey.planOnly('system_update_apply', {});

    if (status.update_available !== true) {
      expect(planned).toEqual({
        failure: expect.stringContaining(
          status.update_available === false ? 'No update is available' : 'could not be established',
        ),
      });
      context.skip(
        status.update_available === false
          ? `no update is available on the train ${JSON.stringify(status.train)}, so there is no version to plan`
          : `whether an update is available could not be established (${status.check_error})`,
      );
    }
    expect(planned).toHaveProperty('plan');
    const plan = 'plan' in planned ? planned.plan : '';
    expect(plan).toContain(
      `Download and install the TrueNAS update ${status.new_version} on the train "${status.train}"`,
    );
    expect(plan).toContain(`the system is running version ${status.current_version}`);
    expect(plan).toContain('THE SYSTEM WILL NOT REBOOT');
    expect(await admin.bootEnvironments()).toEqual(before);
  });
});
