import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { TrueNasApiClient } from '@truenas/api-client';
import type { ClientFactory } from '@truenas/mcp-base';
import { getGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CertificateReader, PresentedCertificate } from '@/certificate';
import { runInit } from '@/init';
import { CertificateChangedError } from '@/pinning';
import { startTlsServer } from '../tests/helpers/tls-server';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tnmcp-init-'));
  path = join(dir, 'nested', 'config.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A host whose certificate cannot be read: nothing to pin, so `init` asks no
 * pin question and still asks the self-signed one.
 */
const unreachable: CertificateReader = () => Promise.reject(new Error('connect ECONNREFUSED'));

async function run(
  answers: string[],
  options: {
    force?: boolean;
    clientFactory?: ClientFactory;
    verifyTimeoutMs?: number;
    readCertificate?: CertificateReader;
  } = {},
): Promise<{ ok: boolean; transcript: string }> {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => chunks.push(chunk));
  input.end(answers.map((answer) => `${answer}\n`).join(''));
  const ok = await runInit({ path, input, output, readCertificate: unreachable, ...options });
  return { ok, transcript: Buffer.concat(chunks).toString() };
}

function written(): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Enough TTY surface for readline to enter terminal mode (echo + keypress). */
class FakeTty extends PassThrough {
  isTTY = true;
  setRawMode(): this {
    return this;
  }
}

