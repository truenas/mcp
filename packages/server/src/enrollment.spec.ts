import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { TrueNasApiClient } from '@truenas/api-client';
import type { ClientFactory, SystemSpec } from '@truenas/mcp-base';
import { of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CertificateReader, PresentedCertificate } from '@/certificate';
import { chooseKey, otherKeys } from '@/enrollment';
import { runInit, type InitOptions } from '@/init';
import type { LoginAnswer, PasswordSession, SessionOpener } from '@/password-session';

const PASSWORD = 'correct-horse-battery';
const NEW_KEY = '7-NEWKEYNEWKEY';
const RESET_KEY = '3-RESETRESET';
const KEY_NAME = 'truenas-mcp (laptop)';
const HOST_ID = 'a1b2c3';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tnmcp-enroll-'));
  path = join(dir, 'config.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const FINGERPRINT = Array.from({ length: 32 }, (_, i) => (i + 16).toString(16)).join(':').toUpperCase();
const presented = (trusted: boolean): CertificateReader => () =>
  Promise.resolve<PresentedCertificate>({
    fingerprint: FINGERPRINT,
    subject: 'truenas.local',
    issuer: 'truenas.local',
    validTo: 'Nov  7 00:00:00 2126 GMT',
    trusted,
  });

/** A system's password session, answering logins and each login's roles from the lists given. */
function fakeSession(
  script: { logins?: LoginAnswer[]; otps?: LoginAnswer[]; keys?: unknown; roles?: string[][]; hostId?: unknown } = {},
) {
  const logins = [...(script.logins ?? [])];
  const otps = [...(script.otps ?? [])];
  const roles = [...(script.roles ?? [])];
  const session = {
    login: vi.fn(() => Promise.resolve(logins.shift() ?? ({ kind: 'success' } as const))),
    loginWithOtp: vi.fn(() => Promise.resolve(otps.shift() ?? ({ kind: 'success' } as const))),
    me: vi.fn(() => Promise.resolve<unknown>({ privilege: { roles: roles.shift() ?? ['FULL_ADMIN'] } })),
    hostId: vi.fn(() => Promise.resolve('hostId' in script ? script.hostId : HOST_ID)),
    keys: vi.fn(() => Promise.resolve('keys' in script ? script.keys : [])),
    create: vi.fn((name: string) => Promise.resolve<unknown>({ id: 7, name, key: NEW_KEY, keyhash: 'hash-7' })),
    reset: vi.fn((id: number) => Promise.resolve<unknown>({ id, key: RESET_KEY })),
    remove: vi.fn(() => Promise.resolve<unknown>(true)),
    close: vi.fn(),
  } satisfies PasswordSession;
  const open = vi.fn<SessionOpener>(() => Promise.resolve(session));
  return { session, open };
}

/** A client factory that logs in with any key, and deletes as `deletes` answers. */
function fakeFactory(deletes = () => of<unknown>(true)) {
  const close = vi.fn();
  const call = vi.fn(deletes);
  const factory = vi.fn<ClientFactory>(() =>
    Promise.resolve({ close, api: { call } } as unknown as TrueNasApiClient),
  );
  return { factory, close, call };
}

async function run(
  answers: string[],
  options: Partial<InitOptions> = {},
): Promise<{ ok: boolean; transcript: string }> {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => chunks.push(chunk));
  input.end(answers.map((answer) => `${answer}\n`).join(''));
  const ok = await runInit({
    path,
    input,
    output,
    readCertificate: presented(true),
    localHostname: 'laptop',
    inContainer: false,
    ...options,
  });
  return { ok, transcript: Buffer.concat(chunks).toString() };
}

function written(): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Trusted certificate: name, host, the key in the file (default), choose the
// password (default), username (default), password, then the key's confirmation.
const LOGIN = ['', 'nas.local', '', '', '', PASSWORD];
// No more systems, not read-only, no audit log, skip verification.
const REST = ['n', '', '', 'n'];

