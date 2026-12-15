import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ElicitRequestSchema,
  ElicitationCompleteNotificationSchema,
  type CallToolResult,
  type ElicitResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { TrueNasApiClient } from '@truenas/api-client';
import {
  ConfirmationService,
  Role,
  SystemRegistry,
  ToolCatalog,
  ToolExecutor,
  type AuditEvent,
  type ClientFactory,
  type SystemHandle,
} from '@truenas/mcp-base';
import { of } from 'rxjs';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { walk, type Answer, type PageView } from '../tests/helpers/web-page';
import type { CertificateReader, PresentedCertificate } from '@/certificate';
import { configRoleMapper, parseConfig } from '@/config';
import { newNasTool, type NewNasDeps } from '@/new-nas';
import type { LoginAnswer, PasswordSession, SessionOpener } from '@/password-session';
import { createServer } from '@/server';

const PASSWORD = 'correct-horse-battery';
const NEW_KEY = '7-NEWKEYNEWKEY';
const PASTED = '9-PASTEDPASTED';
const KEY_NAME = 'truenas-mcp (laptop)';
const FINGERPRINT = Array.from({ length: 32 }, (_, i) => (i + 16).toString(16)).join(':').toUpperCase();
const OTHER_FINGERPRINT = Array.from({ length: 32 }, () => 'AB').join(':');

const EXISTING = {
  systems: [{ name: 'old', host: 'old.local', username: 'admin', apiKey: 'OLD-KEY' }],
  requireElicitation: true,
};

let dir: string;
let path: string;
const dispatcher = getGlobalDispatcher();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tnmcp-new-nas-'));
  path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(EXISTING), { mode: 0o600 });
});

afterEach(() => {
  // A system added with a pin leaves its pin installed, as the server would.
  setGlobalDispatcher(dispatcher);
  rmSync(dir, { recursive: true, force: true });
});

const presented = (trusted: boolean): CertificateReader => () =>
  Promise.resolve<PresentedCertificate>({
    fingerprint: FINGERPRINT,
    subject: 'nas2.local',
    issuer: 'nas2.local',
    validTo: 'Nov  7 00:00:00 2126 GMT',
    trusted,
  });

const HOST_ID = 'nas2-host-id';

function fakeSession() {
  const session = {
    login: vi.fn((): Promise<LoginAnswer> => Promise.resolve({ kind: 'success' })),
    loginWithOtp: vi.fn(() => Promise.resolve({ kind: 'success' } as const)),
    me: vi.fn(() => Promise.resolve<unknown>({ privilege: { roles: ['FULL_ADMIN'] } })),
    hostId: vi.fn(() => Promise.resolve<unknown>(HOST_ID)),
    keys: vi.fn(() => Promise.resolve<unknown>([])),
    create: vi.fn((name: string) => Promise.resolve<unknown>({ id: 7, name, key: NEW_KEY })),
    reset: vi.fn(() => Promise.resolve<unknown>({})),
    remove: vi.fn(() => Promise.resolve<unknown>(true)),
    close: vi.fn(),
  } satisfies PasswordSession;
  return { session, open: vi.fn<SessionOpener>(() => Promise.resolve(session)) };
}

/** Logs in with any key; `failing` names the logins, counted from 1, that fail. */
function fakeFactory(failing: Record<number, () => Promise<never>> = {}) {
  const close = vi.fn();
  const call = vi.fn(() => of<unknown>(true));
  let logins = 0;
  const factory = vi.fn<ClientFactory>(() => {
    logins++;
    return failing[logins]?.() ?? Promise.resolve({ close, api: { call } } as unknown as TrueNasApiClient);
  });
  return { factory, close, call };
}

interface Setup {
  answers?: Answer[];
  /** What the client answers the URL elicitation with; it opens the page on accept. */
  action?: ElicitResult['action'] | 'error';
  capabilities?: Record<string, unknown>;
  deps?: Partial<NewNasDeps>;
  /** Runs before the page is walked. */
  beforeWalk?: () => void;
}

