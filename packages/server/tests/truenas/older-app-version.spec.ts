import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { olderAppVersion, olderThan, readSsh } from './older-app-version';

const SCRIPT = fileURLToPath(new URL('./older-app-version.py', import.meta.url));

const APPLIANCE = { present: true, how: 'it reverts to TN_BASELINE keyed' } as const;
const onPath = (): boolean => true;

describe('readSsh', () => {
  it('reads host:port from TN_SSH', () => {
    expect(readSsh({ TN_SSH: '127.0.0.1:2222' })).toEqual({ host: '127.0.0.1', port: 2222 });
  });

  it('says what is wrong with a missing or malformed TN_SSH', () => {
    expect(readSsh({})).toEqual({ missing: 'TN_SSH is not set' });
    expect(readSsh({ TN_SSH: '127.0.0.1' })).toEqual({ missing: 'TN_SSH is "127.0.0.1", not host:port' });
  });
});

describe('olderAppVersion', () => {
  it('is present on an appliance with its ssh and ssh on PATH', () => {
    expect(olderAppVersion({ TN_SSH: '127.0.0.1:2222', TN_USERNAME: 'truenas_admin' }, onPath, APPLIANCE)).toEqual({
      present: true,
      how: "the suite copies the catalog's newest version lower over ssh to 127.0.0.1:2222",
    });
  });

  it('is missing off an appliance, naming why', () => {
    const verdict = olderAppVersion({ TN_SSH: '127.0.0.1:2222' }, onPath, { present: false, why: 'TN_BASELINE is not set to a baseline' });
    expect(verdict).toEqual({
      present: false,
      why:
        "the suite adds an older app version to the system catalog over ssh, which only an appliance's revert undoes: " +
        'TN_BASELINE is not set to a baseline',
    });
  });

  it('is missing without TN_SSH or TN_USERNAME, or without ssh on PATH', () => {
    expect(olderAppVersion({ TN_USERNAME: 'truenas_admin' }, onPath, APPLIANCE)).toEqual({
      present: false,
      why: 'the suite adds an older app version to the system catalog over ssh, and TN_SSH is not set',
    });
    expect(olderAppVersion({ TN_SSH: 'nas:22' }, onPath, APPLIANCE)).toEqual({
      present: false,
      why: 'the suite adds an older app version to the system catalog over ssh as TN_USERNAME, which is not set',
    });
    const noKeygen = (command: string): boolean => command !== 'ssh-keygen';
    expect(olderAppVersion({ TN_SSH: 'nas:22', TN_USERNAME: 'truenas_admin' }, noKeygen, APPLIANCE)).toEqual({
      present: false,
      why: 'the suite adds an older app version to the system catalog over ssh, and ssh-keygen not on PATH',
    });
  });
});

describe('older-app-version.py, on a catalog laid out as the middleware clones it', () => {
  let root = '';
  const app = (): string => join(root, 'trains', 'community', 'it-tools');
  const entry = {
    healthy: true,
    supported: true,
    location: '/__w/apps/apps/trains/community/it-tools/1.1.14',
    human_version: '2024.10.22-7ca5933_1.1.14',
    version: '1.1.14',
    app_metadata: { app_version: '2024.10.22-7ca5933', name: 'it-tools', version: '1.1.14' },
  };

  function catalog(appYaml: string): void {
    root = mkdtempSync(join(tmpdir(), 'truenas-mcp-catalog-'));
    mkdirSync(join(app(), '1.1.14', 'templates'), { recursive: true });
    writeFileSync(join(app(), '1.1.14', 'app.yaml'), appYaml);
    writeFileSync(join(app(), '1.1.14', 'templates', 'docker-compose.yaml'), 'services: {}\n');
    writeFileSync(join(app(), 'app_versions.json'), JSON.stringify({ '1.1.14': entry }));
  }

  const script = (...args: string[]): ReturnType<typeof spawnSync> =>
    spawnSync('python3', ['-', root, ...args], { input: readFileSync(SCRIPT), encoding: 'utf8' });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('copies the newest version under the lower number, in its directory and app_versions.json', () => {
    catalog('app_version: 2024.10.22-7ca5933\nname: it-tools\nversion: 1.1.14\n');
    const result = script('community', 'it-tools', '1.1.14', '1.1.13');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);

    expect(readFileSync(join(app(), '1.1.13', 'app.yaml'), 'utf8')).toBe(
      'app_version: 2024.10.22-7ca5933\nname: it-tools\nversion: 1.1.13\n',
    );
    expect(readFileSync(join(app(), '1.1.13', 'templates', 'docker-compose.yaml'), 'utf8')).toBe('services: {}\n');
    expect(readFileSync(join(app(), '1.1.14', 'app.yaml'), 'utf8')).toContain('version: 1.1.14\n');
    const versions = JSON.parse(readFileSync(join(app(), 'app_versions.json'), 'utf8')) as Record<string, unknown>;
    expect(versions).toEqual({
      '1.1.14': entry,
      '1.1.13': {
        ...entry,
        human_version: '2024.10.22-7ca5933_1.1.13',
        version: '1.1.13',
        app_metadata: { ...entry.app_metadata, version: '1.1.13' },
      },
    });
  });

  it('fails, saying why, where app.yaml does not carry the version', () => {
    catalog('name: it-tools\n');
    const result = script('community', 'it-tools', '1.1.14', '1.1.13');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('has no line "version: 1.1.14"');
  });

  it('fails, saying why, where the catalog has no such version', () => {
    catalog('version: 1.1.14\n');
    const result = script('community', 'it-tools', '1.1.15', '1.1.14');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('1.1.15 is not a directory');
  });
});

describe('olderThan', () => {
  it('lowers the last non-zero part', () => {
    expect(olderThan('1.1.14')).toBe('1.1.13');
    expect(olderThan('1.2.0')).toBe('1.1.0');
    expect(olderThan('2.0.0')).toBe('1.0.0');
  });

  it('refuses a version with nothing below it, or not numbered', () => {
    expect(() => olderThan('0.0.0')).toThrow('no version is below "0.0.0"');
    expect(() => olderThan('1.1.14-rc1')).toThrow(/not dot-separated numbers/);
  });
});
