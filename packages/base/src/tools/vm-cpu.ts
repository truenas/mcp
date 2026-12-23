import type { ApiDirectoryByVersion, CallParams, TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import type { ApiSurface, ToolContext } from '@/catalog/tool';
import { errorText, recordOrNull, textOrNull } from '@/tools/common';

/*
 * The CPU a libvirt VM presents, for vms_list, vm_create and vm_update. Read
 * from the middleware's `validate` (`plugins/vm/crud.py`), not this surface: a
 * `cpu_model` is refused in any mode but CUSTOM, and must be one of
 * `vm.cpu_model_choices`; a host mode is refused on newer versions where the
 * guest's architecture is not the host's.
 */

export type VmCpuMode = NonNullable<CallParams<ApiSurface, 'vm.create'>[0]['cpu_mode']>;

export const VM_CPU_MODES: Record<VmCpuMode, true> = {
  'HOST-PASSTHROUGH': true,
  'HOST-MODEL': true,
  CUSTOM: true,
};

export interface VmCpu {
  cpu_mode: string | null;
  cpu_model: string | null;
  /** True where the system stated a model or stated there is none; null on the stack with no such field. */
  cpu_model_reported: boolean | null;
}

export function vmCpuOf(entry: { cpu_mode?: unknown; cpu_model?: unknown }): VmCpu {
  const model = textOrNull(entry.cpu_model);
  return {
    cpu_mode: textOrNull(entry.cpu_mode),
    cpu_model: model,
    cpu_model_reported: model !== null || entry.cpu_model === null,
  };
}

/** A model as one comparable word: quoted, or `none` where none is set. */
export function modelWord(model: string | null): string {
  return model === null ? 'none' : `"${model}"`;
}

/** The stored model as {@link modelWord}'s word, null where it was not read. */
export function cpuModelWord(cpu: VmCpu): string | null {
  return cpu.cpu_model_reported === true ? modelWord(cpu.cpu_model) : null;
}

/** Refused at argument time, so the rule holds whatever the system stores. */
export function checkModelMode(mode: VmCpuMode | null, model: string | null): void {
  if (model === null) return;
  if (mode === null) {
    throw new Error(
      '"cpu_model" can be named only with "cpu_mode" CUSTOM, and this call names no "cpu_mode": send "cpu_mode" ' +
        'CUSTOM with it',
    );
  }
  if (mode !== 'CUSTOM') {
    throw new Error(
      `"cpu_model" can be named only with "cpu_mode" CUSTOM, and this call's mode is ${mode}: TrueNAS refuses a ` +
        'model in any other mode',
    );
  }
}

// The method takes an architecture only on versions after `ApiSurface`'s.
type ArchChoicesSurface = ApiDirectoryByVersion['v28.0.0'];

/**
 * The architecture is sent only for an aarch64 guest, whose models are not in
 * the default x86_64 list: an older version refuses any argument.
 */
function cpuModelChoices(ctx: ToolContext, arch: string | null): Promise<unknown> {
  const api = ctx.system.client.api;
  if (arch !== 'aarch64') return firstValueFrom(api.call('vm.cpu_model_choices', []));
  const newer = api as unknown as TrueNasApiClient<ArchChoicesSurface>['api'];
  return firstValueFrom(newer.call('vm.cpu_model_choices', [arch]));
}

/** Fails the plan for a model the system does not offer, or a list that could not be read. */
export async function checkCpuModel(ctx: ToolContext, model: string, arch: string | null): Promise<void> {
  const unchecked = `so whether "${model}" is one of them was not checked and nothing is planned`;
  let answer: unknown;
  try {
    answer = await cpuModelChoices(ctx, arch);
  } catch (reason) {
    throw new Error(
      `The CPU models this system offers could not be read (vm.cpu_model_choices failed: ${errorText(reason)}), ` +
        unchecked,
      { cause: reason },
    );
  }
  const choices = recordOrNull(answer);
  if (choices === null) {
    throw new Error(
      'The CPU models this system offers could not be read (the system answered with something other than a map ' +
        `of models), ${unchecked}`,
    );
  }
  if (!Object.hasOwn(choices, model)) {
    throw new Error(
      `This system offers no CPU model named "${model}". It offers: ${Object.keys(choices).join(', ') || 'none'}`,
    );
  }
}

const GENERIC_CPU =
  'NO CPU MODEL IS SET, SO THE GUEST GETS A BASIC GENERIC CPU (`qemu64` on x86) THAT SOME CURRENT OPERATING ' +
  'SYSTEMS WILL NOT BOOT ON; one that will not can read as `RUNNING` with an empty console.';

/** {@link GENERIC_CPU} as an approval card's one line. */
export const GENERIC_CPU_CAUTION =
  'The guest gets a basic generic CPU that some current operating systems will not boot on.';

/** What the guest gets, from the mode and `model`, {@link modelWord}'s word or null where it was not read. */
export function guestCpuSentence(mode: string, model: string | null): string {
  switch (mode) {
    case 'HOST-PASSTHROUGH':
      return (
        "The guest sees this system's own CPU, exactly as it is. If the machine is later moved to different " +
        'hardware the guest finds a different CPU there; `cpu_mode` CUSTOM with a `cpu_model` is the choice for ' +
        'that case.'
      );
    case 'HOST-MODEL':
      return "The guest gets a CPU modelled on this system's own.";
    case 'CUSTOM':
      if (model === null) {
        return (
          'Whether a CPU model is stored could not be read; without one the guest gets a basic generic CPU that ' +
          'some current operating systems will not boot on.'
        );
      }
      if (model === modelWord(null)) return GENERIC_CPU;
      return (
        `The guest gets the CPU model ${model}. A model with features this system's own CPU lacks still starts, ` +
        'without those features, so naming it is not proof the guest has them (read from the TrueNAS ' +
        'implementation, unconfirmed on a live system).'
      );
    default:
      return `What the guest gets under the mode \`${mode}\` is not known to this tool.`;
  }
}