describe('init with a password', () => {
  it('creates a key for the user, logs in with it, and writes it', async () => {
    const { session, open } = fakeSession();
    const { factory, close } = fakeFactory();
    const { ok, transcript } = await run([...LOGIN, '', ...REST], { openSession: open, clientFactory: factory });
    expect(ok).toBe(true);
    // The key's id, and the name it was named for, so a later run replaces this key.
    expect(written()).toEqual({
      clientName: 'laptop',
      systems: [
        { name: 'truenas', host: 'nas.local', username: 'truenas_admin', apiKey: NEW_KEY, apiKeyId: 7, hostId: HOST_ID },
      ],
    });
    expect(session.login).toHaveBeenCalledWith('truenas_admin', PASSWORD);
    expect(session.create).toHaveBeenCalledWith(KEY_NAME, 'truenas_admin');
    // The new key is proved by a login of its own.
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ apiKey: NEW_KEY, username: 'truenas_admin' }));
    expect(close).toHaveBeenCalled();
    expect(session.close).toHaveBeenCalled();
    expect(transcript).toContain(`An API key named "${KEY_NAME}" will be created on "truenas" on your behalf`);
    expect(transcript).toContain('carries every permission');
    expect(transcript).toContain(`✓ Created API key "${KEY_NAME}"`);
    expect(transcript).not.toContain(PASSWORD);
    expect(transcript).not.toContain(NEW_KEY);
  });

  it('logs in over the pinned certificate and keeps the pin', async () => {
    const { open } = fakeSession();
    const { factory } = fakeFactory();
    // name, host, pin (default yes), then as LOGIN.
    const { ok } = await run(['', 'nas.local', '', '', '', '', PASSWORD, '', ...REST], {
      readCertificate: presented(false),
      openSession: open,
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ tlsFingerprint: FINGERPRINT }));
    expect(written()).toMatchObject({ systems: [{ apiKey: NEW_KEY, tlsFingerprint: FINGERPRINT }] });
  });

  it('offers no password login without a pinned or trusted certificate', async () => {
    const { open } = fakeSession();
    // name, host, decline the pin, key in the file, username, key, allow
    // self-signed, no more
    // systems, not read-only, no audit log, skip verification.
    const { ok, transcript } = await run(['', 'nas.local', 'n', '', '', 'k', 'y', 'n', '', '', 'n'], {
      readCertificate: presented(false),
      openSession: open,
    });
    expect(ok).toBe(true);
    expect(transcript).toContain('needs a pinned or trusted certificate');
    expect(transcript).not.toContain('How should truenas-mcp sign in');
    expect(open).not.toHaveBeenCalled();
    expect(written()).toMatchObject({ systems: [{ apiKey: 'k', allowSelfSigned: true }] });
  });

  it('asks for a two-factor code, and again when one is refused', async () => {
    const { session, open } = fakeSession({
      logins: [{ kind: 'otp' }],
      otps: [{ kind: 'refused', retryOtp: true }, { kind: 'success' }],
    });
    const { factory } = fakeFactory();
    const { ok, transcript } = await run([...LOGIN, '111111', '222222', '', ...REST], {
      openSession: open,
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(session.loginWithOtp.mock.calls).toEqual([['111111'], ['222222']]);
    expect(transcript).toContain('That code was refused');
    expect(written()).toMatchObject({ systems: [{ apiKey: NEW_KEY }] });
  });

  it('asks for the password again after a refused login', async () => {
    const { session, open } = fakeSession({ logins: [{ kind: 'refused', retryOtp: false }] });
    const { factory } = fakeFactory();
    const { ok, transcript } = await run(
      ['', 'nas.local', '', '', '', 'wrong', '', 'bob', PASSWORD, '', ...REST],
      { openSession: open, clientFactory: factory },
    );
    expect(ok).toBe(true);
    expect(transcript).toContain('The login was refused');
    expect(session.login.mock.calls).toEqual([['truenas_admin', 'wrong'], ['bob', PASSWORD]]);
    expect(session.create).toHaveBeenCalledWith(KEY_NAME, 'bob');
  });

  it('says a user without API access lacks a privilege, and logs in as another', async () => {
    const { session, open } = fakeSession({ logins: [{ kind: 'denied' }] });
    const { factory } = fakeFactory();
    const { ok, transcript } = await run(
      ['', 'nas.local', '', '', '', PASSWORD, '', 'admin', PASSWORD, '', ...REST],
      { openSession: open, clientFactory: factory },
    );
    expect(ok).toBe(true);
    expect(transcript).toContain('no privilege gives "truenas_admin"\n  access to the TrueNAS API');
    expect(transcript).toContain('Credentials > Groups > Privileges');
    expect(transcript).not.toContain('The login was refused');
    expect(session.login.mock.calls).toEqual([['truenas_admin', PASSWORD], ['admin', PASSWORD]]);
    expect(session.create.mock.calls).toEqual([[KEY_NAME, 'admin']]);
    expect(written()).toMatchObject({ systems: [{ username: 'admin', apiKey: NEW_KEY }] });
  });

  it('says so when a two-factor login is denied API access', async () => {
    const { session, open } = fakeSession({ logins: [{ kind: 'otp' }], otps: [{ kind: 'denied' }] });
    const { ok, transcript } = await run([...LOGIN, '111111', 'n', '', 'pasted', ...REST], { openSession: open });
    expect(ok).toBe(true);
    expect(transcript).toContain('access to the TrueNAS API');
    expect(session.create).not.toHaveBeenCalled();
    expect(written()).toMatchObject({ systems: [{ apiKey: 'pasted' }] });
  });

  it('creates no key for a user whose roles cannot, and logs in as another on a new session', async () => {
    const { session, open } = fakeSession({ roles: [['SHARING_READ', 'DATASET_READ'], ['READONLY_ADMIN']] });
    const { factory } = fakeFactory();
    const { ok, transcript } = await run(
      ['', 'nas.local', '', '', '', PASSWORD, '', 'reader', PASSWORD, '', ...REST],
      { openSession: open, clientFactory: factory },
    );
    expect(ok).toBe(true);
    expect(transcript).toContain('"truenas_admin" has TrueNAS API access, but no role that may create an API key');
    expect(transcript).toContain('No key was created.');
    expect(open).toHaveBeenCalledTimes(2);
    expect(session.close).toHaveBeenCalledTimes(2);
    // Checked before anything about keys is read or asked.
    expect(session.keys).toHaveBeenCalledTimes(1);
    expect(session.create.mock.calls).toEqual([[KEY_NAME, 'reader']]);
    expect(written()).toMatchObject({ systems: [{ username: 'reader', apiKey: NEW_KEY }] });
  });

  it('goes back to pasting a key when no user that may create one is given', async () => {
    const { session, open } = fakeSession({ roles: [[]] });
    const { ok, transcript } = await run([...LOGIN, 'n', '', 'pasted', ...REST], { openSession: open });
    expect(ok).toBe(true);
    expect(transcript).toContain('no role that may create an API key');
    expect(transcript).not.toContain('will be created');
    expect(session.keys).not.toHaveBeenCalled();
    expect(session.create).not.toHaveBeenCalled();
    expect(session.reset).not.toHaveBeenCalled();
    expect(written()).toMatchObject({ systems: [{ apiKey: 'pasted' }] });
  });

  it.each([
    ['auth.me fails', () => Promise.reject(new Error('no such method'))],
    ['auth.me has no roles to read', () => Promise.resolve<unknown>({ username: 'truenas_admin' })],
  ])('goes on to create the key when %s', async (_case, me) => {
    const { session, open } = fakeSession();
    session.me.mockImplementation(me);
    const { factory } = fakeFactory();
    const { ok } = await run([...LOGIN, '', ...REST], { openSession: open, clientFactory: factory });
    expect(ok).toBe(true);
    expect(session.create).toHaveBeenCalledWith(KEY_NAME, 'truenas_admin');
  });

  it('goes back to pasting a key when the user stops trying', async () => {
    const { session, open } = fakeSession({ logins: [{ kind: 'refused', retryOtp: false }] });
    const { ok } = await run([...LOGIN, 'n', '', 'pasted', ...REST], { openSession: open });
    expect(ok).toBe(true);
    expect(session.create).not.toHaveBeenCalled();
    expect(written()).toMatchObject({ systems: [{ apiKey: 'pasted' }] });
  });

  it('creates nothing when the key is declined', async () => {
    const { session, open } = fakeSession();
    const { ok } = await run([...LOGIN, 'n', '', 'pasted', ...REST], { openSession: open });
    expect(ok).toBe(true);
    expect(session.create).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalled();
    expect(written()).toMatchObject({ systems: [{ apiKey: 'pasted' }] });
  });

  /** A config an earlier run wrote, which this run replaces. */
  function earlier(system: Record<string, unknown>, top: Record<string, unknown> = {}): void {
    writeFileSync(path, JSON.stringify({ ...top, systems: [{ name: 'truenas', username: 'truenas_admin', ...system }] }));
  }

  it('replaces the key the config it replaces records, by id, under the name the config keeps', async () => {
    earlier({ host: 'nas.local', apiKey: '3-OLD', apiKeyId: 3 }, { clientName: 'docker-a' });
    const { session, open } = fakeSession({
      keys: [{ id: 3, name: 'truenas-mcp (b6350e4480b7)', username: 'truenas_admin' }],
    });
    const { factory } = fakeFactory();
    const { ok, transcript } = await run([...LOGIN, '', ...REST], { openSession: open, clientFactory: factory, force: true });
    expect(ok).toBe(true);
    // Renamed for the client name, which the host name no longer decides.
    expect(session.reset).toHaveBeenCalledWith(3, 'truenas-mcp (docker-a)');
    expect(session.create).not.toHaveBeenCalled();
    expect(transcript).toContain(
      'The API key "truenas-mcp (b6350e4480b7)" (renamed "truenas-mcp (docker-a)") on "truenas", which the config\n  records, will be replaced',
    );
    expect(transcript).not.toContain('also has');
    expect(written()).toMatchObject({ clientName: 'docker-a', systems: [{ apiKey: RESET_KEY, apiKeyId: 3 }] });
  });

  it('reads the id of a key from the key itself where the config predates ids', async () => {
    earlier({ host: 'nas.local', apiKey: '3-OLD' });
    const { session, open } = fakeSession({ keys: [{ id: 3, name: KEY_NAME, username: 'truenas_admin' }] });
    const { factory } = fakeFactory();
    const { ok } = await run([...LOGIN, '', ...REST], { openSession: open, clientFactory: factory, force: true });
    expect(ok).toBe(true);
    expect(session.reset).toHaveBeenCalledWith(3, KEY_NAME);
  });

  it.each([
    ['on another host', 'elsewhere.local', { id: 3, name: KEY_NAME, username: 'truenas_admin' }, ['']],
    ["of another user's", 'nas.local', { id: 3, name: KEY_NAME, username: 'alice' }, []],
    ['not named as ours', 'nas.local', { id: 3, name: 'backup script', username: 'truenas_admin' }, []],
  ])('replaces no recorded key %s, and creates one beside it', async (_case, host, key, keepListed) => {
    earlier({ host, apiKey: '3-OLD' });
    const { session, open } = fakeSession({ keys: [key] });
    const { factory } = fakeFactory();
    // Create the key, and keep any listed for deletion.
    const { ok } = await run([...LOGIN, '', ...keepListed, ...REST], { openSession: open, clientFactory: factory, force: true });
    expect(ok).toBe(true);
    expect(session.reset).not.toHaveBeenCalled();
    expect(session.create).toHaveBeenCalled();
    expect(session.remove).not.toHaveBeenCalled();
  });

  it('replaces no key it has no record of, even one under its own name, and offers it for deletion', async () => {
    const { session, open } = fakeSession({
      keys: [{ id: 3, name: KEY_NAME, username: 'truenas_admin', created_at: { $date: Date.UTC(2026, 0, 2, 3, 4) } }],
    });
    const { factory } = fakeFactory();
    // Create the key, keep the old one by default.
    const { ok, transcript } = await run([...LOGIN, '', '', ...REST], { openSession: open, clientFactory: factory });
    expect(ok).toBe(true);
    expect(session.reset).not.toHaveBeenCalled();
    expect(session.create).toHaveBeenCalledWith(`${KEY_NAME} #2`, 'truenas_admin');
    expect(transcript).toContain(`"${KEY_NAME}" (id 3, created 2026-01-02 03:04 UTC)\n`);
    expect(transcript).toContain('TrueNAS does not record when a key was last\n  used');
    expect(session.remove).not.toHaveBeenCalled();
  });

  describe('knowing the system by its host id', () => {
    const RECORDED = { id: 3, name: KEY_NAME, username: 'truenas_admin' };

    it('replaces the recorded key of the same system reached by another host', async () => {
      earlier({ host: 'nas.local', apiKey: '3-OLD', apiKeyId: 3, hostId: HOST_ID });
      const { session, open } = fakeSession({ keys: [RECORDED] });
      const { factory } = fakeFactory();
      const { ok, transcript } = await run(['', '10.0.0.5', '', '', '', PASSWORD, '', ...REST], {
        openSession: open,
        clientFactory: factory,
        force: true,
      });
      expect(ok).toBe(true);
      expect(session.reset).toHaveBeenCalledWith(3, KEY_NAME);
      expect(session.create).not.toHaveBeenCalled();
      expect(transcript).toContain('Replace the key?');
      expect(transcript).toContain(`✓ Replaced API key "${KEY_NAME}"`);
      expect(written()).toMatchObject({ systems: [{ host: '10.0.0.5', apiKeyId: 3, hostId: HOST_ID }] });
      // The host id is proof enough; the old key is not tried.
      expect(factory).not.toHaveBeenCalledWith(expect.objectContaining({ apiKey: '3-OLD' }));
    });

    it.each([
      ['the old key no longer logs in', { apiKey: '3-OLD' }],
      ['the old key is in a variable this process lacks', { apiKeyEnv: 'GONE_KEY', apiKeyId: 3 }],
    ])('replaces no key on a shared host without a host id where %s', async (_case, key) => {
      earlier({ host: 'nas.local', ...key });
      const { session, open } = fakeSession({ keys: [RECORDED] });
      const { factory } = fakeFactory();
      const refusingOld: ClientFactory = (spec: SystemSpec) =>
        spec.apiKey === '3-OLD' ? Promise.reject(new Error('revoked')) : factory(spec);
      // Create the key, keep the listed one.
      const { ok } = await run([...LOGIN, '', '', ...REST], { openSession: open, clientFactory: refusingOld, force: true });
      expect(ok).toBe(true);
      expect(session.reset).not.toHaveBeenCalled();
      expect(session.create).toHaveBeenCalledWith(`${KEY_NAME} #2`, 'truenas_admin');
    });

    it('tries the old key only on the hosts the old entry lists', async () => {
      earlier({ host: 'nas.local', apiKey: '3-OLD', apiKeyId: 3 });
      const { session, open } = fakeSession({ keys: [RECORDED], hostId: null });
      const { factory } = fakeFactory();
      const { ok } = await run(['', 'nas.local, other.lan', '', '', '', PASSWORD, '', ...REST], {
        openSession: open,
        clientFactory: factory,
        force: true,
      });
      expect(ok).toBe(true);
      expect(session.reset).toHaveBeenCalledWith(3, KEY_NAME);
      expect(factory).toHaveBeenCalledWith(expect.objectContaining({ apiKey: '3-OLD', hostnames: ['nas.local'] }));
      expect(factory).not.toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: '3-OLD', hostnames: expect.arrayContaining(['other.lan']) as unknown }),
      );
    });

    it('replaces no recorded key of another system now at the same host', async () => {
      earlier({ host: 'nas.local', apiKey: '3-OLD', apiKeyId: 3, hostId: 'replaced-nas' });
      const { session, open } = fakeSession({ keys: [RECORDED] });
      const { factory } = fakeFactory();
      // Create the key, keep the listed one.
      const { ok } = await run([...LOGIN, '', '', ...REST], { openSession: open, clientFactory: factory, force: true });
      expect(ok).toBe(true);
      expect(session.reset).not.toHaveBeenCalled();
      expect(session.create).toHaveBeenCalledWith(`${KEY_NAME} #2`, 'truenas_admin');
    });

    it.each([
      ['the user may not read it', () => Promise.reject(new Error('Not authorized'))],
      ['the system answers none', () => Promise.resolve<unknown>(null)],
    ])('matches by host where %s', async (_case, hostId) => {
      earlier({ host: 'nas.local', apiKey: '3-OLD', apiKeyId: 3, hostId: HOST_ID });
      const { session, open } = fakeSession({ keys: [RECORDED] });
      session.hostId.mockImplementation(hostId);
      const { factory } = fakeFactory();
      const { ok } = await run([...LOGIN, '', ...REST], { openSession: open, clientFactory: factory, force: true });
      expect(ok).toBe(true);
      expect(session.reset).toHaveBeenCalledWith(3, KEY_NAME);
      expect(written()).not.toMatchObject({ systems: [{ hostId: expect.anything() as unknown }] });
    });
  });

  describe('a replaced key', () => {
    const OLD = { host: 'nas.local', apiKey: '3-OLD', apiKeyId: 3 };
    const RECORDED = { id: 3, name: KEY_NAME, username: 'truenas_admin' };
    // The old key stops logging in once the key is reset.
    const resetting = (factory: ClientFactory): ClientFactory => (spec: SystemSpec) =>
      spec.apiKey === '3-OLD' ? Promise.reject(new Error('revoked')) : factory(spec);

    it('is kept when input ends before the config is written, and replaced again by the next init', async () => {
      earlier({ ...OLD, hostId: HOST_ID });
      const before = readFileSync(path, 'utf8');
      const { open } = fakeSession({ keys: [RECORDED] });
      const { factory, call } = fakeFactory();
      const { ok, transcript } = await run([...LOGIN, ''], { openSession: open, clientFactory: factory, force: true });
      expect(ok).toBe(false);
      expect(call).not.toHaveBeenCalled();
      expect(transcript).toContain(`The API key "${KEY_NAME}" on "truenas" was replaced`);
      expect(transcript).toContain('run "init" again to replace it once more');
      expect(readFileSync(path, 'utf8')).toBe(before);

      const again = fakeSession({ keys: [RECORDED] });
      const next = await run([...LOGIN, '', ...REST], {
        openSession: again.open,
        clientFactory: resetting(factory),
        force: true,
      });
      expect(next.ok).toBe(true);
      expect(again.session.reset).toHaveBeenCalledWith(3, KEY_NAME);
      expect(again.session.create).not.toHaveBeenCalled();
    });

    it('is kept when input ends with no host id recorded, which says the next init creates a new key', async () => {
      earlier(OLD);
      const { open } = fakeSession({ keys: [RECORDED] });
      const { factory } = fakeFactory();
      const { ok, transcript } = await run([...LOGIN, ''], { openSession: open, clientFactory: factory, force: true });
      expect(ok).toBe(false);
      expect(transcript).toContain(`The API key "${KEY_NAME}" on "truenas" was replaced`);
      expect(transcript).not.toContain('replace it once more');
      expect(transcript).toContain('it creates a new key and offers this one for deletion');

      // Create the key, keep the replaced one.
      const again = fakeSession({ keys: [RECORDED] });
      const next = await run([...LOGIN, '', '', ...REST], {
        openSession: again.open,
        clientFactory: resetting(factory),
        force: true,
      });
      expect(next.ok).toBe(true);
      expect(again.session.reset).not.toHaveBeenCalled();
      expect(again.session.create).toHaveBeenCalledWith(`${KEY_NAME} #2`, 'truenas_admin');
    });

    it.each([
      ['a host id', { hostId: HOST_ID }, 'It was kept, since the config records it'],
      ['no host id', {}, 'it creates a new key and offers this one for deletion'],
    ])('is kept when it fails to log in, with %s recorded', async (_case, recorded, says) => {
      earlier({ ...OLD, ...recorded });
      const { session, open } = fakeSession({ keys: [RECORDED] });
      const { factory } = fakeFactory();
      const refusingReset: ClientFactory = (spec: SystemSpec) =>
        spec.apiKey === RESET_KEY ? Promise.reject(new Error('refused')) : factory(spec);
      const { ok, transcript } = await run([...LOGIN, '', '', 'pasted', ...REST], {
        openSession: open,
        clientFactory: refusingReset,
        force: true,
      });
      expect(ok).toBe(true);
      expect(session.remove).not.toHaveBeenCalled();
      expect(transcript).toContain(says);
    });
  });

  it('says to run init with -it when input ends in a container', async () => {
    const { ok, transcript } = await run(['', 'nas.local'], { inContainer: true });
    expect(ok).toBe(false);
    expect(transcript).toContain('docker run -it');
  });

  describe('naming the install', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('asks for a name in a container, whose host name changes, and keeps it in the config', async () => {
      const { session, open } = fakeSession();
      const { factory } = fakeFactory();
      const { ok, transcript } = await run([...LOGIN, 'laptop-docker', '', ...REST], {
        openSession: open,
        clientFactory: factory,
        localHostname: '46efdad25ef8',
        inContainer: true,
      });
      expect(ok).toBe(true);
      expect(transcript).toContain('truenas-mcp runs in a container here');
      expect(session.create).toHaveBeenCalledWith('truenas-mcp (laptop-docker)', 'truenas_admin');
      expect(written()).toMatchObject({ clientName: 'laptop-docker' });
    });

    it('takes the name from TRUENAS_MCP_CLIENT_NAME without asking', async () => {
      vi.stubEnv('TRUENAS_MCP_CLIENT_NAME', ' ci-runner ');
      const { session, open } = fakeSession();
      const { factory } = fakeFactory();
      const { ok, transcript } = await run([...LOGIN, '', ...REST], {
        openSession: open,
        clientFactory: factory,
        inContainer: true,
      });
      expect(ok).toBe(true);
      expect(transcript).not.toContain('Name for this install');
      expect(session.create).toHaveBeenCalledWith('truenas-mcp (ci-runner)', 'truenas_admin');
      expect(written()).toMatchObject({ clientName: 'ci-runner' });
    });

    it('asks for a name where the variable and the host name are both too long', async () => {
      vi.stubEnv('TRUENAS_MCP_CLIENT_NAME', 'x'.repeat(65));
      const { session, open } = fakeSession();
      const { factory } = fakeFactory();
      const { ok, transcript } = await run([...LOGIN, 'y'.repeat(65), 'short', '', ...REST], {
        openSession: open,
        clientFactory: factory,
        localHostname: 'h'.repeat(65),
      });
      expect(ok).toBe(true);
      expect(transcript).toContain('TRUENAS_MCP_CLIENT_NAME cannot name this install: At most 64 characters.');
      expect(transcript).toContain("This machine's host name is too long to name this install.");
      expect(session.create).toHaveBeenCalledWith('truenas-mcp (short)', 'truenas_admin');
      expect(written()).toMatchObject({ clientName: 'short' });
    });

    it('asks for no name where no key is created', async () => {
      // name, host, the key in the file, paste a key, username, key.
      const { ok, transcript } = await run(['', 'nas.local', '', '2', '', '1-pasted', ...REST], { inContainer: true });
      expect(ok).toBe(true);
      expect(transcript).not.toContain('Name for this install');
      expect(written()).toEqual({
        systems: [{ name: 'truenas', host: 'nas.local', username: 'truenas_admin', apiKey: '1-pasted', apiKeyId: 1 }],
      });
    });
  });

  it("offers to delete the user's keys left under another host name, keeping each by default", async () => {
    const { session, open } = fakeSession({
      keys: [
        { id: 4, name: 'truenas-mcp (old-laptop)', username: 'truenas_admin' },
        { id: 5, name: 'truenas-mcp (desktop) #2', username: 'truenas_admin' },
        { id: 6, name: 'truenas-mcp (other)', username: 'alice' },
        { id: 8, name: 'backup script', username: 'truenas_admin' },
      ],
    });
    const { factory } = fakeFactory();
    // Create the key, delete the first, keep the second by default.
    const { ok, transcript } = await run([...LOGIN, '', 'y', '', ...REST], { openSession: open, clientFactory: factory });
    expect(ok).toBe(true);
    expect(transcript).toContain('"truenas_admin" also has these keys from truenas-mcp on "truenas"');
    expect(transcript).toContain('"truenas-mcp (old-laptop)" (id 4)');
    expect(transcript).not.toContain('truenas-mcp (other)');
    expect(transcript).not.toContain('backup script');
    expect(transcript).toContain('✓ Deleted "truenas-mcp (old-laptop)"');
    expect(session.remove.mock.calls).toEqual([[4]]);
    expect(session.create).toHaveBeenCalledWith(KEY_NAME, 'truenas_admin');
  });

  it('creates the key when deleting an old one fails, naming the one to delete by hand', async () => {
    const { session, open } = fakeSession({ keys: [{ id: 4, name: 'truenas-mcp (old-laptop)', username: 'truenas_admin' }] });
    session.remove.mockRejectedValue(new Error('not allowed'));
    const { factory } = fakeFactory();
    const { ok, transcript } = await run([...LOGIN, '', 'y', ...REST], { openSession: open, clientFactory: factory });
    expect(ok).toBe(true);
    expect(transcript).toContain(`✗ Could not delete "truenas-mcp (old-laptop)" (not allowed); delete it on the system's API Keys page`);
    expect(written()).toMatchObject({ systems: [{ apiKey: NEW_KEY }] });
  });

  it('offers no key for deletion when the user declines to create one', async () => {
    const { session, open } = fakeSession({ keys: [{ id: 4, name: 'truenas-mcp (old-laptop)', username: 'truenas_admin' }] });
    const { transcript } = await run([...LOGIN, 'n', '', 'pasted', ...REST], { openSession: open });
    expect(transcript).not.toContain('also has');
    expect(session.remove).not.toHaveBeenCalled();
  });

  const SECOND = ['nas2', '10.0.0.5', '', '', '', PASSWORD, ''];

  it('never replaces a key created earlier in the same run, which may be the same system', async () => {
    const { session, open } = fakeSession();
    session.keys
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 7, name: KEY_NAME, username: 'truenas_admin', keyhash: 'hash-7' }]);
    const { factory } = fakeFactory();
    const { ok } = await run([...LOGIN, '', 'y', ...SECOND, ...REST], { openSession: open, clientFactory: factory });
    expect(ok).toBe(true);
    expect(session.reset).not.toHaveBeenCalled();
    expect(session.create.mock.calls).toEqual([
      [KEY_NAME, 'truenas_admin'],
      [`${KEY_NAME} #2`, 'truenas_admin'],
    ]);
  });

  it('marks a key created earlier in the same run as in use, and offers only the others', async () => {
    const { session, open } = fakeSession();
    session.keys.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: 7, name: KEY_NAME, username: 'truenas_admin', keyhash: 'hash-7' },
      { id: 4, name: 'truenas-mcp (old-laptop)', username: 'truenas_admin' },
    ]);
    const { factory } = fakeFactory();
    // The second system: create, keep the old key.
    const { ok, transcript } = await run([...LOGIN, '', 'y', ...SECOND, '', ...REST], {
      openSession: open,
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(transcript).toContain(`"${KEY_NAME}" (id 7): in use by this config, kept`);
    expect(transcript).not.toContain(`Delete "${KEY_NAME}"?`);
    expect(transcript).toContain('Delete "truenas-mcp (old-laptop)"?');
  });

  it.each([
    ['the session answers something other than a list', { keys: null }, 'the list of API keys could not be read'],
    ['the login answers EXPIRED', { logins: [{ kind: 'other', responseType: 'EXPIRED' }] }, 'the login answered EXPIRED'],
  ] as const)('goes back to pasting a key when %s', async (_case, script, message) => {
    const { session, open } = fakeSession(script as Parameters<typeof fakeSession>[0]);
    const { ok, transcript } = await run([...LOGIN, '', 'pasted', ...REST], { openSession: open });
    expect(ok).toBe(true);
    expect(transcript).toContain(`✗ ${message}`);
    expect(session.create).not.toHaveBeenCalled();
    expect(written()).toMatchObject({ systems: [{ apiKey: 'pasted' }] });
  });

  it('goes back to pasting a key when the key arrives without its secret', async () => {
    const { session, open } = fakeSession();
    session.create.mockResolvedValue({ id: 7 });
    const { ok, transcript } = await run([...LOGIN, '', '', 'pasted', ...REST], { openSession: open });
    expect(ok).toBe(true);
    expect(transcript).toContain(`the system answered without the key for "${KEY_NAME}"`);
  });

  it('gives up on a system that does not answer, naming it', async () => {
    const open = vi.fn<SessionOpener>(() => new Promise(() => undefined));
    const { ok, transcript } = await run(['', 'nas.local', '', '', '', 'pasted', ...REST], {
      openSession: open,
      verifyTimeoutMs: 50,
    });
    expect(ok).toBe(true);
    expect(transcript).toContain('Connecting to "truenas": no answer within 0.05s');
    expect(written()).toMatchObject({ systems: [{ apiKey: 'pasted' }] });
  });

  it('deletes a new key that cannot log in, and says so without the secrets', async () => {
    const { session, open } = fakeSession();
    const factory = vi.fn<ClientFactory>(() => Promise.reject(new Error(`refused ${NEW_KEY}`)));
    const { ok, transcript } = await run([...LOGIN, '', '', 'pasted', ...REST], {
      openSession: open,
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(session.remove).toHaveBeenCalledWith(7);
    expect(transcript).toContain(`the new key "${KEY_NAME}" did not log in`);
    expect(transcript).toContain('it was deleted');
    expect(transcript).not.toContain(NEW_KEY);
    expect(written()).toMatchObject({ systems: [{ apiKey: 'pasted' }] });
  });

  it('names the key to delete by hand when deleting a failed one fails too', async () => {
    const { session, open } = fakeSession();
    session.remove.mockRejectedValue(new Error('not allowed'));
    const factory = vi.fn<ClientFactory>(() => Promise.reject(new Error('refused')));
    const { transcript } = await run([...LOGIN, '', '', 'pasted', ...REST], {
      openSession: open,
      clientFactory: factory,
    });
    expect(transcript).toContain("deleting it failed too (not allowed); delete key 7 on the system's API Keys page");
  });

  it('deletes the key it created when input ends before the config is written', async () => {
    const { open } = fakeSession();
    const { factory, call, close } = fakeFactory();
    const { ok, transcript } = await run([...LOGIN, ''], { openSession: open, clientFactory: factory });
    expect(ok).toBe(false);
    expect(call).toHaveBeenCalledWith('api_key.delete', [7]);
    expect(close).toHaveBeenCalled();
    expect(transcript).toContain(`Deleted the API key "${KEY_NAME}" created on "truenas"`);
    expect(() => written()).toThrow();
  });

  it('names a key it could not delete after an aborted run, without the key', async () => {
    const { open } = fakeSession();
    const { factory } = fakeFactory(() => throwError(() => new Error(`denied for ${NEW_KEY}`)));
    const { ok, transcript } = await run([...LOGIN, ''], { openSession: open, clientFactory: factory });
    expect(ok).toBe(false);
    expect(transcript).toContain(`✗ Could not delete the API key "${KEY_NAME}" (id 7) created on "truenas"`);
    expect(transcript).toContain("Delete it on the system's API Keys page");
    expect(transcript).not.toContain(NEW_KEY);
  });

  it('keeps the key when the config was written and a later step fails', async () => {
    const { open } = fakeSession();
    const { factory, call } = fakeFactory();
    let logins = 0;
    const failingLater: ClientFactory = (spec: SystemSpec) => (++logins === 1 ? factory(spec) : Promise.reject(new Error('down')));
    const { ok } = await run([...LOGIN, '', 'n', '', '', 'y'], { openSession: open, clientFactory: failingLater });
    expect(ok).toBe(false);
    expect(call).not.toHaveBeenCalled();
    expect(written()).toMatchObject({ systems: [{ apiKey: NEW_KEY }] });
  });

  it('masks the password on a TTY', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input });
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk));
    const transcript = (): string => Buffer.concat(chunks).toString();
    const { open } = fakeSession();
    const { factory } = fakeFactory();
    const done = runInit({
      path, input, output, readCertificate: presented(true), localHostname: 'laptop', openSession: open, clientFactory: factory,
    });
    const answer = async (prompt: string, reply: string): Promise<void> => {
      await vi.waitFor(() => {
        if (!transcript().includes(prompt)) {
          throw new Error(`still waiting for prompt "${prompt}"`);
        }
      });
      input.write(reply);
    };
    await answer('Name (how the LLM', '\n');
    await answer('Host (comma-separate', 'nas.local\n');
    await answer('Where should truenas-mcp read', '\n');
    await answer('How should truenas-mcp sign in', '\n');
    await answer('Username to log in as', '\n');
    await answer('Password (input masked', `${PASSWORD}\n`);
    await answer('Create the key?', '\n');
    await answer('Add another system?', 'n\n');
    await answer('Read-only mode?', '\n');
    await answer('audit log path', '\n');
    await answer('Verify connectivity', 'n\n');
    expect(await done).toBe(true);
    expect(transcript()).toContain('*'.repeat(PASSWORD.length));
    expect(transcript()).not.toContain(PASSWORD);
  });
});

