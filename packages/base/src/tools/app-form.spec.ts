import { describe, expect, it } from 'vitest';
import {
  additionalStorageKinds,
  defaultRunAs,
  defaultWebPort,
  folderEntryShape,
  formGaps,
  hostNetwork,
  MAX_CHOICES,
  networkPorts,
  ownStorage,
  requiredFields,
  resourceLimits,
} from '@/tools/app-form';
import { additionalStorage, group, jellyfinForm, networkQuestion, storageQuestion } from '@/testing/app-forms';

const folderEntry = (path: string): Record<string, unknown> => ({
  type: 'host_path',
  read_only: false,
  mount_path: '/media',
  host_path_config: { acl_enable: false, path },
});

describe('formGaps', () => {
  it('finds nothing missing in a form whose required fields all have defaults', () => {
    expect(formGaps(jellyfinForm(), {})).toEqual({ secrets: [], required: [], optionalSecrets: [] });
  });

  it('checks a folder entry sent, and finds nothing missing in a complete one', () => {
    const values = { storage: { additional_storage: [folderEntry('/mnt/tank/media')] } };
    expect(formGaps(jellyfinForm(), values)).toEqual({ secrets: [], required: [], optionalSecrets: [] });
  });

  it('names a required field an entry leaves empty, by its labels, and skips the fields its type hides', () => {
    const values = { storage: { additional_storage: [{ type: 'host_path', host_path_config: { path: '/mnt/a' } }] } };
    expect(formGaps(jellyfinForm(), values).required).toEqual([
      'storage > Additional Storage > entry 1 > Mount Path',
    ]);
  });

  it('counts a required secret with no value as one the person has to choose', () => {
    const values = { storage: { additional_storage: [{ type: 'cifs', mount_path: '/m', cifs_config: { server: 's' } }] } };
    expect(formGaps(jellyfinForm(), values)).toEqual({
      secrets: ['storage > Additional Storage > entry 1 > SMB Configuration > Password'],
      required: [],
      optionalSecrets: [],
    });
  });

  it('counts an empty required secret as missing, and an optional one apart', () => {
    const form = [
      group('db', 'Database', [
        { variable: 'password', label: 'Password', schema: { type: 'string', required: true, private: true, default: '' } },
        { variable: 'token', label: 'Token', schema: { type: 'string', private: true } },
        { variable: 'seeded', label: 'Seeded', schema: { type: 'string', private: true, default: 'x' } },
      ]),
    ];
    expect(formGaps(form, {})).toEqual({ secrets: ['Database > Password'], required: [], optionalSecrets: ['Database > Token'] });
  });

  it('counts a required field with no default, and an empty one the form says may not be empty', () => {
    const form = [
      group('app', 'App', [
        { variable: 'host', label: 'Host', schema: { type: 'string', required: true } },
        { variable: 'name', label: 'Name', schema: { type: 'string', required: true, default: '', empty: false } },
        { variable: 'note', label: 'Note', schema: { type: 'string', required: true, default: '' } },
        { variable: 'extra', label: 'Extra', schema: { type: 'string' } },
      ]),
    ];
    expect(formGaps(form, {}).required).toEqual(['App > Host', 'App > Name']);
  });

  it('evaluates show_if over the siblings as sent, with each operator it reads', () => {
    const form = [
      group('g', 'G', [
        { variable: 'mode', label: 'Mode', schema: { type: 'string', default: 'a' } },
        { variable: 'eq', label: 'Eq', schema: { type: 'string', required: true, show_if: [['mode', '=', 'b']] } },
        { variable: 'ne', label: 'Ne', schema: { type: 'string', required: true, show_if: [['mode', '!=', 'a']] } },
        { variable: 'in', label: 'In', schema: { type: 'string', required: true, show_if: [['mode', 'in', ['b', 'c']]] } },
        { variable: 'nin', label: 'Nin', schema: { type: 'string', required: true, show_if: [['mode', 'nin', ['a']]] } },
      ]),
    ];
    expect(formGaps(form, {}).required).toEqual([]);
    expect(formGaps(form, { g: { mode: 'b' } }).required).toEqual(['G > Eq', 'G > Ne', 'G > In', 'G > Nin']);
  });

  it('checks a field whose show_if it cannot read, which can only find more', () => {
    const form = [
      group('g', 'G', [
        { variable: 'a', label: 'A', schema: { type: 'string', required: true, show_if: [['x', '~', 1]] } },
        { variable: 'b', label: 'B', schema: { type: 'string', required: true, show_if: [['x', 'in', 'not-a-list']] } },
        { variable: 'c', label: 'C', schema: { type: 'string', required: true, show_if: [[1, '=', 1]] } },
        { variable: 'd', label: 'D', schema: { type: 'string', required: true, show_if: 'x' } },
      ]),
    ];
    expect(formGaps(form, {}).required).toEqual(['G > A', 'G > B', 'G > C', 'G > D']);
  });

  it('skips what it cannot read as a question, and a list entry with no item schema', () => {
    const form = [
      null,
      { variable: 'v' },
      { label: 'no variable', schema: {} },
      { variable: 'list', label: 'List', schema: { type: 'list', items: [] } },
    ];
    expect(formGaps(form, { list: [{}] })).toEqual({ secrets: [], required: [], optionalSecrets: [] });
    expect(formGaps('not a list', {})).toEqual({ secrets: [], required: [], optionalSecrets: [] });
  });
});

