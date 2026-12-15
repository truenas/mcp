import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clientNameProblem, parseConfig } from '@/config';
import { isOnSystem, keyIdOf, migrateKeyIds, priorInstall, recordedKeys } from '@/key-identity';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tnmcp-key-identity-'));
  path = join(dir, 'config.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const A = { name: 'a', host: 'a.local', username: 'admin', apiKey: '12-SECRET' };

describe('keyIdOf', () => {
  it('reads the id middleware puts before the secret, and nothing else', () => {
    expect(keyIdOf('12-SECRET')).toBe(12);
    expect(keyIdOf('12-')).toBeUndefined();
    expect(keyIdOf('SECRET')).toBeUndefined();
    expect(keyIdOf('')).toBeUndefined();
    expect(keyIdOf('x12-SECRET')).toBeUndefined();
    // Never an id the config would refuse.
    expect(keyIdOf('0-SECRET')).toBeUndefined();
    expect(keyIdOf('99999999999999999999-SECRET')).toBeUndefined();
  });
});

describe('clientNameProblem', () => {
  it('refuses a name too long for a key name, as the config does', () => {
    expect(clientNameProblem('laptop')).toBeUndefined();
    expect(clientNameProblem('x'.repeat(65))).toBe('At most 64 characters');
    expect(() => parseConfig(JSON.stringify({ clientName: 'x'.repeat(65), systems: [] }))).toThrow(
      'config: clientName: At most 64 characters',
    );
  });
});

describe('recordedKeys', () => {
  it('takes the id the key shows over a recorded one, which serves a key that shows none', () => {
    const config = parseConfig(
      JSON.stringify({
        systems: [
          { ...A, apiKeyId: 4, hostId: 'nas-a' },
          { ...A, name: 'b', host: 'b.local', apiKey: 'pasted', apiKeyId: 4 },
          { ...A, name: 'c', apiKey: 'pasted' },
        ],
      }),
    );
    expect(recordedKeys(config)).toEqual([
      { hostnames: ['a.local'], hostId: 'nas-a', apiKeyId: 12 },
      { hostnames: ['b.local'], apiKeyId: 4 },
    ]);
  });
});

describe('isOnSystem', () => {
  const key = { hostnames: ['nas.local'], hostId: 'nas-a', apiKeyId: 3 };

  it('matches by host id where both sides know it, whatever the hosts', () => {
    expect(isOnSystem(key, ['10.0.0.5'], 'nas-a')).toBe(true);
    expect(isOnSystem(key, ['nas.local'], 'nas-b')).toBe(false);
  });

  it('matches by a shared host where either side has no host id', () => {
    expect(isOnSystem(key, ['10.0.0.5', 'nas.local'], undefined)).toBe(true);
    expect(isOnSystem({ hostnames: ['nas.local'], apiKeyId: 3 }, ['nas.local'], 'nas-a')).toBe(true);
    expect(isOnSystem(key, ['10.0.0.5'], undefined)).toBe(false);
  });
});

describe('priorInstall', () => {
  it('reads the client name and the keys, a variable named for one where this process has it', () => {
    writeFileSync(
      path,
      JSON.stringify({
        clientName: 'docker-a',
        systems: [
          A,
          { name: 'b', host: 'b.local', username: 'admin', apiKeyEnv: 'B_KEY' },
          { name: 'c', host: 'c.local', username: 'admin', apiKeyEnv: 'C_KEY' },
        ],
      }),
    );
    const a = { hostnames: ['a.local'], apiKeyId: 12, username: 'admin', apiKey: '12-SECRET' };
    const b = { hostnames: ['b.local'], apiKeyId: 5, username: 'admin', apiKey: '5-FROMENV' };
    expect(priorInstall(path, { B_KEY: '5-FROMENV' })).toEqual({
      clientName: 'docker-a',
      keys: [a, b],
      // Each system, with the key it records where it records one.
      systems: [
        { name: 'a', hostnames: ['a.local'], key: a },
        { name: 'b', hostnames: ['b.local'], apiKeyEnv: 'B_KEY', key: b },
        { name: 'c', hostnames: ['c.local'], apiKeyEnv: 'C_KEY' },
      ],
    });
  });

  it.each([
    ['no file', undefined],
    ['a file that does not parse', '{'],
  ])('answers no keys for %s', (_case, content) => {
    if (content !== undefined) {
      writeFileSync(path, content);
    }
    expect(priorInstall(path, {})).toEqual({ keys: [], systems: [] });
  });
});

describe('migrateKeyIds', () => {
  it('saves the id each key shows where the config has none or another, in the file and the running config', () => {
    const raw = {
      systems: [
        A,
        { ...A, name: 'b', apiKeyId: 4 },
        { ...A, name: 'c', apiKey: 'pasted', apiKeyId: 5 },
        { ...A, name: 'd', apiKey: 'pasted' },
      ],
    };
    writeFileSync(path, JSON.stringify(raw), { mode: 0o600 });
    const config = parseConfig(readFileSync(path, 'utf8'), path);
    migrateKeyIds(config, path);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      systems: [
        { ...A, apiKeyId: 12 },
        { ...A, name: 'b', apiKeyId: 12 },
        { ...A, name: 'c', apiKey: 'pasted', apiKeyId: 5 },
        { ...A, name: 'd', apiKey: 'pasted' },
      ],
    });
    expect(config.systems.map((system) => system.apiKeyId)).toEqual([12, 12, 5, undefined]);
  });

  it('reads a key from its variable, and never writes the key', () => {
    writeFileSync(path, JSON.stringify({ systems: [{ name: 'a', host: 'a.local', username: 'admin', apiKeyEnv: 'A_KEY' }] }), {
      mode: 0o600,
    });
    const config = parseConfig(readFileSync(path, 'utf8'), path, { A_KEY: '3-FROMENV' });
    migrateKeyIds(config, path);
    expect(readFileSync(path, 'utf8')).not.toContain('FROMENV');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ systems: [{ apiKeyEnv: 'A_KEY', apiKeyId: 3 }] });
  });

  it('leaves a file another user owns as it is, and says so', () => {
    if (process.platform === 'win32') return;
    writeFileSync(path, JSON.stringify({ systems: [A] }), { mode: 0o600 });
    const before = readFileSync(path, 'utf8');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const config = parseConfig(before, path);
    migrateKeyIds(config, path, statSync(path).uid + 1);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(config.systems[0]?.apiKeyId).toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      `Note: did not save the API key ids to ${path}, which another user owns; setup reads them from the keys instead`,
    );
  });

  it('leaves a file others may read as it is, rather than narrow it, and says so', () => {
    if (process.platform === 'win32') return;
    writeFileSync(path, JSON.stringify({ systems: [A] }));
    chmodSync(path, 0o640);
    const before = readFileSync(path, 'utf8');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    migrateKeyIds(parseConfig(before, path), path);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(error).toHaveBeenCalledWith(
      `Note: did not save the API key ids to ${path}, which others may read, since a rewrite would make it mode 600; ` +
        'setup reads them from the keys instead',
    );
  });

  it('leaves a config with nothing to add untouched', () => {
    const text = JSON.stringify({ systems: [{ ...A, apiKeyId: 12 }] });
    writeFileSync(path, text);
    migrateKeyIds(parseConfig(text, path), path);
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('only says so on stderr when it cannot write the file', () => {
    // Root writes into a read-only directory anyway.
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const text = JSON.stringify({ systems: [A] });
    writeFileSync(path, text, { mode: 0o600 });
    const config = parseConfig(text, path);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    chmodSync(dir, 0o500);
    try {
      migrateKeyIds(config, path);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`Note: could not save the API key ids to ${path}`));
    expect(String(error.mock.calls[0]?.[0])).not.toContain('SECRET');
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(config.systems[0]?.apiKeyId).toBeUndefined();
  });
});