describe('init keeping the key in an environment variable', () => {
  const VARIABLE = 'TRUENAS_TRUENAS_API_KEY';

  it('names the variable in the config, and shows a created key once, never writing it', async () => {
    const { open } = fakeSession();
    const { factory } = fakeFactory();
    // name, host, an environment variable, its default name, then as LOGIN.
    const { ok, transcript } = await run(['', 'nas.local', '2', '', '', '', PASSWORD, '', ...REST], {
      openSession: open,
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(written()).toEqual({
      clientName: 'laptop',
      systems: [
        { name: 'truenas', host: 'nas.local', username: 'truenas_admin', apiKeyEnv: VARIABLE, apiKeyId: 7, hostId: HOST_ID },
      ],
    });
    expect(readFileSync(path, 'utf8')).not.toContain(NEW_KEY);
    expect(transcript).toContain(`It is shown to\n  you once, to keep as ${VARIABLE}`);
    expect(transcript.split(NEW_KEY)).toHaveLength(2);
    expect(transcript.indexOf(NEW_KEY)).toBeGreaterThan(transcript.indexOf(`Wrote ${path}`));
    expect(transcript).toContain(`The server starts only once its environment sets ${VARIABLE}.`);
    expect(transcript).toContain("never as values in your MCP host's config");
    expect(transcript).not.toContain('it contains API keys');
    expect(transcript).not.toContain(PASSWORD);
  });

  it('never shows a created key that is deleted because the config was not written', async () => {
    const { open } = fakeSession();
    const { factory, call } = fakeFactory();
    // As above, then input ends at "Add another system?".
    const { ok, transcript } = await run(['', 'nas.local', '2', '', '', '', PASSWORD, ''], {
      openSession: open,
      clientFactory: factory,
    });
    expect(ok).toBe(false);
    expect(call).toHaveBeenCalledWith('api_key.delete', [7]);
    expect(transcript).not.toContain(NEW_KEY);
  });

  it('never echoes a pasted key, and verifies with it though the variable is unset here', async () => {
    const close = vi.fn();
    const factory = vi.fn<ClientFactory>(() => Promise.resolve({ close } as unknown as TrueNasApiClient));
    // name, host, an environment variable named NAS1_API_KEY, paste a key,
    // username, key, no more systems, not read-only, no audit log, verify.
    const { ok, transcript } = await run(
      ['', 'nas.local', '2', 'NAS1_API_KEY', '2', '', 'pasted-key', 'n', '', '', ''],
      { clientFactory: factory },
    );
    expect(ok).toBe(true);
    expect(written()).toEqual({
      systems: [{ name: 'truenas', host: 'nas.local', username: 'truenas_admin', apiKeyEnv: 'NAS1_API_KEY' }],
    });
    expect(readFileSync(path, 'utf8')).not.toContain('pasted-key');
    expect(transcript).not.toContain('pasted-key');
    expect(transcript).toContain(`Put the key you pasted for "truenas" in the truenas-mcp server's environment\n  as NAS1_API_KEY`);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'pasted-key' }));
    expect(transcript).toContain('✓ Connected and authenticated: truenas');
  });

  it("re-prompts for a name no variable can have, and for another system's variable", async () => {
    const { ok, transcript } = await run([
      'nas1', 'a.local', '2', 'NAS-1-KEY', 'NAS_KEY', '2', '', 'k1',
      'y', 'nas2', 'b.local', '2', 'NAS_KEY', 'NAS2_KEY', '2', '', 'k2',
      ...REST,
    ]);
    expect(ok).toBe(true);
    expect(transcript).toContain('an environment variable name is letters, digits and "_"');
    expect(transcript).toContain("Another system's key is already read from NAS_KEY");
    expect(written()).toMatchObject({ systems: [{ apiKeyEnv: 'NAS_KEY' }, { apiKeyEnv: 'NAS2_KEY' }] });
  });
});

