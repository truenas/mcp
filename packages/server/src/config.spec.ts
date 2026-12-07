import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Role } from '@truenas/mcp-base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendSystemToFile,
  configRoleMapper,
  defaultConfigPath,
  listingRole,
  loadConfig,
  parseConfig,
  resolveConfigPath,
  systemNamesInFile,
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

  it('refuses the top-level allowSelfSigned, saying to set it on each system', () => {
    for (const value of [true, false]) {
      expect(() => parseConfig(JSON.stringify({ systems: [system], allowSelfSigned: value }))).toThrow(
        'config: the top-level "allowSelfSigned" is no longer supported, since it turned certificate ' +
          'checks off for the whole process. Remove it, and set "allowSelfSigned": true on each system ' +
          'in "systems" that needs it',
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
      'a missing apiKey',
      JSON.stringify({ systems: [{ name: 'a', host: 'h', username: 'admin' }] }),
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

  it('explains a missing file', () => {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-'));
    expect(() => loadConfig(join(dir, 'nope.json'))).toThrow(/Config file not found at .*nope\.json/);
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
    expect(systemNamesInFile(path)).toEqual(['a']);
    appendSystemToFile(path, added);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      systems: [system, added],
      auditLog: '/tmp/a.jsonl',
      readOnly: false,
    });
    expect(systemNamesInFile(path)).toEqual(['a', 'b']);
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dir)).toEqual(['config.json']);
  });

  it('adds the first system to a config that has none', () => {
    const path = file({ systems: [] });
    expect(systemNamesInFile(path)).toEqual([]);
    appendSystemToFile(path, added);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ systems: [added] });
  });

  it('writes the file a symlink points at, leaving the link', () => {
    if (process.platform === 'win32') return;
    const target = file({ systems: [system] });
    const link = join(dir, 'link.json');
    symlinkSync(target, link);
    appendSystemToFile(link, added);
    expect(systemNamesInFile(target)).toEqual(['a', 'b']);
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
    expect(systemNamesInFile(path)).toEqual(['a']);
  });
});
