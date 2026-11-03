import { describe, expect, it } from 'vitest';
import {
  additionalStorageKinds,
  defaultRunAs,
  defaultWebPort,
  folderEntryShape,
  formGaps,
  ownStorage,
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
      { label: 'Jellyfin Config Storage', type: 'ix_volume', kinds },
      { label: 'Jellyfin Cache Storage', type: 'ix_volume', kinds },
      { label: 'Jellyfin Transcode Storage', type: 'temporary', kinds },
    ]);
    expect(ownStorage([])).toEqual([]);
  });

  it('answers null kinds where the type field states no choices or is missing', () => {
    const entry = (attrs: unknown[]): unknown[] => [group('storage', '', [group('data', 'Data', attrs)])];
    expect(ownStorage(entry([{ variable: 'type', label: 'Type', schema: { type: 'string', default: 'x' } }]))).toEqual([
      { label: 'Data', type: 'x', kinds: null },
    ]);
    expect(ownStorage(entry([]))).toEqual([{ label: 'Data', type: null, kinds: null }]);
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