describe('otherKeys', () => {
  it("lists the user's other keys named as ours but the one replaced, marking those in use", () => {
    const rows = [
      { id: 1, name: KEY_NAME, username: 'bob' },
      { id: 2, name: 'truenas-mcp (old)', username: 'bob', keyhash: 'h2', created_at: { $date: Date.UTC(2026, 4, 6, 7, 8, 9) } },
      { id: 3, name: 'truenas-mcp (old) #3', username: 'bob', created_at: 'not a date' },
      { id: 4, name: 'truenas-mcp (old)x', username: 'bob' },
      { id: 5, name: 'truenas-mcp (gone)', username: 'bob', keyhash: 'h5' },
      { id: 6, name: 'truenas-mcp (theirs)', username: 'alice' },
      { id: 8, name: 'truenas-mcp (other system)', username: 'bob' },
    ];
    expect(
      otherKeys(rows, 'bob', { replacing: 1, keep: [{ id: 5, name: 'truenas-mcp (gone)', keyhash: 'h5' }], inUse: [8] }),
    ).toEqual([
      { id: 2, name: 'truenas-mcp (old)', created: '2026-05-06 07:08 UTC', inUse: false },
      { id: 3, name: 'truenas-mcp (old) #3', inUse: false },
      { id: 5, name: 'truenas-mcp (gone)', inUse: true },
      { id: 8, name: 'truenas-mcp (other system)', inUse: true },
    ]);
  });
});