describe('runInit', () => {
  it('creates a single-system config using the defaults', async () => {
    // name (default), host, key in the file (default), username (default),
    // apiKey, no self-signed, no more systems, not read-only, no audit log,
    // skip verification.
    const { ok, transcript } = await run(['', 'nas.local', '', '', 'secret-key', '', 'n', '', '', 'n']);
    expect(ok).toBe(true);
    expect(transcript).toContain(`Wrote ${path}`);
    expect(written()).toEqual({
      systems: [
        { name: 'truenas', host: 'nas.local', username: 'truenas_admin', apiKey: 'secret-key' },
      ],
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('turns comma-separated hosts into a hostnames list and keeps the audit log', async () => {
    const audit = join(dir, 'audit.jsonl');
    const { ok, transcript } = await run([
      'nas1', 'a.local, 10.0.0.5', '', 'root', 'k', '', 'n', '', audit, 'n',
    ]);
    expect(ok).toBe(true);
    expect(written()).toEqual({
      systems: [{ name: 'nas1', hostnames: ['a.local', '10.0.0.5'], username: 'root', apiKey: 'k' }],
      auditLog: audit,
    });
    // The probe-write both confirmed and created the sink target.
    expect(transcript).toContain(`✓ Audit log ${audit} is writable`);
    expect(statSync(audit).mode & 0o777).toBe(0o600);
  });

  it('records read-only mode when asked for', async () => {
    const { ok } = await run(['', 'nas.local', '', '', 'k', '', 'n', 'y', '', 'n']);
    expect(ok).toBe(true);
    expect(written()).toMatchObject({ readOnly: true });
  });

  it('re-prompts on hosts that are URLs or not parseable, and accepts host:port', async () => {
    const { ok, transcript } = await run([
      'nas1', 'https://a.local', 'a b', 'nas.local:8443', '', '', 'k', '', 'n', '', '', 'n',
    ]);
    expect(ok).toBe(true);
    expect(transcript).toContain('"https://a.local" must be a bare host');
    expect(transcript).toContain('"a b" is not a valid hostname or IP address');
    expect(written()).toMatchObject({ systems: [{ name: 'nas1', host: 'nas.local:8443' }] });
  });

  it('tightens a pre-existing audit file to mode 600 during the probe', async () => {
    const audit = join(dir, 'audit.jsonl');
    writeFileSync(audit, '', { mode: 0o644 });
    const { ok, transcript } = await run(['', 'nas.local', '', '', 'k', '', 'n', '', audit, 'n']);
    expect(ok).toBe(true);
    expect(transcript).toContain(`✓ Audit log ${audit} is writable`);
    expect(statSync(audit).mode & 0o777).toBe(0o600);
  });

  it('rejects a directory as the audit log path and probes the accepted one', async () => {
    const audit = join(dir, 'audit.jsonl');
    const { ok, transcript } = await run(['', 'nas.local', '', '', 'k', '', 'n', '', dir, audit, 'n']);
    expect(ok).toBe(true);
    expect(transcript).toContain(`${dir} is a directory`);
    expect(written()).toMatchObject({ auditLog: audit });
  });

  it('keeps the written config and reports failure when the audit log is unwritable', async () => {
    // A file where the audit log's parent directory should be: the mkdir in
    // the probe fails the same way the runtime sink's would.
    writeFileSync(join(dir, 'blocker'), '');
    const audit = join(dir, 'blocker', 'audit.jsonl');
    const { ok, transcript } = await run(['', 'nas.local', '', '', 'k', '', 'n', '', audit, 'n']);
    expect(ok).toBe(false);
    expect(transcript).toContain(`✗ Cannot write audit log ${audit}`);
    expect(transcript).toContain('written anyway');
    expect(written()).toMatchObject({ auditLog: audit });
  });

  it('aborts before asking anything when the config destination is unwritable', async () => {
    writeFileSync(join(dir, 'blocker'), '');
    path = join(dir, 'blocker', 'config.json');
    const { ok, transcript } = await run([]);
    expect(ok).toBe(false);
    expect(transcript).toContain(`Cannot write ${path}`);
    expect(transcript).not.toContain('First TrueNAS system');
  });

  it('re-prompts when the host answer contains no hosts', async () => {
    const { ok, transcript } = await run(['nas1', ', ,', 'a.local', '', '', 'k', '', 'n', '', '', 'n']);
    expect(ok).toBe(true);
    expect(transcript).toContain('At least one host is required');
    expect(written()).toMatchObject({ systems: [{ name: 'nas1', host: 'a.local' }] });
  });

  it('collects multiple systems and re-prompts on reserved or duplicate names', async () => {
    const { ok, transcript } = await run([
      // First system: "all" is rejected, then accepted as nas1.
      'all', 'nas1', 'a.local', '', '', 'k1', '',
      // Second system: duplicate rejected, then nas2.
      'y', 'nas1', 'nas2', 'b.local', '', '', 'k2', '',
      'n', '', '', 'n',
    ]);
    expect(ok).toBe(true);
    expect(transcript).toContain('"all" is a reserved system name');
    expect(transcript).toContain('"nas1" is already used');
    expect((written() as { systems: { name: string }[] }).systems.map((s) => s.name)).toEqual([
      'nas1',
      'nas2',
    ]);
  });

  it('leaves an existing config untouched when overwrite is declined', async () => {
    path = join(dir, 'config.json');
    writeFileSync(path, '{"existing":true}');
    const { ok, transcript } = await run(['n']);
    expect(ok).toBe(false);
    expect(transcript).toContain('Aborted');
    expect(readFileSync(path, 'utf8')).toBe('{"existing":true}');
  });

  it('overwrites without asking when force is set', async () => {
    path = join(dir, 'config.json');
    writeFileSync(path, '{"existing":true}');
    const { ok } = await run(['', 'nas.local', '', '', 'k', '', 'n', '', '', 'n'], { force: true });
    expect(ok).toBe(true);
    expect(written()).toHaveProperty('systems');
  });

  it('verifies connectivity through the injected client factory', async () => {
    const close = vi.fn();
    const factory: ClientFactory = () =>
      Promise.resolve({ close } as unknown as TrueNasApiClient);
    // Empty last answer takes the verification default (yes).
    const { ok, transcript } = await run(['', 'nas.local', '', '', 'k', '', 'n', '', '', ''], {
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(transcript).toContain('✓ Connected and authenticated: truenas');
    expect(close).toHaveBeenCalled();
  });

  it('keeps the written config and reports failure when verification fails', async () => {
    const factory: ClientFactory = () => Promise.reject(new Error('self-signed certificate'));
    const { ok, transcript } = await run(['', 'nas.local', '', '', 'k', '', 'n', '', '', 'y'], {
      clientFactory: factory,
    });
    expect(ok).toBe(false);
    expect(transcript).toContain('✗ Failed to connect: truenas: self-signed certificate');
    expect(transcript).toContain('Re-run "init" while the system is reachable, and pin it.');
    expect(transcript).toContain('written anyway');
    expect(written()).toHaveProperty('systems');
  });

  it("records the system's allowSelfSigned and applies it to that system alone during verification", async () => {
    const tlsBefore = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    const before = getGlobalDispatcher();
    let during: { tls: string | undefined; dispatcher: unknown } | undefined;
    const factory: ClientFactory = () => {
      during = { tls: process.env['NODE_TLS_REJECT_UNAUTHORIZED'], dispatcher: getGlobalDispatcher() };
      return Promise.resolve({ close: vi.fn() } as unknown as TrueNasApiClient);
    };
    const { ok, transcript } = await run(['nas1', 'nas.local', '', '', 'k', 'y', 'n', '', '', ''], {
      clientFactory: factory,
    });
    expect(ok).toBe(true);
    expect(transcript).toContain('Allow a self-signed certificate for "nas1"?');
    expect(written()).toEqual({
      systems: [{ name: 'nas1', host: 'nas.local', username: 'truenas_admin', apiKey: 'k', allowSelfSigned: true }],
    });
    expect(during?.tls).toBe(tlsBefore);
    expect(during?.dispatcher).not.toBe(before);
    expect(getGlobalDispatcher()).toBe(before);
  });

  it('closes clients created before a verification timeout', async () => {
    const close = vi.fn();
    const factory: ClientFactory = (spec) =>
      spec.name === 'a1'
        ? Promise.resolve({ close } as unknown as TrueNasApiClient)
        : new Promise<TrueNasApiClient>(() => undefined);
    const { ok, transcript } = await run(
      ['a1', 'h1', '', '', 'k1', '', 'y', 'a2', 'h2', '', '', 'k2', '', 'n', '', '', ''],
      { clientFactory: factory, verifyTimeoutMs: 50 },
    );
    expect(ok).toBe(false);
    expect(transcript).toContain('Timed out');
    // a1's client resolved before the timeout but was never registered —
    // it must still be closed, or its sockets would keep the process alive.
    expect(close).toHaveBeenCalled();
  });

  it('masks the API-key echo with asterisks on a TTY', async () => {
    const input = new FakeTty();
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk));
    const transcript = (): string => Buffer.concat(chunks).toString();

    const done = runInit({ path, input, output, readCertificate: unreachable });
    // Answers are driven prompt-by-prompt, like real typing: masking is
    // per-question state, so type-ahead would echo under the previous prompt.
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
    await answer('Choice', '\n');
    await answer('Username the API key', '\n');
    await answer('API key (input masked)', 'SECRETKEY\n');
    await answer('Allow a self-signed certificate for "truenas"?', '\n');
    await answer('Add another system?', 'n\n');
    await answer('Read-only mode?', '\n');
    await answer('audit log path', '\n');
    await answer('Verify connectivity', 'n\n');
    expect(await done).toBe(true);

    // Terminal mode echoes normal answers…
    expect(transcript()).toContain('nas.local');
    // …but the key is redrawn as one '*' per typed character, never in clear.
    expect(transcript()).toContain('*'.repeat('SECRETKEY'.length));
    expect(transcript()).not.toContain('SECRETKEY');
  });

  it('aborts gracefully when input ends before setup finishes', async () => {
    const { ok, transcript } = await run([]);
    expect(ok).toBe(false);
    expect(transcript).toContain('Input ended before setup finished — aborting.');
  });

  it('times out instead of hanging when a system never responds', async () => {
    const factory: ClientFactory = () => new Promise<TrueNasApiClient>(() => undefined);
    const { ok, transcript } = await run(['', 'nas.local', '', '', 'k', '', 'n', '', '', 'y'], {
      clientFactory: factory,
      verifyTimeoutMs: 50,
    });
    expect(ok).toBe(false);
    expect(transcript).toContain('Timed out after 0.05s');
    expect(transcript).toContain('written anyway');
  });
});

describe('runInit certificate pinning', () => {
  const FINGERPRINT = Array.from({ length: 32 }, (_, i) => (i + 16).toString(16)).join(':').toUpperCase();
  const presented = (trusted: boolean): CertificateReader => () =>
    Promise.resolve<PresentedCertificate>({
      fingerprint: FINGERPRINT,
      subject: 'truenas.local',
      issuer: 'truenas.local',
      validTo: 'Nov  7 00:00:00 2126 GMT',
      trusted,
    });

  it('pins the certificate the system presents, and asks nothing about self-signed ones', async () => {
    // name, host, pin (default yes), key in the file, paste a key, username,
    // apiKey, no more systems, not read-only, no audit log, skip verification.
    const { ok, transcript } = await run(['', 'nas.local', '', '', '2', '', 'k', 'n', '', '', 'n'], {
      readCertificate: presented(false),
    });
    expect(ok).toBe(true);
    expect(transcript).toContain(`SHA-256  ${FINGERPRINT}`);
    expect(transcript).not.toContain('Allow a self-signed certificate');
    expect(written()).toEqual({
      systems: [
        {
          name: 'truenas',
          host: 'nas.local',
          username: 'truenas_admin',
          apiKey: 'k',
          tlsFingerprint: FINGERPRINT,
        },
      ],
    });
  });

  it('pins nothing for a trusted certificate, and asks nothing about self-signed ones', async () => {
    const { ok, transcript } = await run(['', 'nas.local', '', '2', '', 'k', 'n', '', '', 'n'], {
      readCertificate: presented(true),
    });
    expect(ok).toBe(true);
    expect(transcript).not.toContain('Allow a self-signed certificate');
    expect(written()).toEqual({
      systems: [{ name: 'truenas', host: 'nas.local', username: 'truenas_admin', apiKey: 'k' }],
    });
  });

  it('asks about a self-signed certificate when the pin is declined, for that system alone', async () => {
    // First system: decline the pin, allow self-signed. Second: trusted, so
    // the key's location comes before the sign-in choice.
    const { ok, transcript } = await run(
      ['nas1', 'nas.local', 'n', '', '', 'k', 'y', 'y', 'nas2', 'nas2.local', '', '2', '', 'k2', 'n', '', '', 'n'],
      { readCertificate: (host) => presented(host === 'nas2.local')(host) },
    );
    expect(ok).toBe(true);
    expect(transcript).toContain('No certificate is pinned for "nas1"');
    expect(transcript).not.toContain('Allow a self-signed certificate for "nas2"');
    const { systems } = written() as { systems: Record<string, unknown>[] };
    expect(systems[0]).toMatchObject({ name: 'nas1', allowSelfSigned: true });
    expect(systems[0]).not.toHaveProperty('tlsFingerprint');
    expect(systems[1]).not.toHaveProperty('allowSelfSigned');
    expect(written()).not.toHaveProperty('allowSelfSigned');
  });

  it('names an unpinned self-signed certificate at verification, with the pinning hint', async () => {
    const tls = await startTlsServer('a');
    try {
      // name, host, key in the file, username, apiKey, no self-signed, no more
      // systems, not read-only, no audit log, verify.
      const { ok, transcript } = await run(['', tls.host, '', '', 'k', '', 'n', '', '', 'y']);
      expect(ok).toBe(false);
      expect(transcript).toContain(`the TLS certificate ${tls.host} presented failed verification`);
      expect(transcript).toContain('Self-signed certificate? Re-run "init"');
    } finally {
      await tls.close();
    }
  });

  it('reports a changed certificate at verification without the self-signed hint', async () => {
    const factory: ClientFactory = () =>
      Promise.reject(new CertificateChangedError('truenas', 'nas.local:443', FINGERPRINT, undefined));
    const { ok, transcript } = await run(['', 'nas.local', '', '', '2', '', 'k', 'n', '', '', 'y'], {
      readCertificate: presented(false),
      clientFactory: factory,
    });
    expect(ok).toBe(false);
    expect(transcript).toContain('has changed: it presented none');
    expect(transcript).not.toContain('Self-signed certificate?');
  });
});
