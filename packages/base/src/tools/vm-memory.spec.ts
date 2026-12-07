import { describe, expect, it, vi } from 'vitest';
import { of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { SystemHandle, ToolContext } from '@/catalog/tool';
import { vmMemory } from '@/tools/index';
import { readVmMemoryFit, vmMemoryFitSentence } from '@/tools/vm-memory';

const GIB = 1024 ** 3;

/** An answer to one call: a value, or the failure it raises. */
type Answer = { value: unknown } | { fails: unknown };

/**
 * Local rather than `fakeSystem`: `vm.get_available_memory` answers
 * differently for its two params, which one method→response map cannot say.
 */
function memorySystem(answers: {
  available?: Answer;
  overcommitted?: Answer;
  inUse?: Answer;
  info?: Answer;
}): { ctx: ToolContext; call: ReturnType<typeof vi.fn> } {
  const answer = (given: Answer | undefined) =>
    given === undefined ? of(null) : 'fails' in given ? throwError(() => given.fails) : of(given.value);
  const call = vi.fn((method: string, params?: unknown[]) => {
    if (method === 'vm.get_available_memory') {
      return answer(params?.[0] === true ? answers.overcommitted : answers.available);
    }
    if (method === 'vm.get_vmemory_in_use') return answer(answers.inUse);
    return answer(answers.info);
  });
  const system = { name: 'nas', client: { api: { call } } } as unknown as SystemHandle;
  return { ctx: { system }, call };
}

const IN_USE = { RPRD: 8 * GIB, RNP: 2 * GIB, PRD: 4 * GIB };

const readable = {
  available: { value: 6 * GIB },
  overcommitted: { value: 20 * GIB },
  inUse: { value: IN_USE },
};

/** `vm.get_vm_memory_info` as the middleware answers it. */
const info = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  minimum_memory_requested: null,
  total_memory_requested: 4 * GIB,
  overcommit_required: false,
  arc_to_shrink: 0,
  memory_req_fulfilled_after_overcommit: true,
  current_arc_max: 16 * GIB,
  arc_min: GIB,
  arc_max_after_shrink: 16 * GIB,
  actual_vm_requested_memory: 4 * GIB,
  ...extra,
});

const sentence = async (answers: Parameters<typeof memorySystem>[0], overcommit = false): Promise<string> =>
  vmMemoryFitSentence(await readVmMemoryFit(memorySystem(answers).ctx, 4), overcommit);

describe('vm_memory', () => {
  it('is a read-only tool taking no arguments', () => {
    expect(vmMemory).toMatchObject({ name: 'vm_memory', mutating: false, requiredRole: Role.ReadOnly });
    expect(vmMemory.inputSchema).toEqual({ type: 'object', properties: {} });
  });

  it('reports both available figures and the three committed totals by name', async () => {
    const { ctx, call } = memorySystem(readable);
    expect(await vmMemory.handler(ctx, {})).toEqual({
      available: { unavailable: null, without_overcommit_bytes: 6 * GIB, with_overcommit_bytes: 20 * GIB },
      committed: {
        unavailable: null,
        active_autostart_bytes: 8 * GIB,
        active_no_autostart_bytes: 2 * GIB,
        stopped_autostart_bytes: 4 * GIB,
      },
    });
    expect(call.mock.calls).toEqual(
      expect.arrayContaining([
        ['vm.get_available_memory', [false]],
        ['vm.get_available_memory', [true]],
        ['vm.get_vmemory_in_use'],
      ]),
    );
  });

  it('forwards no field a later release adds', async () => {
    const { ctx } = memorySystem({ ...readable, inUse: { value: { ...IN_USE, SECRET: 1 } } });
    const result = (await vmMemory.handler(ctx, {})) as { committed: Record<string, unknown> };
    expect(Object.keys(result.committed)).toEqual([
      'unavailable',
      'active_autostart_bytes',
      'active_no_autostart_bytes',
      'stopped_autostart_bytes',
    ]);
  });

  it('nulls both available figures when either read fails, and keeps the other section', async () => {
    const { ctx } = memorySystem({ ...readable, overcommitted: { fails: new Error('arc unreadable') } });
    expect(await vmMemory.handler(ctx, {})).toMatchObject({
      available: { unavailable: 'arc unreadable', without_overcommit_bytes: null, with_overcommit_bytes: null },
      committed: { unavailable: null, active_autostart_bytes: 8 * GIB },
    });
  });

  it('marks an available answer that is not a number unavailable', async () => {
    const { ctx } = memorySystem({ ...readable, available: { value: '6G' } });
    expect(await vmMemory.handler(ctx, {})).toMatchObject({
      available: { unavailable: 'the system answered with something other than a number' },
    });
  });

  it('nulls every committed total when the read fails', async () => {
    const { ctx } = memorySystem({ ...readable, inUse: { fails: new Error('denied') } });
    expect(await vmMemory.handler(ctx, {})).toMatchObject({
      committed: {
        unavailable: 'denied',
        active_autostart_bytes: null,
        active_no_autostart_bytes: null,
        stopped_autostart_bytes: null,
      },
    });
  });

  it('nulls every committed total where one is missing, since a smaller total reads as room', async () => {
    const { ctx } = memorySystem({ ...readable, inUse: { value: { RPRD: GIB, RNP: GIB } } });
    expect(await vmMemory.handler(ctx, {})).toMatchObject({
      committed: { unavailable: 'the system did not report all three totals as numbers', active_autostart_bytes: null },
    });
  });

  it('marks a committed answer that is not a record unavailable', async () => {
    const { ctx } = memorySystem({ ...readable, inUse: { value: [1, 2, 3] } });
    expect(await vmMemory.handler(ctx, {})).toMatchObject({
      committed: { unavailable: 'the system answered with something other than a record' },
    });
  });
});