async function setup(options: Setup = {}) {
  const registry = new SystemRegistry();
  registry.add({ name: 'old', client: {} as TrueNasApiClient } as SystemHandle);
  const config = parseConfig(readFileSync(path, 'utf8'), path);
  const { session, open } = fakeSession();
  const { factory, call } = fakeFactory();
  const audit: AuditEvent[] = [];
  const deps: NewNasDeps = {
    registry,
    config,
    configPath: path,
    clientFactory: factory,
    readCertificate: presented(true),
    openSession: open,
    localHostname: 'laptop',
    inContainer: false,
    timeoutMs: 200,
    audit: { record: (event) => void audit.push(event) },
    // Up until the walk below has seen the finished page.
    page: { graceMs: 2000, timeoutMs: 5000 },
    ...options.deps,
  };
  const catalog = new ToolCatalog();
  const confirmations = new ConfirmationService();
  const server = createServer({
    catalog,
    executor: new ToolExecutor({ catalog, registry, confirmations }),
    confirmations,
    newNas: newNasTool(deps),
  });
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    { capabilities: options.capabilities ?? { elicitation: { form: {}, url: {} } } },
  );
  const completed: string[] = [];
  let page: Promise<PageView> | undefined;
  const elicited: { mode?: string; message: string; url?: string }[] = [];
  const capabilities = options.capabilities ?? { elicitation: { form: {}, url: {} } };
  if (capabilities['elicitation'] !== undefined) client.setRequestHandler(ElicitRequestSchema, (request) => {
    const params = request.params as { mode?: string; message: string; url?: string };
    elicited.push(params);
    const action = options.action ?? 'accept';
    if (action === 'error') {
      throw new Error('no browser');
    }
    if (action === 'accept' && params.url !== undefined) {
      options.beforeWalk?.();
      page = walk(params.url, options.answers ?? []);
    }
    return { action };
  });
  if (options.capabilities === undefined) {
    client.setNotificationHandler(ElicitationCompleteNotificationSchema, (notification) => {
      completed.push(notification.params.elicitationId);
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const callTool = async (args: Record<string, unknown> = { name: 'nas2', host: 'nas2.local' }) => {
    const result = (await client.callTool({ name: 'new_nas', arguments: args })) as CallToolResult;
    return {
      result,
      text: (result.content[0] as { text: string }).text,
      page: page === undefined ? undefined : await page,
    };
  };
  return { callTool, registry, config, session, open, factory, call, audit, completed, elicited, client };
}

const WRITABLE: Answer = [/Make this system read-only\?/, 'no'];

// Trusted certificate, the suggested name and host, the key in the config
// file, the password path.
const LOGIN: Answer[] = [
  WRITABLE, [/Name/, ''],
  [/Host/, ''],
  [/Choice/, '1'],
  [/Choice/, '1'],
  [/Username to log in as/, 'bob'],
  [/Password/, PASSWORD],
];
const CREATE: Answer = [/Create the key\?/, 'yes'];
const STORED: Answer = [/Have you stored the key/, 'yes'];

function onDisk(): { systems: Record<string, unknown>[] } & Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as { systems: Record<string, unknown>[] };
}

describe('new_nas', () => {
  it('logs in on the page, creates a key, and adds the system to the server and the config', async () => {
    const { callTool, registry, config, session, factory, audit, completed, elicited } = await setup({
      answers: [...LOGIN, CREATE],
    });
    const { result, text, page } = await callTool();
    expect(result.isError).toBeUndefined();
    expect(elicited).toEqual([expect.objectContaining({ mode: 'url' })]);
    expect(text).toContain(`Added "nas2" (nas2.local) with its trusted TLS certificate`);
    expect(text).toContain(`a new API key "${KEY_NAME}" created for "bob"`);
    expect(text).not.toContain(NEW_KEY);
    expect(session.login).toHaveBeenCalledWith('bob', PASSWORD);
    expect(session.create).toHaveBeenCalledWith(KEY_NAME, 'bob');
    // Proved once by enrollment, then connected for the registry.
    expect(factory).toHaveBeenCalledTimes(2);
    expect(registry.names()).toEqual(['old', 'nas2']);
    expect(registry.get('nas2').client).toBeDefined();
    expect(config.systems.map((system) => system.name)).toEqual(['old', 'nas2']);
    // With the key's id, and the client name the file had none of.
    expect(onDisk()).toEqual({
      ...EXISTING,
      clientName: 'laptop',
      systems: [
        ...EXISTING.systems,
        { name: 'nas2', host: 'nas2.local', username: 'bob', apiKey: NEW_KEY, apiKeyId: 7, hostId: HOST_ID },
      ],
    });
    expect(config.clientName).toBe('laptop');
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(page?.html).toContain('carries every permission');
    expect(page?.html).toContain('The MCP server will be able to do anything this account can do on your NAS.');
    expect(page?.html).toContain('keep the key in an environment variable rather than in the file');
    expect(page?.html).toContain('✓ Added "nas2"');
    expect(text).toContain('Every tool is offered for it, including those that change it');
    expect(text).toContain('"readOnly": true on its entry');
    expect(page?.html).not.toContain(PASSWORD);
    expect(completed).toHaveLength(1);
    expect(audit).toEqual([
      expect.objectContaining({ tool: 'new_nas', phase: 'execute', mutating: true, outcomes: [{ system: 'nas2', outcome: 'ok' }] }),
    ]);
    expect(JSON.stringify(audit)).not.toContain(NEW_KEY);
  });

  it('offers no username, so the user picks the account', async () => {
    const { callTool, session } = await setup({
      answers: [...LOGIN.slice(0, 5), [/Username to log in as/, ''], ...LOGIN.slice(5), CREATE],
    });
    const { result, page } = await callTool();
    expect(result.isError).toBeUndefined();
    expect(page?.html).toContain('A value is required');
    expect(page?.html).not.toContain('truenas_admin');
    expect(session.login.mock.calls).toEqual([['bob', PASSWORD]]);
  });

  it('says on the page why a user may not create a key, and logs in as another on the same page', async () => {
    const ANOTHER: Answer[] = [[/Log in as another user\?/, 'yes'], [/Username to log in as/, 'admin'], [/Password/, PASSWORD]];
    const { callTool, session, factory } = await setup({
      answers: [...LOGIN, ...ANOTHER, ...ANOTHER, CREATE],
      beforeWalk: () => {
        session.login.mockResolvedValueOnce({ kind: 'denied' });
        session.me
          .mockResolvedValueOnce({ privilege: { roles: [] } })
          .mockResolvedValueOnce({ privilege: { roles: ['SHARING_ADMIN', 'READONLY_ADMIN'] } });
      },
    });
    const { result, text, page } = await callTool();
    expect(result.isError).toBeUndefined();
    expect(page?.html).toContain('no privilege gives "bob"');
    expect(page?.html).toContain('"admin" has TrueNAS API access, but no role that may create an API key');
    expect(session.login.mock.calls).toEqual([['bob', PASSWORD], ['admin', PASSWORD], ['admin', PASSWORD]]);
    expect(session.create.mock.calls).toEqual([[KEY_NAME, 'admin']]);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(text).toContain(`a new API key "${KEY_NAME}" created for "admin"`);
  });

  it('creates no key when no user that may create one is given, and takes a pasted one', async () => {
    const { callTool, session, registry } = await setup({
      answers: [...LOGIN, [/Log in as another user\?/, 'no'], [/Username the API key belongs to/, 'bob'], [/API key/, 'pasted']],
      beforeWalk: () => session.me.mockResolvedValue({ privilege: { roles: [] } }),
    });
    const { page } = await callTool();
    expect(page?.html).toContain('no role that may create an API key');
    expect(session.keys).not.toHaveBeenCalled();
    expect(session.create).not.toHaveBeenCalled();
    expect(registry.names()).toEqual(['old', 'nas2']);
    expect(onDisk().systems[1]).toMatchObject({ name: 'nas2', apiKey: 'pasted' });
  });

  it("offers on the page to delete the user's key left under another host name", async () => {
    const { callTool, session } = await setup({
      answers: [...LOGIN, CREATE, [/Delete "truenas-mcp \(old-laptop\)"\?/, 'yes']],
      beforeWalk: () => session.keys.mockResolvedValue([{ id: 4, name: 'truenas-mcp (old-laptop)', username: 'bob' }]),
    });
    const { result, page } = await callTool();
    expect(result.isError).toBeUndefined();
    expect(page?.html).toContain('"bob" also has this key from truenas-mcp on "nas2"');
    expect(page?.html).toContain('Deleted "truenas-mcp (old-laptop)"');
    expect(session.remove).toHaveBeenCalledWith(4);
    expect(session.create).toHaveBeenCalledWith(KEY_NAME, 'bob');
  });

  it("names the key for the config's client name, and never offers another system's key for deletion", async () => {
    writeFileSync(
      path,
      JSON.stringify({
        ...EXISTING,
        clientName: 'docker-a',
        systems: [...EXISTING.systems, { name: 'same', host: 'nas2.local', username: 'bob', apiKey: '4-SAME' }],
      }),
    );
    const { callTool, session } = await setup({
      answers: [...LOGIN, CREATE, [/Delete "truenas-mcp \(gone\)"\?/, 'no']],
      beforeWalk: () =>
        session.keys.mockResolvedValue([
          { id: 4, name: 'truenas-mcp (docker-a)', username: 'bob' },
          { id: 5, name: 'truenas-mcp (gone)', username: 'bob' },
        ]),
    });
    const { result, page } = await callTool();
    expect(result.isError).toBeUndefined();
    // The other system's key is neither replaced nor offered.
    expect(session.reset).not.toHaveBeenCalled();
    expect(session.create).toHaveBeenCalledWith('truenas-mcp (docker-a) #2', 'bob');
    expect(page?.html).toContain('(id 4): in use by this config, kept');
    expect(session.remove).not.toHaveBeenCalled();
    expect(onDisk()).toMatchObject({ clientName: 'docker-a' });
  });

  it("knows another system's key as in use by the system's host id, reached by another host", async () => {
    writeFileSync(
      path,
      JSON.stringify({
        ...EXISTING,
        systems: [...EXISTING.systems, { name: 'same', host: '10.0.0.9', username: 'bob', apiKey: '4-SAME', hostId: HOST_ID }],
      }),
    );
    const { callTool, session } = await setup({
      answers: [...LOGIN, CREATE, [/Delete "truenas-mcp \(gone\)"\?/, 'no']],
      beforeWalk: () =>
        session.keys.mockResolvedValue([
          { id: 4, name: 'truenas-mcp (laptop)', username: 'bob' },
          { id: 5, name: 'truenas-mcp (gone)', username: 'bob' },
        ]),
    });
    const { result, page } = await callTool();
    expect(result.isError).toBeUndefined();
    expect(page?.html).toContain('(id 4): in use by this config, kept');
    expect(page?.html).not.toContain('Delete "truenas-mcp (laptop)"?');
  });

  it('adds a system read-only when the user asks, saving and enforcing it', async () => {
    const { callTool, config } = await setup({
      answers: [[/Make this system read-only\?/, 'yes'], ...LOGIN.slice(1), CREATE],
    });
    // Built before the system is added, as run.ts builds the executor's.
    const mapper = configRoleMapper(config);
    const { result, text } = await callTool();
    expect(result.isError).toBeUndefined();
    expect(text).toContain('It is read-only: every tool that would change it is refused.');
    expect(text).not.toContain('"readOnly": true on its entry');
    expect(onDisk().systems[1]).toEqual({
      name: 'nas2', host: 'nas2.local', username: 'bob', apiKey: NEW_KEY, apiKeyId: 7, hostId: HOST_ID, readOnly: true,
    });
    expect(config.systems[1]).toMatchObject({ name: 'nas2', readOnly: true });
    expect(await mapper.roleFor('nas2')).toBe(Role.ReadOnly);
    expect(parseConfig(readFileSync(path, 'utf8'), path).systems[1]?.readOnly).toBe(true);
  });

  it('says the config\'s "tools" bounds what an added system is offered', async () => {
    writeFileSync(path, JSON.stringify({ ...EXISTING, tools: ['system_info', 'new_nas'] }));
    const { callTool } = await setup({ answers: [...LOGIN, CREATE] });
    const { text } = await callTool();
    expect(text).toContain('Every tool the top-level "tools" names is offered for it, including any that change it.');
    expect(text).not.toContain('Every tool is offered for it');
  });

  it('pins a certificate the user accepts, and keeps the pin', async () => {
    const { callTool } = await setup({
      answers: [WRITABLE, [/Name/, ''], [/Host/, ''], [/Pin this certificate/, 'yes'], [/Choice/, '1'], [/Choice/, '1'], [/Username/, 'bob'], [/Password/, PASSWORD], CREATE],
      deps: { readCertificate: presented(false) },
    });
    const { result, text } = await callTool();
    expect(result.isError).toBeUndefined();
    expect(text).toContain('with its TLS certificate pinned');
    expect(onDisk().systems[1]).toMatchObject({ name: 'nas2', tlsFingerprint: FINGERPRINT });
  });

  it('adds a system with a pasted key, which the model never sees', async () => {
    const { callTool, open, factory } = await setup({
      answers: [WRITABLE, [/Name/, 'pasted'], [/Host/, 'a.local, b.local'], [/Choice/, '1'], [/Choice/, '2'], [/Username/, 'alice'], [/API key/, PASTED]],
    });
    const { result, text } = await callTool({});
    expect(result.isError).toBeUndefined();
    expect(text).toContain('the API key the user pasted for "alice"');
    expect(text).not.toContain(PASTED);
    expect(open).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ apiKey: PASTED, hostnames: ['a.local', 'b.local'] }));
    expect(onDisk().systems[1]).toEqual({
      name: 'pasted',
      hostnames: ['a.local', 'b.local'],
      username: 'alice',
      apiKey: PASTED,
      apiKeyId: 9,
    });
    // No key was named for it.
    expect(onDisk()['clientName']).toBeUndefined();
  });

  it('names a variable for the key in the config, showing a created key only on the page', async () => {
    const { callTool, registry, config, factory, audit } = await setup({
      answers: [
        WRITABLE, [/Name/, ''], [/Host/, ''], [/Choice/, '2'], [/Environment variable name/, 'NAS2_KEY'], [/Choice/, '1'],
        [/Username/, 'bob'], [/Password/, PASSWORD], CREATE, STORED,
      ],
    });
    const { result, text, page } = await callTool();
    expect(result.isError).toBeUndefined();
    expect(text).toContain('names the environment variable NAS2_KEY for its key');
    expect(text).not.toContain(NEW_KEY);
    expect(JSON.stringify(audit)).not.toContain(NEW_KEY);
    expect(page?.html).toContain(NEW_KEY);
    expect(page?.html).toContain('as NAS2_KEY');
    // Shown before the system is saved, so a page closed afterwards cannot lose it.
    expect(page?.html.indexOf(NEW_KEY)).toBeLessThan(page?.html.indexOf('✓ Added') ?? -1);
    expect(onDisk().systems[1]).toEqual({
      name: 'nas2', host: 'nas2.local', username: 'bob', apiKeyEnv: 'NAS2_KEY', apiKeyId: 7, hostId: HOST_ID,
    });
    expect(readFileSync(path, 'utf8')).not.toContain(NEW_KEY);
    // Connected now with the key enrollment holds, though NAS2_KEY is unset here.
    expect(factory).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'nas2', apiKey: NEW_KEY }));
    expect(registry.names()).toEqual(['old', 'nas2']);
    expect(config.systems[1]).toMatchObject({ apiKeyEnv: 'NAS2_KEY', apiKey: NEW_KEY });
  });

  it('adds nothing and deletes a created key the user has not stored', async () => {
    const { factory, call } = fakeFactory();
    const { callTool, registry } = await setup({
      answers: [
        WRITABLE, [/Name/, ''], [/Host/, ''], [/Choice/, '2'], [/Environment variable name/, ''], [/Choice/, '1'],
        [/Username/, 'bob'], [/Password/, PASSWORD], CREATE, [/Have you stored the key/, 'no'],
      ],
      deps: { clientFactory: factory },
    });
    const { result, text } = await callTool();
    expect(result.isError).toBe(true);
    expect(text).toContain('The key was not stored as TRUENAS_NAS2_API_KEY; nothing was added.');
    expect(text).toContain('was deleted');
    expect(call).toHaveBeenCalledWith('api_key.delete', [7]);
    expect(registry.names()).toEqual(['old']);
    expect(onDisk()).toEqual(EXISTING);
  });

  it('deletes a stored key when the system cannot be added, and says so on the page', async () => {
    const { factory, call } = fakeFactory({ 2: () => Promise.reject(new Error('connection refused')) });
    const { callTool } = await setup({
      answers: [
        WRITABLE, [/Name/, ''], [/Host/, ''], [/Choice/, '2'], [/Environment variable name/, ''], [/Choice/, '1'],
        [/Username/, 'bob'], [/Password/, PASSWORD], CREATE, STORED,
      ],
      deps: { clientFactory: factory },
    });
    const { result, text, page } = await callTool();
    expect(result.isError).toBe(true);
    expect(text).not.toContain(NEW_KEY);
    expect(call).toHaveBeenCalledWith('api_key.delete', [7]);
    expect(page?.html).toContain(`✗`);
    expect(page?.html).toContain(`The API key "${KEY_NAME}" created for it was deleted.`);
    expect(onDisk()).toEqual(EXISTING);
  });

  it('rejects a variable a system added to the config file since startup reads its key from', async () => {
    const { callTool } = await setup({
      answers: [WRITABLE, [/Name/, ''], [/Host/, ''], [/Choice/, '2'], [/Environment variable name/, 'FILED_KEY'], [/Environment variable name/, 'cancel']],
    });
    const config = { ...EXISTING, systems: [...EXISTING.systems, { name: 'filed', host: 'f.local', username: 'a', apiKeyEnv: 'FILED_KEY' }] };
    writeFileSync(path, JSON.stringify(config));
    const { result, page } = await callTool();
    expect(result.isError).toBe(true);
    expect(page?.html).toContain("Another system's key is already read from FILED_KEY");
    expect(onDisk()).toEqual(config);
  });

  it('rejects a name the server or the config file already has', async () => {
    const config = { ...EXISTING, systems: [...EXISTING.systems, { name: 'filed', host: 'f.local', username: 'a', apiKey: 'k' }] };
    writeFileSync(path, JSON.stringify(config));
    const { callTool, session } = await setup({
      answers: [WRITABLE, [/Name/, 'old'], [/Name/, 'filed'], [/Name/, 'all'], [/Name/, 'cancel']],
    });
    const { result, text, page } = await callTool({ name: 'old' });
    expect(result.isError).toBe(true);
    expect(text).toBe('Nothing was added: Cancelled on the page; nothing was added.');
    expect(page?.html).toContain('"old" is already used by another system');
    expect(page?.html).toContain('"filed" is already used by another system');
    expect(page?.html).toContain('reserved system name');
    expect(session.create).not.toHaveBeenCalled();
    expect(onDisk()).toEqual(config);
  });

  it.each([
    ['the user declines to pin it', presented(false), [WRITABLE, [/Name/, ''], [/Host/, ''], [/Pin this/, 'no']] as Answer[]],
    ['it cannot be read', (() => Promise.reject(new Error('unreachable'))) as CertificateReader, [WRITABLE, [/Name/, ''], [/Host/, '']] as Answer[]],
  ])('refuses a certificate nothing verifies, when %s, before any credential', async (_case, readCertificate, answers) => {
    const { callTool, open, registry } = await setup({ answers, deps: { readCertificate } });
    const { result, text } = await callTool();
    expect(result.isError).toBe(true);
    expect(text).toContain('The TLS certificate of "nas2" is neither trusted by this machine nor pinned');
    expect(open).not.toHaveBeenCalled();
    expect(registry.names()).toEqual(['old']);
    expect(onDisk()).toEqual(EXISTING);
  });

  it('creates nothing when the key is declined and the page then cancelled', async () => {
    const { callTool, session, audit } = await setup({
      answers: [...LOGIN, [/Create the key\?/, 'no'], [/Username the API key belongs to/, 'cancel']],
    });
    const { result, text } = await callTool();
    expect(result.isError).toBe(true);
    expect(text).toContain('Cancelled on the page');
    expect(session.create).not.toHaveBeenCalled();
    expect(onDisk()).toEqual(EXISTING);
    expect(audit).toEqual([expect.objectContaining({ outcomes: [{ system: 'nas2', outcome: 'Cancelled on the page; nothing was added.' }] })]);
  });

  it.each([
    ['declines', 'decline', 'The user did not open the page'],
    ['cancels', 'cancel', 'The user did not open the page'],
    ['fails', 'error', 'The host could not open the page'],
  ] as const)('adds nothing when the host %s the page', async (_case, action, message) => {
    const { callTool } = await setup({ action, deps: { inContainer: false } });
    const { result, text } = await callTool();
    expect(result.isError).toBe(true);
    expect(text).toContain(message);
    expect(text).not.toContain('--network host');
    expect(onDisk()).toEqual(EXISTING);
  });

  describe('in a container or out of one', () => {
    const NETWORK_HOST = 'can be reached only where the container runs with --network host on Linux';
    const INIT = 'add systems with "init" in a terminal: "docker run -it … init"';

    it('says in its description that the page needs host networking, and outside one does not', async () => {
      const descriptionOf = async (inContainer: boolean): Promise<string | undefined> => {
        const { client } = await setup({ deps: { inContainer } });
        return (await client.listTools()).tools.find((tool) => tool.name === 'new_nas')?.description;
      };
      const outside = await descriptionOf(false);
      const inside = await descriptionOf(true);
      expect(outside).not.toContain('container');
      expect(inside).toContain(`${outside} truenas-mcp is running in a container`);
      expect(inside).toContain(NETWORK_HOST);
      expect(inside).toContain(INIT);
    });

    it('does not say the page is on this machine, and says how else to add a system', async () => {
      const { callTool, elicited } = await setup({ action: 'decline', deps: { inContainer: true } });
      await callTool();
      expect(elicited).toEqual([expect.objectContaining({ mode: 'url' })]);
      expect(elicited[0]?.message).not.toContain('this machine');
      expect(elicited[0]?.message).toContain(NETWORK_HOST);
      expect(elicited[0]?.message).toContain(INIT);
    });

    it('says outside one that the page is on this machine', async () => {
      const { callTool, elicited } = await setup({ answers: [...LOGIN, CREATE], deps: { inContainer: false } });
      await callTool();
      expect(elicited[0]?.message).toContain('served by truenas-mcp on this machine');
      expect(elicited[0]?.message).not.toContain('container');
    });

    it.each([
      ['declines', 'decline', 'The user did not open the page; nothing was added.'],
      ['fails', 'error', 'no browser); nothing was added.'],
    ] as const)('says why the page may not have opened when the host %s it', async (_case, action, message) => {
      const { callTool } = await setup({ action, deps: { inContainer: true } });
      const { result, text } = await callTool();
      expect(result.isError).toBe(true);
      expect(text).toContain(`${message} truenas-mcp is running in a container`);
      expect(text).toContain(NETWORK_HOST);
      expect(text).toContain(INIT);
      expect(onDisk()).toEqual(EXISTING);
    });
  });

  it('deletes the created key when the system then fails to connect', async () => {
    const { factory, call } = fakeFactory({ 2: () => Promise.reject(new Error('connection refused')) });
    const { callTool, registry } = await setup({ answers: [...LOGIN, CREATE], deps: { clientFactory: factory } });
    const { result, text, page } = await callTool();
    expect(result.isError).toBe(true);
    expect(text).toContain('connection refused');
    expect(text).toContain(`The API key "${KEY_NAME}" created for it was deleted.`);
    expect(text).not.toContain(NEW_KEY);
    expect(call).toHaveBeenCalledWith('api_key.delete', [7]);
    expect(page?.html).toContain('✗');
    expect(registry.names()).toEqual(['old']);
    expect(onDisk()).toEqual(EXISTING);
  });

  it('gives up on a connection that does not answer', async () => {
    const { factory } = fakeFactory({ 2: () => new Promise<never>(() => undefined) });
    const { callTool } = await setup({ answers: [...LOGIN, CREATE], deps: { clientFactory: factory } });
    const { text } = await callTool();
    expect(text).toContain('Connecting to "nas2": no answer within 0.2s');
  });

  it('deletes the key and changes nothing when the config file cannot take the system', async () => {
    const changed = { ...EXISTING, systems: [...EXISTING.systems, { name: 'nas2', host: 'x.local', username: 'a', apiKey: 'k' }] };
    const { callTool, call, registry, config } = await setup({
      answers: [...LOGIN, CREATE],
      // Someone else adds the name to the file while the page is open.
      beforeWalk: () => writeFileSync(path, JSON.stringify(changed)),
    });
    const { result, text } = await callTool();
    expect(result.isError).toBe(true);
    expect(text).toContain('already has a system named "nas2"');
    expect(call).toHaveBeenCalledWith('api_key.delete', [7]);
    expect(registry.names()).toEqual(['old']);
    expect(config.systems).toHaveLength(1);
    expect(onDisk()).toEqual(changed);
  });

  it('refuses a pin that conflicts with one the config has, deleting the key', async () => {
    writeFileSync(path, JSON.stringify({ systems: [{ ...EXISTING.systems[0], host: 'nas2.local', tlsFingerprint: OTHER_FINGERPRINT }] }));
    const { callTool, call } = await setup({
      answers: [WRITABLE, [/Name/, ''], [/Host/, ''], [/Pin this/, 'yes'], [/Choice/, '1'], [/Choice/, '1'], [/Username/, 'bob'], [/Password/, PASSWORD], CREATE],
      deps: { readCertificate: presented(false) },
    });
    const { text } = await callTool();
    expect(text).toContain('"old" and "nas2" pin different certificates for nas2.local:443');
    expect(call).toHaveBeenCalledWith('api_key.delete', [7]);
  });

  it('names a key it could not delete', async () => {
    const { factory } = fakeFactory({
      2: () => Promise.reject(new Error('connection refused')),
      3: () => Promise.reject(new Error('gone')),
    });
    const { callTool } = await setup({ answers: [...LOGIN, CREATE], deps: { clientFactory: factory } });
    const { text } = await callTool();
    expect(text).toContain(`The API key "${KEY_NAME}" (id 7) created for it could not be deleted (gone)`);
  });

  it.each([
    ['without URL elicitation', { elicitation: { form: {} } }],
    ['without elicitation', {}],
  ])('refuses a host %s, asking nothing', async (_case, capabilities) => {
    const { callTool, elicited } = await setup({ capabilities });
    const { result, text } = await callTool();
    expect(result.isError).toBe(true);
    expect(text).toContain('does not support URL elicitation');
    expect(elicited).toEqual([]);
  });

  it('refuses a bad argument, or a config file it cannot read, before opening a page', async () => {
    const { callTool, elicited } = await setup();
    expect((await callTool({ name: 5 })).text).toBe('Nothing was added: "name" must be a string');
    writeFileSync(path, '{');
    expect((await callTool()).text).toContain('is not valid JSON');
    expect(elicited).toEqual([]);
  });

  it('adds nothing once the host stops waiting for the call', async () => {
    const { client, session, registry, elicited } = await setup();
    const controller = new AbortController();
    const call = client.callTool({ name: 'new_nas', arguments: {} }, undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(elicited).toHaveLength(1));
    controller.abort();
    await expect(call).rejects.toThrow();
    const url = elicited[0]?.url ?? '';
    await vi.waitFor(async () => expect((await walk(url, [])).html).toContain('The host stopped waiting for the call'));
    expect(session.login).not.toHaveBeenCalled();
    expect(registry.names()).toEqual(['old']);
    expect(onDisk()).toEqual(EXISTING);
  });

  it('adds nothing, deleting the key, when the host stops waiting while the last answer is handled', async () => {
    const controller = new AbortController();
    const remove = vi.fn(() => of<unknown>(true));
    const { client, session, registry } = await setup({
      answers: [...LOGIN, CREATE],
      deps: {
        // The key's proving login is the last step before the system is added.
        clientFactory: () => {
          controller.abort();
          return Promise.resolve({ close: () => undefined, api: { call: remove } } as unknown as TrueNasApiClient);
        },
      },
    });
    const args = { name: 'nas2', host: 'nas2.local' };
    await expect(client.callTool({ name: 'new_nas', arguments: args }, undefined, { signal: controller.signal })).rejects.toThrow();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith('api_key.delete', [7]));
    expect(session.create).toHaveBeenCalled();
    expect(onDisk()).toEqual(EXISTING);
    expect(registry.names()).toEqual(['old']);
  });

  it('adds nothing, deleting the key, when the host stops waiting on the stored-key question', async () => {
    const { client, call, registry, elicited } = await setup();
    const controller = new AbortController();
    const pending = client.callTool({ name: 'new_nas', arguments: {} }, undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(elicited).toHaveLength(1));
    const page = await walk(elicited[0]?.url ?? '', [
      WRITABLE, [/Name/, 'nas2'], [/Host/, 'nas2.local'], [/Choice/, '2'], [/Environment variable name/, ''], [/Choice/, '1'],
      [/Username/, 'bob'], [/Password/, PASSWORD], CREATE,
    ]);
    expect(page.label).toMatch(/Have you stored the key as TRUENAS_NAS2_API_KEY/);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith('api_key.delete', [7]));
    expect(registry.names()).toEqual(['old']);
    expect(onDisk()).toEqual(EXISTING);
  });

  it('asks nothing when the call was cancelled before the page opened', async () => {
    const elicitInput = vi.fn();
    const server = { getClientCapabilities: () => ({ elicitation: { url: {} } }), elicitInput } as unknown as Server;
    const { factory } = fakeFactory();
    const tool = newNasTool({ registry: new SystemRegistry(), config: parseConfig(JSON.stringify(EXISTING)), configPath: path, clientFactory: factory, page: { graceMs: 0 } });
    const result = await tool.call(server, {}, AbortSignal.abort());
    expect((result.content[0] as { text: string }).text).toBe('Nothing was added: The host stopped waiting for the call; nothing was added.');
    expect(elicitInput).not.toHaveBeenCalled();
    expect(onDisk()).toEqual(EXISTING);
  });

  it('runs one call at a time', async () => {
    const { callTool, elicited } = await setup();
    const first = callTool();
    await vi.waitFor(() => expect(elicited).toHaveLength(1));
    expect((await callTool()).text).toContain('Another new_nas call is still waiting');
    await walk(elicited[0]?.url ?? '', [WRITABLE, [/Name/, 'cancel']]);
    expect((await first).text).toContain('Cancelled on the page');
  });

  it('keeps going when the audit sink fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { callTool } = await setup({
      answers: [...LOGIN, CREATE],
      deps: { audit: { record: () => Promise.reject(new Error('disk full')) } },
    });
    const { result } = await callTool();
    expect(result.isError).toBeUndefined();
    expect(error).toHaveBeenCalledWith('Audit sink failed for new_nas/execute:', expect.any(Error));
    error.mockRestore();
  });

  it('leaves the config file mode 600, whatever its mode was', async () => {
    if (process.platform === 'win32') return;
    chmodSync(path, 0o644);
    const { callTool } = await setup({ answers: [...LOGIN, CREATE] });
    await callTool();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
