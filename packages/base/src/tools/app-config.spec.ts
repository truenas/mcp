import { describe, expect, it, vi } from 'vitest';
import { Observable, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { SystemHandle, ToolContext } from '@/catalog/tool';
import { appConfig } from '@/tools/app-config';
import { additionalStorage, group, storageQuestion } from '@/testing/app-forms';

type Answer = { value: unknown } | { fails: unknown };

const answer = (a: Answer): Observable<unknown> => ('fails' in a ? throwError(() => a.fails) : of(a.value));

/** A unique text no label or key contains, so finding it in a result means a value leaked. */
let planted = 0;
const sentinel = (): string => `SENTINEL-${(planted += 1).toString().padStart(4, '0')}-x9q`;

const text = (variable: string, label: string, schema: Record<string, unknown> = {}): Record<string, unknown> => ({
  variable,
  label,
  schema: { type: 'string', ...schema },
});

const envList = {
  variable: 'additional_envs',
  label: 'Additional Environment Variables',
  schema: {
    type: 'list',
    default: [],
    items: [
      {
        variable: 'env',
        label: 'Environment Variable',
        schema: { type: 'dict', attrs: [text('name', 'Name'), text('value', 'Value')] },
      },
    ],
  },
};

/** The Tailscale form's shape: the auth key is the one field marked private. */
const tailscaleForm = (): unknown[] => [
  group('tailscale', 'Tailscale Configuration', [
    text('hostname', 'Hostname', { default: 'truenas-scale' }),
    text('auth_key', 'Auth Key', { private: true, required: true }),
    { variable: 'advertise_exit_node', label: 'Advertise Exit Node', schema: { type: 'boolean', default: false } },
    {
      variable: 'advertise_routes',
      label: 'Advertise Routes',
      schema: { type: 'list', default: [], items: [text('route', 'Route')] },
    },
    envList,
  ]),
  group('network', 'Network Configuration', [
    { variable: 'host_network', label: 'Host Network', schema: { type: 'boolean', default: true } },
  ]),
  { variable: 'secrets', label: 'Secrets', schema: { type: 'dict', private: true, attrs: [text('api', 'API Key')] } },
  storageQuestion([]),
];

function system(options: { query?: Answer; config?: Answer }): {
  ctx: ToolContext;
  call: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
} {
  const call = vi.fn((method: string) =>
    method === 'app.config' ? answer(options.config ?? { value: {} }) : throwError(() => new Error(`unexpected ${method}`)),
  );
  const query = vi.fn((method: string) =>
    method === 'app.query' ? answer(options.query ?? { value: [] }) : throwError(() => new Error(`unexpected ${method}`)),
  );
  const handle = { name: 'nas', client: { api: { call, query } } } as unknown as SystemHandle;
  return { ctx: { system: handle }, call, query };
}

const appRow = (questions: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'tailscale',
  id: 'tailscale',
  version: '1.3.2',
  human_version: '1.80.0_1.3.2',
  custom_app: false,
  version_details: { schema: { groups: [], questions } },
  ...extra,
});

interface Leaf {
  path: string;
  variable: string;
  value: unknown;
  withheld: string | null;
  set: boolean;
  cut: boolean;
}

type Result = Record<string, unknown> & {
  leaves: Leaf[];
  section: string | null;
  form_unavailable: string | null;
  inapplicable: number;
  withheld_total: number;
  truncated: number;
};

const run = (ctx: ToolContext, args: Record<string, unknown>): Promise<Result> =>
  appConfig.handler(ctx, args) as Promise<Result>;

const at = (result: Result, variable: string): Leaf | undefined => result.leaves.find((l) => l.variable === variable);

function expectAbsent(result: unknown, ...secrets: string[]): void {
  const serialized = JSON.stringify(result);
  for (const secret of secrets) expect(serialized).not.toContain(secret);
}

/** mulberry32: a small seeded generator, so a failing seed reproduces. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Tree {
  questions: unknown[];
  values: Record<string, unknown>;
  /** Every planted text a question covers as one value with nothing private above it. */
  showable: Set<string>;
  /** Every other planted text. */
  hidden: Set<string>;
}

