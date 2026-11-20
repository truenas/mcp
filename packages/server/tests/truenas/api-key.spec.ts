import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createKey,
  deleteKey,
  envLines,
  handOver,
  KEY_PREFIX,
  type KeyApi,
  keyName,
  type Output,
  parseArgs,
  redact,
} from './api-key';

const KEY = '7-SeCrEtKeyMaterialThatMustNotLeak';

function recorder(): Output & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (line) => out.push(line), stderr: (line) => err.push(line) };
}

function fakeApi(overrides: Partial<KeyApi> = {}): KeyApi {
  return {
    create: vi.fn(async (name: string) => ({ id: 7, name, key: KEY })),
    query: vi.fn(async () => []),
    remove: vi.fn(async () => true),
    ...overrides,
  };
}

describe('handOver', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-key-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('masks the key before appending it to GITHUB_ENV, and prints nothing else', () => {
    const githubEnv = join(dir, 'github_env');
    writeFileSync(githubEnv, 'EARLIER=1\n');
    const output = recorder();
    const seenAtMask: string[] = [];
    const masked: Output = {
      stdout: (line) => {
        seenAtMask.push(readFileSync(githubEnv, 'utf8'));
        output.stdout(line);
      },
      stderr: output.stderr,
    };

    expect(handOver({ id: 7, key: KEY }, { githubEnv }, masked)).toBe('GITHUB_ENV');

    expect(output.out).toEqual([`::add-mask::${KEY}`]);
    expect(seenAtMask).toEqual(['EARLIER=1\n']);
    expect(output.err).toEqual([]);
    expect(readFileSync(githubEnv, 'utf8')).toBe(`EARLIER=1\nTN_API_KEY=${KEY}\nTN_API_KEY_ID=7\n`);
  });

  it('writes a new file mode 0600 and prints nothing', () => {
    const outPath = join(dir, 'tn.env');
    const output = recorder();

    expect(handOver({ id: 7, key: KEY }, { outPath }, output)).toBe(outPath);

    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(outPath, 'utf8')).toBe(`TN_API_KEY=${KEY}\nTN_API_KEY_ID=7\n`);
    expect(output.out).toEqual([]);
    expect(output.err).toEqual([]);
  });

  it('narrows an existing file to 0600 and replaces its content', () => {
    const outPath = join(dir, 'tn.env');
    writeFileSync(outPath, 'OLD=content-that-is-longer-than-the-new-one\n'.repeat(4), { mode: 0o644 });

    handOver({ id: 7, key: KEY }, { outPath }, recorder());

    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(outPath, 'utf8')).toBe(`TN_API_KEY=${KEY}\nTN_API_KEY_ID=7\n`);
  });

  it('refuses without a destination', () => {
    expect(() => handOver({ id: 7, key: KEY }, {}, recorder())).toThrow('no destination');
  });
});

describe('envLines', () => {
  it('refuses a key that would break the NAME=value format, without quoting it', () => {
    expect(() => envLines(7, `${KEY}\nINJECTED=1`)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(KEY) }),
    );
  });
});

describe('createKey', () => {
  it('names the key with the prefix and the time, for the signed-in user', async () => {
    const api = fakeApi();
    const created = await createKey(api, 'truenas_admin', new Date('2026-11-20T15:51:57.123Z'));

    expect(api.create).toHaveBeenCalledWith(`${KEY_PREFIX}2026-11-20T15-51-57-123Z`, 'truenas_admin');
    expect(created).toEqual({ id: 7, name: `${KEY_PREFIX}2026-11-20T15-51-57-123Z`, key: KEY });
  });

  it('fails without quoting the answer when it carries no id or no key', async () => {
    const noId = fakeApi({ create: async () => ({ key: KEY }) });
    const noKey = fakeApi({ create: async () => ({ id: 7 }) });

    await expect(createKey(noId, 'u', new Date())).rejects.toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(KEY) }),
    );
    await expect(createKey(noKey, 'u', new Date())).rejects.toThrow('without an id and a key');
  });
});

describe('deleteKey', () => {
  it('deletes the key when it carries the prefix', async () => {
    const api = fakeApi({ query: async () => [{ id: 7, name: keyName(new Date()) }] });

    expect(await deleteKey(api, 7)).toMatch(/^Deleted API key 7/);
    expect(api.remove).toHaveBeenCalledWith(7);
  });

  it('refuses a key named otherwise', async () => {
    const api = fakeApi({ query: async () => [{ id: 7, name: 'backup-job' }] });

    await expect(deleteKey(api, 7)).rejects.toThrow('refusing to delete');
    expect(api.remove).not.toHaveBeenCalled();
  });

  it('reads the row whose id was asked for, not the first row returned', async () => {
    const api = fakeApi({
      query: async () => [
        { id: 3, name: keyName(new Date()) },
        { id: 7, name: 'backup-job' },
      ],
    });

    await expect(deleteKey(api, 7)).rejects.toThrow('refusing to delete');
    expect(api.remove).not.toHaveBeenCalled();
  });

  it('treats a key already gone as nothing to do', async () => {
    const api = fakeApi({ query: async () => [{ id: 3, name: keyName(new Date()) }] });

    expect(await deleteKey(api, 7)).toMatch(/not found/);
    expect(api.remove).not.toHaveBeenCalled();
  });
});

describe('redact', () => {
  it('cuts every secret given and skips unset ones', () => {
    expect(redact(`login pw1 key ${KEY} pw1`, ['pw1', undefined, KEY, ''])).toBe(
      'login [redacted] key [redacted] [redacted]',
    );
  });
});

describe('parseArgs', () => {
  it('creates into GITHUB_ENV when it is set and no file is named', () => {
    expect(parseArgs([], { GITHUB_ENV: '/x' })).toEqual({ kind: 'create' });
  });

  it('creates into the named file outside GitHub Actions', () => {
    expect(parseArgs(['--out', 'tn.env'], {})).toEqual({ kind: 'create', outPath: 'tn.env' });
  });

  it('deletes with --delete', () => {
    expect(parseArgs(['--delete'], {})).toEqual({ kind: 'delete' });
  });

  it('refuses no destination, two destinations and unknown arguments', () => {
    expect(() => parseArgs([], {})).toThrow('--out');
    expect(() => parseArgs(['--out', 'tn.env'], { GITHUB_ENV: '/x' })).toThrow('GITHUB_ENV is set');
    expect(() => parseArgs(['--out'], {})).toThrow('unrecognised');
    expect(() => parseArgs(['--key', 'x'], {})).toThrow('unrecognised');
  });
});
