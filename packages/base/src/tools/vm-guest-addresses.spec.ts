import { afterEach, describe, expect, it, vi } from 'vitest';
import { NEVER } from 'rxjs';
import { Role } from '@/interfaces';
import { failingSystem, fakeSystem } from '@/testing/fake-systems';
import { vmGuestAddresses } from '@/tools/index';

const GUEST_METHOD = 'vm.get_guest_network_interfaces';

/** A libvirt VM as `vm.query` reports one; only id, name and state are read here. */
const vm = (over: Record<string, unknown> = {}) => ({
  id: 4,
  name: 'scale',
  vcpus: 1,
  cores: 1,
  threads: 1,
  memory: 2048,
  status: { state: 'RUNNING', domain_state: 'RUNNING' },
  ...over,
});

const nic = (over: Record<string, unknown> = {}) => ({
  id: 11,
  vm: 4,
  order: 1002,
  attributes: { dtype: 'NIC', type: 'VIRTIO', nic_attach: 'br0', mac: '00:A0:98:12:34:56' },
  ...over,
});

const disk = { id: 10, vm: 4, order: 1001, attributes: { dtype: 'DISK', path: '/dev/zvol/tank/scale' } };

/** Guest interfaces as the 28.0 middleware answers them. */
const GUEST = [
  {
    name: 'lo',
    hardware_address: '00:00:00:00:00:00',
    ip_addresses: [{ ip_address: '127.0.0.1', prefix: 8, ip_address_type: 'IPV4' }],
  },
  {
    name: 'enp0s4',
    hardware_address: '00:a0:98:12:34:56',
    ip_addresses: [
      { ip_address: '192.168.1.220', prefix: 24, ip_address_type: 'IPV4' },
      { ip_address: 'fe80::2a0:98ff:fe12:3456', prefix: 64, ip_address_type: 'IPV6' },
    ],
    statistics: { rx_bytes: 1 },
  },
];

const NICS = { unavailable: null, entries: [{ device_id: 11, mac: '00:A0:98:12:34:56', nic_attach: 'br0' }] };

const header = { source: 'vm', id: 4, name: 'scale', state: 'RUNNING' };

function system(guest: unknown, over: Record<string, unknown> = {}) {
  return fakeSystem({ ['vm.query']: [vm()], ['vm.device.query']: [disk, nic()], [GUEST_METHOD]: guest, ...over });
}

