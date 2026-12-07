import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import type { ReadOnlyTool, SystemHandle, ToolContext } from '@/catalog/tool';
import { booleanOrNull, errorText, numberOrNull, recordOrNull, bytesText } from '@/tools/common';

/*
 * vm_memory, and the memory sentence in vm_start's plan. What the middleware
 * checks is read from its source (plugins/vm/memory.py), not from this API
 * surface: `vm.start` compares a VM's `min_memory`, or its `memory` where none
 * is set, against `vm.get_available_memory(false)`; short of it, the start
 * refuses without `overcommit` and lowers the ARC limit with it.
 */

const NOT_A_NUMBER = 'the system answered with something other than a number';

const NOT_A_RECORD = 'the system answered with something other than a record';

interface AvailableSection {
  unavailable: string | null;
  without_overcommit_bytes: number | null;
  with_overcommit_bytes: number | null;
}

interface CommittedSection {
  unavailable: string | null;
  active_autostart_bytes: number | null;
  active_no_autostart_bytes: number | null;
  stopped_autostart_bytes: number | null;
}

async function availableBytes(system: SystemHandle, overcommit: boolean): Promise<number> {
  const answer: unknown = await firstValueFrom(system.client.api.call('vm.get_available_memory', [overcommit]));
  const bytes = numberOrNull(answer);
  if (bytes === null) throw new Error(NOT_A_NUMBER);
  return bytes;
}

/** Both figures or neither: the pair is one question asked two ways. */
async function readAvailable(system: SystemHandle): Promise<AvailableSection> {
  try {
    const [without, withOvercommit] = await Promise.all([
      availableBytes(system, false),
      availableBytes(system, true),
    ]);
    return { unavailable: null, without_overcommit_bytes: without, with_overcommit_bytes: withOvercommit };
  } catch (reason) {
    return { unavailable: errorText(reason), without_overcommit_bytes: null, with_overcommit_bytes: null };
  }
}

/** All three or none: a total one bucket short would read as memory free. */
async function readCommitted(system: SystemHandle): Promise<CommittedSection> {
  const none = { active_autostart_bytes: null, active_no_autostart_bytes: null, stopped_autostart_bytes: null };
  try {
    const answer = recordOrNull(await firstValueFrom(system.client.api.call('vm.get_vmemory_in_use')));
    if (answer === null) return { unavailable: NOT_A_RECORD, ...none };
    const buckets = {
      active_autostart_bytes: numberOrNull(answer['RPRD']),
      active_no_autostart_bytes: numberOrNull(answer['RNP']),
      stopped_autostart_bytes: numberOrNull(answer['PRD']),
    };
    if (Object.values(buckets).some((value) => value === null)) {
      return { unavailable: 'the system did not report all three totals as numbers', ...none };
    }
    return { unavailable: null, ...buckets };
  } catch (reason) {
    return { unavailable: errorText(reason), ...none };
  }
}

const VM_MEMORY_GUIDANCE =
  'Every figure is bytes, as the TrueNAS source computes it (unconfirmed on a live system). `available` is ' +
  '`vm.get_available_memory`: `with_overcommit_bytes` is 90% of the memory the kernel reports available plus ' +
  'the ZFS ARC above its minimum, which the system can shrink for a VM; `without_overcommit_bytes` is that less ' +
  'what each running VM may still claim up to its configured `memory`. `vm_start` without `overcommit` refuses ' +
  "a VM whose `min_memory`, or `memory` where none is set, is more than `without_overcommit_bytes`. `committed` " +
  "is `vm.get_vmemory_in_use`, each a sum of VMs' configured `memory`, NOT what they use: " +
  '`active_autostart_bytes` and `active_no_autostart_bytes` cover running and suspended VMs with and without ' +
  '`autostart`, `stopped_autostart_bytes` stopped VMs that start with the system. A stopped VM without ' +
  '`autostart` is in none of them. A section whose `unavailable` is set could not be read and has every figure ' +
  'null; the other section still stands.';

export const vmMemory: ReadOnlyTool = {
  name: 'vm_memory',
  description:
    'How much memory a TrueNAS system has for starting virtual machines, as the middleware reckons it when ' +
    'starting one, and how much the VMs on it are configured with. `available` is the room for one more VM ' +
    "with and without `vm_start`'s `overcommit`; `committed` totals the memory configured for running VMs and " +
    'for stopped VMs that start with the system. Libvirt VMs only (`vms_list` entries whose `source` is `vm`). ' +
    "`vm_start`'s plan already compares the VM it starts against this; call this before creating or resizing " +
    'one. This is not usage over time (`reporting_utilisation`) or the physical total (`system_info`), and it ' +
    'changes nothing.',
  resultGuidance: VM_MEMORY_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const [available, committed] = await Promise.all([readAvailable(system), readCommitted(system)]);
    return { available, committed };
  },
};