describe('a private group', () => {
  it('makes everything in it a secret, in a dict or a list entry', () => {
    const host = { variable: 'host', label: 'Host', schema: { type: 'string', required: true } };
    const entry = (isPrivate: boolean) => ({ variable: 'e', label: 'E', schema: { type: 'dict', private: isPrivate, attrs: [host] } });
    const list = (isPrivate: boolean) => ({ variable: 'l', label: 'L', schema: { type: 'list', default: [{}], items: [entry(isPrivate)] } });
    const secretDict = { variable: 'd', label: 'D', schema: { type: 'dict', private: true, attrs: [host] } };
    const form = [secretDict, list(true)];
    expect(formGaps(form, {})).toEqual({ secrets: ['D > Host', 'L > entry 1 > Host'], required: [], optionalSecrets: [] });
    expect(requiredFields(form)).toEqual([]);
    expect(requiredFields([list(false)])).toMatchObject([{ field: 'L > entry 1 > Host', slot: 'l.0.host' }]);
  });
});

describe('requiredFields', () => {
  const read = (schema: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    requiredFields([group('app', 'App', [{ variable: 'f', label: 'F', ...extra, schema: { required: true, ...schema } }])]);
  const unstated = {
    field: 'App > F',
    slot: 'app.f',
    description: null,
    type: null,
    choices: null,
    choices_total: null,
    min: null,
    max: null,
    min_length: null,
    max_length: null,
    valid_chars: null,
  };

  it('reports what the form says a value must be, and null for what it does not say', () => {
    expect(read({})).toEqual([unstated]);
    expect(read({ type: 'int', min: 1, max: 9 }, { description: 'How many.' })).toEqual([
      { ...unstated, description: 'How many.', type: 'int', min: 1, max: 9 },
    ]);
    expect(read({ type: 'string', min_length: 2, max_length: 8, valid_chars: '^[a-z]+$' })).toEqual([
      { ...unstated, type: 'string', min_length: 2, max_length: 8, valid_chars: '^[a-z]+$' },
    ]);
  });

  it('lists the choices, keeping one it cannot read as nulls, and counts the ones past the cap', () => {
    expect(read({ type: 'string', enum: [{ value: 'a', description: 'A' }, { value: 2 }, { value: {} }, 'x'] })).toMatchObject([
      {
        choices: [
          { value: 'a', description: 'A' },
          { value: 2, description: null },
          { value: null, description: null },
          { value: null, description: null },
        ],
        choices_total: 4,
      },
    ]);
    const many = Array.from({ length: MAX_CHOICES + 1 }, (_, i) => ({ value: `z${i}`, description: '' }));
    const [field] = read({ type: 'string', enum: many });
    expect(field?.choices).toHaveLength(MAX_CHOICES);
    expect(field?.choices_total).toBe(MAX_CHOICES + 1);
  });

  it('never lists a secret', () => {
    expect(read({ type: 'string', private: true, min_length: 8 })).toEqual([]);
  });
});

describe('networkPorts', () => {
  const ports = (...attrs: unknown[]) => networkPorts([group('network', '', attrs)]);
  const bound = (mode: Record<string, unknown>, extra: unknown[] = []) => ({
    variable: 'dht_port',
    label: 'DHT Port',
    schema: {
      type: 'dict',
      attrs: [
        { variable: 'bind_mode', label: 'Bind', schema: { type: 'string', ...mode } },
        { variable: 'port_number', label: 'Port', schema: { type: 'int', default: 7359, show_if: [['bind_mode', '=', 'published']] } },
        ...extra,
      ],
    },
  });
  const slot = { slot: 'dht_port', label: 'DHT Port', default_port: 7359, protocol: null };

  it('reads a port with a bind mode, published only where that is the default', () => {
    expect(ports(bound({ default: 'published' }))).toEqual([{ ...slot, published_by_default: true }]);
    expect(ports(bound({ default: 'exposed' }))).toEqual([{ ...slot, published_by_default: false }]);
    expect(ports(bound({ default: '' }))).toEqual([{ ...slot, published_by_default: false }]);
    expect(ports(bound({}))).toEqual([{ ...slot, published_by_default: null }]);
  });

  it('reads the protocol only where the form states one', () => {
    const protocol = { variable: 'protocol', label: 'Protocol', schema: { type: 'string', default: 'udp' } };
    expect(ports(bound({ default: 'published' }, [protocol]))).toMatchObject([{ protocol: 'udp' }]);
  });

  it('reads a numeric port and one with no bind mode, and no other number', () => {
    const plain = { variable: 'p', label: 'P', schema: { type: 'dict', attrs: [{ variable: 'port_number', schema: { type: 'int' } }] } };
    expect(
      ports(
        { variable: 'web_port', label: 'Web', schema: { type: 'int', default: 8080 } },
        { variable: 'mtu', label: 'MTU', schema: { type: 'int', default: 1500 } },
        { variable: 'support', label: 'S', schema: { type: 'int', default: 1 } },
        plain,
      ),
    ).toEqual([
      { slot: 'web_port', label: 'Web', default_port: 8080, published_by_default: true, protocol: null },
      { slot: 'p', label: 'P', default_port: null, published_by_default: null, protocol: null },
    ]);
  });

  it('does not call a port with no default number published', () => {
    const unnumbered = (...modes: unknown[]) => ({
      variable: 'p',
      label: 'P',
      schema: { type: 'dict', attrs: [...modes, { variable: 'port_number', schema: { type: 'int' } }] },
    });
    const mode = (value: string) => ({ variable: 'bind_mode', schema: { type: 'string', default: value } });
    const metrics = { variable: 'metrics_port', label: 'M', schema: { type: 'int' } };
    expect(ports(metrics)).toMatchObject([{ default_port: null, published_by_default: null }]);
    expect(ports(unnumbered(mode('published')))).toMatchObject([{ default_port: null, published_by_default: null }]);
    expect(ports(unnumbered(mode('exposed')))).toMatchObject([{ default_port: null, published_by_default: false }]);
  });

  it("does not call a port published where its own fields' defaults hide the number", () => {
    const when = [['enabled', '=', true]];
    const switched = (enabled: boolean, number: Record<string, unknown>, ...modes: unknown[]) => ({
      variable: 'web_port',
      label: 'Web',
      schema: {
        type: 'dict',
        attrs: [
          { variable: 'enabled', schema: { type: 'boolean', default: enabled } },
          ...modes,
          { variable: 'port_number', schema: { type: 'int', default: 8080, ...number } },
        ],
      },
    });
    const published = { variable: 'bind_mode', schema: { type: 'string', default: 'published' } };
    const conditional = { variable: 'bind_mode', schema: { ...published.schema, show_if: when } };
    const reading = (port: unknown) => ports(port).map((row) => [row.default_port, row.published_by_default]);

    expect(reading(switched(false, { show_if: when }))).toEqual([[8080, false]]);
    expect(reading(switched(true, { show_if: when }))).toEqual([[8080, true]]);
    expect(reading(switched(false, { show_if: when }, published))).toEqual([[8080, false]]);
    expect(reading(switched(false, { show_if: when }, conditional))).toEqual([[8080, false]]);
    // The bind mode is left out, so what the app does with its number is not established.
    expect(reading(switched(false, {}, conditional))).toEqual([[8080, null]]);
    expect(defaultWebPort([group('network', '', [switched(false, { show_if: when })])])).toBeNull();
  });

  it('keeps a port host networking hides as unpublished, finds a nested one, and leaves out a hidden one', () => {
    const host = { variable: 'host_network', label: 'H', schema: { type: 'boolean', default: true } };
    const web = { variable: 'web_port', label: 'Web', schema: { type: 'int', default: 80 } };
    const nested = { variable: 'ports', label: 'Ports', schema: { type: 'dict', show_if: [['host_network', '=', false]], attrs: [web] } };
    const hidden = { variable: 'old_port', label: 'Old', schema: { type: 'int', default: 1, hidden: true } };
    expect(ports(host, nested, hidden)).toEqual([
      { slot: 'ports.web_port', label: 'Web', default_port: 80, published_by_default: false, protocol: null },
    ]);
    expect(networkPorts([])).toEqual([]);
  });
});

describe('hostNetwork', () => {
  const read = (schema: Record<string, unknown>) =>
    hostNetwork([group('network', '', [{ variable: 'host_network', label: 'Host Network', schema }])]);

  it('reads whether it is offered and on by default', () => {
    expect(hostNetwork(jellyfinForm())).toEqual({ offered: true, default: false });
    expect(read({ type: 'boolean', default: true })).toEqual({ offered: true, default: true });
    expect(read({ type: 'boolean' })).toEqual({ offered: true, default: null });
    expect(read({ type: 'boolean', default: true, hidden: true })).toEqual({ offered: false, default: true });
    expect(hostNetwork([])).toEqual({ offered: false, default: null });
  });
});

describe('resourceLimits', () => {
  it('reads each limit as the form words it, a number or text, and null for one it lacks', () => {
    expect(resourceLimits(jellyfinForm())).toEqual({
      cpus: { label: 'CPUs', description: 'CPUs limit.', default: 2 },
      memory: { label: 'Memory (in MB)', description: 'Memory limit.', default: 4096 },
    });
    const text = [
      group('resources', '', [group('limits', '', [{ variable: 'cpus', label: 'CPUs', schema: { type: 'string', default: '1.5' } }])]),
    ];
    expect(resourceLimits(text)).toEqual({ cpus: { label: 'CPUs', description: null, default: '1.5' }, memory: null });
    expect(resourceLimits([])).toEqual({ cpus: null, memory: null });
  });
});

describe('defaultWebPort', () => {
  it('reads the published port of a dict web_port', () => {
    expect(defaultWebPort(jellyfinForm())).toBe(30013);
  });

  it('reads a numeric web_port', () => {
    const form = [group('network', '', [{ variable: 'web_port', label: 'Port', schema: { type: 'int', default: 8080 } }])];
    expect(defaultWebPort(form)).toBe(8080);
  });

  it('answers null where no port is published or none is stated', () => {
    const hostNetwork = group('network', '', [
      { variable: 'host_network', label: 'Host Network', schema: { type: 'boolean', default: true } },
      networkQuestion.schema.attrs[1],
    ]);
    expect(defaultWebPort([hostNetwork])).toBeNull();
    expect(defaultWebPort([])).toBeNull();
    const notNumber = [group('network', '', [{ variable: 'web_port', label: 'Port', schema: { type: 'int', default: '80' } }])];
    expect(defaultWebPort(notNumber)).toBeNull();
  });
});

describe('defaultRunAs', () => {
  it('reads the user and group ids, and null where the form has no run_as', () => {
    expect(defaultRunAs(jellyfinForm())).toEqual({ user: 568, group: 568 });
    expect(defaultRunAs([])).toBeNull();
  });
});

describe('ownStorage', () => {
  it("names each of the app's own storage entries, its default kind and the kinds it offers, not the additional list", () => {
    const kinds = ['host_path', 'ix_volume', 'temporary'];
    expect(ownStorage(jellyfinForm())).toEqual([
      { slot: 'config', label: 'Jellyfin Config Storage', type: 'ix_volume', kinds },
      { slot: 'cache', label: 'Jellyfin Cache Storage', type: 'ix_volume', kinds },
      { slot: 'transcodes', label: 'Jellyfin Transcode Storage', type: 'temporary', kinds },
    ]);
    expect(ownStorage([])).toEqual([]);
  });

  it('answers null kinds where the type field states no choices or is missing', () => {
    const entry = (attrs: unknown[]): unknown[] => [group('storage', '', [group('data', 'Data', attrs)])];
    expect(ownStorage(entry([{ variable: 'type', label: 'Type', schema: { type: 'string', default: 'x' } }]))).toEqual([
      { slot: 'data', label: 'Data', type: 'x', kinds: null },
    ]);
    expect(ownStorage(entry([]))).toEqual([{ slot: 'data', label: 'Data', type: null, kinds: null }]);
  });
});

describe('additionalStorageKinds', () => {
  it('reads the kinds an additional storage entry can be', () => {
    expect(additionalStorageKinds(jellyfinForm())).toEqual(['host_path', 'ix_volume', 'cifs']);
  });

  it('answers null where the form has no additional storage list, or its entry states no kinds', () => {
    expect(additionalStorageKinds([storageQuestion([])])).toBeNull();
    expect(additionalStorageKinds([])).toBeNull();
    const untyped = { ...additionalStorage, schema: { ...additionalStorage.schema, items: [group('entry', 'Entry', [])] } };
    expect(additionalStorageKinds([storageQuestion([untyped])])).toBeNull();
  });
});

describe('folderEntryShape', () => {
  it('reads an additional storage list that takes a host path, and which optional fields it has', () => {
    expect(folderEntryShape(jellyfinForm())).toEqual({ readOnly: true, aclEnable: true, acl: true });
  });

  it('answers null where the list is missing or its entry cannot take a host path', () => {
    expect(folderEntryShape([storageQuestion([])])).toBeNull();
    const entry = additionalStorage.schema.items[0];
    const without = (variable: string): unknown[] => [
      storageQuestion([
        {
          ...additionalStorage,
          schema: {
            ...additionalStorage.schema,
            items: [
              { ...entry, schema: { ...entry.schema, attrs: entry.schema.attrs.filter((a) => a.variable !== variable) } },
            ],
          },
        },
      ]),
    ];
    expect(folderEntryShape(without('mount_path'))).toBeNull();
    expect(folderEntryShape(without('host_path_config'))).toBeNull();
    expect(folderEntryShape(without('type'))).toBeNull();
    expect(folderEntryShape(without('read_only'))).toEqual({ readOnly: false, aclEnable: true, acl: true });
  });

  it('takes an ACL grant only where host_path_config has acl_enable and an acl dict referring to normalize/acl', () => {
    const entry = additionalStorage.schema.items[0];
    const config = entry.schema.attrs.find((a) => a.variable === 'host_path_config') as { schema: { attrs: { variable: string; schema: Record<string, unknown> }[] } };
    const withConfig = (attrs: unknown[]): unknown[] => [
      storageQuestion([
        {
          ...additionalStorage,
          schema: {
            ...additionalStorage.schema,
            items: [
              {
                ...entry,
                schema: {
                  ...entry.schema,
                  attrs: entry.schema.attrs.map((a) =>
                    a.variable === 'host_path_config' ? { ...a, schema: { ...(a.schema as Record<string, unknown>), attrs } } : a,
                  ),
                },
              },
            ],
          },
        },
      ]),
    ];
    const [aclEnable, acl, path] = config.schema.attrs as [unknown, { variable: string; schema: Record<string, unknown> }, unknown];
    expect(folderEntryShape(withConfig([aclEnable, path]))).toMatchObject({ aclEnable: true, acl: false });
    expect(folderEntryShape(withConfig([acl, path]))).toMatchObject({ aclEnable: false, acl: false });
    const noRef = { ...acl, schema: { ...acl.schema, $ref: [] } };
    expect(folderEntryShape(withConfig([aclEnable, noRef, path]))).toMatchObject({ acl: false });
    const notDict = { ...acl, schema: { ...acl.schema, type: 'string' } };
    expect(folderEntryShape(withConfig([aclEnable, notDict, path]))).toMatchObject({ acl: false });
    const refText = { ...acl, schema: { ...acl.schema, $ref: 'normalize/acl' } };
    expect(folderEntryShape(withConfig([aclEnable, refText, path]))).toMatchObject({ acl: false });
  });
});
