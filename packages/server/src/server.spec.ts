import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/server';
import {
  ElicitRequestSchema,
  type CallToolResult,
  type ClientCapabilities,
  type ElicitResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { TrueNasApiClient } from '@truenas/api-client';
import {
  ConfirmationService,
  createDefaultCatalog,
  Role,
  SystemRegistry,
  ToolCatalog,
  ToolExecutor,
  type AuditEvent,
  type MutatingTool,
  type ReadOnlyTool,
  type RoleMapper,
  type SystemHandle,
  type SystemResult,
} from '@truenas/mcp-base';
import * as mcpBase from '@truenas/mcp-base';
import { describe, expect, it, vi } from 'vitest';
import { resultsBlock } from '../tests/helpers/results';
import { approvedIn } from '@/gate';
import type { NewNas } from '@/new-nas';
import { askFailure, createServer } from '@/server';

interface SetupOptions {
  /** Undefined → client without elicitation capability (the fallback path). */
  onElicit?: (message: string) => ElicitResult | Promise<ElicitResult>;
  /** The elicitation capability the client declares with `onElicit`; default `{}`. */
  elicitation?: ClientCapabilities['elicitation'];
  /** System names whose plan phase fails. */
  planFailsOn?: string[];
  /** System names whose execute phase fails. */
  executeFailsOn?: string[];
  /** System names whose read-only handler fails. */
  readFailsOn?: string[];
  elicitationTimeoutMs?: number;
  requireElicitation?: boolean;
  listRole?: Role;
  toolAllowlist?: string[];
  roleMapper?: RoleMapper;
  newNas?: NewNas;
  /** The systems registered; default a and b. */
  systems?: string[];
}

// Guidance text deliberately contains brackets and braces: the JSON block
// extractor below must find the results by structure, not by the first '['.
const READ_GUIDANCE =
  'The value is "<system>-healthy"; anything else [including null] means the pool was not read.';
const MUTATING_GUIDANCE =
  '"created" names the snapshot {as the system reports it}; it does not confirm it is on disk.';

/**
 * A 1.x SDK client, which speaks a 2025 revision, as most hosts do: the
 * server serves it as it would over stdio. `tasks.spec.ts` drives 2026-07-28.
 */
async function connectPair(server: Server, client: Client): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport as unknown as Parameters<Server['connect']>[0]),
    client.connect(clientTransport),
  ]);
}

async function setup(options: SetupOptions = {}) {
  const registry = new SystemRegistry();
  for (const name of options.systems ?? ['a', 'b']) {
    registry.add({ name, client: {} as TrueNasApiClient } as SystemHandle);
  }

  const executeSpy = vi.fn(({ system }: { system: SystemHandle }) =>
    options.executeFailsOn?.includes(system.name)
      ? Promise.reject(new Error(`dataset is busy on ${system.name}`))
      : Promise.resolve({ created: `${system.name}-snap` }),
  );
  const mutatingTool: MutatingTool = {
    name: 'snap_create',
    description: 'test mutating tool',
    inputSchema: {
      type: 'object',
      properties: { dataset: { type: 'string' } },
      required: ['dataset'],
    },
    requiredRole: Role.Full,
    mutating: true,
    destructiveness: 'reversible',
    resultGuidance: MUTATING_GUIDANCE,
    normalizeArgs: (args) => {
      if (typeof args['dataset'] !== 'string') {
        throw new Error('"dataset" is required');
      }
      return { dataset: args['dataset'] };
    },
    plan: ({ system }, args) => {
      if (options.planFailsOn?.includes(system.name)) {
        return Promise.reject(new Error(`no such dataset on ${system.name}`));
      }
      return Promise.resolve([
        { method: 'snapshot.create', params: [args], description: `snapshot on ${system.name}` },
      ]);
    },
    execute: executeSpy,
  };
  const readTool: ReadOnlyTool = {
    name: 'pool_status',
    description: 'test read-only tool',
    inputSchema: { type: 'object', properties: {} },
    requiredRole: Role.ReadOnly,
    mutating: false,
    resultGuidance: READ_GUIDANCE,
    handler: ({ system }) =>
      options.readFailsOn?.includes(system.name)
        ? Promise.reject(new Error(`pool.query failed on ${system.name}`))
        : Promise.resolve(`${system.name}-healthy`),
  };

  const catalog = new ToolCatalog();
  catalog.register(mutatingTool);
  catalog.register(readTool);
  const confirmations = new ConfirmationService();
  const mintSpy = vi.spyOn(confirmations, 'mint');
  const auditEvents: AuditEvent[] = [];
  const executor = new ToolExecutor({
    catalog,
    registry,
    confirmations,
    audit: {
      record: (event) => {
        auditEvents.push(event);
      },
    },
    ...(options.roleMapper !== undefined ? { roleMapper: options.roleMapper } : {}),
  });
  const server = createServer({
    catalog,
    executor,
    confirmations,
    ...(options.elicitationTimeoutMs !== undefined
      ? { elicitationTimeoutMs: options.elicitationTimeoutMs }
      : {}),
    ...(options.requireElicitation !== undefined
      ? { requireElicitation: options.requireElicitation }
      : {}),
    ...(options.listRole !== undefined ? { listRole: options.listRole } : {}),
    ...(options.toolAllowlist !== undefined ? { toolAllowlist: options.toolAllowlist } : {}),
    ...(options.newNas !== undefined ? { newNas: options.newNas } : {}),
    hasSystems: () => registry.names().length > 0,
  });

  const elicitations: string[] = [];
  const client = new Client(
    { name: 'test-client', version: '0.0.0' },
    options.onElicit ? { capabilities: { elicitation: options.elicitation ?? {} } } : {},
  );
  if (options.onElicit) {
    const onElicit = options.onElicit;
    client.setRequestHandler(ElicitRequestSchema, (request) => {
      elicitations.push(request.params.message);
      return onElicit(request.params.message);
    });
  }

  await connectPair(server, client);
  return { client, executeSpy, elicitations, auditEvents, mintSpy, registry, confirmations };
}

