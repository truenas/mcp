import { expect, it } from 'vitest';
import { useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';
import { useMachine } from './vm-fixture';

/**
 * Tier 4, the power journeys (journey.ts): vm_start, vm_restart and vm_stop,
 * in that order, each planned, confirmed and read back off a real TrueNAS
 * through vms_list and the suite's own client, on one machine the spec makes
 * (vm-fixture.ts); while it runs, vm_logs reads the log libvirt keeps for it,
 * through the server's file content reader, vm_console_read attaches to its
 * serial console through the server's console seam, and vm_console_write
 * presses Enter there, once fresh and once while vm_console_read keeps the
 * console attached. A guest needs no operating system to start and stop: the
 * machine has a blank disk and sits in its firmware. Nothing in it answers an ACPI shutdown, so the restart's stop
 * half forces it after the machine's 10-second `shutdown_timeout`, inside
 * the tool's 30-second watch; the suite's client sees a new process. vm_stop
 * is planned graceful with no fallback and not confirmed: TrueNAS fails that
 * stop's job with ETIMEDOUT once the timeout passes, so it cannot end in
 * SUCCESS on this guest. It runs graceful with `force_after_timeout`, which
 * forces the machine off after that timeout, and, once the suite's client has
 * started it again, forced. Each test starts where the last left the machine.
 * Teardown deletes it, stopping it where a test failed with it running, then
 * its dataset.
 */

const GRACEFUL =
  "This asks the guest to shut down over ACPI and waits for it to go: how long it waits is the VM's own " +
  '`shutdown_timeout`, which this system records as 10 — THE API DECLARES NO UNIT FOR THAT NUMBER and none is ' +
  'asserted here, so it is not to be converted.';

needs('virtualization', 'pool').describe('vm_start, vm_restart and vm_stop on a real TrueNAS system', () => {
  const journey = useJourney();
  const machine = useMachine(journey, 'vmpw');

  it('vm_start plans without starting, then starts the stopped machine', async () => {
    const admin = journey.admin();
    const id = machine.id();
    const { value } = await journey.actThenRead({
      tool: 'vm_start',
      args: { id },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Start the virtual machine "${machine.name}" (id ${id}).`);
        expect(plan).toContain('Its state read as `STOPPED`');
        expect(plan).toContain('Overcommit is off');
        expect(await admin.vm(machine.name)).toMatchObject({ state: 'STOPPED' });
      },
      reads: { id, state: 'RUNNING' },
    });

    expect(value).toMatchObject({
      vm_id: id,
      previously_state: 'STOPPED',
      resulting_state: 'RUNNING',
      changed: true,
      requested_overcommit: false,
    });
    expect(await admin.vm(machine.name)).toMatchObject({ state: 'RUNNING', pid: expect.any(Number) });
  });

  it('vm_logs reads the log libvirt wrote for the running machine', async (context) => {
    const id = machine.id();
    const log = (await journey.read('vm_logs', { vm: machine.name, lines: 20 })) as {
      id: unknown;
      name: unknown;
      log_status: unknown;
      log_path: unknown;
      lines: unknown[];
    };
    // vm.log_file_path answers null where /var/log/libvirt/qemu/<id>_<name>.log
    // is absent, which a TrueNAS 28 nightly does for a running machine.
    if (log.log_status === 'NO_LOG_PATH') {
      expect(log).toMatchObject({ id, name: machine.name, log_path: null, lines: [], truncated: false });
      context.skip('the system names no log file for the running machine (vm.log_file_path answered null)');
    }
    expect(log).toMatchObject({ id, name: machine.name, log_status: 'READ', log_path: expect.any(String) });
    expect(log.lines.length).toBeGreaterThan(0);
    expect(log.lines.length).toBeLessThanOrEqual(20);
  });

  it('vm_console_read attaches to the running machine\'s serial console and detaches', async () => {
    const id = machine.id();
    // The guest sits in its firmware, so what the console prints, if anything,
    // is not asserted; that the attach works and stays up for the wait is.
    const read = (await journey.read('vm_console_read', { vm: machine.name, wait_seconds: 2 })) as Record<
      string,
      unknown
    >;
    expect(read).toMatchObject({
      source: 'vm',
      id,
      name: machine.name,
      wait_seconds: 2,
      max_bytes: 16384,
      output: expect.any(String) as unknown,
      truncated: false,
      console_ended: false,
    });
  });

  it('vm_console_write plans the bytes it sends, then presses Enter on the running machine\'s console', async () => {
    const id = machine.id();
    // What the firmware does with Enter is not asserted; that the input is
    // sent over the attach and the console stays up for the wait is.
    const { value } = await journey.actThenRead({
      tool: 'vm_console_write',
      args: { vm: id, keys: ['Enter'], wait_seconds: 2 },
      planned: async (plan) => {
        expect(plan).toContain(`On the console of "${machine.name}" (id ${id}), press Enter`);
        expect(plan).toContain('sent as one frame of 1 byte, exactly "\\r" as UTF-8');
        expect(await journey.admin().vm(machine.name)).toMatchObject({ state: 'RUNNING' });
      },
      readArgs: { vm: machine.name, wait_seconds: 1 },
      reads: { source: 'vm', id, console_ended: false },
    });

    expect(value).toMatchObject({
      source: 'vm',
      id,
      name: machine.name,
      bytes_sent: 1,
      wait_seconds: 2,
      output: expect.any(String) as unknown,
      console_ended: false,
    });
  });

  it('vm_console_read keeps the console between reads and through a write, then releases it', async () => {
    const id = machine.id();
    const first = (await journey.read('vm_console_read', { vm: machine.name, keep: true, wait_seconds: 1 })) as Record<
      string,
      unknown
    >;
    expect(first).toMatchObject({ id, from_kept_output: true, keeping: true, console_ended: false, output_from: 0 });
    const since = first['next_since'] as number;
    // The write steps the keeping aside and hands its attach back, so the
    // console is still kept for the read that follows it.
    await journey.actThenRead({
      tool: 'vm_console_write',
      args: { vm: id, keys: ['Enter'], wait_seconds: 2 },
      planned: async (plan) => {
        expect(plan).toContain('the keeping detaches first and keeps the attach afterwards');
      },
      readArgs: { vm: machine.name, since, wait_seconds: 1 },
      reads: { source: 'vm', id, from_kept_output: true, keeping: true, console_ended: false },
    });
    const last = (await journey.read('vm_console_read', {
      vm: machine.name,
      since,
      keep: false,
      wait_seconds: 1,
    })) as Record<string, unknown>;
    expect(last).toMatchObject({ output_from: since, dropped_bytes: 0, keeping: false, console_ended: false });
    const fresh = (await journey.read('vm_console_read', { vm: machine.name, wait_seconds: 1 })) as Record<
      string,
      unknown
    >;
    expect(fresh).toMatchObject({ from_kept_output: false, console_ended: false });
  });

  it('vm_restart plans without restarting, then brings the machine back up in a new process', async () => {
    const admin = journey.admin();
    const id = machine.id();
    const before = await admin.vm(machine.name);
    expect(before).toMatchObject({ state: 'RUNNING', pid: expect.any(Number) });
    const { value } = await journey.actThenRead({
      tool: 'vm_restart',
      args: { id },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Restart the virtual machine "${machine.name}" (id ${id}).`);
        expect(plan).toContain('THE STOP HALF FORCES AFTER THE TIMEOUT');
        expect(await admin.vm(machine.name)).toEqual(before);
      },
      reads: { id, state: 'RUNNING' },
    });

    expect(value).toMatchObject({
      vm_id: id,
      previously_state: 'RUNNING',
      resulting_state: 'RUNNING',
      ended: true,
      succeeded: true,
    });
    const after = await admin.vm(machine.name);
    expect(after).toMatchObject({ state: 'RUNNING', pid: expect.any(Number) });
    expect(after?.pid).not.toBe(before?.pid);
  });

  it('vm_stop plans a graceful stop with no fallback, and is not confirmed', async () => {
    const admin = journey.admin();
    const id = machine.id();
    const before = await admin.vm(machine.name);
    expect(before).toMatchObject({ state: 'RUNNING', pid: expect.any(Number) });
    const planned = await journey.planOnly('vm_stop', { id, force: false, force_after_timeout: false });

    expect(planned).toHaveProperty('plan');
    const plan = 'plan' in planned ? planned.plan : '';
    expect(plan).toContain(`- [${SYSTEM}] Stop the virtual machine "${machine.name}" (id ${id}).`);
    expect(plan).toContain(`${GRACEFUL} \`force_after_timeout\` is false, so the domain is NOT destroyed`);
    expect(await admin.vm(machine.name)).toEqual(before);
  });

  it('vm_stop plans a graceful stop that forces after the timeout, then the machine goes off', async () => {
    const admin = journey.admin();
    const id = machine.id();
    const { value } = await journey.actThenRead({
      tool: 'vm_stop',
      args: { id, force_after_timeout: true },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Stop the virtual machine "${machine.name}" (id ${id}).`);
        expect(plan).toContain(`${GRACEFUL} IF THE GUEST HAS NOT STOPPED BY THEN THE DOMAIN IS DESTROYED ANYWAY`);
        expect(await admin.vm(machine.name)).toMatchObject({ state: 'RUNNING' });
      },
      reads: { id, state: 'STOPPED' },
    });

    expect(value).toMatchObject({
      vm_id: id,
      previously_state: 'RUNNING',
      resulting_state: 'STOPPED',
      changed: true,
      requested_force: false,
      requested_force_after_timeout: true,
      ended: true,
      succeeded: true,
    });
    expect(await admin.vm(machine.name)).toMatchObject({ state: 'STOPPED' });
  });

  it('vm_stop plans without stopping, then forces the running machine off', async () => {
    const admin = journey.admin();
    const id = machine.id();
    await admin.startVm(id);
    const { value } = await journey.actThenRead({
      tool: 'vm_stop',
      args: { id, force: true },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Stop the virtual machine "${machine.name}" (id ${id}).`);
        expect(plan).toContain('THIS DESTROYS THE DOMAIN IMMEDIATELY');
        expect(await admin.vm(machine.name)).toMatchObject({ state: 'RUNNING' });
      },
      reads: { id, state: 'STOPPED' },
    });

    expect(value).toMatchObject({
      vm_id: id,
      previously_state: 'RUNNING',
      resulting_state: 'STOPPED',
      changed: true,
      requested_force: true,
      ended: true,
      succeeded: true,
    });
    expect(await admin.vm(machine.name)).toMatchObject({ state: 'STOPPED' });
  });
});
