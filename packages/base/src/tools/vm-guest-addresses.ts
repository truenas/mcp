import type { ApiDirectoryByVersion, CallResponse, TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import { Role } from '@/interfaces';
import type { ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import { errorText, isMissingMethod, notAList, numberOrNull, recordOrNull, textOrNull } from '@/tools/common';
import { oneLibvirtVm, readDevice, requestedVm } from '@/tools/vms';

/*
 * vm_guest_addresses. `vm.get_guest_network_interfaces` asks the guest's
 * qemu-guest-agent and exists only from API v28, so it is typed against that
 * directory here rather than `ApiSurface`, and an older system answers it as a
 * missing method. The middleware raises a plain CallError (`EFAULT`) both for a
 * VM that is not running and for an agent that does not answer, which it says
 * a caller should retry for a while after boot (plugins/vm/info.py, 28.0 source).
 * No API version exposes the host's neighbour table, so there is no ARP-derived
 * fallback: the configured NICs' MAC addresses are reported for a lookup elsewhere.
 */

type GuestAgentSurface = ApiDirectoryByVersion['v28.0.0'];

type GuestInterface = CallResponse<GuestAgentSurface, 'vm.get_guest_network_interfaces'>[number];

type GuestAddressEntry = GuestInterface['ip_addresses'][number];

/** Under the fan-out's 30-second response deadline, which would otherwise give up the whole system. */
const AGENT_WAIT_MS = 20_000;

const ADDRESS_FAMILIES: Record<GuestAddressEntry['ip_address_type'], true> = { IPV4: true, IPV6: true };

/** The guest agent's verdict on this call; see the guidance for what each rules out. */
type AgentStatus = 'ANSWERED' | 'NOT_ANSWERING' | 'NOT_RUNNING' | 'UNSUPPORTED' | 'UNREADABLE';

interface GuestAddress {
  address: string | null;
  prefix: number | null;
  family: string | null;
}

interface GuestInterfaceRow {
  name: string | null;
  hardware_address: string | null;
  nic_device_id: number | null;
  addresses: GuestAddress[] | null;
}

interface NicRow {
  device_id: number | null;
  mac: string | null;
  nic_attach: string | null;
}

interface NicSection {
  unavailable: string | null;
  entries: NicRow[] | null;
}

interface AgentSection {
  status: AgentStatus;
  error: string | null;
  interfaces: GuestInterfaceRow[] | null;
}

const VM_WORDS = {
  incus: 'this tool reads only libvirt-backed VMs, whose guest agent the middleware can ask.',
  noId: 'the guest agent can only be asked by id.',
};

function family(raw: unknown): string | null {
  const text = textOrNull(raw);
  if (text === null) return null;
  return Object.hasOwn(ADDRESS_FAMILIES, text) ? text : 'UNKNOWN';
}

/** A row of nulls rather than dropped: a shorter list would read as an address the guest does not have. */
function readAddress(entry: unknown): GuestAddress {
  const held = (recordOrNull(entry) ?? {}) as Partial<GuestAddressEntry>;
  return { address: textOrNull(held.ip_address), prefix: numberOrNull(held.prefix), family: family(held.ip_address_type) };
}

/** The configured NIC whose MAC is the interface's; null where none is, or the NICs were not read. */
function nicFor(mac: string | null, nics: NicRow[] | null): number | null {
  if (mac === null || nics === null) return null;
  const nic = nics.find((row) => row.mac !== null && row.mac.toLowerCase() === mac.toLowerCase());
  return nic?.device_id ?? null;
}

function readInterface(entry: unknown, nics: NicRow[] | null): GuestInterfaceRow {
  const held = (recordOrNull(entry) ?? {}) as Partial<GuestInterface>;
  const mac = textOrNull(held.hardware_address);
  const addresses: unknown = held.ip_addresses;
  return {
    name: textOrNull(held.name),
    hardware_address: mac,
    nic_device_id: nicFor(mac, nics),
    addresses: Array.isArray(addresses) ? addresses.map(readAddress) : null,
  };
}

/** The VM's NICs as configured, by the device row's own `vm`, since an unrecognised filter is dropped. */
async function readNics(system: SystemHandle, id: number): Promise<NicSection> {
  try {
    const rows: unknown = await firstValueFrom(system.client.api.query('vm.device.query', [['vm', '=', id]]));
    if (!Array.isArray(rows)) return { unavailable: notAList('devices'), entries: null };
    const entries = rows
      .map(readDevice)
      .filter((row) => row.vm === id && row.dtype === 'NIC')
      .map((row) => {
        const attributes = (row.attributes ?? {}) as Record<string, unknown>;
        return { device_id: row.id, mac: textOrNull(attributes['mac']), nic_attach: textOrNull(attributes['nic_attach']) };
      });
    return { unavailable: null, entries };
  } catch (reason) {
    return { unavailable: errorText(reason), entries: null };
  }
}

function guestInterfaces(system: SystemHandle, id: number): Promise<unknown> {
  const api = system.client.api as unknown as TrueNasApiClient<GuestAgentSurface>['api'];
  return firstValueFrom(api.call('vm.get_guest_network_interfaces', [id]).pipe(timeout(AGENT_WAIT_MS)));
}

/** What the agent said, its interfaces still raw until the NICs are read beside them. */
interface AgentReading {
  status: AgentStatus;
  error: string | null;
  answer: unknown[] | null;
}

function failedAgent(reason: unknown): AgentReading {
  if (isMissingMethod(reason)) return { status: 'UNSUPPORTED', error: errorText(reason), answer: null };
  if (reason instanceof TimeoutError) {
    return {
      status: 'NOT_ANSWERING',
      error: `the system did not answer within ${AGENT_WAIT_MS / 1000} seconds`,
      answer: null,
    };
  }
  const status = recordOrNull(reason)?.['errname'] === 'EFAULT' ? 'NOT_ANSWERING' : 'UNREADABLE';
  return { status, error: errorText(reason), answer: null };
}

/** Only a state read as something else skips the ask; an unread one is tried. */
async function readAgent(system: SystemHandle, id: number, state: string | null): Promise<AgentReading> {
  if (state !== null && state !== 'RUNNING') return { status: 'NOT_RUNNING', error: null, answer: null };
  let answer: unknown;
  try {
    answer = await guestInterfaces(system, id);
  } catch (reason) {
    return failedAgent(reason);
  }
  if (!Array.isArray(answer)) return { status: 'UNREADABLE', error: notAList('interfaces'), answer: null };
  return { status: 'ANSWERED', error: null, answer };
}

const VM_GUEST_ADDRESSES_GUIDANCE =
  '`guest_agent.status` says whether the guest itself was asked and answered. `ANSWERED`: `interfaces` is ' +
  "what the guest's qemu-guest-agent reports, every interface it has, the loopback and any bridge or " +
  'container interface inside the guest included; `name` is the guest\'s own interface name, ' +
  '`hardware_address` its MAC, `addresses` each address with its `prefix` length and `family` (`IPV4`, ' +
  '`IPV6`, or `UNKNOWN` for a word this tool does not know). An address row of nulls is one the system sent ' +
  'that could not be read. An empty `addresses` is an interface with no address yet, such as one still ' +
  'waiting for DHCP. `nic_device_id` is the `vm_devices` id of the configured NIC with that MAC, null where ' +
  'none has it or `nics` could not be read. `NOT_ANSWERING`: the system refused with the error the ' +
  'middleware raises when the agent does not answer, or gave no answer in 20 seconds; `error` quotes it. ' +
  'That is what a guest that booted under about 30 seconds ago, one with no qemu-guest-agent running and one ' +
  'that stopped since it was read all give, and this tool cannot tell them apart: ask again after a short ' +
  'wait. `NOT_RUNNING`: the VM read as not running, so the agent was not asked. `UNSUPPORTED`: the system ' +
  'has no `vm.get_guest_network_interfaces` (TrueNAS before API v28), so no address can be read from the ' +
  'guest here. `UNREADABLE`: any other failure, quoted in `error`. `interfaces` is null under every status ' +
  'but `ANSWERED`. `nics` is the VM\'s configured NICs, `device_id`, `mac` and `nic_attach` as `vm_devices` ' +
  'reports them, read whatever the agent said; with `unavailable` set, `entries` is null. THE HOST\'S ' +
  'NEIGHBOUR (ARP) TABLE IS NOT ON ANY TRUENAS API VERSION, so where the agent gives nothing, `mac` is what ' +
  'to look up in a DHCP server\'s leases or the ARP table of a machine on the same network.';

export const vmGuestAddresses: ReadOnlyTool = {
  name: 'vm_guest_addresses',
  description:
    "The IP addresses a running virtual machine's guest has, as its qemu-guest-agent reports them, with " +
    'each interface\'s MAC address; this is how to find the address a new VM got by DHCP. `vm` names a ' +
    'libvirt VM (`source` `vm` in `vms_list`) by name or numeric id. Needs TrueNAS with API v28 or later and ' +
    'qemu-guest-agent running in the guest; the agent answers only some seconds after boot, and a call before ' +
    'then says so rather than failing. Where the guest cannot be asked, the VM\'s configured NIC MAC ' +
    'addresses are still reported, for a lookup elsewhere: no TrueNAS version exposes the host\'s ARP table. ' +
    "The host's own addresses are `network_interfaces`. It changes nothing.",
  resultGuidance: VM_GUEST_ADDRESSES_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      vm: {
        // `oneOf`, not a type array: several provider APIs reject the latter.
        oneOf: [{ type: 'string' }, { type: 'integer' }],
        description: 'The virtual machine, by name or numeric id, as `vms_list` reports them for `source` `vm`.',
      },
    },
    required: ['vm'],
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const found = await oneLibvirtVm(system, requestedVm(args['vm']), VM_WORDS);
    const [nics, agent] = await Promise.all([
      readNics(system, found.id),
      readAgent(system, found.id, found.row.state),
    ]);
    const guestAgent: AgentSection = {
      status: agent.status,
      error: agent.error,
      interfaces: agent.answer?.map((entry) => readInterface(entry, nics.entries)) ?? null,
    };
    return { source: 'vm', id: found.id, name: found.row.name, state: found.row.state, guest_agent: guestAgent, nics };
  },
};
