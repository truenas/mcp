import { describe, expect, it } from 'vitest';
import { ToolCatalog } from '@/catalog/catalog';
import { MutatingTool, ReadOnlyTool } from '@/catalog/tool';
import { Role } from '@/interfaces';
import { poolCreate } from '@/tools/pools';
import { vmConsoleWrite } from '@/tools/vm-console';

const readOnly = (name: string, overrides: Partial<ReadOnlyTool> = {}): ReadOnlyTool => ({
  name,
  description: 'test tool',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  handler: async () => 'ok',
  ...overrides,
});

const mutating = (name: string, overrides: Partial<MutatingTool> = {}): MutatingTool => ({
  name,
  description: 'test tool',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  plan: async () => [],
  execute: async () => 'done',
  ...overrides,
});

describe('ToolCatalog', () => {
  it('rejects duplicate registration', () => {
    const catalog = new ToolCatalog();
    catalog.register(readOnly('a_b'));
    expect(() => catalog.register(readOnly('a_b'))).toThrow(/already registered/);
  });

  it('rejects irreversibly destructive tools by policy, on the narrow claim', () => {
    const catalog = new ToolCatalog();
    const register = () =>
      catalog.register(mutating('storage_delete_pool', { destructiveness: 'irreversible' }));
    expect(register).toThrow(/destructive-action policy/);
    // The message says COMPOSES on purpose: the check rejects a tool that
    // chooses what cannot be taken back, not one that triggers an operation an
    // operator configured, and the wording must not promise more.
    expect(register).toThrow(
      'Tool "storage_delete_pool" composes an operation nothing takes back; the destructive-action ' +
        'policy keeps such a tool out of the catalog unless it admits that very tool — direct users ' +
        'to the web UI',
    );
  });

  it.each([
    // The tool chooses which disks are erased, so it composes the destruction.
    ['pool_create', poolCreate],
    // The caller composes the keystrokes, and the guest acts on them past undoing.
    ['vm_console_write', vmConsoleWrite],
  ])('admits %s as irreversible, and advertises the value it carries', (name, tool) => {
    const catalog = new ToolCatalog();
    catalog.register(tool);
    expect(catalog.get(name)).toBe(tool);
    expect(catalog.list(Role.Full)).toEqual([expect.objectContaining({ name, destructiveness: 'irreversible' })]);
  });

  it.each(['pool_create', 'vm_console_write'])(
    'admits %s by identity, so another tool under its name is rejected',
    (name) => {
      const catalog = new ToolCatalog();
      const impostor = mutating(name, { destructiveness: 'irreversible' });
      expect(() => catalog.register(impostor)).toThrow(/composes an operation nothing takes back/);
    },
  );

  it('registers the reversible value, and advertises it', () => {
    // Including a tool that only TRIGGERS an operation configured elsewhere,
    // such as `cloudsync_run`: what it does to the data is in its description
    // and plan, never in this field.
    const catalog = new ToolCatalog();
    const tool = mutating('cloudsync_run', { destructiveness: 'reversible' });
    catalog.register(tool);
    expect(catalog.get('cloudsync_run')).toBe(tool);
    expect(catalog.list(Role.Full)).toEqual([
      expect.objectContaining({ name: 'cloudsync_run', destructiveness: 'reversible' }),
    ]);
  });

  it('rejects tools declaring reserved executor arguments', () => {
    const catalog = new ToolCatalog();
    expect(() =>
      catalog.register(
        readOnly('a_b', {
          inputSchema: { type: 'object', properties: { systems: { type: 'string' } } },
        }),
      ),
    ).toThrow(/reserved argument "systems"/);
  });

  it('filters the advertised list by role', () => {
    const catalog = new ToolCatalog();
    catalog.register(readOnly('read_tool'));
    catalog.register(mutating('write_tool'));
    expect(catalog.list(Role.ReadOnly).map((t) => t.name)).toEqual(['read_tool']);
    expect(catalog.list(Role.Full).map((t) => t.name)).toEqual(['read_tool', 'write_tool']);
  });

  it('advertises the systems argument on every tool and confirmation_token on mutating ones', () => {
    const catalog = new ToolCatalog();
    catalog.register(readOnly('read_tool'));
    catalog.register(mutating('write_tool'));
    const [read, write] = catalog.list(Role.Full);
    const props = (tool: typeof read) =>
      Object.keys(tool.inputSchema['properties'] as Record<string, unknown>);
    expect(props(read)).toContain('systems');
    expect(props(read)).not.toContain('confirmation_token');
    expect(props(write)).toContain('systems');
    expect(props(write)).toContain('confirmation_token');
  });

  it('advertises systems as one name on a tool that runs on one system per call', () => {
    const catalog = new ToolCatalog();
    catalog.register(mutating('write_tool'));
    catalog.register(mutating('one_tool', { singleSystem: true }));
    const [write, one] = catalog.list(Role.Full);
    const systems = (tool: typeof write) =>
      (tool.inputSchema['properties'] as Record<string, Record<string, unknown>>)['systems'];
    expect(systems(write)).toHaveProperty('oneOf');
    expect(systems(one)).toMatchObject({ type: 'string' });
    expect(systems(one)['description']).toContain('"all" and a list naming more than one are refused');
  });

  it('advertises schema and metadata only — never the callable handlers', () => {
    const catalog = new ToolCatalog();
    catalog.register(readOnly('read_tool'));
    catalog.register(mutating('write_tool'));
    const [read, write] = catalog.list(Role.Full);
    expect(Object.keys(read).sort()).toEqual(['description', 'inputSchema', 'mutating', 'name']);
    expect(Object.keys(write).sort()).toEqual([
      'description',
      'destructiveness',
      'inputSchema',
      'mutating',
      'name',
    ]);
  });

  it('does not mutate the registered tool schema when advertising', () => {
    const catalog = new ToolCatalog();
    const tool = readOnly('read_tool');
    catalog.register(tool);
    catalog.list(Role.Full);
    expect(tool.inputSchema['properties']).toEqual({});
  });
});

describe('ToolCatalog — result guidance is never advertised', () => {
  /**
   * The load-bearing property of the split. `resultGuidance` exists because
   * `tools/list` is rendered into every host's context on every session; a
   * field that leaked into the advertised shape would restore exactly the cost
   * it was cut to remove, and would do it silently — every test above would
   * still pass. `list()` maps named fields, so this holds structurally; it is
   * pinned because the failure is invisible rather than because the mapping
   * looks fragile.
   */
  it('omits it from the advertised tool, which still carries the description', () => {
    const catalog = new ToolCatalog();
    catalog.register({
      name: 'guided',
      description: 'selection text',
      resultGuidance: 'interpretation text',
      inputSchema: { type: 'object', properties: {} },
      requiredRole: Role.ReadOnly,
      mutating: false,
      handler: async () => null,
    } satisfies ReadOnlyTool);

    const [advertised] = catalog.list(Role.Full);
    expect(advertised?.description).toBe('selection text');
    expect(advertised).not.toHaveProperty('resultGuidance');
    expect(JSON.stringify(advertised)).not.toContain('interpretation text');
  });
});