describe('chooseKey', () => {
  it('takes the first name no key holds, replacing nothing without a record', () => {
    expect(chooseKey([], KEY_NAME, 'bob')).toEqual({ name: KEY_NAME });
    expect(
      chooseKey(
        [
          { id: 1, name: KEY_NAME, username: 'alice' },
          { id: 2, name: `${KEY_NAME} #2`, username: 'bob' },
          { name: `${KEY_NAME} #3` },
        ],
        KEY_NAME,
        'bob',
      ),
    ).toEqual({ name: `${KEY_NAME} #3` });
  });

  it("replaces a recorded key that is still the user's and named as ours, renaming it to a free name", () => {
    const rows = [
      { id: 1, name: KEY_NAME, username: 'alice' },
      { id: 2, name: 'truenas-mcp (b6350e4480b7)', username: 'bob' },
    ];
    expect(chooseKey(rows, KEY_NAME, 'bob', [], [9, 2])).toEqual({ name: `${KEY_NAME} #2`, replace: 2 });
    // Under the name it already has.
    expect(chooseKey([{ id: 2, name: KEY_NAME, username: 'bob' }], KEY_NAME, 'bob', [], [2])).toEqual({
      name: KEY_NAME,
      replace: 2,
    });
    // Never a key created earlier in the run.
    expect(chooseKey(rows, KEY_NAME, 'bob', [{ id: 2, name: 'truenas-mcp (b6350e4480b7)' }], [2])).toEqual({
      name: `${KEY_NAME} #2`,
    });
  });
});
