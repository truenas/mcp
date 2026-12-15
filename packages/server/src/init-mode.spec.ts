import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { TrueNasApiClient } from '@truenas/api-client';
import type { ClientFactory } from '@truenas/mcp-base';
import { of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CertificateReader } from '@/certificate';
import { runInit, type InitOptions } from '@/init';
import type { PasswordSession, SessionOpener } from '@/password-session';

const PASSWORD = 'correct-horse-battery';
const NEW_KEY = '7-NEWKEYNEWKEY';
const KEY_NAME = 'truenas-mcp (docker-a)';
const HOST_ID = 'a1b2c3';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tnmcp-add-'));
  path = join(dir, 'config.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const trusted: CertificateReader = () =>
  Promise.resolve({ fingerprint: 'AA', subject: 's', issuer: 'i', validTo: 'v', trusted: true });

/** The config an earlier setup wrote: one system, its key recorded with the host id. */
const EARLIER = {
  clientName: 'docker-a',
  auditLog: '/state/audit.jsonl',
  tools: ['system_info'],
  systems: [
    { name: 'truenas', host: 'nas.local', username: 'truenas_admin', apiKey: '3-OLD', apiKeyId: 3, hostId: HOST_ID },
  ],
};
const OLD_ROW = { id: 3, name: KEY_NAME, username: 'truenas_admin' };

function earlier(config: unknown = EARLIER): string {
  const text = JSON.stringify(config, null, 2);
  writeFileSync(path, text, { mode: 0o600 });
  return text;
}

function fakeSession(script: { keys?: unknown[]; hostId?: unknown } = {}) {
  const session = {
    login: vi.fn(() => Promise.resolve({ kind: 'success' } as const)),
    loginWithOtp: vi.fn(() => Promise.resolve({ kind: 'success' } as const)),
    me: vi.fn(() => Promise.resolve<unknown>({ privilege: { roles: ['FULL_ADMIN'] } })),
    hostId: vi.fn(() => Promise.resolve('hostId' in script ? script.hostId : HOST_ID)),
    keys: vi.fn(() => Promise.resolve<unknown>(script.keys ?? [])),
    create: vi.fn((name: string) => Promise.resolve<unknown>({ id: 7, name, key: NEW_KEY, keyhash: 'hash-7' })),
    reset: vi.fn((id: number) => Promise.resolve<unknown>({ id, key: '3-RESET' })),
    remove: vi.fn(() => Promise.resolve<unknown>(true)),
    close: vi.fn(),
  } satisfies PasswordSession;
  const open = vi.fn<SessionOpener>(() => Promise.resolve(session));
  return { session, open };
}

/** Logs in with any key; answers `system.host_id` as given, and deletes, noting what the file held then. */
function fakeFactory(hostId: unknown = HOST_ID) {
  const deleted: { id: unknown; fileThen: string }[] = [];
  const call = vi.fn((method: string, params: unknown[]) => {
    if (method === 'system.host_id') {
      return hostId instanceof Error ? throwError(() => hostId) : of(hostId);
    }
    deleted.push({ id: params[0], fileThen: readFileSync(path, 'utf8') });
    return of<unknown>(true);
  });
  const factory = vi.fn<ClientFactory>(() =>
    Promise.resolve({ close: vi.fn(), api: { call } } as unknown as TrueNasApiClient),
  );
  return { factory, call, deleted };
}

async function run(answers: string[], options: Partial<InitOptions> = {}): Promise<{ ok: boolean; transcript: string }> {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => chunks.push(chunk));
  input.end(answers.map((answer) => `${answer}\n`).join(''));
  const ok = await runInit({
    path,
    input,
    output,
    readCertificate: trusted,
    localHostname: 'laptop',
    inContainer: false,
    clientFactory: fakeFactory().factory,
    ...options,
  });
  return { ok, transcript: Buffer.concat(chunks).toString() };
}

interface Written {
  clientName?: string;
  systems: ({ name: string } & Record<string, unknown>)[];
}

function written(): Written {
  return JSON.parse(readFileSync(path, 'utf8')) as Written;
}

// A second system by pasting its key: name, host, key in the file, paste, username, key.
const PASTE_B = ['nas-b', 'b.local', '', '2', '', '9-PASTED'];
// No more systems, skip verification.
const DONE = ['n', 'n'];

