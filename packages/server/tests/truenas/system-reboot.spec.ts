import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { connectAdmin } from './admin';
import { readTarget } from './environment';
import { type SessionCall, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';
import { checkResult } from './sweep';
import { uptimeSeconds } from './uptime';

/**
 * Tier 4, a journey (journey.ts) for system_reboot, on an appliance only: it
 * reboots the system for real, and the revert before the next spec puts it
 * back. After the confirmed call the session itself waits for the system,
 * calling system_reboot_info until it answers with a new boot id, so the
 * server's own reconnect is what brings it back (truenas-mcp#28). Then
 * system_info and the suite's client, connected afresh, each show a boot
 * after the call.
 */

const BACK_WITHIN_MS = 10 * 60_000;
const POLL_MS = 5_000;
/** How far a boot time worked out from an uptime may stray: the uptime is read some time after it is reported. */
const SLACK_MS = 5_000;

const read = readTarget();

interface RebootInfo {
  boot_id: string | null;
}

/** The boot id system_reboot_info answers with, or null while the system does not answer. */
async function bootId(call: SessionCall): Promise<string | null> {
  let result: CallToolResult;
  try {
    result = await call('system_reboot_info', {});
  } catch {
    return null;
  }
  const outcome = checkResult(result, SYSTEM, false);
  return 'failure' in outcome ? null : ((outcome.value as RebootInfo).boot_id ?? null);
}

needs('appliance').describe('system_reboot on a real TrueNAS system', () => {
  const journey = useJourney();

  it('plans without rebooting, then reboots, and the same session reads the new boot', async () => {
    if (!('target' in read)) {
      throw new Error('unreachable: the describe skips without a target');
    }
    const admin = journey.admin();
    const before = (await journey.read('system_reboot_info', {})) as RebootInfo;
    expect(before.boot_id).toEqual(expect.any(String));
    const bootedBefore = await admin.bootedAt();
    let sent = 0;

    const { value, row } = await journey.actThenRead({
      tool: 'system_reboot',
      args: { reason: 'truenas-mcp tier 4: the system_reboot journey' },
      planned: async (plan) => {
        expect(plan).toContain('Reboot the system, recording the reason as given.');
        expect(plan).toContain(`The boot id when this plan was made was ${before.boot_id}.`);
        expect(plan).toContain('WHAT THE REBOOT INTERRUPTS, as read when this plan was made');
        expect(Math.abs((await admin.bootedAt()) - bootedBefore)).toBeLessThan(SLACK_MS);
        sent = Date.now();
      },
      settle: async (_value, call) => {
        for (const deadline = Date.now() + BACK_WITHIN_MS; Date.now() < deadline; ) {
          const id = await bootId(call);
          if (id !== null && id !== before.boot_id) {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
        throw new Error(`system_reboot_info answered no new boot id within ${BACK_WITHIN_MS / 60_000} minutes`);
      },
      reads: { boot_id: expect.any(String) },
    });

    expect(value).toMatchObject({ watched_seconds: 30, boot_id_before: before.boot_id, boot_id_read_error: null });
    expect(row['boot_id']).not.toEqual(before.boot_id);

    const info = (await journey.read('system_info', {})) as { uptime: unknown };
    const uptime = uptimeSeconds(info.uptime);
    expect(uptime, `system_info's uptime: ${JSON.stringify(info.uptime)}`).not.toBeNull();
    expect(Date.now() - (uptime ?? 0) * 1000).toBeGreaterThan(sent - SLACK_MS);

    // The journey's own client lost its connection with the reboot.
    const fresh = await connectAdmin(read.target);
    try {
      expect(await fresh.bootedAt()).toBeGreaterThan(sent - SLACK_MS);
    } finally {
      fresh.close();
    }
  }, BACK_WITHIN_MS + 120_000);
});