function text(result: unknown): string {
  const content = (result as CallToolResult).content;
  expect(content).toHaveLength(1);
  expect(content[0].type).toBe('text');
  return (content[0] as { type: 'text'; text: string }).text;
}

function parseResults(body: string): SystemResult<unknown>[] {
  return JSON.parse(resultsBlock(body).json) as SystemResult<unknown>[];
}

function guidanceBlock(body: string): string | undefined {
  const match = /\n\nHow to read (\S+) results \(sent once per session[^)]*\):\n([\s\S]*)$/.exec(
    body,
  );
  return match?.[2];
}

describe('tools/list', () => {
  it('advertises catalog tools with reserved args and annotations', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(['pool_status', 'snap_create']);

    const snap = tools.find((tool) => tool.name === 'snap_create');
    expect(snap?.inputSchema['properties']).toHaveProperty('systems');
    expect(snap?.inputSchema['properties']).toHaveProperty('confirmation_token');
    expect(snap?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });

    const pool = tools.find((tool) => tool.name === 'pool_status');
    expect(pool?.inputSchema['properties']).toHaveProperty('systems');
    expect(pool?.inputSchema['properties']).not.toHaveProperty('confirmation_token');
    expect(pool?.annotations).toMatchObject({ readOnlyHint: true });
  });

  it('keeps annotations agreeing with `mutating` for every default-catalog entry', async () => {
    const catalog = createDefaultCatalog();
    const server = createServer({
      catalog,
      executor: { execute: vi.fn() } as unknown as ToolExecutor,
      confirmations: new ConfirmationService(),
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' }, {});
    await connectPair(server, client);

    const advertised = catalog.list(Role.Full);
    expect(advertised.length).toBeGreaterThan(0);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      advertised.map((tool) => tool.name).sort(),
    );
    for (const entry of advertised) {
      const tool = tools.find((candidate) => candidate.name === entry.name);
      expect(tool?.annotations, entry.name).toEqual({
        readOnlyHint: !entry.mutating,
        destructiveHint: entry.mutating,
      });
      expect(tool?.inputSchema['properties'], entry.name).toHaveProperty('systems');
      if (entry.mutating) {
        expect(tool?.inputSchema['properties'], entry.name).toHaveProperty('confirmation_token');
      } else {
        expect(tool?.inputSchema['properties'], entry.name).not.toHaveProperty(
          'confirmation_token',
        );
      }
    }
  });

  // A tool's guidance is sent once, with the result, and never in
  // `description`, so never in `tools/list`.
  //
  // The scan covers every barrel-exported tool that declares guidance. Its one
  // completeness guard is the precondition below, which pins the barrel's tools
  // equal to the catalog's in both directions and fails fast, since a divergent
  // set means the scan's input is wrong. Within a valid scan the check collects
  // every offending tool rather than throwing on the first.
  it('advertises no tool guidance in `description`', () => {
    // Widened deliberately: the barrel's value union is every export's own
    // type, and the point here is to find tools by shape, not by name.
    //
    // `mutating` is what makes the shape tool-specific. `{ name, description }`
    // alone is also an MCP prompt definition, and near enough a resource one —
    // a plausible thing for this barrel to gain. One of those would land in
    // `exported`, fail the set-equality precondition below, and report "the
    // barrel and the default catalog have diverged", which would be a
    // misdiagnosis pointing at a missing tool registration that does not exist.
    const exported = (Object.values(mcpBase) as unknown[]).filter(
      (value): value is { name: string; description: string; resultGuidance?: string } =>
        typeof value === 'object' &&
        value !== null &&
        typeof (value as { name?: unknown }).name === 'string' &&
        typeof (value as { description?: unknown }).description === 'string' &&
        typeof (value as { mutating?: unknown }).mutating === 'boolean',
    );
    const carriers = exported.filter(
      (tool): tool is typeof tool & { resultGuidance: string } =>
        typeof tool.resultGuidance === 'string',
    );
    expect(carriers.length, 'no exported tool declares resultGuidance').toBeGreaterThan(0);

    const advertised = new Map(
      createDefaultCatalog()
        .list(Role.Full)
        .map((tool) => [tool.name, tool.description] as const),
    );
    // The scan's completeness precondition, and its only one. Nothing else
    // holds it: `tests/hosts/headless.spec.ts` builds its expectation from the
    // same `createDefaultCatalog()` it compares against, so it pins
    // wire/catalog AGREEMENT rather than membership, and it is tier 3 —
    // nightly, never on PRs.
    expect(
      exported.map((tool) => tool.name).sort(),
      'the barrel and the default catalog have diverged, so this scan can no ' +
        'longer see every tool that might carry guidance. Fix that first: the ' +
        'check below runs over the exported set and would miss tools.',
    ).toEqual([...advertised.keys()].sort());

    // Set equality above makes every carrier a key, so the fallback is
    // unreachable; it is a total expression rather than a branch the type
    // system cannot see through.
    const duplicated = carriers
      .filter((tool) => (advertised.get(tool.name) ?? '').includes(tool.resultGuidance))
      .map((tool) => tool.name);
    expect(
      duplicated,
      `${duplicated.length} of ${carriers.length} guidance carriers advertise their ` +
        'guidance in `description` as well; it is delivered with the result.',
    ).toEqual([]);
  });
});

