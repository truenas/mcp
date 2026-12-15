import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Role } from '@truenas/mcp-base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addSystemsToFile,
  appendSystemToFile,
  configRoleMapper,
  defaultConfigPath,
  listingRole,
  loadConfig,
  parseConfig,
  recordKeyIds,
  resolveConfigPath,
  systemsInFile,
  type ServerConfig,
} from '@/config';

const system = { name: 'a', host: 'a.local', username: 'admin', apiKey: 'k' };

describe('parseConfig', () => {
  it('accepts the single-host form', () => {
    const config = parseConfig(JSON.stringify({ systems: [system] }));
    expect(config.systems).toEqual([
      { name: 'a', hostnames: ['a.local'], username: 'admin', apiKey: 'k' },
    ]);
    expect(config.auditLog).toBeUndefined();
  });

  it('accepts the hostnames form and optional uuid', () => {
    const config = parseConfig(
      JSON.stringify({
        systems: [
          { name: 'a', hostnames: ['a.local', 'a.fallback'], username: 'admin', apiKey: 'k', uuid: 'u1' },
        ],
      }),
    );
    expect(config.systems[0].hostnames).toEqual(['a.local', 'a.fallback']);
    expect(config.systems[0].uuid).toBe('u1');
  });

  it("accepts a system's allowSelfSigned", () => {
    const config = parseConfig(
      JSON.stringify({ systems: [{ ...system, allowSelfSigned: true }, { ...system, name: 'b', host: 'b.local' }] }),
    );
    expect(config.systems.map((entry) => entry.allowSelfSigned)).toEqual([true, undefined]);
  });

  it('refuses the top-level allowSelfSigned: true, saying to set it on each system', () => {
    expect(() => parseConfig(JSON.stringify({ systems: [system], allowSelfSigned: true }))).toThrow(
      'config: the top-level "allowSelfSigned" is no longer supported, since it turned certificate ' +
        'checks off for the whole process. Remove it, and set "allowSelfSigned": true on each system ' +
        'in "systems" that needs it',
    );
  });

  it('refuses any other top-level allowSelfSigned, saying only to delete it', () => {
    for (const value of [false, 'yes', null]) {
      let message = '';
      try {
        parseConfig(JSON.stringify({ systems: [], allowSelfSigned: value }));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe(
        'config: the top-level "allowSelfSigned" is no longer supported, and only true ever had an ' +
          'effect, so this one changed nothing. Delete the line',
      );
    }
  });

  it('refuses a system that both pins its certificate and allows any', () => {
    expect(() =>
      parseConfig(
        JSON.stringify({ systems: [{ ...system, tlsFingerprint: 'ab'.repeat(32), allowSelfSigned: true }] }),
      ),
    ).toThrow(
      'config: systems[0] sets both "tlsFingerprint" and "allowSelfSigned": true. Keep "tlsFingerprint" ' +
        'to accept only that certificate, or remove it to accept any',
    );
    const config = parseConfig(
      JSON.stringify({ systems: [{ ...system, tlsFingerprint: 'ab'.repeat(32), allowSelfSigned: false }] }),
    );
    expect(config.systems[0].allowSelfSigned).toBe(false);
  });

  it('refuses one host pinned by one system and allowed any certificate by another', () => {
    const systems = [
      { ...system, tlsFingerprint: 'ab'.repeat(32) },
      { ...system, name: 'b', allowSelfSigned: true },
    ];
    expect(() => parseConfig(JSON.stringify({ systems }))).toThrow(
      'config: "a" and "b" check the certificate of a.local:443 differently',
    );
  });

  it('accepts a pinned certificate fingerprint and normalizes it', () => {
    const hex = 'ab'.repeat(32);
    const config = parseConfig(JSON.stringify({ systems: [{ ...system, tlsFingerprint: hex }] }));
    expect(config.systems[0].tlsFingerprint).toBe(Array(32).fill('AB').join(':'));
  });

  it('refuses a fingerprint that is not SHA-256, or a host its check cannot cover', () => {
    expect(() =>
      parseConfig(JSON.stringify({ systems: [{ ...system, tlsFingerprint: 'AB:CD' }] })),
    ).toThrow('config: systems[0].tlsFingerprint must be a SHA-256 fingerprint');
    for (const check of [{ tlsFingerprint: 'ab'.repeat(32) }, { allowSelfSigned: true }]) {
      expect(() =>
        parseConfig(JSON.stringify({ systems: [{ ...system, host: 'a b', ...check }] })),
      ).toThrow('config: systems[0]: "a b" is not a host[:port] a certificate can be checked for');
    }
  });

  it('refuses two systems pinning one host to different certificates', () => {
    const systems = [
      { ...system, tlsFingerprint: 'ab'.repeat(32) },
      { ...system, name: 'b', tlsFingerprint: 'cd'.repeat(32) },
    ];
    expect(() => parseConfig(JSON.stringify({ systems }))).toThrow(
      'config: "a" and "b" pin different certificates for a.local:443',
    );
  });

  it('accepts requireElicitation and rejects non-boolean values', () => {
    const config = parseConfig(JSON.stringify({ systems: [system], requireElicitation: true }));
    expect(config.requireElicitation).toBe(true);
    expect(() =>
      parseConfig(JSON.stringify({ systems: [system], requireElicitation: 'yes' })),
    ).toThrow(/requireElicitation must be a boolean/);
  });

  it('accepts readOnly for the server and for one system', () => {
    const config = parseConfig(
      JSON.stringify({ systems: [{ ...system, readOnly: true }, { ...system, name: 'b' }], readOnly: false }),
    );
    expect(config.readOnly).toBe(false);
    expect(config.systems.map((entry) => entry.readOnly)).toEqual([true, undefined]);
  });

  it('accepts a tools allowlist of catalog tool names', () => {
    const config = parseConfig(
      JSON.stringify({ systems: [system], tools: ['system_info', 'dataset_create'] }),
    );
    expect(config.tools).toEqual(['system_info', 'dataset_create']);
    expect(parseConfig(JSON.stringify({ systems: [system], tools: ['new_nas'] })).tools).toEqual(['new_nas']);
  });

  it('accepts an empty systems list, so a first system can be added with new_nas', () => {
    expect(parseConfig('{"systems":[]}').systems).toEqual([]);
  });

  it('expands ~ in auditLog', () => {
    const config = parseConfig(JSON.stringify({ systems: [system], auditLog: '~/audit.jsonl' }));
    expect(config.auditLog).toBe(join(homedir(), 'audit.jsonl'));
  });

  it.each([
    ['not JSON at all', 'nope{', /not valid JSON/],
    ['a non-object root', '[]', /must be a JSON object/],
    ['a missing systems list', '{}', /"systems" must be an array/],
    ['a systems list that is not an array', '{"systems":{}}', /"systems" must be an array/],
    [
      'both host and hostnames',
      JSON.stringify({ systems: [{ ...system, hostnames: ['x'] }] }),
      /exactly one of "host"/,
    ],
    [
      'neither host nor hostnames',
      JSON.stringify({ systems: [{ name: 'a', username: 'admin', apiKey: 'k' }] }),
      /exactly one of "host"/,
    ],
    [
      'neither apiKey nor apiKeyEnv',
      JSON.stringify({ systems: [{ name: 'a', host: 'h', username: 'admin' }] }),
      /systems\[0\] must have exactly one of "apiKey" \(the key\) or "apiKeyEnv"/,
    ],
    [
      'both apiKey and apiKeyEnv',
      JSON.stringify({ systems: [{ ...system, apiKeyEnv: 'NAS_KEY' }] }),
      /systems\[0\] must have exactly one of "apiKey" \(the key\) or "apiKeyEnv"/,
    ],
    [
      'an empty apiKey',
      JSON.stringify({ systems: [{ ...system, apiKey: '' }] }),
      /apiKey must be a non-empty string/,
    ],
    [
      'unknown system keys (typo protection)',
      JSON.stringify({ systems: [{ ...system, apikey: 'oops' }] }),
      /unknown key\(s\): apikey/,
    ],
    [
      'unknown root keys',
      JSON.stringify({ systems: [system], audit_log: 'x' }),
      /unknown key\(s\): audit_log/,
    ],
    [
      "a non-boolean system's allowSelfSigned",
      JSON.stringify({ systems: [{ ...system, allowSelfSigned: 'yes' }] }),
      /systems\[0\]\.allowSelfSigned must be a boolean/,
    ],
    [
      'a non-boolean readOnly',
      JSON.stringify({ systems: [system], readOnly: 'yes' }),
      /: readOnly must be a boolean/,
    ],
    [
      "a non-boolean system's readOnly",
      JSON.stringify({ systems: [{ ...system, readOnly: 1 }] }),
      /systems\[0\]\.readOnly must be a boolean/,
    ],
    [
      'an empty tools allowlist',
      JSON.stringify({ systems: [system], tools: [] }),
      /tools must be a non-empty array of tool names/,
    ],
    [
      'a tools allowlist that is not an array',
      JSON.stringify({ systems: [system], tools: 'pool_list' }),
      /tools must be a non-empty array of tool names/,
    ],
    [
      'a non-string tool name',
      JSON.stringify({ systems: [system], tools: [3] }),
      /tools\[0\] must be a non-empty string/,
    ],
    [
      'unknown tool names',
      JSON.stringify({ systems: [system], tools: ['system_info', 'pool_lsit', 'nope'] }),
      /tools names unknown tool\(s\): pool_lsit, nope/,
    ],
  ])('rejects %s', (_label, text, message) => {
    expect(() => parseConfig(text)).toThrow(message);
  });

  it('prefixes errors with the source label', () => {
    expect(() => parseConfig('{}', '/etc/tn.json')).toThrow(/^\/etc\/tn\.json/);
  });
});

describe('parseConfig — apiKeyEnv', () => {
  const fromEnv = { name: 'b', host: 'b.local', username: 'admin', apiKeyEnv: 'NAS_B_KEY' };
  const text = JSON.stringify({ systems: [system, fromEnv] });

  it('reads the key from the variable the entry names, beside a key the file holds', () => {
    const config = parseConfig(text, 'config', { NAS_B_KEY: 's3cret-b' });
    expect(config.systems).toEqual([
      { name: 'a', hostnames: ['a.local'], username: 'admin', apiKey: 'k' },
      { name: 'b', hostnames: ['b.local'], username: 'admin', apiKey: 's3cret-b', apiKeyEnv: 'NAS_B_KEY' },
    ]);
  });

  it('reads the process environment by default', () => {
    vi.stubEnv('NAS_B_KEY', 'from-process');
    try {
      expect(parseConfig(text).systems[1]?.apiKey).toBe('from-process');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['unset', {}],
    ['empty', { NAS_B_KEY: '' }],
  ])('refuses a variable that is %s, naming the system and the variable', (_case, env) => {
    expect(() => parseConfig(text, '/etc/tn.json', env)).toThrow(
      '/etc/tn.json: systems[1]: the API key of "b" is read from the environment variable NAS_B_KEY, ' +
        "which is unset or empty — set it in the server's environment",
    );
  });

  it('refuses a value no variable can be named, without quoting it', () => {
    const key = '1-AbCdEf0123456789';
    const bad = JSON.stringify({ systems: [{ ...fromEnv, apiKeyEnv: key }] });
    let message = '';
    try {
      parseConfig(bad, 'config', {});
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/systems\[0\]\.apiKeyEnv must be an environment variable name/);
    expect(message).not.toContain(key);
  });

  it('is read by a server that starts no process, so no child inherits a key variable', () => {
    const src = new URL('.', import.meta.url);
    const sources = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'),
    );
    expect(sources).toContain('run.ts');
    for (const name of sources) {
      expect(readFileSync(new URL(name, src), 'utf8'), name).not.toMatch(
        /child_process|worker_threads|node:cluster|['"]cluster['"]/,
      );
    }
  });

  it('checks only the shape, connecting nothing, when given no environment', () => {
    expect(parseConfig(text, 'config', false).systems[1]).toMatchObject({ apiKey: '', apiKeyEnv: 'NAS_B_KEY' });
  });
});

describe('configRoleMapper and listingRole', () => {
  const two = (overrides: Partial<ServerConfig> = {}, bReadOnly?: boolean): ServerConfig => ({
    systems: [
      { name: 'a', hostnames: ['a'], username: 'u', apiKey: 'k' },
      { name: 'b', hostnames: ['b'], username: 'u', apiKey: 'k', ...(bReadOnly ? { readOnly: true } : {}) },
    ],
    ...overrides,
  });

  it('gives every system Full and lists for Full by default', async () => {
    const mapper = configRoleMapper(two());
    expect(await mapper.roleFor('a')).toBe(Role.Full);
    expect(await mapper.roleFor('b')).toBe(Role.Full);
    expect(listingRole(two())).toBe(Role.Full);
  });

  it('makes every system read-only under the server-wide setting', async () => {
    const mapper = configRoleMapper(two({ readOnly: true }));
    expect(await mapper.roleFor('a')).toBe(Role.ReadOnly);
    expect(await mapper.roleFor('b')).toBe(Role.ReadOnly);
    expect(listingRole(two({ readOnly: true }))).toBe(Role.ReadOnly);
  });

  it('makes one system read-only and still lists for Full while another is not', async () => {
    const mapper = configRoleMapper(two({}, true));
    expect(await mapper.roleFor('a')).toBe(Role.Full);
    expect(await mapper.roleFor('b')).toBe(Role.ReadOnly);
    expect(listingRole(two({}, true))).toBe(Role.Full);
  });

  it('makes a read-only system added after it was built read-only, as new_nas adds one', async () => {
    const config: ServerConfig = { systems: [] };
    const mapper = configRoleMapper(config);
    config.systems.push({ name: 'c', hostnames: ['c'], username: 'u', apiKey: 'k', readOnly: true });
    expect(await mapper.roleFor('c')).toBe(Role.ReadOnly);
  });

  it('lists for ReadOnly when every system is read-only on its own', () => {
    const config = two({}, true);
    config.systems[0].readOnly = true;
    expect(listingRole(config)).toBe(Role.ReadOnly);
  });

  it('lists for Full with no systems, so new_nas is offered, unless the config is read-only', () => {
    expect(listingRole({ systems: [] })).toBe(Role.Full);
    expect(listingRole({ systems: [], readOnly: true })).toBe(Role.ReadOnly);
  });
});

describe('resolveConfigPath', () => {
  it('prefers the flag over the environment over the default', () => {
    const env = { TRUENAS_MCP_CONFIG: '/from-env.json' };
    expect(resolveConfigPath('/from-flag.json', env)).toBe('/from-flag.json');
    expect(resolveConfigPath(undefined, env)).toBe('/from-env.json');
    expect(resolveConfigPath(undefined, {})).toBe(defaultConfigPath());
  });

  it('expands ~ in the resolved path', () => {
    expect(resolveConfigPath('~/tn.json', {})).toBe(join(homedir(), 'tn.json'));
  });
});

describe('loadConfig', () => {
  let dir: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads and parses a config file', () => {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-'));
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ systems: [system] }), { mode: 0o600 });
    expect(loadConfig(path).systems).toHaveLength(1);
  });

  it('reads apiKeyEnv from the environment it is given', () => {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-'));
    const path = join(dir, 'config.json');
    const entry = { name: 'a', host: 'a.local', username: 'admin', apiKeyEnv: 'NAS_A_KEY' };
    writeFileSync(path, JSON.stringify({ systems: [entry] }), { mode: 0o600 });
    expect(loadConfig(path, { NAS_A_KEY: 'k-env' }).systems[0]?.apiKey).toBe('k-env');
    expect(() => loadConfig(path, {})).toThrow(/environment variable NAS_A_KEY, which is unset/);
  });

  it('explains a missing file', () => {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-'));
    expect(() => loadConfig(join(dir, 'nope.json'))).toThrow(/Config file not found at .*nope\.json/);
    // It names both ways to create one: init, and an empty config for new_nas.
    expect(() => loadConfig(join(dir, 'nope.json'))).toThrow(/"truenas-mcp init"/);
    expect(() => loadConfig(join(dir, 'nope.json'))).toThrow('{ "systems": [] }');
  });

  it('warns when the file is readable by other users, and only then', () => {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const broad = join(dir, 'broad.json');
      writeFileSync(broad, JSON.stringify({ systems: [system] }), { mode: 0o644 });
      loadConfig(broad);
      expect(spy).toHaveBeenCalledWith(expect.stringContaining(`chmod 600 ${broad}`));

      spy.mockClear();
      const tight = join(dir, 'tight.json');
      writeFileSync(tight, JSON.stringify({ systems: [system] }), { mode: 0o600 });
      loadConfig(tight);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('appendSystemToFile', () => {
  let dir: string;
  const added = { name: 'b', host: 'b.local', username: 'admin', apiKey: 'k2' };

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function file(content: unknown, mode = 0o644): string {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-append-'));
    const path = join(dir, 'config.json');
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
    chmodSync(path, mode);
    return path;
  }

  it('adds the system after the others, keeping every other key, mode 600', () => {
    const path = file({ systems: [system], auditLog: '/tmp/a.jsonl', readOnly: false });
    expect(systemsInFile(path).names).toEqual(['a']);
    appendSystemToFile(path, added);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      systems: [system, added],
      auditLog: '/tmp/a.jsonl',
      readOnly: false,
    });
    expect(systemsInFile(path).names).toEqual(['a', 'b']);
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dir)).toEqual(['config.json']);
  });

  it('adds the first system to a config that has none', () => {
    const path = file({ systems: [] });
    expect(systemsInFile(path).names).toEqual([]);
    appendSystemToFile(path, added);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ systems: [added] });
  });

  it('adds a system whose key is in a variable this process does not have', () => {
    const path = file({ systems: [system] });
    const fromEnv = { name: 'b', host: 'b.local', username: 'admin', apiKeyEnv: 'UNSET_HERE_KEY' };
    appendSystemToFile(path, fromEnv);
    expect(systemsInFile(path).names).toEqual(['a', 'b']);
  });

  it('writes the file a symlink points at, leaving the link', () => {
    if (process.platform === 'win32') return;
    const target = file({ systems: [system] });
    const link = join(dir, 'link.json');
    symlinkSync(target, link);
    appendSystemToFile(link, added);
    expect(systemsInFile(target).names).toEqual(['a', 'b']);
    expect(readFileSync(link, 'utf8')).toBe(readFileSync(target, 'utf8'));
  });

  it.each([
    ['a name the file already has', { systems: [system] }, { ...added, name: 'a' }, /already has a system named "a"/],
    ['a file that does not parse', '{', added, /is not valid JSON/],
    ['an entry the parser refuses', { systems: [system] }, { name: 'b' }, /systems\[1\] must have exactly one of/],
  ])('refuses %s, leaving the file as it was', (_case, content, entry, message) => {
    const path = file(content);
    const before = readFileSync(path, 'utf8');
    expect(() => appendSystemToFile(path, entry)).toThrow(message);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(readdirSync(dir)).toEqual(['config.json']);
  });

  it('refuses a file that is not there', () => {
    const path = file({ systems: [system] });
    rmSync(path);
    expect(() => appendSystemToFile(path, added)).toThrow(/ENOENT/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('leaves no temporary file behind when the write fails', () => {
    // Root writes into a read-only directory anyway.
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const path = file({ systems: [system] });
    chmodSync(dir, 0o500);
    try {
      expect(() => appendSystemToFile(path, added)).toThrow(/EACCES/);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(readdirSync(dir)).toEqual(['config.json']);
    expect(systemsInFile(path).names).toEqual(['a']);
  });
});

describe('addSystemsToFile', () => {
  let dir: string;
  const c = { name: 'c', host: 'c.local', username: 'admin', apiKey: 'k3' };

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function file(content: unknown): string {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-add-'));
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify(content));
    return path;
  }

  it('puts each system in place of the one it replaces, adds the rest after, and keeps the others', () => {
    const b = { name: 'b', host: 'b.local', username: 'admin', apiKey: 'k2' };
    const path = file({ systems: [system, b], tools: ['system_info'] });
    const again = { name: 'a2', host: '10.0.0.5', username: 'admin', apiKey: 'k4' };
    addSystemsToFile(path, [{ entry: c }, { entry: again, replaces: 'a' }], 'laptop');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      clientName: 'laptop',
      systems: [again, b, c],
      tools: ['system_info'],
    });
  });

  it('lets a system take the name of the one it replaces', () => {
    const path = file({ systems: [system] });
    addSystemsToFile(path, [{ entry: { ...c, name: 'a' }, replaces: 'a' }]);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ systems: [{ ...c, name: 'a' }] });
  });

  it.each([
    ['a system the file no longer has', [{ entry: c, replaces: 'gone' }], /no longer has the system "gone" to replace/],
    ['a name a system it keeps has', [{ entry: { ...c, name: 'a' } }], /already has a system named "a"/],
  ])('refuses to replace %s, leaving the file as it was', (_case, added, message) => {
    const path = file({ systems: [system] });
    const before = readFileSync(path, 'utf8');
    expect(() => addSystemsToFile(path, added)).toThrow(message);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });
});