/**
 * A form and stored values grown together: dicts, lists of text and of dicts,
 * text fields, `private` at any level, keys no question names, sibling
 * questions naming one variable, and values of the wrong shape. Every planted text is a sentinel, filed by whether it may show.
 */
function generated(seed: number): Tree {
  const next = random(seed);
  const tree: Tree = { questions: [], values: {}, showable: new Set(), hidden: new Set() };
  let counter = 0;
  const plant = (visible: boolean): string => {
    const secret = sentinel();
    (visible ? tree.showable : tree.hidden).add(secret);
    return secret;
  };
  const field = (depth: number, hiddenAbove: boolean): { question: Record<string, unknown>; value: unknown } => {
    const grown = grow(depth, hiddenAbove);
    // A single value where the form has a group: what its children held is no longer told apart.
    return grown.reshaped ? { question: grown.question, value: plant(false) } : grown;
  };
  const grow = (depth: number, hiddenAbove: boolean): { question: Record<string, unknown>; value: unknown; reshaped: boolean } => {
    counter += 1;
    const variable = `v${counter}`;
    const isPrivate = next() < 0.25;
    const kind = depth >= 3 ? 0 : Math.floor(next() * 4);
    const reshaped = kind !== 0 && next() < 0.1;
    const hide = hiddenAbove || isPrivate || reshaped;
    const base = { variable, label: `L${counter}` };
    if (kind === 1) {
      const attrs: unknown[] = [];
      const value: Record<string, unknown> = {};
      fill(attrs, value, depth + 1, hide);
      return { question: { ...base, schema: { type: 'dict', private: isPrivate, attrs } }, value, reshaped };
    }
    if (kind === 2) {
      const itemPrivate = next() < 0.25;
      const items = [text('item', 'Item', { private: itemPrivate })];
      const value = Array.from({ length: 1 + Math.floor(next() * 3) }, () => plant(!(hide || itemPrivate)));
      return { question: { ...base, schema: { type: 'list', private: isPrivate, items } }, value, reshaped };
    }
    if (kind === 3) {
      const attrs: unknown[] = [];
      const first: Record<string, unknown> = {};
      fill(attrs, first, depth + 1, hide);
      const entries = [first, ...(next() < 0.5 ? [regrow(first, tree, plant)] : [])];
      const items = [{ variable: 'entry', label: 'Entry', schema: { type: 'dict', attrs } }];
      return { question: { ...base, schema: { type: 'list', private: isPrivate, items } }, value: entries, reshaped };
    }
    const wrongShape = next() < 0.15;
    const value = wrongShape ? { inner: plant(false) } : plant(!hide);
    return { question: text(variable, `L${counter}`, { private: isPrivate }), value, reshaped };
  };
  const fill = (questions: unknown[], values: Record<string, unknown>, depth: number, hiddenAbove: boolean): void => {
    for (let i = 0; i < 1 + Math.floor(next() * 3); i += 1) {
      const { question, value } = field(depth, hiddenAbove);
      const variable = (question as { variable: string }).variable;
      questions.push(question);
      values[variable] = value;
      // A sibling naming the same variable: which question covers the value is no longer known.
      if (next() < 0.1) {
        questions.push(text(variable, 'Twin', { private: next() < 0.5 }));
        unshow(value, tree);
      }
    }
    if (next() < 0.3) values[`unknown${(counter += 1)}`] = { deep: plant(false) };
  };
  fill(tree.questions, tree.values, 0, false);
  tree.values['ix_certificates'] = { 1: { privatekey: plant(false) } };
  return tree;
}

/** Files every planted text inside a value as one that must not show. */
function unshow(value: unknown, tree: Tree): void {
  if (typeof value === 'string' && tree.showable.delete(value)) tree.hidden.add(value);
  else if (typeof value === 'object' && value !== null) for (const inner of Object.values(value)) unshow(inner, tree);
}

/** A copy of one list entry's grown value with fresh sentinels, filed as the original was. */
function regrow(value: unknown, tree: Tree, plant: (visible: boolean) => string): unknown {
  if (typeof value === 'string') return plant(tree.showable.has(value));
  if (Array.isArray(value)) return value.map((entry) => regrow(entry, tree, plant));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, regrow(inner, tree, plant)]));
  }
  return value;
}