describe("vm_start's memory sentence", () => {
  it('reads the stopped VM by id and the figure without overcommit', async () => {
    const { ctx, call } = memorySystem({ ...readable, info: { value: info() } });
    await readVmMemoryFit(ctx, 4);
    expect(call.mock.calls).toEqual(
      expect.arrayContaining([
        ['vm.get_vm_memory_info', [4]],
        ['vm.get_available_memory', [false]],
      ]),
    );
  });

  it('says a VM that fits fits, with both figures', async () => {
    expect(await sentence({ ...readable, info: { value: info() } })).toBe(
      'It asks for its `memory` of 4294967296 bytes (4 GiB), and 6442450944 bytes (6 GiB) is available to ' +
        'VMs without overcommit. It fits without overcommit.',
    );
  });

  it('says overcommit changes nothing for a VM that fits', async () => {
    expect(await sentence({ ...readable, info: { value: info() } }, true)).toContain(
      'so overcommit changes nothing here',
    );
  });

  it('names min_memory where the VM has a memory range', async () => {
    const text = await sentence({
      ...readable,
      info: { value: info({ minimum_memory_requested: 2 * GIB, actual_vm_requested_memory: 2 * GIB }) },
    });
    expect(text).toContain('It asks for its `min_memory` (the floor of its memory range) of 2147483648 bytes (2 GiB)');
  });

  it('says plainly that the start will be refused without overcommit', async () => {
    const text = await sentence({
      ...readable,
      info: { value: info({ overcommit_required: true, actual_vm_requested_memory: 8 * GIB }) },
    });
    expect(text).toContain('IT DOES NOT FIT: THE MIDDLEWARE WILL REFUSE THIS START out of memory');
    expect(text).toContain('With overcommit it would fit');
  });

  it('says where it would not fit with overcommit either', async () => {
    const text = await sentence({
      ...readable,
      info: { value: info({ overcommit_required: true, memory_req_fulfilled_after_overcommit: false }) },
    });
    expect(text).toContain('It does not fit with overcommit either, though with it the middleware starts it anyway');
  });

  it('states the ARC shrink where overcommit is on and needed', async () => {
    const text = await sentence(
      { ...readable, info: { value: info({ overcommit_required: true, arc_to_shrink: 2 * GIB }) } },
      true,
    );
    expect(text).toContain('lowers the ZFS ARC limit by 2147483648 bytes (2 GiB) to make room');
    expect(text).not.toContain('WILL REFUSE');
  });

  it('says the middleware starts it anyway where even overcommit is short', async () => {
    const text = await sentence(
      {
        ...readable,
        info: { value: info({ overcommit_required: true, memory_req_fulfilled_after_overcommit: false }) },
      },
      true,
    );
    expect(text).toContain('EVEN THEN THE MEMORY IS SHORT OF WHAT IT ASKS');
    // arc_to_shrink 0 there: the limit is at its minimum, not lowered by nothing.
    expect(text).toContain('but it is already at its minimum');
    expect(text).not.toContain('by 0 bytes');
  });

  it('names no amount where the ARC shrink is unread', async () => {
    const text = await sentence(
      { ...readable, info: { value: info({ overcommit_required: true, arc_to_shrink: null }) } },
      true,
    );
    expect(text).toContain('Overcommit is on, so the middleware lowers the ZFS ARC limit to make room.');
  });

  it('states a failed read rather than refusing', async () => {
    expect(await sentence({ ...readable, info: { fails: new Error('VM is running') } })).toBe(
      'Whether it fits in the memory available could not be read when this plan was made: VM is running.',
    );
  });

  it('states an answer that is not a record as unread', async () => {
    expect(await sentence({ ...readable, info: { value: 'yes' } })).toContain(
      'something other than a record',
    );
  });

  it('keeps the verdict where only the available figure is unread', async () => {
    const text = await sentence({
      ...readable,
      available: { fails: new Error('down') },
      info: { value: info({ overcommit_required: true }) },
    });
    expect(text).toContain('the figure available without overcommit could not be read');
    expect(text).toContain('IT DOES NOT FIT');
  });

  it('says so where the verdict or the size is unread', async () => {
    const text = await sentence({
      ...readable,
      info: { value: info({ overcommit_required: 'maybe', actual_vm_requested_memory: null }) },
    });
    expect(text).toContain('It asks for memory the system did not report');
    expect(text).toContain('Whether it needs overcommit could not be read.');
  });
});