describe('clientName and apiKeyId', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it('reads both', () => {
    const config = parseConfig(JSON.stringify({ clientName: 'laptop', systems: [{ ...system, apiKeyId: 3 }] }));
    expect(config.clientName).toBe('laptop');
    expect(config.systems[0]?.apiKeyId).toBe(3);
  });

  it.each([0, -1, 1.5, '3', null])('refuses an apiKeyId of %j', (apiKeyId) => {
    expect(() => parseConfig(JSON.stringify({ systems: [{ ...system, apiKeyId }] }))).toThrow(
      'config: systems[0].apiKeyId must be a positive integer',
    );
  });

  it('refuses an empty clientName', () => {
    expect(() => parseConfig(JSON.stringify({ clientName: '', systems: [] }))).toThrow(
      'config: clientName must be a non-empty string',
    );
  });

  function file(content: unknown): string {
    const made = mkdtempSync(join(tmpdir(), 'tnmcp-ids-'));
    dir = made;
    const path = join(made, 'config.json');
    writeFileSync(path, JSON.stringify(content));
    return path;
  }

  it('records ids on the named systems, keeping the rest', () => {
    const path = file({
      auditLog: '/tmp/a.jsonl',
      systems: [system, { ...system, name: 'b', apiKeyId: 2 }, { ...system, name: 'c', apiKeyId: 3 }],
    });
    recordKeyIds(path, new Map([['a', 7], ['b', 9]]));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      auditLog: '/tmp/a.jsonl',
      systems: [{ ...system, apiKeyId: 7 }, { ...system, name: 'b', apiKeyId: 9 }, { ...system, name: 'c', apiKeyId: 3 }],
    });
    expect(readdirSync(join(path, '..'))).toEqual(['config.json']);
  });

  it('adds the client name with a system only where the file has none', () => {
    const added = { name: 'b', host: 'b.local', username: 'admin', apiKey: 'k2' };
    const path = file({ systems: [system] });
    appendSystemToFile(path, added, 'laptop');
    expect(systemsInFile(path).clientName).toBe('laptop');
    appendSystemToFile(path, { ...added, name: 'c' }, 'desktop');
    expect(systemsInFile(path).clientName).toBe('laptop');
  });
});