describe('vm_guest_addresses', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is read-only', () => {
    expect(vmGuestAddresses.mutating).toBe(false);
    expect(vmGuestAddresses.requiredRole).toBe(Role.ReadOnly);
  });

  it("reports the guest's interfaces and joins each to the configured NIC with its MAC", async () => {
    const { ctx, call, query } = system(GUEST);
    expect(await vmGuestAddresses.handler(ctx, { vm: 'scale' })).toEqual({
      ...header,
      guest_agent: {
        status: 'ANSWERED',
        error: null,
        interfaces: [
          {
            name: 'lo',
            hardware_address: '00:00:00:00:00:00',
            nic_device_id: null,
            addresses: [{ address: '127.0.0.1', prefix: 8, family: 'IPV4' }],
          },
          {
            name: 'enp0s4',
            hardware_address: '00:a0:98:12:34:56',
            nic_device_id: 11,
            addresses: [
              { address: '192.168.1.220', prefix: 24, family: 'IPV4' },
              { address: 'fe80::2a0:98ff:fe12:3456', prefix: 64, family: 'IPV6' },
            ],
          },
        ],
      },
      nics: NICS,
    });
    expect(call).toHaveBeenCalledWith(GUEST_METHOD, [4]);
    expect(query).toHaveBeenCalledWith('vm.device.query', [['vm', '=', 4]]);
  });

  it('takes the VM by numeric id', async () => {
    const { ctx, call } = system(GUEST);
    const result = (await vmGuestAddresses.handler(ctx, { vm: 4 })) as Record<string, unknown>;
    expect(result['id']).toBe(4);
    expect(call).toHaveBeenCalledWith(GUEST_METHOD, [4]);
  });

  it("lists only this VM's NICs, whatever the filter let through", async () => {
    const other = nic({ id: 12, vm: 5, attributes: { dtype: 'NIC', mac: '00:a0:98:00:00:01' } });
    const { ctx } = system([], { ['vm.device.query']: [disk, nic(), other] });
    const result = (await vmGuestAddresses.handler(ctx, { vm: 4 })) as Record<string, unknown>;
    expect(result['nics']).toEqual(NICS);
  });

  it('keeps an unreadable interface or address as a row of nulls, and marks an unknown family', async () => {
    const guest = [
      'garbage',
      { name: 'eth1', hardware_address: '', ip_addresses: ['garbage', { ip_address: '10.0.0.2', prefix: 8, ip_address_type: 'IPV9' }] },
      { name: 'eth2', ip_addresses: null },
    ];
    const { ctx } = system(guest);
    const result = (await vmGuestAddresses.handler(ctx, { vm: 4 })) as { guest_agent: { interfaces: unknown } };
    expect(result.guest_agent.interfaces).toEqual([
      { name: null, hardware_address: null, nic_device_id: null, addresses: null },
      {
        name: 'eth1',
        hardware_address: null,
        nic_device_id: null,
        addresses: [
          { address: null, prefix: null, family: null },
          { address: '10.0.0.2', prefix: 8, family: 'UNKNOWN' },
        ],
      },
      { name: 'eth2', hardware_address: null, nic_device_id: null, addresses: null },
    ]);
  });

  it('does not ask the agent of a VM read as not running', async () => {
    const { ctx, call } = system(GUEST, { ['vm.query']: [vm({ status: { state: 'STOPPED' } })] });
    expect(await vmGuestAddresses.handler(ctx, { vm: 4 })).toEqual({
      ...header,
      state: 'STOPPED',
      guest_agent: { status: 'NOT_RUNNING', error: null, interfaces: null },
      nics: NICS,
    });
    expect(call).not.toHaveBeenCalledWith(GUEST_METHOD, expect.anything());
  });

  it('asks the agent where the state could not be read', async () => {
    const { ctx, call } = system(GUEST, { ['vm.query']: [vm({ status: null })] });
    const result = (await vmGuestAddresses.handler(ctx, { vm: 4 })) as { guest_agent: { status: string } };
    expect(result.guest_agent.status).toBe('ANSWERED');
    expect(call).toHaveBeenCalledWith(GUEST_METHOD, [4]);
  });

  it('reports a system without the method as UNSUPPORTED, with the NICs still read', async () => {
    const missing = { code: -32601, message: 'Method does not exist' };
    const { ctx } = failingSystem({ ['vm.query']: [vm()], ['vm.device.query']: [nic()] }, { [GUEST_METHOD]: missing });
    expect(await vmGuestAddresses.handler(ctx, { vm: 4 })).toEqual({
      ...header,
      guest_agent: { status: 'UNSUPPORTED', error: 'Method does not exist', interfaces: null },
      nics: NICS,
    });
  });

  it("reports the middleware's agent error as NOT_ANSWERING, quoting it", async () => {
    const refused = { errname: 'EFAULT', reason: 'VM 4: Guest agent is not responding' };
    const { ctx } = failingSystem({ ['vm.query']: [vm()], ['vm.device.query']: [nic()] }, { [GUEST_METHOD]: refused });
    const result = (await vmGuestAddresses.handler(ctx, { vm: 4 })) as Record<string, unknown>;
    expect(result['guest_agent']).toEqual({
      status: 'NOT_ANSWERING',
      error: 'VM 4: Guest agent is not responding',
      interfaces: null,
    });
  });

  it('stops waiting for the agent after 20 seconds', async () => {
    vi.useFakeTimers();
    const { ctx, call } = system(GUEST);
    call.mockReturnValue(NEVER);
    const pending = vmGuestAddresses.handler(ctx, { vm: 4 });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = (await pending) as Record<string, unknown>;
    expect(result['guest_agent']).toEqual({
      status: 'NOT_ANSWERING',
      error: 'the system did not answer within 20 seconds',
      interfaces: null,
    });
  });

  it('reports any other failure as UNREADABLE', async () => {
    const denied = { errname: 'EACCES', reason: 'Not authorized' };
    const { ctx } = failingSystem({ ['vm.query']: [vm()], ['vm.device.query']: [nic()] }, { [GUEST_METHOD]: denied });
    const result = (await vmGuestAddresses.handler(ctx, { vm: 4 })) as Record<string, unknown>;
    expect(result['guest_agent']).toEqual({ status: 'UNREADABLE', error: 'Not authorized', interfaces: null });
  });

  it('reports an answer that is not a list as UNREADABLE', async () => {
    const { ctx } = system({ name: 'lo' });
    const result = (await vmGuestAddresses.handler(ctx, { vm: 4 })) as Record<string, unknown>;
    expect(result['guest_agent']).toEqual({
      status: 'UNREADABLE',
      error: 'the system answered with something other than a list of interfaces',
      interfaces: null,
    });
  });

  it('reports NICs that could not be read as a section of their own, joining nothing', async () => {
    const { ctx } = failingSystem(
      { ['vm.query']: [vm()], [GUEST_METHOD]: GUEST },
      { ['vm.device.query']: new Error('device query failed') },
    );
    const result = (await vmGuestAddresses.handler(ctx, { vm: 4 })) as {
      guest_agent: { interfaces: { nic_device_id: number | null }[] };
      nics: unknown;
    };
    expect(result.nics).toEqual({ unavailable: 'device query failed', entries: null });
    expect(result.guest_agent.interfaces.map((row) => row.nic_device_id)).toEqual([null, null]);
  });

  it('reports a device answer that is not a list', async () => {
    const { ctx } = system(GUEST, { ['vm.device.query']: { id: 11 } });
    const result = (await vmGuestAddresses.handler(ctx, { vm: 4 })) as Record<string, unknown>;
    expect(result['nics']).toEqual({
      unavailable: 'the system answered with something other than a list of devices',
      entries: null,
    });
  });

  it('refuses a VM that does not exist', async () => {
    const { ctx } = system(GUEST, { ['vm.query']: [], ['virt.instance.query']: [] });
    await expect(vmGuestAddresses.handler(ctx, { vm: 9 })).rejects.toThrow(
      'No libvirt-backed virtual machine matching "9" exists on this system',
    );
  });
});