describe('tools/call — read-only', () => {
  it('returns structured per-system results', async () => {
    const { client } = await setup();
    const result = await client.callTool({ name: 'pool_status', arguments: { systems: 'all' } });
    expect(parseResults(text(result))).toEqual([
      { system: 'a', status: 'SUCCESS', value: 'a-healthy' },
      { system: 'b', status: 'SUCCESS', value: 'b-healthy' },
    ]);
  });

  it('maps executor errors to isError content', async () => {
    const { client } = await setup();
    const result = await client.callTool({ name: 'no_such_tool', arguments: {} });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toMatch(/Unknown tool "no_such_tool"/);
  });

  it('treats an omitted "arguments" object as empty (registry then demands a selector)', async () => {
    const { client } = await setup();
    const result = await client.callTool({ name: 'pool_status' });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toMatch(/Multiple systems are registered/);
  });
});

describe('read-only mode and the tool allowlist', () => {
  const listed = async (client: Client): Promise<string[]> =>
    (await client.listTools()).tools.map((tool) => tool.name).sort();

  it('lists no mutating tool and refuses one called anyway, when listing for ReadOnly', async () => {
    const { client, executeSpy, mintSpy, elicitations } = await setup({
      listRole: Role.ReadOnly,
      onElicit: () => ({ action: 'accept' }),
    });
    expect(await listed(client)).toEqual(['pool_status']);

    const result = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toBe(
      'Tool "snap_create" changes a system, and this server is read-only ("readOnly" in its ' +
        'config) — nothing was executed.',
    );
    expect(elicitations).toEqual([]);
    expect(mintSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();

    const read = await client.callTool({ name: 'pool_status', arguments: { systems: 'all' } });
    expect(parseResults(text(read))).toHaveLength(2);
  });

  it('refuses a mutating call aimed at a read-only system through the role mapper', async () => {
    const { client, executeSpy, elicitations } = await setup({
      roleMapper: { roleFor: (name) => Promise.resolve(name === 'b' ? Role.ReadOnly : Role.Full) },
      onElicit: () => ({ action: 'accept' }),
    });
    expect(await listed(client)).toEqual(['pool_status', 'snap_create']);

    const refused = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: ['b'] },
    });
    expect((refused as CallToolResult).isError).toBe(true);
    expect(text(refused)).toMatch(/requires role "full" .* "b" has "read_only"/);
    expect(elicitations).toEqual([]);
    expect(executeSpy).not.toHaveBeenCalled();

    const allowed = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: ['a'] },
    });
    expect(parseResults(text(allowed))).toEqual([
      { system: 'a', status: 'SUCCESS', value: { created: 'a-snap' } },
    ]);
  });

  it('lists only the allowlisted tools and refuses the rest', async () => {
    const { client, executeSpy } = await setup({
      toolAllowlist: ['pool_status'],
      onElicit: () => ({ action: 'accept' }),
    });
    expect(await listed(client)).toEqual(['pool_status']);

    const result = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toBe(
      'Tool "snap_create" is not in this server\'s "tools" allowlist — nothing was executed.',
    );
    expect(executeSpy).not.toHaveBeenCalled();

    const read = await client.callTool({ name: 'pool_status', arguments: { systems: 'all' } });
    expect(parseResults(text(read))).toHaveLength(2);
  });

  it('offers an allowlisted mutating tool only where the role lists it', async () => {
    const { client } = await setup({ listRole: Role.ReadOnly, toolAllowlist: ['snap_create'] });
    expect(await listed(client)).toEqual([]);
    const result = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    expect(text(result)).toMatch(/this server is read-only/);
  });

  it('still answers a name the catalog lacks as an unknown tool', async () => {
    const { client } = await setup({ toolAllowlist: ['pool_status'] });
    const result = await client.callTool({ name: 'no_such_tool', arguments: {} });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toMatch(/Unknown tool "no_such_tool"/);
  });

  it('lists every read-only default-catalog tool, and only those, for ReadOnly', async () => {
    const catalog = createDefaultCatalog();
    const server = createServer({
      catalog,
      executor: { execute: vi.fn() } as unknown as ToolExecutor,
      confirmations: new ConfirmationService(),
      listRole: Role.ReadOnly,
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' }, {});
    await connectPair(server, client);
    const readOnly = catalog
      .list(Role.Full)
      .filter((tool) => !tool.mutating)
      .map((tool) => tool.name)
      .sort();
    expect(readOnly.length).toBeGreaterThan(0);
    expect(await listed(client)).toEqual(readOnly);
  });
});

