import { describe, expect, it, vi } from 'vitest';
import { TrueNasApiClient } from '@truenas/api-client';
import { BehaviorSubject, lastValueFrom, of, switchMap } from 'rxjs';
import { ToolCatalog } from '@/catalog/catalog';
import { MutatingTool, ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import { ConfirmationError, ConfirmationService, planKey } from '@/execution/confirmation';
import { ToolExecutor } from '@/execution/executor';
import { CALL_CEILING_MS } from '@/execution/system-deadline';
import { AuditEvent, Role } from '@/interfaces';
import { RECONNECT_INTERVAL_MS, RECONNECT_TIMEOUT_MS } from '@/registry/reconnect';
import { Reconnect, SystemRegistry } from '@/registry/system-registry';

function setup(
  options: {
    systems?: string[];
    unavailable?: string[];
    role?: Role;
    roleFor?: (system: string) => Role;
    normalizeArgs?: MutatingTool['normalizeArgs'];
  } = {},
) {
  const registry = new SystemRegistry();
  for (const name of options.systems ?? ['a', 'b']) {
    registry.add({ name, client: {} as TrueNasApiClient } as SystemHandle);
  }
  for (const name of options.unavailable ?? []) {
    registry.addUnavailable({ name, reason: 'connect ECONNREFUSED' });
  }

  const executeSpy = vi.fn(async ({ system }: { system: SystemHandle }) => ({
    created: `${system.name}-snap`,
  }));
  const mutatingTool: MutatingTool = {
    name: 'snap_create',
    description: 'test',
    inputSchema: { type: 'object', properties: {} },
    requiredRole: Role.Full,
    mutating: true,
    destructiveness: 'reversible',
    normalizeArgs:
      options.normalizeArgs ??
      ((args) => {
        if (typeof args['dataset'] !== 'string') {
          throw new Error('"dataset" is required');
        }
        return { dataset: args['dataset'], recursive: args['recursive'] === true };
      }),
    plan: async ({ system }, args) => [
      {
        method: 'snap_create',
        params: args,
        description: `create on ${system.name}`,
      },
    ],
    execute: executeSpy,
  };
  const readTool: ReadOnlyTool = {
    name: 'pool_status',
    description: 'test',
    inputSchema: { type: 'object', properties: {} },
    requiredRole: Role.Sharing,
    mutating: false,
    handler: async ({ system }) => `${system.name}-healthy`,
  };

  const catalog = new ToolCatalog();
  catalog.register(mutatingTool);
  catalog.register(readTool);

  const confirmations = new ConfirmationService();
  const events: AuditEvent[] = [];
  const executor = new ToolExecutor({
    catalog,
    registry,
    confirmations,
    audit: {
      record: (e) => {
        events.push(e);
      },
    },
    now: () => 12345,
    ...(options.role !== undefined || options.roleFor
      ? {
          roleMapper: {
            roleFor: async (system: string) =>
              options.roleFor ? options.roleFor(system) : (options.role as Role),
          },
        }
      : {}),
  });
  return { executor, registry, confirmations, events, executeSpy };
}

describe('ToolExecutor — read-only tools', () => {
  it('fans out across the selected systems', async () => {
    const { executor } = setup();
    const outcome = await executor.execute('pool_status', { systems: 'all' });
    expect(outcome).toEqual({
      type: 'RESULTS',
      tool: 'pool_status',
      results: [
        { system: 'a', status: 'SUCCESS', value: 'a-healthy' },
        { system: 'b', status: 'SUCCESS', value: 'b-healthy' },
      ],
    });
  });

  it('rejects tools above the credential role', async () => {
    const { executor } = setup({ role: Role.ReadOnly });
    await expect(executor.execute('snap_create', { systems: 'a' })).rejects.toThrow(
      /requires role "full"/,
    );
  });

  it('reports role-denied systems as per-system errors instead of failing the fan-out', async () => {
    const { executor } = setup({
      roleFor: (system) => (system === 'a' ? Role.Full : Role.ReadOnly),
    });
    const outcome = await executor.execute('pool_status', { systems: 'all' });
    expect(outcome).toEqual({
      type: 'RESULTS',
      tool: 'pool_status',
      results: [
        { system: 'a', status: 'SUCCESS', value: 'a-healthy' },
        {
          system: 'b',
          status: 'ERROR',
          error: {
            message:
              'Tool "pool_status" requires role "sharing" but the credential for "b" has "read_only"',
            errname: null,
            errno: null,
          },
        },
      ],
    });
  });

  it('a throwing role lookup denies that system without failing the batch', async () => {
    const { executor } = setup({
      roleFor: (system) => {
        if (system === 'b') {
          throw new Error('introspection timed out');
        }
        return Role.Full;
      },
    });
    const outcome = await executor.execute('pool_status', { systems: 'all' });
    expect(outcome).toEqual({
      type: 'RESULTS',
      tool: 'pool_status',
      results: [
        { system: 'a', status: 'SUCCESS', value: 'a-healthy' },
        {
          system: 'b',
          status: 'ERROR',
          error: {
            message: 'Role lookup failed for "b": introspection timed out',
            errname: null,
            errno: null,
          },
        },
      ],
    });
  });

  it('emits no read audit event when every target is role-denied', async () => {
    const { executor, events } = setup({ role: Role.ReadOnly });
    await executor.execute('pool_status', { systems: 'all' });
    expect(events.map((e) => e.phase)).toEqual(['denied']);
  });

  it('mutating tools stay all-or-nothing when any target is role-denied', async () => {
    const { executor, executeSpy } = setup({
      roleFor: (system) => (system === 'a' ? Role.Full : Role.ReadOnly),
    });
    await expect(
      executor.execute('snap_create', { systems: 'all', dataset: 'tank/x' }),
    ).rejects.toThrow(/credential for "b" has "read_only"/);
    expect(executeSpy).not.toHaveBeenCalled();
  });
});

describe('ToolExecutor — plan/confirm', () => {
  it('returns a plan, not results, when no token is supplied', async () => {
    const { executor, executeSpy } = setup();
    const outcome = await executor.execute('snap_create', {
      systems: ['a', 'b'],
      dataset: 'tank/x',
    });
    expect(outcome.type).toBe('PLAN');
    if (outcome.type !== 'PLAN') return;
    expect(outcome.plan.systems).toEqual(['a', 'b']);
    expect(outcome.plan.steps).toHaveLength(2);
    expect(outcome.key).toBe(
      planKey({
        tool: 'snap_create',
        args: { dataset: 'tank/x', recursive: false },
        systems: ['a', 'b'],
      }),
    );
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('executes with a token minted for the plan key', async () => {
    const { executor, confirmations, executeSpy } = setup();
    const outcome = await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
    });
    if (outcome.type !== 'PLAN') throw new Error('expected plan');

    const token = confirmations.mint(outcome.key);
    const executed = await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
      confirmation_token: token,
    });
    expect(executed).toEqual({
      type: 'RESULTS',
      tool: 'snap_create',
      results: [{ system: 'a', status: 'SUCCESS', value: { created: 'a-snap' } }],
    });
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('accepts a token when the confirm call adds an explicit default-valued optional arg', async () => {
    const { executor, confirmations, executeSpy } = setup();
    // Plan omits `recursive`; the confirm call sends it explicitly as its
    // default. normalizeArgs makes both produce the same key.
    const outcome = await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
    });
    if (outcome.type !== 'PLAN') throw new Error('expected plan');
    const token = confirmations.mint(outcome.key);

    const executed = await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
      recursive: false,
      confirmation_token: token,
    });
    expect(executed.type).toBe('RESULTS');
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('treats an explicit null token as absent and returns a plan', async () => {
    const { executor, executeSpy } = setup();
    const outcome = await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
      confirmation_token: null,
    });
    expect(outcome.type).toBe('PLAN');
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('treats an empty-string token as absent and returns a plan', async () => {
    const { executor, executeSpy } = setup();
    const outcome = await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
      confirmation_token: '',
    });
    expect(outcome.type).toBe('PLAN');
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('returns RESULTS instead of a confirmable plan when planning fails everywhere', async () => {
    const failingPlan: MutatingTool = {
      name: 'doomed_create',
      description: 'test',
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.Full,
      mutating: true,
      destructiveness: 'reversible',
      plan: async () => {
        throw new Error('dataset missing');
      },
      execute: async () => 'never',
    };
    const registry = new SystemRegistry();
    registry.add({ name: 'a', client: {} as TrueNasApiClient } as SystemHandle);
    registry.add({ name: 'b', client: {} as TrueNasApiClient } as SystemHandle);
    const catalog = new ToolCatalog();
    catalog.register(failingPlan);
    const executor = new ToolExecutor({
      catalog,
      registry,
      confirmations: new ConfirmationService(),
    });

    const outcome = await executor.execute('doomed_create', { systems: 'all' });
    expect(outcome.type).toBe('RESULTS');
    if (outcome.type !== 'RESULTS') return;
    expect(outcome.results.every((r) => r.status === 'ERROR')).toBe(true);
  });

  it('still returns a plan when only some systems fail to plan', async () => {
    const halfFailing: MutatingTool = {
      name: 'half_create',
      description: 'test',
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.Full,
      mutating: true,
      destructiveness: 'reversible',
      plan: async ({ system }) => {
        if (system.name === 'b') {
          throw new Error('dataset missing');
        }
        return [{ method: 'x', params: {}, description: 'x' }];
      },
      execute: async () => 'done',
    };
    const registry = new SystemRegistry();
    registry.add({ name: 'a', client: {} as TrueNasApiClient } as SystemHandle);
    registry.add({ name: 'b', client: {} as TrueNasApiClient } as SystemHandle);
    const catalog = new ToolCatalog();
    catalog.register(halfFailing);
    const executor = new ToolExecutor({
      catalog,
      registry,
      confirmations: new ConfirmationService(),
    });

    const outcome = await executor.execute('half_create', { systems: 'all' });
    expect(outcome.type).toBe('PLAN');
    if (outcome.type !== 'PLAN') return;
    expect(outcome.message).toMatch(/Planning failed on b/);
    // One system planned, so the plan does not say it changes several.
    expect(outcome.message).not.toMatch(/This plan changes/);

    const confirmations2 = new ConfirmationService();
    const executor2 = new ToolExecutor({ catalog, registry, confirmations: confirmations2 });
    const outcome2 = await executor2.execute('half_create', { systems: 'all' });
    if (outcome2.type !== 'PLAN') throw new Error('expected plan');
    const token = confirmations2.mint(outcome2.key);

    // Confirming with the full target set — including the failed-to-plan
    // system — must be rejected: the token binds only the planned subset.
    await expect(
      executor2.execute('half_create', { systems: 'all', confirmation_token: token }),
    ).rejects.toThrow(/does not match/);

    // Confirming with exactly the planned subset succeeds.
    const outcome3 = await executor2.execute('half_create', { systems: ['a'] });
    if (outcome3.type !== 'PLAN') throw new Error('expected plan');
    const token3 = confirmations2.mint(outcome3.key);
    const executed = await executor2.execute('half_create', {
      systems: ['a'],
      confirmation_token: token3,
    });
    expect(executed.type).toBe('RESULTS');
  });

  it('a throwing audit sink never alters the tool-call outcome', async () => {
    const registry = new SystemRegistry();
    registry.add({ name: 'a', client: {} as TrueNasApiClient } as SystemHandle);
    const catalog = new ToolCatalog();
    catalog.register({
      name: 'ok_read',
      description: 'test',
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.ReadOnly,
      mutating: false,
      handler: async () => 'fine',
    });
    const sinkErrors: unknown[] = [];
    const executor = new ToolExecutor({
      catalog,
      registry,
      confirmations: new ConfirmationService(),
      audit: {
        record: () => {
          throw new Error('audit db down');
        },
      },
      onAuditError: (error) => sinkErrors.push(error),
    });

    const outcome = await executor.execute('ok_read');
    expect(outcome.type).toBe('RESULTS');
    expect(sinkErrors).toHaveLength(1);
  });

  it('reports a sink failure via console.error when no onAuditError is supplied', async () => {
    const registry = new SystemRegistry();
    registry.add({ name: 'a', client: {} as TrueNasApiClient } as SystemHandle);
    const catalog = new ToolCatalog();
    catalog.register({
      name: 'ok_read',
      description: 'test',
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.ReadOnly,
      mutating: false,
      handler: async () => 'fine',
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const executor = new ToolExecutor({
        catalog,
        registry,
        confirmations: new ConfirmationService(),
        audit: {
          record: () => {
            throw new Error('audit db down');
          },
        },
      });

      // The default handler must keep the failure visible without altering
      // the tool-call outcome.
      const outcome = await executor.execute('ok_read');
      expect(outcome.type).toBe('RESULTS');
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        'Audit sink failed for ok_read/read:',
        expect.any(Error),
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('a rejecting async audit sink routes to onAuditError', async () => {
    const registry = new SystemRegistry();
    registry.add({ name: 'a', client: {} as TrueNasApiClient } as SystemHandle);
    const catalog = new ToolCatalog();
    catalog.register({
      name: 'ok_read',
      description: 'test',
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.ReadOnly,
      mutating: false,
      handler: async () => 'fine',
    });
    const sinkErrors: unknown[] = [];
    const executor = new ToolExecutor({
      catalog,
      registry,
      confirmations: new ConfirmationService(),
      audit: { record: async () => Promise.reject(new Error('flush failed')) },
      onAuditError: (error) => sinkErrors.push(error),
    });

    const outcome = await executor.execute('ok_read');
    expect(outcome.type).toBe('RESULTS');
    await new Promise((resolve) => setImmediate(resolve));
    expect(sinkErrors).toHaveLength(1);
  });

  it('never executes with an unknown token', async () => {
    const { executor, executeSpy } = setup();
    await expect(
      executor.execute('snap_create', {
        systems: 'a',
        dataset: 'tank/x',
        confirmation_token: 'forged',
      }),
    ).rejects.toThrow(ConfirmationError);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('rejects a token when the arguments drift after approval', async () => {
    const { executor, confirmations, executeSpy } = setup();
    const outcome = await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
    });
    if (outcome.type !== 'PLAN') throw new Error('expected plan');
    const token = confirmations.mint(outcome.key);

    await expect(
      executor.execute('snap_create', {
        systems: 'a',
        dataset: 'tank/OTHER',
        confirmation_token: token,
      }),
    ).rejects.toThrow(/does not match/);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('rejects a token when the target systems drift after approval', async () => {
    const { executor, confirmations, executeSpy } = setup();
    const outcome = await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
    });
    if (outcome.type !== 'PLAN') throw new Error('expected plan');
    const token = confirmations.mint(outcome.key);

    await expect(
      executor.execute('snap_create', {
        systems: ['a', 'b'],
        dataset: 'tank/x',
        confirmation_token: token,
      }),
    ).rejects.toThrow(/does not match/);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('tokens are single-use', async () => {
    const { executor, confirmations, executeSpy } = setup();
    const outcome = await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
    });
    if (outcome.type !== 'PLAN') throw new Error('expected plan');
    const token = confirmations.mint(outcome.key);
    const args = { systems: 'a', dataset: 'tank/x', confirmation_token: token };

    await executor.execute('snap_create', args);
    await expect(executor.execute('snap_create', args)).rejects.toThrow(ConfirmationError);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('ToolExecutor — unavailable systems', () => {
  const notConnected = {
    status: 'ERROR',
    error: {
      message: expect.stringMatching(
        /^System "c" is not connected: connect ECONNREFUSED\. Nothing was sent to it\. Connecting it was last tried at /,
      ) as unknown,
      errname: null,
      errno: null,
    },
  };

  it('reports an unavailable system in a fan-out without calling the handler for it', async () => {
    const { executor } = setup({ unavailable: ['c'] });
    const outcome = await executor.execute('pool_status', { systems: 'all' });
    expect(outcome).toEqual({
      type: 'RESULTS',
      tool: 'pool_status',
      results: [
        { system: 'a', status: 'SUCCESS', value: 'a-healthy' },
        { system: 'b', status: 'SUCCESS', value: 'b-healthy' },
        { system: 'c', ...notConnected },
      ],
    });
  });

  it('plans only on the connected systems, and the token does not cover the unavailable one', async () => {
    const { executor, confirmations, executeSpy } = setup({ unavailable: ['c'] });
    const plan = await executor.execute('snap_create', { systems: ['a', 'c'], dataset: 'tank' });
    if (plan.type !== 'PLAN') {
      throw new Error('expected a plan');
    }
    expect(plan.plan.steps[1]).toEqual({ system: 'c', ...notConnected });
    expect(plan.message).toMatch(/Planning failed on c/);

    const token = confirmations.mint(plan.key);
    await expect(
      executor.execute('snap_create', {
        systems: ['a', 'c'],
        dataset: 'tank',
        confirmation_token: token,
      }),
    ).rejects.toThrow(ConfirmationError);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('answers a call aimed only at an unavailable system with why, and no plan', async () => {
    const { executor } = setup({ systems: [], unavailable: ['c'] });
    const outcome = await executor.execute('snap_create', { dataset: 'tank' });
    expect(outcome).toEqual({
      type: 'RESULTS',
      tool: 'snap_create',
      results: [{ system: 'c', ...notConnected }],
    });
  });

  it('reconnects a system before the call once the retry window has passed', async () => {
    vi.useFakeTimers();
    try {
      const { executor, registry } = setup({ systems: ['a'] });
      const reconnect = vi
        .fn<Reconnect>()
        .mockResolvedValue({ name: 'c', client: {} as TrueNasApiClient } as SystemHandle);
      registry.addUnavailable({ name: 'c', reason: 'connect ECONNREFUSED' }, reconnect);

      const before = await executor.execute('pool_status', { systems: 'all' });
      expect(before.type === 'RESULTS' && before.results[1]).toEqual({ system: 'c', ...notConnected });
      expect(reconnect).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS);
      const after = await executor.execute('pool_status', { systems: 'all' });
      expect(after.type === 'RESULTS' && after.results).toEqual([
        { system: 'a', status: 'SUCCESS', value: 'a-healthy' },
        { system: 'c', status: 'SUCCESS', value: 'c-healthy' },
      ]);
      expect(reconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a system that reconnects after the plan join its confirmation', async () => {
    vi.useFakeTimers();
    try {
      const { executor, registry, confirmations, executeSpy } = setup({ systems: ['a'] });
      const reconnect = vi
        .fn<Reconnect>()
        .mockResolvedValue({ name: 'c', client: {} as TrueNasApiClient } as SystemHandle);
      registry.addUnavailable({ name: 'c', reason: 'connect ECONNREFUSED' }, reconnect);
      const plan = await executor.execute('snap_create', { systems: ['a', 'c'], dataset: 'tank' });
      if (plan.type !== 'PLAN') throw new Error('expected a plan');

      await vi.advanceTimersByTimeAsync(RECONNECT_INTERVAL_MS);
      await expect(
        executor.execute('snap_create', {
          systems: ['a', 'c'],
          dataset: 'tank',
          confirmation_token: confirmations.mint(plan.key),
        }),
      ).rejects.toThrow(ConfirmationError);
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(executeSpy).not.toHaveBeenCalled();

      await executor.execute('snap_create', {
        systems: ['a'],
        dataset: 'tank',
        confirmation_token: confirmations.mint(plan.key),
      });
      expect(executeSpy.mock.calls.map(([{ system }]) => system.name)).toEqual(['a']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails a confirmed change for a system that went down after the plan, sending it nowhere', async () => {
    vi.useFakeTimers();
    try {
      const { executor, registry, confirmations, executeSpy } = setup({ systems: [] });
      const client = {
        authenticated: true,
        authenticator: { authenticated$: new BehaviorSubject(true) },
        connection: { opened: new BehaviorSubject(true), lastErrorMessage: new BehaviorSubject(null) },
      };
      registry.add({ name: 'c', client: client as unknown as TrueNasApiClient });
      const plan = await executor.execute('snap_create', { systems: 'c', dataset: 'tank' });
      if (plan.type !== 'PLAN') throw new Error('expected a plan');

      client.connection.opened.next(false);
      const pending = executor.execute('snap_create', {
        systems: 'c',
        dataset: 'tank',
        confirmation_token: confirmations.mint(plan.key),
      });
      await vi.advanceTimersByTimeAsync(RECONNECT_TIMEOUT_MS);
      const outcome = await pending;
      expect(outcome).toEqual({
        type: 'RESULTS',
        tool: 'snap_create',
        results: [
          {
            system: 'c',
            status: 'ERROR',
            error: {
              message: expect.stringMatching(
                /^System "c" is not connected: the connection was lost .*\. Nothing was sent to it\./,
              ) as unknown,
              errname: null,
              errno: null,
            },
          },
        ],
      });
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ToolExecutor — a system that stops responding', () => {
  it('returns the others and reports the execution there as an unknown outcome', async () => {
    vi.useFakeTimers();
    try {
      const { executor, confirmations, events, executeSpy } = setup();
      executeSpy.mockImplementation(async ({ system }) =>
        system.name === 'b' ? new Promise<never>(() => undefined) : { created: `${system.name}-snap` },
      );
      const plan = await executor.execute('snap_create', { systems: 'all', dataset: 'tank' });
      if (plan.type !== 'PLAN') {
        throw new Error('expected a plan');
      }
      const pending = executor.execute('snap_create', {
        systems: 'all',
        dataset: 'tank',
        confirmation_token: confirmations.mint(plan.key),
      });
      await vi.advanceTimersByTimeAsync(CALL_CEILING_MS);
      const outcome = await pending;
      if (outcome.type !== 'RESULTS') {
        throw new Error('expected results');
      }
      expect(outcome.results[0]).toEqual({ system: 'a', status: 'SUCCESS', value: { created: 'a-snap' } });
      const unknown = /^System "b" did not respond: .* The outcome there is UNKNOWN/;
      expect(outcome.results[1].status === 'ERROR' && outcome.results[1].error.message).toMatch(unknown);
      expect(events.at(-1)?.outcomes[1].outcome).toMatch(unknown);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ToolExecutor — audit', () => {
  it('records read, plan, and execute phases with per-system outcomes', async () => {
    const { executor, confirmations, events } = setup();
    await executor.execute('pool_status', { systems: 'a' });
    const outcome = await executor.execute('snap_create', { systems: 'a', dataset: 'tank/x' });
    if (outcome.type !== 'PLAN') throw new Error('expected plan');
    const token = confirmations.mint(outcome.key);
    await executor.execute('snap_create', {
      systems: 'a',
      dataset: 'tank/x',
      confirmation_token: token,
    });

    expect(events.map((e) => e.phase)).toEqual(['read', 'plan', 'execute']);
    // Timestamps come from the injected clock, not ambient Date.now().
    expect(events.every((e) => e.at === 12345)).toBe(true);
    expect(events[2].outcomes).toEqual([{ system: 'a', outcome: 'ok' }]);
    // Reserved executor arguments never appear in the audit trail as tool
    // args; mutating phases record the normalized args — what actually ran.
    expect(events[2].args).toEqual({ dataset: 'tank/x', recursive: false });
  });

  it('records read-path role denials as a denied event, distinct from the read event', async () => {
    const { executor, events } = setup({
      roleFor: (system) => (system === 'a' ? Role.Full : Role.ReadOnly),
    });
    await executor.execute('pool_status', { systems: 'all' });

    expect(events.map((e) => e.phase)).toEqual(['denied', 'read']);
    expect(events[0].outcomes).toEqual([
      { system: 'b', outcome: expect.stringMatching(/requires role "sharing"/) },
    ]);
    // The read event covers only the systems that actually executed.
    expect(events[1].outcomes).toEqual([{ system: 'a', outcome: 'ok' }]);
  });

  it('records a denied event when mutating-tool argument validation fails', async () => {
    const { executor, events, executeSpy } = setup();
    await expect(executor.execute('snap_create', { systems: 'a' })).rejects.toThrow(
      /"dataset" is required/,
    );

    expect(events).toHaveLength(1);
    expect(events[0].phase).toBe('denied');
    expect(events[0].outcomes).toEqual([
      { system: 'a', outcome: expect.stringMatching(/"dataset" is required/) },
    ]);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('records a denied event when a confirmation token is rejected', async () => {
    const { executor, events } = setup();
    await expect(
      executor.execute('snap_create', {
        systems: 'a',
        dataset: 'tank/x',
        confirmation_token: 'forged',
      }),
    ).rejects.toThrow(ConfirmationError);

    expect(events).toHaveLength(1);
    expect(events[0].phase).toBe('denied');
    expect(events[0].tool).toBe('snap_create');
    expect(events[0].outcomes).toEqual([
      { system: 'a', outcome: expect.stringMatching(/unknown confirmation token/i) },
    ]);
  });

  it('records a denied event when a mutating call is role-denied', async () => {
    const { executor, events } = setup({
      roleFor: (system) => (system === 'a' ? Role.Full : Role.ReadOnly),
    });
    await expect(
      executor.execute('snap_create', { systems: 'all', dataset: 'tank/x' }),
    ).rejects.toThrow(/credential for "b"/);

    expect(events).toHaveLength(1);
    expect(events[0].phase).toBe('denied');
    expect(events[0].outcomes).toEqual([
      { system: 'b', outcome: expect.stringMatching(/requires role "full"/) },
    ]);
  });

  it.each([['pool_status'], ['snap_create']])(
    'keeps argument names but no values in the denied event of a role-denied %s',
    async (tool) => {
      const { executor, events } = setup({ roleFor: () => Role.ReadOnly });
      await executor
        .execute(tool, { systems: 'a', dataset: 'tank/x', password: 'hunter2', nested: { key: 'hunter3' } })
        .catch(() => undefined);
      expect(events.map((e) => e.phase)).toEqual(['denied']);
      expect(events[0].args).toEqual({ dataset: '[redacted]', password: '[redacted]', nested: '[redacted]' });
    },
  );

  it('records no value of a call validation refused, in its arguments or in the reason', async () => {
    const { executor, events } = setup({
      normalizeArgs: (args) => {
        const [entry] = args['entries'] as { pin: number; note: string }[];
        throw new Error(
          `"${String(args['name'])}" cannot be a name (${JSON.stringify(args['quoted'])}, ${entry?.pin}, ${entry?.note}); the name is required`,
        );
      },
    });
    const args = { name: 'hunter2', quoted: 'a"b', entries: [{ pin: 4321, note: 'hunter2-long' }], empty: '', flag: true };
    // The caller still gets the message whole.
    await expect(executor.execute('snap_create', { systems: 'a', ...args })).rejects.toThrow('"hunter2" cannot be a name');

    expect(events).toEqual([
      expect.objectContaining({
        phase: 'denied',
        args: Object.fromEntries(Object.keys(args).map((key) => [key, '[redacted]'])),
        outcomes: [
          {
            system: 'a',
            outcome: '"[redacted]" cannot be a name ("[redacted]", [redacted], [redacted]); the name is required',
          },
        ],
      }),
    ]);
  });

  it('still records the normalized arguments where a token is rejected', async () => {
    const { executor, events } = setup();
    await expect(
      executor.execute('snap_create', { systems: 'a', dataset: 'tank/x', password: 'hunter2', confirmation_token: 'forged' }),
    ).rejects.toThrow(ConfirmationError);
    expect(events[0].args).toEqual({ dataset: 'tank/x', recursive: false });
  });
});

describe('ToolExecutor — result guidance', () => {
  /**
   * A read-only tool whose handler succeeds or fails per system, so a test can
   * produce a result carrying no data without reaching for the role gate —
   * which would report a denial rather than a handler failure.
   */
  function guidedSetup(options: { guidance?: string; failOn?: string[] } = {}) {
    const registry = new SystemRegistry();
    for (const name of ['a', 'b']) {
      registry.add({ name, client: {} as TrueNasApiClient } as SystemHandle);
    }
    // Mutable, and returned below: the withholding invariant is about ONE
    // executor's delivered set across two calls, so the failure has to be
    // switched off between them rather than a second executor built.
    const failOn = options.failOn ?? [];
    const tool: ReadOnlyTool = {
      name: 'guided',
      description: 'selection text',
      ...(options.guidance !== undefined ? { resultGuidance: options.guidance } : {}),
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.ReadOnly,
      mutating: false,
      handler: async ({ system }) => {
        if (failOn.includes(system.name)) {
          throw new Error(`down: ${system.name}`);
        }
        return `${system.name}-ok`;
      },
    };
    const catalog = new ToolCatalog();
    catalog.register(tool);
    const build = (): ToolExecutor =>
      new ToolExecutor({ catalog, registry, confirmations: new ConfirmationService() });
    return { build, executor: build(), failOn };
  }

  /** Narrowing helper: every outcome below is a RESULTS one. */
  async function run(executor: ToolExecutor): Promise<{ guidance?: string }> {
    const outcome = await executor.execute('guided', { systems: 'all' });
    if (outcome.type !== 'RESULTS') {
      throw new Error('expected RESULTS');
    }
    return outcome;
  }

  it('attaches the guidance to the first result that carries data', async () => {
    const { executor } = guidedSetup({ guidance: 'read nulls as not-read' });
    expect((await run(executor)).guidance).toBe('read nulls as not-read');
  });

  it('does not repeat it on later calls in the same session', async () => {
    const { executor } = guidedSetup({ guidance: 'read nulls as not-read' });
    await run(executor);
    expect((await run(executor)).guidance).toBeUndefined();
    expect((await run(executor)).guidance).toBeUndefined();
  });

  it('omits it entirely for a tool that declares none', async () => {
    const { executor } = guidedSetup();
    expect((await run(executor)).guidance).toBeUndefined();
  });

  it('still attaches it when only some systems answered', async () => {
    const { executor } = guidedSetup({ guidance: 'partial', failOn: ['b'] });
    expect((await run(executor)).guidance).toBe('partial');
  });

  it('withholds it from an all-error result and keeps it for the next success', async () => {
    // The point of the SUCCESS requirement: a result with nothing to read must
    // not spend the one delivery, or every later call that does carry data is
    // unguided.
    //
    // BOTH halves run on the SAME executor deliberately. An earlier version
    // built a second one for the success, which re-asserted only what the
    // first test already covers and left `guidanceDelivered` unread — so
    // moving the `add` above the SUCCESS gate broke the invariant with every
    // test still green.
    const { executor, failOn } = guidedSetup({ guidance: 'kept', failOn: ['a', 'b'] });
    expect((await run(executor)).guidance).toBeUndefined();

    failOn.length = 0;
    expect((await run(executor)).guidance).toBe('kept');
    // And having now been spent, it is not repeated.
    expect((await run(executor)).guidance).toBeUndefined();
  });

  it('is per executor, so a new session receives it again', async () => {
    const { build } = guidedSetup({ guidance: 'fresh' });
    const first = build();
    await run(first);
    expect((await run(first)).guidance).toBeUndefined();
    expect((await run(build())).guidance).toBe('fresh');
  });
});

describe('ToolExecutor — result guidance on the mutating paths', () => {
  /**
   * A mutating tool whose plan can be made to fail everywhere. The read-only
   * block above covers the SUCCESS gate; these cover the two other routes that
   * reach a RESULTS outcome, one of which `results()` names in its comment as
   * falling out of that gate rather than being handled separately.
   */
  function mutatingSetup(options: { planFails?: boolean } = {}) {
    // `planFails` is read through this box rather than captured, so a test can
    // switch it off and come back for the delivery on the same executor.
    const state = { planFails: options.planFails === true };
    const registry = new SystemRegistry();
    for (const name of ['a', 'b']) {
      registry.add({ name, client: {} as TrueNasApiClient } as SystemHandle);
    }
    const tool: MutatingTool = {
      name: 'guided_write',
      description: 'selection text',
      resultGuidance: 'how to read what came back',
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.Full,
      mutating: true,
      destructiveness: 'reversible',
      plan: async ({ system }) => {
        if (state.planFails) {
          throw new Error(`cannot plan on ${system.name}`);
        }
        return [{ method: 'write', params: {}, description: `write on ${system.name}` }];
      },
      execute: async ({ system }) => ({ written: system.name }),
    };
    const catalog = new ToolCatalog();
    catalog.register(tool);
    const confirmations = new ConfirmationService();
    return {
      confirmations,
      state,
      executor: new ToolExecutor({ catalog, registry, confirmations }),
    };
  }

  it('does not spend the delivery on a plan that failed on every system', async () => {
    // The all-ERROR gate reaching the path that returns steps as RESULTS. The
    // second half is what makes "does not spend" a claim rather than a
    // restatement of the absence: the same executor must still owe it.
    const { executor, state, confirmations } = mutatingSetup({ planFails: true });
    const outcome = await executor.execute('guided_write', { systems: 'all' });
    if (outcome.type !== 'RESULTS') {
      throw new Error('expected RESULTS');
    }
    expect(outcome.results.every((r) => r.status === 'ERROR')).toBe(true);
    expect(outcome.guidance).toBeUndefined();

    state.planFails = false;
    const planned = await executor.execute('guided_write', { systems: 'all' });
    if (planned.type !== 'PLAN') {
      throw new Error('expected PLAN');
    }
    const executed = await executor.execute('guided_write', {
      systems: 'all',
      confirmation_token: confirmations.mint(planned.key),
    });
    if (executed.type !== 'RESULTS') {
      throw new Error('expected RESULTS');
    }
    expect(executed.guidance).toBe('how to read what came back');
  });

  it('attaches it to the confirmed execution, and not to the plan before it', async () => {
    const { executor, confirmations } = mutatingSetup();
    const planned = await executor.execute('guided_write', { systems: 'all' });
    if (planned.type !== 'PLAN') {
      throw new Error('expected PLAN');
    }
    // A plan is approval text, not data — guidance is about reading a result,
    // and the PLAN arm has nowhere to carry it.
    expect(planned).not.toHaveProperty('guidance');

    const token = confirmations.mint(planned.key);
    const executed = await executor.execute('guided_write', {
      systems: 'all',
      confirmation_token: token,
    });
    if (executed.type !== 'RESULTS') {
      throw new Error('expected RESULTS');
    }
    expect(executed.guidance).toBe('how to read what came back');
  });
});

describe('ToolExecutor — a tool that runs on one system per call', () => {
  function oneSystemSetup(systems: string[]) {
    const registry = new SystemRegistry();
    for (const name of systems) {
      registry.add({ name, client: {} as TrueNasApiClient } as SystemHandle);
    }
    const plan = vi.fn(async () => [{ method: 'disk.wipe', params: {}, description: 'wipe' }]);
    const tool: MutatingTool = {
      name: 'disk_wipe',
      description: 'test',
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.Full,
      mutating: true,
      destructiveness: 'reversible',
      singleSystem: true,
      plan,
      execute: async () => 'wiped',
    };
    const catalog = new ToolCatalog();
    catalog.register(tool);
    const events: AuditEvent[] = [];
    const executor = new ToolExecutor({
      catalog,
      registry,
      confirmations: new ConfirmationService(),
      audit: { record: (e) => void events.push(e) },
    });
    return { executor, plan, events };
  }

  it.each([
    ['"all"', 'all', ', not "all"'],
    ['["all"]', ['all'], ', not "all"'],
    ['two systems', ['a', 'b'], ' — this call named 2'],
  ])('refuses %s before planning, and audits the refusal', async (_case, systems, reason) => {
    const { executor, plan, events } = oneSystemSetup(['a', 'b']);
    await expect(executor.execute('disk_wipe', { systems, password: 'hunter2' })).rejects.toThrow(
      `Tool "disk_wipe" runs on one system per call: set "systems" to exactly one system's name${reason}`,
    );
    expect(plan).not.toHaveBeenCalled();
    expect(events.map((e) => e.phase)).toEqual(['denied']);
    expect(events[0].args).toEqual({ password: '[redacted]' });
  });

  it('refuses "all" even where only one system is registered', async () => {
    const { executor, plan } = oneSystemSetup(['a']);
    await expect(executor.execute('disk_wipe', { systems: 'all' })).rejects.toThrow('not "all"');
    expect(plan).not.toHaveBeenCalled();
  });

  it.each([['a'], [['a']], [undefined]])('plans on one system named as %j, or the only one registered', async (systems) => {
    const { executor } = oneSystemSetup(systems === undefined ? ['a'] : ['a', 'b']);
    const outcome = await executor.execute('disk_wipe', systems === undefined ? {} : { systems });
    expect(outcome.type === 'PLAN' && outcome.plan.systems).toEqual(['a']);
  });
});

describe('ToolExecutor — a plan over several systems (truenas-mcp#73)', () => {
  it('says how many systems it changes, and which', async () => {
    const { executor } = setup({ systems: ['a', 'b', 'c'] });
    const outcome = await executor.execute('snap_create', { systems: 'all', dataset: 'tank' });
    expect(outcome.type === 'PLAN' && outcome.message).toContain(
      "This plan changes 3 systems (a, b, c). Each system's steps are listed under its own name " +
        "and can differ from the others; show the user every system's steps.",
    );
  });

  it('says nothing of the kind for one system', async () => {
    const { executor } = setup();
    const outcome = await executor.execute('snap_create', { systems: 'a', dataset: 'tank' });
    expect(outcome.type === 'PLAN' && outcome.message).not.toContain('This plan changes');
  });
});

describe('ToolExecutor — a job the call started', () => {
  it('audits a job that ended FAILED as a failure with its reason, not as ok', async () => {
    const registry = new SystemRegistry();
    const client = {
      api: {
        callAndGetJobId: () => of(42),
        trackJob: () => of({ id: 42, state: 'FAILED', error: 'disk sdb is busy' }),
      },
    };
    registry.add({ name: 'a', client: client as unknown as TrueNasApiClient });
    const tool: MutatingTool = {
      name: 'pool_make',
      description: 'test',
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.Full,
      mutating: true,
      destructiveness: 'reversible',
      plan: async () => [{ method: 'pool.create', params: {}, description: 'create' }],
      // A job-backed tool reports the failed job as data and returns.
      execute: async ({ system }) => {
        const { api } = system.client;
        return lastValueFrom(api.callAndGetJobId('pool.scrub.scrub', ['tank']).pipe(switchMap((id) => api.trackJob(id))));
      },
    };
    const catalog = new ToolCatalog();
    catalog.register(tool);
    const confirmations = new ConfirmationService();
    const events: AuditEvent[] = [];
    const executor = new ToolExecutor({
      catalog,
      registry,
      confirmations,
      audit: { record: (e) => void events.push(e) },
    });

    const planned = await executor.execute('pool_make', { systems: 'a' });
    if (planned.type !== 'PLAN') throw new Error('expected plan');
    const executed = await executor.execute('pool_make', {
      systems: 'a',
      confirmation_token: confirmations.mint(planned.key),
    });

    expect(executed.type === 'RESULTS' && executed.results).toEqual([
      {
        system: 'a',
        status: 'SUCCESS',
        value: { id: 42, state: 'FAILED', error: 'disk sdb is busy' },
        jobFailures: ['Job 42 ended FAILED: disk sdb is busy'],
      },
    ]);
    expect(events.find((e) => e.phase === 'execute')?.outcomes).toEqual([
      { system: 'a', outcome: 'Job 42 ended FAILED: disk sdb is busy' },
    ]);
  });
});