describe('init over an existing config', () => {
  it('asks what to do, and adds to it by default, keeping every entry and top-level setting', async () => {
    earlier();
    const { ok, transcript } = await run(['', ...PASTE_B, ...DONE], { clientFactory: fakeFactory(null).factory });
    expect(ok).toBe(true);
    expect(transcript).toContain(`${path} already has a config, with one system: "truenas".`);
    expect(transcript).toContain(`Adding to ${path}`);
    // The config keeps its own read-only mode and audit log.
    expect(transcript).not.toContain('Read-only mode?');
    expect(transcript).not.toContain('audit log path');
    expect(written()).toEqual({
      ...EARLIER,
      systems: [
        ...EARLIER.systems,
        { name: 'nas-b', host: 'b.local', username: 'truenas_admin', apiKey: '9-PASTED', apiKeyId: 9 },
      ],
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  // Starting over: one system by a pasted key, no more systems, read-only and audit log as default.
  const START_OVER = ['nas-b', 'b.local', '', '2', '', 'k', 'n', '', ''];
  const NAS_B = { name: 'nas-b', host: 'b.local', username: 'truenas_admin', apiKey: 'k' };

  it('starts over when told to, keeping the settings it does not ask about by default', async () => {
    earlier({ ...EARLIER, requireElicitation: false });
    const { ok, transcript } = await run(['2', ...START_OVER, '', 'n']);
    expect(ok).toBe(true);
    expect(transcript).toContain(
      'The config being replaced also sets:\n  "requireElicitation": false\n  "tools": ["system_info"]\n',
    );
    expect(written()).toEqual({
      clientName: 'docker-a',
      systems: [NAS_B],
      tools: ['system_info'],
      requireElicitation: false,
    });
  });

  it('drops those settings when told to, saying what the new config does instead', async () => {
    earlier({ ...EARLIER, requireElicitation: false });
    const { ok, transcript } = await run(['2', ...START_OVER, 'n', 'n']);
    expect(ok).toBe(true);
    expect(transcript).toContain(
      'The new config leaves them out: mutating calls need form elicitation, and every tool is offered.',
    );
    expect(written()).toEqual({ clientName: 'docker-a', systems: [NAS_B] });
  });

  it('asks the same with --replace', async () => {
    earlier({ systems: EARLIER.systems, requireElicitation: false });
    const { ok, transcript } = await run([...START_OVER, '', 'n'], { force: true });
    expect(ok).toBe(true);
    expect(transcript).toContain('The config being replaced also sets:\n  "requireElicitation": false\n');
    expect(transcript).not.toContain('"tools"');
    expect(written()).toEqual({ systems: [NAS_B], requireElicitation: false });
  });

  it('asks nothing more where the config being replaced sets neither', async () => {
    earlier({ systems: EARLIER.systems });
    const { ok, transcript } = await run(['2', ...START_OVER, 'n']);
    expect(ok).toBe(true);
    expect(transcript).not.toContain('also sets');
    expect(written()).toEqual({ systems: [NAS_B] });
  });

  it('leaves the config as it is when told to stop', async () => {
    const before = earlier();
    const { ok, transcript } = await run(['3']);
    expect(ok).toBe(false);
    expect(transcript).toContain('Aborted');
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('adds without asking with --add, and refuses names and variables the config already uses', async () => {
    earlier({ systems: [{ ...EARLIER.systems[0], apiKey: undefined, apiKeyEnv: 'TRUENAS_NAS_B_API_KEY' }] });
    // The name and the variable are each refused once.
    const { ok, transcript } = await run(
      ['truenas', 'nas-b', 'b.local', '2', 'TRUENAS_NAS_B_API_KEY', 'B_KEY', '2', '', '9-PASTED', ...DONE],
      { add: true, clientFactory: fakeFactory(null).factory },
    );
    expect(ok).toBe(true);
    expect(transcript).not.toContain('already has a config');
    expect(transcript).toContain('"truenas" is already used');
    expect(transcript).toContain('already read from TRUENAS_NAS_B_API_KEY');
    expect(written().systems.map((system) => system.name)).toEqual(['truenas', 'nas-b']);
  });

  it('creates the config with --add where there is none yet', async () => {
    const { ok } = await run(['', 'nas.local', '', '2', '', 'k', 'n', '', '', 'n'], { add: true });
    expect(ok).toBe(true);
    expect(written()).toEqual({ systems: [{ name: 'truenas', host: 'nas.local', username: 'truenas_admin', apiKey: 'k' }] });
  });

  it('refuses --add over a file that is not a config, without quoting it', async () => {
    writeFileSync(path, '{"apiKey": "1-SECRET"');
    const { ok, transcript } = await run([], { add: true });
    expect(ok).toBe(false);
    expect(transcript).toContain(`Cannot add to ${path}: it is not a config truenas-mcp can read`);
    expect(transcript).not.toContain('SECRET');
    expect(readFileSync(path, 'utf8')).toBe('{"apiKey": "1-SECRET"');
  });

  it('asks to overwrite a file that is not a config, as before', async () => {
    writeFileSync(path, '{"existing":true}');
    const { ok, transcript } = await run(['n']);
    expect(ok).toBe(false);
    expect(transcript).toContain('already exists — overwrite it?');
    expect(readFileSync(path, 'utf8')).toBe('{"existing":true}');
  });
});

describe('adding a system the config already has', () => {
  // Password path: name, host (the IP this time), key in the file, choose the password, username, password.
  const LOGIN_BY_IP = ['nas-ip', '10.0.0.5', '', '', '', PASSWORD];

  it('knows it by its host id, and skips it by default, creating nothing', async () => {
    const before = earlier();
    const { session, open } = fakeSession({ keys: [OLD_ROW] });
    const { ok, transcript } = await run([...LOGIN_BY_IP, '', ...DONE], { add: true, openSession: open });
    expect(ok).toBe(true);
    expect(transcript).toContain(
      '"nas-ip" is the same system as "truenas", which the config already has (known by\n  its TrueNAS host id).',
    );
    expect(transcript).toContain('Skipped "nas-ip", which the config already has');
    expect(transcript).toContain(`Nothing to add — ${path} was left as it was.`);
    expect(session.create).not.toHaveBeenCalled();
    expect(session.reset).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('replaces its entry in place with a new key, and deletes the old key only once the config is written', async () => {
    earlier();
    const { session, open } = fakeSession({ keys: [OLD_ROW] });
    const { factory, deleted } = fakeFactory();
    // Replace the entry, create the key.
    const { ok, transcript } = await run([...LOGIN_BY_IP, '1', '', ...DONE], {
      add: true,
      openSession: open,
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    // Never reset in place: the old key keeps working until the config no longer records it.
    expect(session.reset).not.toHaveBeenCalled();
    expect(session.create).toHaveBeenCalledWith(`${KEY_NAME} #2`, 'truenas_admin');
    expect(transcript).toContain(
      `It takes the place of "${KEY_NAME}", the key the entry for "truenas" holds,\n  which is deleted once the config is written.`,
    );
    // The old key is neither offered nor deleted before the write.
    expect(transcript).not.toContain('also has');
    expect(session.remove).not.toHaveBeenCalled();
    expect(written()).toEqual({
      ...EARLIER,
      systems: [
        {
          name: 'nas-ip',
          host: '10.0.0.5',
          username: 'truenas_admin',
          apiKey: NEW_KEY,
          apiKeyId: 7,
          hostId: HOST_ID,
        },
      ],
    });
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.id).toBe(3);
    expect(deleted[0]?.fileThen).toContain(NEW_KEY);
    expect(deleted[0]?.fileThen).not.toContain('3-OLD');
    expect(transcript).toContain('Deleted the API key (id 3) the entry for "truenas" held on "nas-ip".');
  });

  it('keeps the old key and the config when it stops before writing, and deletes only the new key', async () => {
    const before = earlier();
    const { open } = fakeSession({ keys: [OLD_ROW] });
    const { factory, deleted } = fakeFactory();
    // Input ends at "Add another system?".
    const { ok } = await run([...LOGIN_BY_IP, '1', ''], { add: true, openSession: open, clientFactory: factory });
    expect(ok).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(deleted.map((entry) => entry.id)).toEqual([7]);
  });

  it('says so when the old key cannot be deleted, with the config written', async () => {
    earlier();
    const { open } = fakeSession({ keys: [OLD_ROW] });
    const { factory, call } = fakeFactory();
    call.mockImplementation(() => throwError(() => new Error('denied')));
    const { ok, transcript } = await run([...LOGIN_BY_IP, '1', '', ...DONE], {
      add: true,
      openSession: open,
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(transcript).toContain('✗ Could not delete the API key (id 3) the entry for "truenas" held: denied');
    expect(written().systems).toMatchObject([{ name: 'nas-ip', apiKey: NEW_KEY }]);
  });

  it('neither supersedes nor deletes a key another entry it keeps records, as one NAS under two hosts', async () => {
    const byIp = { ...EARLIER.systems[0], name: 'truenas-ip', host: '10.0.0.9' };
    earlier({ ...EARLIER, systems: [...EARLIER.systems, byIp] });
    const { session, open } = fakeSession({ keys: [OLD_ROW] });
    const { factory, deleted } = fakeFactory();
    // Replace the first entry, create the key; the old one is in use by the other, so not offered.
    const { ok, transcript } = await run([...LOGIN_BY_IP, '1', '', ...DONE], {
      add: true,
      openSession: open,
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(session.create).toHaveBeenCalledWith(`${KEY_NAME} #2`, 'truenas_admin');
    expect(transcript).not.toContain('It takes the place of');
    expect(deleted).toEqual([]);
    expect(written().systems.map((system) => system.name)).toEqual(['nas-ip', 'truenas-ip']);
    expect(transcript).not.toContain('is still on');
  });

  it('says nothing of the old key where the key pasted for the new entry is that key', async () => {
    earlier();
    const { ok, transcript } = await run(['nas-ip', '10.0.0.5', '', '2', '', '3-OLD', '1', ...DONE], { add: true });
    expect(ok).toBe(true);
    expect(written().systems).toMatchObject([{ name: 'nas-ip', apiKey: '3-OLD', apiKeyId: 3 }]);
    expect(transcript).not.toContain('is still on');
  });

  it('reads the host id with a pasted key, and leaves the key the replaced entry held where it is', async () => {
    earlier();
    const { ok, transcript } = await run(['nas-ip', '10.0.0.5', '', '2', '', '9-PASTED', '1', ...DONE], { add: true });
    expect(ok).toBe(true);
    expect(written().systems).toEqual([
      { name: 'nas-ip', host: '10.0.0.5', username: 'truenas_admin', apiKey: '9-PASTED', apiKeyId: 9, hostId: HOST_ID },
    ]);
    expect(transcript).toContain(
      'The API key (id 3) the entry for "truenas" held is still on "nas-ip": delete it on the system\'s API Keys page',
    );
  });

  it('knows it by a shared host where the pasted key cannot read the host id', async () => {
    earlier();
    const { factory } = fakeFactory(new Error('Not authorized'));
    const { ok, transcript } = await run(['nas-again', 'nas.local', '', '2', '', '9-PASTED', '1', ...DONE], {
      add: true,
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(transcript).toContain('(known by\n  the host nas.local they share)');
    expect(written().systems).toEqual([
      { name: 'nas-again', host: 'nas.local', username: 'truenas_admin', apiKey: '9-PASTED', apiKeyId: 9 },
    ]);
  });

  it('adds a system at another host with another host id beside the others', async () => {
    earlier();
    const { session, open } = fakeSession({ hostId: 'another-nas' });
    const { ok, transcript } = await run([...LOGIN_BY_IP, '', ...DONE], { add: true, openSession: open });
    expect(ok).toBe(true);
    expect(transcript).not.toContain('is the same system');
    expect(session.create).toHaveBeenCalledWith(KEY_NAME, 'truenas_admin');
    expect(written().systems.map((system) => system.name)).toEqual(['truenas', 'nas-ip']);
    expect(written().clientName).toBe('docker-a');
  });

  it('marks the key the config records for a system as in use when another of its hosts is added', async () => {
    // Recorded without a host id, so the system is known only by a host the two share.
    earlier({ ...EARLIER, systems: [{ ...EARLIER.systems[0], hostId: undefined }] });
    const { session, open } = fakeSession({ keys: [OLD_ROW, { id: 4, name: `${KEY_NAME} #3`, username: 'truenas_admin' }] });
    // The old key fails its login, so nothing proves it may be superseded; replace the entry, create, keep #3.
    const { factory } = fakeFactory();
    const refusingOld: ClientFactory = (spec) =>
      spec.apiKey === '3-OLD' ? Promise.reject(new Error('revoked')) : factory(spec);
    const { ok, transcript } = await run(['again', 'nas.local', '', '', '', PASSWORD, '1', '', '', ...DONE], {
      add: true,
      openSession: open,
      clientFactory: refusingOld,
    });
    expect(ok).toBe(true);
    expect(session.create).toHaveBeenCalledWith(`${KEY_NAME} #2`, 'truenas_admin');
    expect(transcript).toContain(`"${KEY_NAME}" (id 3): in use by this config, kept`);
    expect(transcript).toContain(`Delete "${KEY_NAME} #3"?`);
    expect(transcript).not.toContain(`Delete "${KEY_NAME}"?`);
    expect(transcript).toContain('The API key (id 3) the entry for "truenas" held is still on "again"');
  });
});