describe('new_nas', () => {
  const listed = async (client: Client): Promise<string[]> =>
    (await client.listTools()).tools.map((tool) => tool.name).sort();
  const stub = (call: NewNas['call'] = () => Promise.resolve({ content: [{ type: 'text', text: 'added' }] })) => ({
    tool: { name: 'new_nas', description: 'adds one', inputSchema: { type: 'object' as const } },
    call: vi.fn(call),
    timeoutMs: 10 * 60 * 1000,
    hostFailed: vi.fn(() => undefined),
  });

  it("keeps a round open while its page waits, and still refuses an approval answered past the approval's timeout", async () => {
    const { client, executeSpy, mintSpy } = await setup({
      newNas: { ...stub(), timeoutMs: 5000 },
      elicitationTimeoutMs: 100,
      onElicit: () => new Promise<ElicitResult>((resolve) => setTimeout(() => resolve({ action: 'accept' }), 300)),
    });
    const result = await client.callTool({ name: 'snap_create', arguments: { dataset: 'tank/x', systems: 'all' } });
    expect(text(result)).toBe(
      'The plan was answered after its approval expired — nothing was executed. Call the tool again.',
    );
    expect(mintSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('is listed and called beside the catalog where the server can change systems', async () => {
    const newNas = stub();
    const { client, executeSpy } = await setup({ newNas });
    expect(await listed(client)).toEqual(['new_nas', 'pool_status', 'snap_create']);
    const result = await client.callTool({ name: 'new_nas', arguments: { name: 'x' } });
    expect(text(result)).toBe('added');
    expect(newNas.call).toHaveBeenCalledWith(
      expect.objectContaining({ args: { name: 'x' }, signal: expect.any(AbortSignal), round: undefined }),
    );
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('is not offered in read-only mode, and refused when called', async () => {
    const newNas = stub();
    const { client } = await setup({ newNas, listRole: Role.ReadOnly });
    expect(await listed(client)).toEqual(['pool_status']);
    const result = await client.callTool({ name: 'new_nas', arguments: {} });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toMatch(/"new_nas" changes a system, and this server is read-only/);
    expect(newNas.call).not.toHaveBeenCalled();
  });

  it('is offered only when the allowlist names it', async () => {
    const refused = await setup({ newNas: stub(), toolAllowlist: ['pool_status'] });
    expect(await listed(refused.client)).toEqual(['pool_status']);
    const result = await refused.client.callTool({ name: 'new_nas', arguments: {} });
    expect(text(result)).toMatch(/"new_nas" is not in this server's "tools" allowlist/);

    const allowed = await setup({ newNas: stub(), toolAllowlist: ['new_nas'] });
    expect(await listed(allowed.client)).toEqual(['new_nas']);
  });

  it('is an unknown tool to a server built without it', async () => {
    const { client } = await setup();
    const result = await client.callTool({ name: 'new_nas', arguments: {} });
    expect(text(result)).toMatch(/Unknown tool "new_nas"/);
  });

  it('answers a failure of its own as an error result', async () => {
    const { client } = await setup({ newNas: stub(() => Promise.reject(new Error('no port'))) });
    const result = await client.callTool({ name: 'new_nas', arguments: {} });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toBe('no port');
  });

  it('with no system configured, answers a catalog tool by pointing at itself', async () => {
    const newNas = stub();
    const { client, executeSpy, registry } = await setup({ newNas, systems: [] });
    expect(await listed(client)).toEqual(['new_nas', 'pool_status', 'snap_create']);
    for (const name of ['pool_status', 'snap_create']) {
      const result = await client.callTool({ name, arguments: { dataset: 'tank/x' } });
      expect((result as CallToolResult).isError).toBe(true);
      expect(text(result)).toMatch(/^No TrueNAS system is configured yet .* "new_nas" tool/);
    }
    expect(executeSpy).not.toHaveBeenCalled();

    registry.add({ name: 'a', client: {} as TrueNasApiClient } as SystemHandle);
    const read = await client.callTool({ name: 'pool_status', arguments: {} });
    expect(parseResults(text(read))).toEqual([{ system: 'a', status: 'SUCCESS', value: 'a-healthy' }]);
  });

  it('with no system configured and new_nas not offered, points at the config file', async () => {
    const { client } = await setup({ newNas: stub(), systems: [], listRole: Role.ReadOnly });
    const result = await client.callTool({ name: 'pool_status', arguments: {} });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toMatch(/^No TrueNAS system is configured .* "systems" in the config file/);
    expect(text(result)).not.toMatch(/new_nas/);
  });

  it('with no system configured and no new_nas given to it, points at the config file', async () => {
    const { client } = await setup({ systems: [] });
    expect(await listed(client)).toEqual(['pool_status', 'snap_create']);
    const result = await client.callTool({ name: 'pool_status', arguments: {} });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toMatch(/^No TrueNAS system is configured .* "systems" in the config file/);
    expect(text(result)).not.toMatch(/new_nas/);
  });
});

describe('tools/call — result guidance', () => {
  // The core attaches a tool's guidance to the first data-bearing result per
  // session and never advertises it; the adapter's job is to render it every
  // time it arrives, after the data it is about, and to render nothing when
  // the core says it was already delivered.
  it('renders read-only guidance once, after the results, and not on the next call', async () => {
    const { client } = await setup();
    const first = text(await client.callTool({ name: 'pool_status', arguments: { systems: 'all' } }));
    expect(parseResults(first)).toEqual([
      { system: 'a', status: 'SUCCESS', value: 'a-healthy' },
      { system: 'b', status: 'SUCCESS', value: 'b-healthy' },
    ]);
    expect(guidanceBlock(first)).toBe(READ_GUIDANCE);
    expect(first).toContain('How to read pool_status results');
    expect(first.indexOf(READ_GUIDANCE)).toBeGreaterThan(resultsBlock(first).end);

    const second = text(await client.callTool({ name: 'pool_status', arguments: { systems: 'all' } }));
    expect(parseResults(second)).toHaveLength(2);
    expect(guidanceBlock(second)).toBeUndefined();
    expect(second).not.toContain('How to read');
  });

  // An end-to-end claim, and deliberately not an adapter one: `tools/list`
  // carries no `resultGuidance` field. Base's `list()` strips it before the
  // adapter is ever handed an `AdvertisedTool`, so spreading the whole tool
  // inside `toMcpTool` leaks nothing and no mutation here can go red. Kept
  // because it is the property a host actually depends on, and because it
  // would break quietly if base ever started advertising the field.
  //
  // That the guidance TEXT is absent from every real description is the
  // scan in the `tools/list` block above; these fakes cannot show it.
  it('tools/list carries no resultGuidance field', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(2);
    for (const tool of tools) {
      expect(tool, tool.name).not.toHaveProperty('resultGuidance');
      // These fakes' descriptions omit their own guidance, so the strings pin
      // that `toMcpTool` invents no other route from the field to the wire.
      expect(JSON.stringify(tool), tool.name).not.toContain('healthy');
      expect(JSON.stringify(tool), tool.name).not.toContain('on disk');
    }
  });

  it('renders mutating guidance on the elicitation-approved execution', async () => {
    const { client } = await setup({ onElicit: () => ({ action: 'accept' }) });
    const body = text(
      await client.callTool({ name: 'snap_create', arguments: { dataset: 'tank/x', systems: 'all' } }),
    );
    expect(body.startsWith('Approved by the user in the client UI.')).toBe(true);
    expect(parseResults(body)).toHaveLength(2);
    expect(guidanceBlock(body)).toBe(MUTATING_GUIDANCE);
  });

  it('fallback path: the plan carries no guidance, the confirmed execution does', async () => {
    const { client } = await setup({ requireElicitation: false });
    const plan = text(
      await client.callTool({ name: 'snap_create', arguments: { dataset: 'tank/x', systems: 'all' } }),
    );
    expect(plan).not.toContain('How to read');
    expect(plan).not.toContain(MUTATING_GUIDANCE);
    const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(plan)?.[1];

    const confirmed = text(
      await client.callTool({
        name: 'snap_create',
        arguments: { dataset: 'tank/x', systems: 'all', confirmation_token: token },
      }),
    );
    expect(parseResults(confirmed)).toHaveLength(2);
    expect(guidanceBlock(confirmed)).toBe(MUTATING_GUIDANCE);
  });

  it('renders a bare results block when the outcome carries no guidance', async () => {
    const outcome = {
      type: 'RESULTS' as const,
      tool: 'pool_status',
      results: [{ system: 'a', status: 'SUCCESS' as const, value: 'a-healthy' }],
    };
    const executor = { execute: vi.fn().mockResolvedValue(outcome) } as unknown as ToolExecutor;
    const server = createServer({
      catalog: new ToolCatalog(),
      executor,
      confirmations: new ConfirmationService(),
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' }, {});
    await connectPair(server, client);

    const body = text(await client.callTool({ name: 'pool_status', arguments: {} }));
    expect(body).toBe(JSON.stringify(outcome.results, null, 2));
  });
});

describe('conformance matrix — {elicitation, none} × {requireElicitation unset, true, false}', () => {
  // Every cell of the matrix has an explicit test here.
  // Path details beyond the cell's core behavior (decline, timeout, partial
  // planning, audit, drift) live in the per-path describes below.
  describe('mutating calls', () => {
    it('elicitation client × unset: approved in the host UI, executed within one call', async () => {
      const { client, executeSpy, elicitations } = await setup({
        onElicit: () => ({ action: 'accept' }),
      });
      const result = await client.callTool({
        name: 'snap_create',
        arguments: { dataset: 'tank/x', systems: 'all' },
      });
      expect(elicitations).toHaveLength(1);
      expect(elicitations[0]).toContain('snapshot on a');
      expect(executeSpy).toHaveBeenCalledTimes(2);
      expect(parseResults(text(result))).toEqual([
        { system: 'a', status: 'SUCCESS', value: { created: 'a-snap' } },
        { system: 'b', status: 'SUCCESS', value: { created: 'b-snap' } },
      ]);
    });

    it('elicitation client × true: elicitation path unchanged', async () => {
      const { client, executeSpy, elicitations, mintSpy } = await setup({
        requireElicitation: true,
        onElicit: () => ({ action: 'accept' }),
      });
      const result = await client.callTool({
        name: 'snap_create',
        arguments: { dataset: 'tank/x', systems: 'all' },
      });
      expect(elicitations).toHaveLength(1);
      expect(mintSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy).toHaveBeenCalledTimes(2);
      expect((result as CallToolResult).isError).toBeUndefined();
      expect(text(result)).not.toContain('Confirmation token');
    });

    it('elicitation client × false: elicitation still wins over the fallback — no token in the response', async () => {
      const { client, executeSpy, elicitations, mintSpy } = await setup({
        requireElicitation: false,
        onElicit: () => ({ action: 'accept' }),
      });
      const result = await client.callTool({
        name: 'snap_create',
        arguments: { dataset: 'tank/x', systems: 'all' },
      });
      expect(elicitations).toHaveLength(1);
      expect(executeSpy).toHaveBeenCalledTimes(2);
      expect((result as CallToolResult).isError).toBeUndefined();
      // A token IS minted — on the server side, after the user accepted — it
      // just never reaches the LLM's context.
      expect(mintSpy).toHaveBeenCalledTimes(1);
      expect(text(result)).not.toContain('Confirmation token');
    });

    it('no-elicitation client × unset: refused — no token minted, nothing executed', async () => {
      // The default is the safety-relevant half of this option: an operator who
      // never read the config docs must still get the refusal, not the fallback.
      const { client, executeSpy, auditEvents, mintSpy } = await setup();
      const result = await client.callTool({
        name: 'snap_create',
        arguments: { dataset: 'tank/x', systems: 'all' },
      });
      expect((result as CallToolResult).isError).toBe(true);
      const body = text(result);
      expect(body).toContain('does not support form elicitation');
      expect(body).not.toContain('Confirmation token');
      expect(mintSpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(auditEvents.map((event) => event.phase)).toEqual(['plan']);
    });

    it('no-elicitation client × true: refused — no token minted, nothing executed', async () => {
      const { client, executeSpy, auditEvents, mintSpy } = await setup({
        requireElicitation: true,
      });
      const result = await client.callTool({
        name: 'snap_create',
        arguments: { dataset: 'tank/x', systems: 'all' },
      });
      expect((result as CallToolResult).isError).toBe(true);
      const body = text(result);
      expect(body).toContain('does not support form elicitation');
      expect(body).not.toContain('Confirmation token');
      expect(mintSpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      // The refusal happens after planning (that is how mutating calls are
      // detected), but nothing must reach the execute phase.
      expect(auditEvents.map((event) => event.phase)).toEqual(['plan']);
    });

    it('no-elicitation client × false: plan+token fallback, executes only on the confirmed call', async () => {
      const { client, executeSpy } = await setup({ requireElicitation: false });
      const planResult = await client.callTool({
        name: 'snap_create',
        arguments: { dataset: 'tank/x', systems: 'all' },
      });
      const body = text(planResult);
      expect(executeSpy).not.toHaveBeenCalled();
      expect(body).toContain('This is a plan — nothing has been executed.');
      expect(body).toContain('snapshot on a');

      const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(body)?.[1];
      expect(token).toBeTruthy();

      const confirmed = await client.callTool({
        name: 'snap_create',
        arguments: { dataset: 'tank/x', systems: 'all', confirmation_token: token },
      });
      expect(executeSpy).toHaveBeenCalledTimes(2);
      expect(parseResults(text(confirmed))).toEqual([
        { system: 'a', status: 'SUCCESS', value: { created: 'a-snap' } },
        { system: 'b', status: 'SUCCESS', value: { created: 'b-snap' } },
      ]);
    });
  });

  describe('read-only calls unaffected in every cell', () => {
    const accept = (): ElicitResult => ({ action: 'accept' });
    const cells: [string, SetupOptions][] = [
      ['elicitation client × unset', { onElicit: accept }],
      ['elicitation client × true', { onElicit: accept, requireElicitation: true }],
      ['elicitation client × false', { onElicit: accept, requireElicitation: false }],
      ['no-elicitation client × unset', {}],
      ['no-elicitation client × true', { requireElicitation: true }],
      ['no-elicitation client × false', { requireElicitation: false }],
    ];
    it.each(cells)('%s', async (_cell, options) => {
      const { client, elicitations, mintSpy } = await setup(options);
      const result = await client.callTool({ name: 'pool_status', arguments: { systems: 'all' } });
      expect((result as CallToolResult).isError).toBeUndefined();
      expect(parseResults(text(result))).toEqual([
        { system: 'a', status: 'SUCCESS', value: 'a-healthy' },
        { system: 'b', status: 'SUCCESS', value: 'b-healthy' },
      ]);
      expect(elicitations).toHaveLength(0);
      expect(mintSpy).not.toHaveBeenCalled();
    });
  });
});

describe('elicitation modes — the plan is approved only through form elicitation', () => {
  const accept = (): ElicitResult => ({ action: 'accept' });
  const call = { name: 'snap_create', arguments: { dataset: 'tank/x', systems: 'all' } };

  it.each([
    ['bare {}', {}],
    ['form only', { form: {} }],
    ['form and url', { form: {}, url: {} }],
  ])('%s: approved in the host UI', async (_mode, elicitation) => {
    const { client, executeSpy, elicitations } = await setup({ onElicit: accept, elicitation });
    const result = await client.callTool(call);
    expect(elicitations).toHaveLength(1);
    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect((result as CallToolResult).isError).toBeUndefined();
    expect(text(result)).not.toContain('Confirmation token');
  });

  it('url only × unset: refused without a form request — no token minted, nothing executed', async () => {
    const { client, executeSpy, elicitations, mintSpy } = await setup({
      onElicit: accept,
      elicitation: { url: {} },
    });
    const result = await client.callTool(call);
    expect(elicitations).toEqual([]);
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toContain('does not support form elicitation');
    expect(mintSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('url only × false: plan+token fallback, executes only on the confirmed call', async () => {
    const { client, executeSpy, elicitations } = await setup({
      onElicit: accept,
      elicitation: { url: {} },
      requireElicitation: false,
    });
    const body = text(await client.callTool(call));
    expect(elicitations).toEqual([]);
    expect(executeSpy).not.toHaveBeenCalled();
    const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(body)?.[1];
    expect(token).toBeTruthy();

    await client.callTool({ ...call, arguments: { ...call.arguments, confirmation_token: token } });
    expect(executeSpy).toHaveBeenCalledTimes(2);
  });
});

describe('tools/call — mutating, elicitation path', () => {
  it('executes nothing when the user declines', async () => {
    const { client, executeSpy } = await setup({ onElicit: () => ({ action: 'decline' }) });
    const result = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    expect(executeSpy).not.toHaveBeenCalled();
    expect((result as CallToolResult).isError).toBeUndefined();
    expect(text(result)).toMatch(/declined.*nothing was executed/);
  });

  it('treats an unanswered elicitation as not approved instead of hanging', async () => {
    const { client, executeSpy } = await setup({
      onElicit: () => new Promise<ElicitResult>(() => undefined),
      elicitationTimeoutMs: 200,
    });
    const result = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    expect(executeSpy).not.toHaveBeenCalled();
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toBe(
      'The plan was not approved: the host could not ask the user (Request timed out) — nothing was executed.',
    );
  });

  it('executes only on the systems that planned successfully', async () => {
    const { client, executeSpy, elicitations } = await setup({
      onElicit: () => ({ action: 'accept' }),
      planFailsOn: ['b'],
    });
    const result = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    expect(elicitations[0]).toContain('planning failed: no such dataset on b');
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(parseResults(text(result))).toEqual([
      { system: 'a', status: 'SUCCESS', value: { created: 'a-snap' } },
    ]);
  });
});

describe('askFailure — why the SDK could not ask a 2025 client', () => {
  it("drops the SDK's lead-in, and keeps a reason without one as it is", () => {
    const failed = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });
    expect(askFailure(failed("Fulfilling input required by 'tools/call' failed: Request timed out"))).toBe('Request timed out');
    expect(askFailure(failed('Connection closed'))).toBe('Connection closed');
  });

  it('gives no reason for an error carrying no text, and none for a result that is not an error', () => {
    expect(askFailure({ isError: true })).toBe('no reason given');
    expect(askFailure({ isError: true, content: [{ type: 'image', data: '', mimeType: 'image/png' }] })).toBe('no reason given');
    expect(askFailure({ content: [] })).toBeUndefined();
  });
});

describe('tools/call — a response in which nothing succeeded is an error', () => {
  it('marks a read that failed on every system', async () => {
    const { client } = await setup({ readFailsOn: ['a', 'b'] });
    const result = await client.callTool({ name: 'pool_status', arguments: { systems: 'all' } });
    expect((result as CallToolResult).isError).toBe(true);
    expect(parseResults(text(result))).toHaveLength(2);
  });

  it('leaves a read that succeeded somewhere unmarked', async () => {
    const { client } = await setup({ readFailsOn: ['b'] });
    const result = await client.callTool({ name: 'pool_status', arguments: { systems: 'all' } });
    expect((result as CallToolResult).isError).toBeUndefined();
  });

  it('marks a plan that could be made nowhere', async () => {
    const { client, executeSpy } = await setup({
      onElicit: () => ({ action: 'accept' }),
      planFailsOn: ['a', 'b'],
    });
    const result = await client.callTool({ name: 'snap_create', arguments: { dataset: 'tank/x', systems: 'all' } });
    expect(executeSpy).not.toHaveBeenCalled();
    expect((result as CallToolResult).isError).toBe(true);
  });

  it('marks an approved execution that failed on every system, and does not present it as a success', async () => {
    const { client } = await setup({ onElicit: () => ({ action: 'accept' }), executeFailsOn: ['a', 'b'] });
    const result = await client.callTool({ name: 'snap_create', arguments: { dataset: 'tank/x', systems: 'all' } });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toMatch(/^Approved by the user in the client UI, and it failed on every system\./);
  });

  it('leaves an approved execution that succeeded somewhere unmarked', async () => {
    const { client } = await setup({ onElicit: () => ({ action: 'accept' }), executeFailsOn: ['b'] });
    const result = await client.callTool({ name: 'snap_create', arguments: { dataset: 'tank/x', systems: 'all' } });
    expect((result as CallToolResult).isError).toBeUndefined();
    expect(text(result)).toMatch(/^Approved by the user in the client UI\.\n/);
  });

  it('marks a result whose only success started a job that failed', async () => {
    const executor = {
      execute: vi.fn().mockResolvedValue({
        type: 'RESULTS',
        tool: 'pool_create',
        results: [
          { system: 'a', status: 'SUCCESS', value: { ended: true }, jobFailures: ['Job 4 ended FAILED: busy'] },
        ],
      }),
    } as unknown as ToolExecutor;
    const server = createServer({ catalog: new ToolCatalog(), executor, confirmations: new ConfirmationService() });
    const client = new Client({ name: 'test-client', version: '0.0.0' }, {});
    await connectPair(server, client);

    const result = await client.callTool({ name: 'pool_create', arguments: {} });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toContain('Job 4 ended FAILED: busy');
  });
});

describe('tools/call — internal invariants', () => {
  it('surfaces an internal error when a confirmed call yields another plan', async () => {
    // A hand-rolled executor that (impossibly, per the core contract) returns
    // a PLAN even when called with a confirmation token.
    const planOutcome = {
      type: 'PLAN' as const,
      plan: {
        tool: 'snap_create',
        args: {},
        systems: ['a'],
        steps: [{ system: 'a', status: 'SUCCESS' as const, value: [] }],
      },
      key: 'key',
      message: 'plan',
    };
    const executor = { execute: vi.fn().mockResolvedValue(planOutcome) } as unknown as ToolExecutor;
    const server = createServer({
      catalog: new ToolCatalog(),
      executor,
      confirmations: new ConfirmationService(),
    });
    const client = new Client(
      { name: 'test-client', version: '0.0.0' },
      { capabilities: { elicitation: {} } },
    );
    client.setRequestHandler(ElicitRequestSchema, () => ({ action: 'accept' }));
    await connectPair(server, client);

    const result = await client.callTool({ name: 'snap_create', arguments: {} });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toContain('confirmed call returned another plan');
  });

  it('stringifies a non-Error throw into the error result', async () => {
    const executor = {
      execute: vi.fn().mockRejectedValue('exploded without an Error'),
    } as unknown as ToolExecutor;
    const server = createServer({
      catalog: new ToolCatalog(),
      executor,
      confirmations: new ConfirmationService(),
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' }, {});
    await connectPair(server, client);

    const result = await client.callTool({ name: 'anything', arguments: {} });
    expect((result as CallToolResult).isError).toBe(true);
    expect(text(result)).toBe('exploded without an Error');
  });
});

describe('approvedIn', () => {
  it('reads only an explicit accept of the approval form as approval', () => {
    expect(approvedIn({ approve: { action: 'accept', content: {} } })).toBe(true);
    expect(approvedIn({ approve: { action: 'accept' } })).toBe(true);
    for (const responses of [
      undefined,
      {},
      { approve: { action: 'decline' } },
      { approve: { action: 'cancel' } },
      { other: { action: 'accept' } },
      { approve: { roots: [] } },
    ]) {
      expect(approvedIn(responses)).toBe(false);
    }
  });
});

describe('tools/call — mutating, fallback path (opted in with requireElicitation: false)', () => {
  // The basic plan-then-confirm round-trip is the {no-elicitation × false}
  // matrix cell above; these cover the fallback path's details.
  it('partial planning failure: instructs narrowing systems, and the narrowed confirm works', async () => {
    const { client, executeSpy } = await setup({ planFailsOn: ['b'], requireElicitation: false });
    const planResult = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    const body = text(planResult);
    // The core's plan message tells the LLM exactly which systems the token
    // covers; following it must succeed.
    expect(body).toContain('Planning failed on b');
    expect(body).toContain('"systems" to exactly [a]');
    const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(body)?.[1];

    const confirmed = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: ['a'], confirmation_token: token },
    });
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(parseResults(text(confirmed))).toEqual([
      { system: 'a', status: 'SUCCESS', value: { created: 'a-snap' } },
    ]);
  });

  it('returns the plan as structuredContent, with the token the text quotes', async () => {
    const { client, confirmations } = await setup({ planFailsOn: ['b'], requireElicitation: false });
    const planResult = (await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    })) as CallToolResult;
    const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(text(planResult))?.[1];
    expect(token).toBeDefined();
    const structured = planResult.structuredContent as Record<string, unknown>;
    expect(structured['confirmation_token']).toBe(token);
    expect(structured['expires_at']).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(structured['expires_at']).toBe(
      new Date(confirmations.expiresAt(token as string)).toISOString(),
    );
    expect(structured['plan']).toEqual({
      tool: 'snap_create',
      args: { dataset: 'tank/x' },
      steps: [
        {
          system: 'a',
          status: 'SUCCESS',
          value: [
            { method: 'snapshot.create', params: [{ dataset: 'tank/x' }], description: 'snapshot on a' },
          ],
        },
        {
          system: 'b',
          status: 'ERROR',
          error: { message: 'no such dataset on b', errname: null, errno: null },
        },
      ],
    });
    expect(Object.keys(structured).sort()).toEqual(['confirmation_token', 'expires_at', 'plan']);
  });

  it('advertises no outputSchema, and every other result stays text-only', async () => {
    const { client } = await setup({ requireElicitation: false });
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool).not.toHaveProperty('outputSchema');
    }
    const planResult = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    const token = (planResult as CallToolResult).structuredContent?.['confirmation_token'];
    const confirmed = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all', confirmation_token: token },
    });
    expect(confirmed).not.toHaveProperty('structuredContent');
    const read = await client.callTool({ name: 'pool_status', arguments: { systems: 'all' } });
    expect(read).not.toHaveProperty('structuredContent');
  });

  it('never writes reserved arguments (confirmation_token, systems) into audit events', async () => {
    const { client, auditEvents } = await setup({ requireElicitation: false });
    const planResult = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(text(planResult))?.[1];
    await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all', confirmation_token: token },
    });
    expect(auditEvents.map((event) => event.phase)).toEqual(['plan', 'execute']);
    for (const event of auditEvents) {
      expect(event.args).not.toHaveProperty('confirmation_token');
      expect(event.args).not.toHaveProperty('systems');
    }
  });

  it('rejects a confirmed call whose arguments drifted from the plan', async () => {
    const { client, executeSpy } = await setup({ requireElicitation: false });
    const planResult = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/x', systems: 'all' },
    });
    const token = /Confirmation token \(single-use, expires\): (\S+)/.exec(text(planResult))?.[1];

    const drifted = await client.callTool({
      name: 'snap_create',
      arguments: { dataset: 'tank/OTHER', systems: 'all', confirmation_token: token },
    });
    expect((drifted as CallToolResult).isError).toBe(true);
    expect(text(drifted)).toMatch(/token does not match/);
    expect(executeSpy).not.toHaveBeenCalled();
  });
});