describe('app_config', () => {
  it('is a read-only tool any credential can call, taking an app name', () => {
    expect(appConfig).toMatchObject({ name: 'app_config', mutating: false, requiredRole: Role.ReadOnly });
    expect(appConfig.inputSchema).toMatchObject({ required: ['app_name'] });
    expect(appConfig.resultGuidance).toBeDefined();
  });

  it('refuses a missing app name or an unreadable section before reading', async () => {
    const { ctx, call, query } = system({});
    await expect(run(ctx, {})).rejects.toThrow('"app_name" is required');
    await expect(run(ctx, { app_name: 'tailscale', section: '' })).rejects.toThrow('"section" must be');
    await expect(run(ctx, { app_name: 'tailscale', section: 3 })).rejects.toThrow('"section" must be');
    expect(call).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("reads the installed form by the app's id, with its schema, and the stored values", async () => {
    const { ctx, call, query } = system({ query: { value: [appRow(tailscaleForm())] }, config: { value: {} } });
    await run(ctx, { app_name: 'tailscale' });
    expect(query).toHaveBeenCalledWith('app.query', [['id', '=', 'tailscale']], {
      select: ['name', 'id', 'version', 'human_version', 'custom_app', 'version_details'],
      extra: { include_app_schema: true },
    });
    expect(call).toHaveBeenCalledWith('app.config', ['tailscale']);
  });

  it('spec 1: withholds the private auth key at its labelled path, and says it is set', async () => {
    const key = sentinel();
    const { ctx } = system({
      query: { value: [appRow(tailscaleForm())] },
      config: { value: { tailscale: { hostname: 'nas', auth_key: key } } },
    });
    const result = await run(ctx, { app_name: 'tailscale' });
    expectAbsent(result, key);
    expect(at(result, 'tailscale.auth_key')).toEqual({
      path: 'Tailscale Configuration > Auth Key',
      variable: 'tailscale.auth_key',
      value: null,
      withheld: 'private',
      set: true,
      cut: false,
    });
  });

  it('spec 7: shows a non-private field with its labels', async () => {
    const { ctx } = system({
      query: { value: [appRow(tailscaleForm())] },
      config: {
        value: { tailscale: { hostname: 'office-nas', advertise_exit_node: true, advertise_routes: ['10.0.0.0/24'] } },
      },
    });
    const result = await run(ctx, { app_name: 'tailscale' });
    expect(result).toMatchObject({ version: '1.3.2', human_version: '1.80.0_1.3.2', custom_app: false, form_unavailable: null });
    expect(result.leaves).toEqual([
      { path: 'Tailscale Configuration > Hostname', variable: 'tailscale.hostname', value: 'office-nas', withheld: null, set: true, cut: false },
      {
        path: 'Tailscale Configuration > Advertise Exit Node',
        variable: 'tailscale.advertise_exit_node',
        value: true,
        withheld: null,
        set: true,
        cut: false,
      },
      {
        path: 'Tailscale Configuration > Advertise Routes > entry 1',
        variable: 'tailscale.advertise_routes[0]',
        value: '10.0.0.0/24',
        withheld: null,
        set: true,
        cut: false,
      },
    ]);
  });

  it('spec 2: withholds what the system adds, drift, unknown keys, environment values and private groups', async () => {
    const [cert, context, unknown, drift, env, secretChild, listSecret] = Array.from({ length: 7 }, sentinel);
    const values = {
      tailscale: { hostname: 'nas', reset: drift, additional_envs: [{ name: 'TS_EXTRA', value: env }] },
      secrets: { api: secretChild },
      storage: {
        additional_storage: [{ type: 'cifs', mount_path: '/share', cifs_config: { server: 'files', password: listSecret } }],
      },
      ix_certificates: { 1: { certificate: 'PEM', privatekey: cert } },
      ix_context: { app_name: context },
      surprise: unknown,
    };
    const form = [...tailscaleForm().slice(0, 3), group('storage', 'Storage', [additionalStorage])];
    const { ctx } = system({ query: { value: [appRow(form)] }, config: { value: values } });
    const result = await run(ctx, { app_name: 'tailscale' });

    expectAbsent(result, cert, context, unknown, drift, env, secretChild, listSecret);
    const reasons = Object.fromEntries(result.leaves.map((leaf) => [leaf.variable, [leaf.withheld, leaf.set]]));
    expect(reasons).toMatchObject({
      'tailscale.hostname': [null, true],
      'tailscale.reset': ['not in the installed form', true],
      'tailscale.additional_envs[0].name': [null, true],
      'tailscale.additional_envs[0].value': ['environment value', true],
      secrets: ['private', true],
      'storage.additional_storage[0].type': [null, true],
      'storage.additional_storage[0].cifs_config.server': [null, true],
      'storage.additional_storage[0].cifs_config.password': ['private', true],
      ix_certificates: ['not in the installed form', true],
      ix_context: ['not in the installed form', true],
      surprise: ['not in the installed form', true],
    });
    expect(at(result, 'tailscale.additional_envs[0].name')).toMatchObject({
      path: 'Tailscale Configuration > Additional Environment Variables > entry 1 > Name',
      value: 'TS_EXTRA',
    });
    expect(at(result, 'tailscale.reset')?.path).toBe('Tailscale Configuration > reset');
    expect(result.withheld_total).toBe(7);
  });

  it('withholds a private list item, a list with no item question, and a value that is not single', async () => {
    const [item, loose, nested] = Array.from({ length: 3 }, sentinel);
    const form = [
      group('app', 'App', [
        { variable: 'tokens', label: 'Tokens', schema: { type: 'list', items: [text('token', 'Token', { private: true })] } },
        { variable: 'loose', label: 'Loose', schema: { type: 'list', items: [] } },
        text('name', 'Name'),
      ]),
    ];
    const values = { app: { tokens: [item, ''], loose: [loose], name: { inner: nested } } };
    const { ctx } = system({ query: { value: [appRow(form)] }, config: { value: values } });
    const result = await run(ctx, { app_name: 'tailscale' });
    expectAbsent(result, item, loose, nested);
    expect(result.leaves.map((l) => [l.variable, l.withheld, l.set])).toEqual([
      ['app.tokens[0]', 'private', true],
      ['app.tokens[1]', 'private', false],
      ['app.loose[0]', 'not in the installed form', true],
      ['app.name', 'not a single value', true],
    ]);
  });

  it('withholds a single value stored where the form has a group or a list, whose children may be private', async () => {
    const [dict, list, item] = Array.from({ length: 3 }, sentinel);
    const form = [
      group('app', 'App', [
        group('creds', 'Credentials', [text('password', 'Password', { private: true })]),
        { variable: 'keys', label: 'Keys', schema: { type: 'list', items: [text('key', 'Key', { private: true })] } },
        {
          variable: 'logins',
          label: 'Logins',
          schema: { type: 'list', items: [group('login', 'Login', [text('secret', 'Secret', { private: true })])] },
        },
      ]),
    ];
    const values = { app: { creds: dict, keys: list, logins: [item] } };
    const { ctx } = system({ query: { value: [appRow(form)] }, config: { value: values } });
    const result = await run(ctx, { app_name: 'tailscale' });
    expectAbsent(result, dict, list, item);
    expect(result.leaves.map((l) => [l.variable, l.withheld, l.set])).toEqual([
      ['app.creds', 'not in the installed form', true],
      ['app.keys', 'not in the installed form', true],
      ['app.logins[0]', 'not in the installed form', true],
    ]);
  });

  it('withholds, once, a key sibling questions both name, and a list entry of a list with several item questions', async () => {
    const [password, child, offPrivate, entry, privateEntry] = Array.from({ length: 5 }, sentinel);
    const twins = (variable: string, label: string, first: Record<string, unknown>, second: Record<string, unknown>) => [
      { variable, label, schema: first },
      { variable, label: `${label} again`, schema: second },
    ];
    const form = [
      group('app', 'App', [
        text('mode', 'Mode'),
        ...twins('password', 'Password', { type: 'string', private: true }, { type: 'string' }),
        ...twins(
          'creds',
          'Credentials',
          { type: 'dict', attrs: [text('token', 'Token')] },
          { type: 'dict', attrs: [text('token', 'Token', { private: true })] },
        ),
        ...twins('pin', 'PIN', { type: 'string', private: true, show_if: [['mode', '=', 'b']] }, { type: 'string' }),
        ...twins('off', 'Off', { type: 'string', show_if: [['mode', '=', 'b']] }, { type: 'string', hidden: true }),
        { variable: 'mixed', label: 'Mixed', schema: { type: 'list', items: [text('a', 'A'), text('b', 'B')] } },
        {
          variable: 'keys',
          label: 'Keys',
          schema: { type: 'list', items: [text('a', 'A'), text('b', 'B', { private: true })] },
        },
      ]),
    ];
    const values = {
      app: { mode: 'a', password, creds: { token: child }, pin: offPrivate, off: 'x', mixed: [entry], keys: [privateEntry] },
    };
    const { ctx } = system({ query: { value: [appRow(form)] }, config: { value: values } });
    const result = await run(ctx, { app_name: 'tailscale' });
    expectAbsent(result, password, child, offPrivate, entry, privateEntry);
    expect(result.leaves.map((l) => [l.variable, l.path, l.withheld, l.set])).toEqual([
      ['app.mode', 'App > Mode', null, true],
      ['app.password', 'App > Password', 'private', true],
      ['app.creds', 'App > Credentials', 'ambiguous in the form', true],
      ['app.pin', 'App > PIN', 'private', true],
      ['app.mixed[0]', 'App > Mixed > entry 1', 'ambiguous in the form', true],
      ['app.keys[0]', 'App > Keys > entry 1', 'private', true],
    ]);
    expect(result).toMatchObject({ leaves_total: 6, inapplicable: 1 });
  });

  it('leaves out and counts stored fields the form hides or turns off, and lists nothing unstored', async () => {
    const form = [
      group('app', 'App', [
        { variable: 'mode', label: 'Mode', schema: { type: 'string', default: 'a' } },
        text('only_b', 'Only B', { show_if: [['mode', '=', 'b']] }),
        text('dataset', 'Dataset', { hidden: true }),
        text('never_stored', 'Never Stored'),
      ]),
    ];
    const values = { app: { mode: 'a', only_b: 'x', dataset: 'tank/x' } };
    const { ctx } = system({ query: { value: [appRow(form)] }, config: { value: values } });
    const result = await run(ctx, { app_name: 'tailscale' });
    expect(result.leaves.map((l) => l.variable)).toEqual(['app.mode']);
    expect(result.inapplicable).toBe(2);
  });

  it('spec 3: shows no value where the form cannot be read, listing each top-level key withheld', async () => {
    const values = (): Record<string, unknown> => ({ tailscale: { hostname: sentinel() }, ix_context: { app: sentinel() } });
    const cases: [Answer, string][] = [
      [{ value: [appRow(null, { version_details: undefined })] }, 'the system sent no install form for the installed version'],
      [{ value: [appRow(null, { version_details: null })] }, 'the system sent no install form for the installed version'],
      [{ value: [appRow('not a list')] }, 'the installed install form could not be read'],
      [{ value: [appRow([...tailscaleForm(), { label: 'no variable' }])] }, 'the installed install form could not be read'],
      [{ value: [appRow(null, { version_details: { schema: null } })] }, 'the installed install form could not be read'],
      [
        { fails: Object.assign(new Error(`EFAULT: ${sentinel()}`), { errname: 'EFAULT' }) },
        'app.query failed (EFAULT); what the system said is not quoted, since it can repeat settings',
      ],
    ];
    for (const [query, reason] of cases) {
      const stored = values();
      const { ctx } = system({ query, config: { value: stored } });
      const result = await run(ctx, { app_name: 'tailscale' });
      const secrets = JSON.stringify(stored).match(/SENTINEL-\d+-x9q/g) ?? [];
      expect(secrets).toHaveLength(2);
      expectAbsent(result, ...secrets);
      expect(result.form_unavailable).toBe(reason);
      expect(result.leaves).toEqual([
        { path: 'tailscale', variable: 'tailscale', value: null, withheld: 'form unreadable', set: true, cut: false },
        { path: 'ix_context', variable: 'ix_context', value: null, withheld: 'form unreadable', set: true, cut: false },
      ]);
    }
  });

  it('spec 4: shows a custom app only as service names, images and environment variable names', async () => {
    const [envValue, listValue, label, command, top] = Array.from({ length: 5 }, sentinel);
    const compose = {
      services: {
        web: {
          image: 'nginx:1.27',
          environment: { DB_PASSWORD: envValue, MODE: 'prod' },
          labels: { 'traefik.secret': label },
          command: ['serve', '--token', command],
        },
        worker: { image: 'busybox', environment: [`API_TOKEN=${listValue}`, 'BARE'] },
        sidecar: { build: '.' },
      },
      'x-secrets': top,
    };
    const { ctx } = system({
      query: { value: [appRow([], { custom_app: true })] },
      config: { value: compose },
    });
    const result = await run(ctx, { app_name: 'tailscale' });
    expectAbsent(result, envValue, listValue, label, command, top);
    expect(result).toMatchObject({ custom_app: true, form_unavailable: null, services_total: 3 });
    expect(result['services']).toEqual([
      { name: 'web', image: 'nginx:1.27', environment: ['DB_PASSWORD', 'MODE'], environment_total: 2 },
      { name: 'worker', image: 'busybox', environment: ['API_TOKEN', 'BARE'], environment_total: 2 },
      { name: 'sidecar', image: null, environment: null, environment_total: null },
    ]);
    expect(result.leaves.map((l) => [l.variable, l.withheld])).toEqual([
      ['services', 'custom app'],
      ['x-secrets', 'custom app'],
    ]);
  });

  it('spec 6: names the failed read of the values by method and code, never quoting the error', async () => {
    const echoed = sentinel();
    const reason = Object.assign(new Error(`Invalid value ${echoed}`), { errname: 'EINVAL', errno: 22 });
    const { ctx } = system({ query: { value: [appRow(tailscaleForm())] }, config: { fails: reason } });
    const failure = await run(ctx, { app_name: 'tailscale' }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const error = failure as Error;
    expect(error.message).toBe(
      'The stored settings of the application "tailscale" could not be read: app.config failed (EINVAL); ' +
        'what the system said is not quoted, since it can repeat settings',
    );
    expect(error.cause).toBeUndefined();
    expectAbsent(error.message, echoed);
  });

  it('names a failure by errno where it has no name, and says where it has neither', async () => {
    for (const [reason, code] of [
      [{ errno: 2, message: sentinel() }, 'errno 2'],
      [sentinel(), 'no error code'],
    ] as const) {
      const { ctx } = system({ query: { value: [appRow(tailscaleForm())] }, config: { fails: reason } });
      await expect(run(ctx, { app_name: 'tailscale' })).rejects.toThrow(`app.config failed (${code});`);
    }
  });

  it('refuses an app the system does not list, matched on the response, without reading its values', async () => {
    const { ctx, call } = system({ query: { value: [appRow(tailscaleForm(), { id: 'other', name: 'other' })] } });
    await expect(run(ctx, { app_name: 'tailscale' })).rejects.toThrow('The system lists no application named "tailscale"');
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses an answer that is not a list of apps, or values that are not a record', async () => {
    await expect(run(system({ query: { value: {} } }).ctx, { app_name: 'tailscale' })).rejects.toThrow(
      'could not be read',
    );
    const { ctx } = system({ query: { value: [appRow(tailscaleForm())] }, config: { value: ['x'] } });
    await expect(run(ctx, { app_name: 'tailscale' })).rejects.toThrow('did not answer with the stored settings');
  });

  it('narrows to one top-level group, by the form or the stored keys, and refuses one neither has', async () => {
    const values = { tailscale: { hostname: 'nas' }, network: { host_network: true }, ix_context: {} };
    const { ctx } = system({ query: { value: [appRow(tailscaleForm())] }, config: { value: values } });
    const network = await run(ctx, { app_name: 'tailscale', section: 'network' });
    expect(network.section).toBe('network');
    expect(network.leaves.map((l) => l.variable)).toEqual(['network.host_network']);
    const context = await run(ctx, { app_name: 'tailscale', section: 'ix_context' });
    expect(context.leaves).toEqual([
      { path: 'ix_context', variable: 'ix_context', value: null, withheld: 'not in the installed form', set: false, cut: false },
    ]);
    expect((await run(ctx, { app_name: 'tailscale', section: 'secrets' })).leaves).toEqual([]);
    await expect(run(ctx, { app_name: 'tailscale', section: 'nope' })).rejects.toThrow(
      'no top-level group "nope"; the stored groups are tailscale, network, ix_context.',
    );
  });

  it('narrows an unreadable form to the one key, and says when nothing is stored', async () => {
    const { ctx } = system({ query: { value: [appRow(null, { version_details: null })] }, config: { value: { a: 1, b: 2 } } });
    expect((await run(ctx, { app_name: 'tailscale', section: 'b' })).leaves.map((l) => l.variable)).toEqual(['b']);
    const empty = system({ query: { value: [appRow(tailscaleForm())] }, config: { value: {} } });
    await expect(run(empty.ctx, { app_name: 'tailscale', section: 'nope' })).rejects.toThrow('nothing is stored.');
  });

  it('cuts long text and caps the leaves, counting every one', async () => {
    const many = Array.from({ length: 230 }, (_, i) => `10.0.${i}.0/24`);
    const { ctx } = system({
      query: { value: [appRow(tailscaleForm())] },
      config: { value: { tailscale: { hostname: 'h'.repeat(600), advertise_routes: many }, ix_context: {} } },
    });
    const result = await run(ctx, { app_name: 'tailscale' });
    expect(at(result, 'tailscale.hostname')).toMatchObject({ value: 'h'.repeat(500), cut: true });
    expect(result).toMatchObject({ leaves_total: 232, withheld_total: 1, truncated: 32 });
    expect(result.leaves).toHaveLength(200);
  });

  it('cuts long service names, images and variable names, and caps services and names', async () => {
    const long = 'n'.repeat(510);
    const services = Object.fromEntries(
      Array.from({ length: 55 }, (_, i) => [
        i === 0 ? long : `s${i}`,
        { image: long, environment: Array.from({ length: 105 }, (_, j) => (j === 0 ? `${long}=x` : `V${j}=x`)) },
      ]),
    );
    const { ctx } = system({
      query: { value: [appRow(null, { custom_app: true })] },
      config: { value: { services } },
    });
    const result = await run(ctx, { app_name: 'tailscale' });
    const listed = result['services'] as { name: string; image: string; environment: string[]; environment_total: number }[];
    expect(result['services_total']).toBe(55);
    expect(listed).toHaveLength(50);
    expect(listed[0]).toMatchObject({ name: `${'n'.repeat(500)}…`, image: `${'n'.repeat(500)}…`, environment_total: 105 });
    expect(listed[0]?.environment).toHaveLength(100);
    expect(listed[0]?.environment[0]).toBe(`${'n'.repeat(500)}…`);
  });

  it('spec 5: over generated forms and values, shows only text a non-private question covers as one value', async () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const tree = generated(seed);
      const { ctx } = system({ query: { value: [appRow(tree.questions)] }, config: { value: tree.values } });
      const result = await run(ctx, { app_name: 'tailscale' });
      const serialized = JSON.stringify(result);
      for (const secret of tree.hidden) expect(serialized, `seed ${seed}`).not.toContain(secret);
      const strings = result.leaves.map((l) => l.value).filter((v): v is string => typeof v === 'string');
      expect(strings.every((v) => tree.showable.has(v)), `seed ${seed}`).toBe(true);
      expect(result.truncated).toBe(0);
      expect(new Set(strings), `seed ${seed}`).toEqual(tree.showable);
    }
  });

  it('reports a custom app with no services map as having none read, and a row read by name', async () => {
    const { ctx } = system({
      query: { value: [appRow(null, { id: undefined, custom_app: true })] },
      config: { value: { version: '3' } },
    });
    const result = await run(ctx, { app_name: 'tailscale' });
    expect(result).toMatchObject({ services: null, services_total: null });
    expect(result.leaves.map((l) => l.withheld)).toEqual(['custom app']);
  });
});
