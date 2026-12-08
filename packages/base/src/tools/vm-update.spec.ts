import { describe, expect, it, vi } from 'vitest';
import { of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { PlanStep, SystemHandle, ToolContext } from '@/catalog/tool';
import { vmUpdate } from '@/tools/index';

/**
 * The fake system is local: the read before the call and the update's answer
 * are separate queues.
 */

/** A libvirt-backed VM row as `vm.query` answers with one. */
const vm = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 4,
  name: 'builder',
  status: { state: 'STOPPED', domain_state: 'SHUTOFF' },
  vcpus: 1,
  cores: 2,
  threads: 1,
  memory: 4096,
  min_memory: null,
  autostart: true,
  pin_vcpus: false,
  cpuset: null,
  ...extra,
});

type Read = { rows: unknown[] } | { fails: unknown };

function vmSystem(options: { read?: Read; answer?: unknown; callFails?: unknown } = {}): {
  ctx: ToolContext;
  query: ReturnType<typeof vi.fn>;
  call: ReturnType<typeof vi.fn>;
} {
  const read = options.read ?? { rows: [vm()] };
  const query = vi.fn(() => ('fails' in read ? throwError(() => read.fails) : of(read.rows)));
  const call = vi.fn(() =>
    'callFails' in options ? throwError(() => options.callFails) : of('answer' in options ? options.answer : vm()),
  );
  const system = { name: 'nas', client: { api: { query, call } } } as unknown as SystemHandle;
  return { ctx: { system }, query, call };
}

const planSteps = async (row: Record<string, unknown>, args: Record<string, unknown>): Promise<PlanStep[]> =>
  vmUpdate.plan(vmSystem({ read: { rows: [row] } }).ctx, args);

const planText = async (row: Record<string, unknown>, args: Record<string, unknown>): Promise<string> =>
  (await planSteps(row, args))[1].description;