/** What `vm.get_vm_memory_info` answered, by named field; null where unread. */
interface VmMemoryFit {
  requested_bytes: number | null;
  minimum_bytes: number | null;
  overcommit_required: boolean | null;
  fits_with_overcommit: boolean | null;
  arc_to_shrink_bytes: number | null;
}

/**
 * The middleware's own reckoning for one stopped VM; it raises for a running
 * one, which `vm_start` refuses first. A plan-time read: its failure is text.
 */
export async function readVmMemoryFit(
  ctx: ToolContext,
  id: number,
): Promise<{ fit: VmMemoryFit; available: number | null } | { error: string }> {
  try {
    const [info, available] = await Promise.all([
      firstValueFrom(ctx.system.client.api.call('vm.get_vm_memory_info', [id])),
      availableBytes(ctx.system, false).catch(() => null),
    ]);
    const held = recordOrNull(info);
    if (held === null) return { error: NOT_A_RECORD };
    return {
      available,
      fit: {
        requested_bytes: numberOrNull(held['actual_vm_requested_memory']),
        minimum_bytes: numberOrNull(held['minimum_memory_requested']),
        overcommit_required: booleanOrNull(held['overcommit_required']),
        fits_with_overcommit: booleanOrNull(held['memory_req_fulfilled_after_overcommit']),
        arc_to_shrink_bytes: numberOrNull(held['arc_to_shrink']),
      },
    };
  } catch (reason) {
    return { error: errorText(reason) };
  }
}

function requestedPhrase(fit: VmMemoryFit): string {
  if (fit.requested_bytes === null) return 'memory the system did not report';
  const which = fit.minimum_bytes === null ? 'its `memory`' : 'its `min_memory` (the floor of its memory range)';
  return `${which} of ${bytesText(fit.requested_bytes)}`;
}

function availablePhrase(available: number | null): string {
  return available === null
    ? 'the figure available without overcommit could not be read'
    : `${bytesText(available)} is available to VMs without overcommit`;
}

function withOvercommitSentence(fit: VmMemoryFit, overcommit: boolean): string {
  if (!overcommit) {
    if (fit.fits_with_overcommit === false) {
      return ' It does not fit with overcommit either, though with it the middleware starts it anyway (unconfirmed).';
    }
    return fit.fits_with_overcommit === true ? ' With overcommit it would fit, by shrinking the ZFS ARC.' : '';
  }
  const short =
    fit.fits_with_overcommit === false
      ? ' EVEN THEN THE MEMORY IS SHORT OF WHAT IT ASKS, and the middleware starts it anyway (unconfirmed).'
      : '';
  return ` Overcommit is on, so ${arcSentence(fit.arc_to_shrink_bytes)}${short}`;
}

/** Zero is an ARC limit already at its minimum: the shrink is capped there. */
function arcSentence(shrink: number | null): string {
  if (shrink === null) return 'the middleware lowers the ZFS ARC limit to make room.';
  if (shrink === 0) return 'the middleware would lower the ZFS ARC limit, but it is already at its minimum.';
  return `the middleware lowers the ZFS ARC limit by ${bytesText(shrink)} to make room.`;
}

/**
 * The memory sentence of `vm_start`'s plan. It states the middleware's own
 * verdict and decides nothing: an unread answer refuses nothing.
 */
export function vmMemoryFitSentence(
  reading: Awaited<ReturnType<typeof readVmMemoryFit>>,
  overcommit: boolean,
): string {
  if ('error' in reading) {
    return `Whether it fits in the memory available could not be read when this plan was made: ${reading.error}.`;
  }
  const { fit, available } = reading;
  const asks = `It asks for ${requestedPhrase(fit)}, and ${availablePhrase(available)}.`;
  if (fit.overcommit_required === null) {
    return `${asks} Whether it needs overcommit could not be read.`;
  }
  if (!fit.overcommit_required) {
    return `${asks} It fits without overcommit${overcommit ? ', so overcommit changes nothing here' : ''}.`;
  }
  const refusal = overcommit
    ? ''
    : ' IT DOES NOT FIT: THE MIDDLEWARE WILL REFUSE THIS START out of memory unless overcommit is on.';
  return `${asks}${refusal}${withOvercommitSentence(fit, overcommit)}`;
}