describe('vm_update', () => {
  it('is a reversible mutating tool needing the full role', () => {
    expect(vmUpdate).toMatchObject({
      name: 'vm_update',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
    });
  });

  it('takes the vm and the five fields it changes, and requires only the vm', () => {
    const schema = vmUpdate.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(['vm', 'vcpus', 'cores', 'threads', 'memory', 'autostart']);
    expect(schema.required).toEqual(['vm']);
  });

  it('says the machine is not restarted and the change waits for its next start', () => {
    expect(vmUpdate.description).toContain('THE MACHINE IS NOT STARTED, STOPPED OR RESTARTED');
    expect(vmUpdate.description).toContain('take effect the next time it starts');
    expect(vmUpdate.resultGuidance).toContain('IT IS STILL RUNNING ON ITS OLD vCPUs AND MEMORY');
  });

  describe('normalizeArgs', () => {
    it('keeps only the fields passed, in a fixed order', () => {
      expect(
        vmUpdate.normalizeArgs?.({ autostart: false, memory: 8192, vm: 4, systems: 'all', confirmation_token: 't' }),
      ).toEqual({
        vm: 4,
        memory: 8192,
        autostart: false,
      });
    });

    it('takes `id`, the deprecated name, as `vm`, and refuses both at once', () => {
      expect(vmUpdate.normalizeArgs?.({ id: 4, memory: 8192 })).toEqual({ vm: 4, memory: 8192 });
      expect(() => vmUpdate.normalizeArgs?.({ vm: 4, id: 4, memory: 8192 })).toThrow(
        '"id" is the deprecated name of "vm"',
      );
    });

    it('refuses a call naming nothing to change', () => {
      expect(() => vmUpdate.normalizeArgs?.({ vm: 4 })).toThrow('Name at least one of');
    });

    it.each([
      'name',
      'min_memory',
      'cpuset',
      'pin_vcpus',
      'bootloader',
      'shutdown_timeout',
      'enable_secure_boot',
      'bootloader_ovmf',
      'uuid',
      'devices',
      'not_a_field',
    ])(
      'refuses %s by name rather than dropping it',
      (key) => {
        expect(() => vmUpdate.normalizeArgs?.({ vm: 4, memory: 1, [key]: 1 })).toThrow(
          `"${key}" is not accepted by this tool`,
        );
      },
    );

    it.each([0, 1.5, '2', null])('refuses a count it cannot send: %o', (value) => {
      expect(() => vmUpdate.normalizeArgs?.({ vm: 4, cores: value })).toThrow('"cores" must be a whole number');
    });

    it('refuses an autostart that is not a boolean', () => {
      expect(() => vmUpdate.normalizeArgs?.({ vm: 4, autostart: 'false' })).toThrow('"autostart" must be a boolean');
    });

    it('refuses an id from the other stack', () => {
      expect(() => vmUpdate.normalizeArgs?.({ vm: 'abc', memory: 1 })).toThrow('"vm" is required');
    });
  });

  describe('plan', () => {
    it('fails for an id the system does not list, even where the filter was ignored', async () => {
      await expect(
        vmUpdate.plan(vmSystem({ read: { rows: [vm({ id: 5 })] } }).ctx, { vm: 4, memory: 8192 }),
      ).rejects.toThrow('No virtual machine with id 4');
    });

    it('names the read and then exactly the fields sent', async () => {
      const steps = await planSteps(vm(), { vm: 4, cores: 4, autostart: false });
      expect(steps.map((step) => step.method)).toEqual(['vm.query', 'vm.update']);
      expect(steps[0].params).toEqual([[['id', '=', 4]], {}]);
      expect(steps[1].params).toEqual([4, { cores: 4, autostart: false }]);
    });

    it('states each field now and after, and the total the machine sees', async () => {
      const text = await planText(vm(), { vm: 4, vcpus: 2, cores: 2, threads: 2 });
      expect(text).toContain('the virtual machine "builder" (id 4)');
      expect(text).toContain('`vcpus`: 1 → 2.');
      expect(text).toContain('`cores`: already 2, so unchanged.');
      expect(text).toContain('`threads`: 1 → 2.');
      expect(text).toContain('sees 2 vCPUs now');
      expect(text).toContain('and will see 8.');
    });

    it('works the total out from stored fields where only one is sent', async () => {
      expect(await planText(vm(), { vm: 4, vcpus: 3 })).toContain('and will see 6.');
    });

    it('says the total cannot be worked out where a stored field is unreadable', async () => {
      const text = await planText(vm({ threads: null }), { vm: 4, vcpus: 3 });
      expect(text).toContain('How many vCPUs the machine sees now could not be read');
      expect(text).toContain('could not be worked out');
    });

    it('states a field it could not read as that', async () => {
      expect(await planText(vm({ memory: 'lots' }), { vm: 4, memory: 8192 })).toContain(
        '`memory`: not readable now; set to 8192.',
      );
    });

    it('states memory with no unit asserted, and the floor it keeps', async () => {
      const text = await planText(vm({ min_memory: 1024 }), { vm: 4, memory: 8192 });
      expect(text).toContain('`memory`: 4096 → 8192.');
      expect(text).toContain('(unconfirmed)');
      expect(text).toContain('memory floor (`min_memory`) of 1024 is not changed');
    });

    it('says a running machine keeps its current vCPUs and memory until it starts again', async () => {
      const text = await planText(vm({ status: { state: 'RUNNING' } }), { vm: 4, memory: 8192 });
      expect(text).toContain('TAKE EFFECT THE NEXT TIME THE MACHINE STARTS');
      expect(text).toContain('It read as `RUNNING`');
      expect(text).toContain('UNTIL IT IS STARTED AGAIN');
      expect(text).toContain('NOT started, stopped or restarted');
    });

    it('says a stopped machine has nothing running on the old values', async () => {
      expect(await planText(vm(), { vm: 4, memory: 8192 })).toContain('It read as `STOPPED`');
    });

    it('says whether it is running is not established where the state was not read', async () => {
      expect(await planText(vm({ status: null }), { vm: 4, vcpus: 2 })).toContain(
        'whether it is running now is not established',
      );
    });

    it('says autostart decides the next boot and nothing now, with no next-start sentence', async () => {
      const text = await planText(vm(), { vm: 4, autostart: false });
      expect(text).toContain('`autostart`: true → false.');
      expect(text).toContain('does not start or stop it now');
      expect(text).not.toContain('NEXT TIME THE MACHINE STARTS');
    });

    it('refuses a memory below the floor, as the middleware does', async () => {
      await expect(planSteps(vm({ min_memory: 4096 }), { vm: 4, memory: 2048 })).rejects.toThrow(
        'memory floor (`min_memory`) of 4096',
      );
    });

    it('refuses a new total a pinned machine cannot hold', async () => {
      await expect(planSteps(vm({ pin_vcpus: true, cpuset: '0-1' }), { vm: 4, vcpus: 2 })).rejects.toThrow(
        'pins its vCPUs to host CPUs `0-1`, which is 2 CPUs',
      );
    });

    it('accepts a pinned machine whose cpuset counts the new total', async () => {
      await expect(planSteps(vm({ pin_vcpus: true, cpuset: '0-1, 4,6' }), { vm: 4, vcpus: 2 })).resolves.toHaveLength(2);
    });

    it.each(['0-2,1,3', '0-3,1-2', '2-3,0-1,1'])(
      'counts a CPU named twice in the cpuset %s once, as the middleware does',
      async (cpuset) => {
        await expect(planSteps(vm({ pin_vcpus: true, cpuset }), { vm: 4, vcpus: 2 })).resolves.toHaveLength(2);
      },
    );

    it('counts overlapping ranges once when refusing, naming the distinct count', async () => {
      await expect(planSteps(vm({ pin_vcpus: true, cpuset: '0-2,1' }), { vm: 4, vcpus: 2 })).rejects.toThrow(
        'which is 3 CPUs',
      );
    });

    it('says what the machine will see where only the current total is unreadable', async () => {
      const text = await planText(vm({ threads: null }), { vm: 4, vcpus: 2, cores: 2, threads: 2 });
      expect(text).toContain('could not be read; it will see 8 (sockets × cores × threads');
    });

    it.each(['all', '3-1', null])('refuses nothing where the cpuset %s cannot be counted', async (cpuset) => {
      await expect(planSteps(vm({ pin_vcpus: true, cpuset }), { vm: 4, vcpus: 2 })).resolves.toHaveLength(2);
    });

    it('refuses nothing on pinning where no CPU field is sent', async () => {
      await expect(
        planSteps(vm({ pin_vcpus: true, cpuset: '0' }), { vm: 4, memory: 8192 }),
      ).resolves.toHaveLength(2);
    });
  });

  describe('execute', () => {
    it('sends only the fields named and reports the machine as answered', async () => {
      const { ctx, call } = vmSystem({ answer: vm({ memory: 8192, status: { state: 'RUNNING' } }) });
      const result = (await vmUpdate.execute(ctx, { vm: 4, memory: 8192 })) as Record<string, unknown>;
      expect(call).toHaveBeenCalledWith('vm.update', [4, { memory: 8192 }]);
      expect(result).toMatchObject({
        vm_id: 4,
        requested: { memory: 8192 },
        lookup: 'FOUND',
        lookup_error: null,
        previous: { memory: 4096, total_vcpus: 2, state: 'STOPPED', autostart: true },
        vm: { memory: 8192, state: 'RUNNING', name: 'builder', id: 4 },
        confirmed: true,
        pending_until_next_start: false,
      });
    });

    it('reports a change to a running machine as pending until its next start', async () => {
      const { ctx } = vmSystem({ read: { rows: [vm({ status: { state: 'RUNNING' } })] }, answer: vm({ vcpus: 2 }) });
      const result = (await vmUpdate.execute(ctx, { vm: 4, vcpus: 2 })) as Record<string, unknown>;
      expect(result['pending_until_next_start']).toBe(true);
    });

    it('reports nothing pending where only autostart was sent', async () => {
      const { ctx } = vmSystem({ answer: vm({ autostart: false }) });
      const result = (await vmUpdate.execute(ctx, { vm: 4, autostart: false })) as Record<string, unknown>;
      expect(result).toMatchObject({ confirmed: true, pending_until_next_start: false });
    });

    it('reports confirmed false where the answer holds something else', async () => {
      const { ctx } = vmSystem({ answer: vm({ memory: 4096 }) });
      const result = (await vmUpdate.execute(ctx, { vm: 4, memory: 8192 })) as Record<string, unknown>;
      expect(result['confirmed']).toBe(false);
    });

    it('sends the change and says so where the read before it failed', async () => {
      const { ctx, call } = vmSystem({ read: { fails: new Error('socket closed') } });
      const result = (await vmUpdate.execute(ctx, { vm: 4, memory: 8192 })) as Record<string, unknown>;
      expect(call).toHaveBeenCalled();
      expect(result).toMatchObject({
        lookup: 'UNREADABLE',
        lookup_error: 'socket closed',
        previous: null,
        pending_until_next_start: null,
      });
    });

    it('reports NOT_FOUND where the read listed no machine with that id', async () => {
      const { ctx } = vmSystem({ read: { rows: [] } });
      const result = (await vmUpdate.execute(ctx, { vm: 4, memory: 8192 })) as Record<string, unknown>;
      expect(result).toMatchObject({ lookup: 'NOT_FOUND', lookup_error: null, previous: null });
    });

    it('reports a null vm and confirmed where the answer is not a record', async () => {
      const { ctx } = vmSystem({ answer: true });
      const result = (await vmUpdate.execute(ctx, { vm: 4, memory: 8192 })) as Record<string, unknown>;
      expect(result).toMatchObject({ vm: null, confirmed: null });
    });

    it('fails where the update itself is rejected', async () => {
      const { ctx } = vmSystem({ callFails: new Error('Minimum memory should not be greater') });
      await expect(vmUpdate.execute(ctx, { vm: 4, memory: 8192 })).rejects.toThrow('Minimum memory');
    });
  });
});
