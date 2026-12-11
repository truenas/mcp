/**
 * Adding one system to the config: its name, hosts, certificate pin and
 * credential. The credential is an API key pasted in, or one created on the
 * user's behalf after logging in with their password, which is never stored.
 * The entry holds the key, or names the environment variable the server reads
 * it from, in which case the key is never written. Every question goes through
 * the {@link EnrollIo} callbacks, so a runtime tool that adds a system can
 * share these steps with `init`.
 */

import { hostname } from 'node:os';
import {
  assertValidSystemName,
  defaultClientFactory,
  hostProblem,
  type ClientFactory,
  type SystemSpec,
} from '@truenas/mcp-base';
import { firstValueFrom } from 'rxjs';
import { askPin, type CertificateReader, type PinStepIo } from '@/certificate';
import { envNameProblem } from '@/config';
import { installPins } from '@/pinning';
import { openPasswordSession, type PasswordSession, type SessionOpener } from '@/password-session';

export interface AskOptions {
  def?: string;
  /** A hint shown in the empty field where the io has one; never the answer. */
  placeholder?: string;
  /** Default true; false lets an empty answer through as ''. */
  required?: boolean;
  /** Mask the echo while typing (passwords, API keys). */
  secret?: boolean;
  /** Returns a problem description to re-prompt with, or undefined if valid. */
  validate?: (value: string) => string | undefined;
}

export interface EnrollIo extends PinStepIo {
  ask(question: string, options?: AskOptions): Promise<string>;
}

/** The on-disk shape of a system (parseConfig's input), not the parsed SystemSpec. */
export interface SystemEntry {
  name: string;
  host?: string;
  hostnames?: string[];
  username: string;
  /** Exactly one of the key, or the environment variable the server reads it from. */
  apiKey?: string;
  apiKeyEnv?: string;
  tlsFingerprint?: string;
  allowSelfSigned?: boolean;
  readOnly?: boolean;
}

/** A system as connected to, with its pin. */
type PinnedSpec = SystemSpec & { tlsFingerprint?: string };

/** A key created here, kept so a later failure can delete it. */
export interface CreatedKey {
  id: number;
  name: string;
  /** As the create answered it, when it did. */
  keyhash?: string;
  spec: PinnedSpec;
}

export interface Enrolled {
  entry: SystemEntry;
  /** The key, held in memory to connect now, whether or not the entry holds it. */
  apiKey: string;
  /** Neither trusted by this machine nor pinned. */
  unverified: boolean;
  created?: CreatedKey;
}

export interface EnrollOptions {
  /** A name another system already uses. */
  taken(name: string): boolean;
  /** An environment variable another system's key is already read from. */
  keyEnvTaken?(name: string): boolean;
  /** The name offered when the answer is empty. */
  defaultName?: string;
  /** The host offered when the answer is empty. */
  defaultHost?: string;
  /** The username offered when the answer is empty; without it the user must name one. */
  defaultUsername?: string;
  /** Throw {@link UnverifiedCertificateError} rather than ask for a key to a system nothing verifies. */
  requireVerified?: boolean;
  readCertificate?: CertificateReader;
  /** Logs in with the new key to prove it; defaults to the core's factory. */
  clientFactory?: ClientFactory;
  openSession?: SessionOpener;
  /** Named in the key's name; defaults to this machine's host name. */
  localHostname?: string;
  /**
   * Keys created earlier in the same run, never replaced: two entries can be
   * one system reached by two hosts.
   */
  keepKeys?: readonly KeptKey[];
  /** Cap on each connection the password path opens, default 10s. */
  timeoutMs?: number;
}

/** A network step of the password path failed; the user is offered the paste path. */
class EnrollmentFailure extends Error {}

/** The system's certificate is neither trusted nor pinned, and the caller requires one that is. */
export class UnverifiedCertificateError extends Error {
  constructor(name: string) {
    super(`The TLS certificate of "${name}" is neither trusted by this machine nor pinned`);
    this.name = 'UnverifiedCertificateError';
  }
}

/** Races `work` against a timer; a result arriving late is handed to `onLate`. */
export async function within<T>(
  work: Promise<T>,
  timeoutMs: number,
  what: string,
  onLate: (late: T) => void = () => undefined,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          void work.then(onLate, () => undefined);
          reject(new Error(`${what}: no answer within ${timeoutMs / 1000}s`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Cuts every secret out of a message before it is shown. */
function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce((result, secret) => (secret ? result.replaceAll(secret, '[redacted]') : result), text);
}

/** Runs a network step, turning its failure into an {@link EnrollmentFailure}. */
async function net<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new EnrollmentFailure(messageOf(error));
  }
}

function splitHosts(value: string): string[] {
  return value
    .split(',')
    .map((host) => host.trim())
    .filter((host) => host !== '');
}

async function askName(io: EnrollIo, options: EnrollOptions): Promise<string> {
  return io.ask('  Name (how the LLM will refer to it)', {
    ...(options.defaultName !== undefined ? { def: options.defaultName } : {}),
    validate: (value) => {
      try {
        assertValidSystemName(value);
      } catch (error) {
        return messageOf(error);
      }
      return options.taken(value) ? `"${value}" is already used by another system in this config` : undefined;
    },
  });
}

/** Validated here so an answer like "," re-prompts rather than failing at the end. */
async function askHosts(io: EnrollIo, def: string | undefined): Promise<string[]> {
  return splitHosts(
    await io.ask('  Host (comma-separate fallback hosts)', {
      ...(def !== undefined ? { def } : {}),
      validate: (value) => {
        const hosts = splitHosts(value);
        if (hosts.length === 0) {
          return 'At least one host is required';
        }
        return hosts.map(hostProblem).find((problem) => problem !== undefined);
      },
    }),
  );
}

/** Offers no account where the caller names none, so the user picks one on purpose. */
function usernameOptions(options: EnrollOptions): AskOptions {
  return options.defaultUsername !== undefined
    ? { def: options.defaultUsername }
    : { placeholder: 'A user with only the rights you mean to give' };
}

async function askPastedKey(io: EnrollIo, options: EnrollOptions): Promise<{ username: string; apiKey: string }> {
  const username = await io.ask('  Username the API key belongs to', usernameOptions(options));
  const apiKey = await io.ask('  API key (input masked)', { secret: true });
  return { username, apiKey };
}

export function defaultKeyEnv(name: string): string {
  return `TRUENAS_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
}

/** Where the key is kept: undefined for the config file, else the variable the server reads it from. */
async function askKeyEnv(io: EnrollIo, name: string, options: EnrollOptions): Promise<string | undefined> {
  io.write(
    `  Where should truenas-mcp read the API key for "${name}" from?\n` +
      '    1  The config file, which holds the key\n' +
      "    2  An environment variable the config names; the key is not written to disk\n",
  );
  const choice = await io.ask('  Choice', {
    def: '1',
    validate: (value) => (value === '1' || value === '2' ? undefined : 'Answer 1 or 2'),
  });
  if (choice === '1') {
    return undefined;
  }
  return io.ask('  Environment variable name', {
    def: defaultKeyEnv(name),
    validate: (value) =>
      envNameProblem(value) ??
      (options.keyEnvTaken?.(value) === true ? `Another system's key is already read from ${value}` : undefined),
  });
}

/**
 * Where the user puts a key the entry only names, or '' for a key the entry
 * holds. A created key is in it, so it is shown only where the caller decides:
 * `init` once the config is written, `new_nas` before it saves the system, so
 * the user confirms they stored it. A pasted key is not echoed.
 */
export function keyEnvNotice({ entry, apiKey, created }: Enrolled): string {
  if (entry.apiKeyEnv === undefined) {
    return '';
  }
  const where =
    `in the truenas-mcp server's environment\n  as ${entry.apiKeyEnv}, from your vault, ` +
    "not in your shell's or an agent's, where a model could print it.";
  return created === undefined
    ? `  Put the key you pasted for "${entry.name}" ${where}\n`
    : `  Put the key created for "${entry.name}" ${where}\n` +
        `  It is shown only this once and is not written to disk:\n\n    ${apiKey}\n\n`;
}

async function choosePasswordPath(io: EnrollIo, name: string): Promise<boolean> {
  io.write(
    `  How should truenas-mcp sign in to "${name}"?\n` +
      '    1  Log in here with a username and password, and create an API key for that user\n' +
      '    2  Paste an API key created in the TrueNAS web UI\n',
  );
  const choice = await io.ask('  Choice', {
    def: '1',
    validate: (value) => (value === '1' || value === '2' ? undefined : 'Answer 1 or 2'),
  });
  return choice === '1';
}

/** Where an administrator gives a user the roles this path needs, in the TrueNAS web UI. */
const GRANT_ACCESS =
  '  In the TrueNAS web UI, an administrator can add the user to a group a privilege\n' +
  '  names, such as truenas_readonly_administrators or builtin_administrators\n' +
  '  (Credentials > Groups > Privileges lists them), or you can log in as another user.\n';

function noAccessNotice(username: string): string {
  return (
    `  ✗ The password for "${username}" is right, but no privilege gives "${username}"\n` +
    `  access to the TrueNAS API, so it cannot log in here or create an API key.\n${GRANT_ACCESS}`
  );
}

function noKeysNotice(username: string): string {
  return (
    `  ✗ "${username}" has TrueNAS API access, but no role that may create an API key:\n` +
    '  that takes the FULL_ADMIN, READONLY_ADMIN or API_KEY_WRITE role. No key was created.\n' +
    GRANT_ACCESS
  );
}

/**
 * The roles in an `auth.me` answer, or undefined where it has none to read,
 * since a release whose answer this cannot read may still create the key.
 */
function rolesOf(me: unknown): readonly unknown[] | undefined {
  const roles = (me as { privilege?: { roles?: unknown } } | null)?.privilege?.roles;
  return Array.isArray(roles) ? roles : undefined;
}

/**
 * The roles `api_key.create` admits; under any of them a user may create a key
 * for itself. `auth.me` lists every role the user's privileges include, not
 * only those named on them, so a role that includes one of these lists it too.
 */
const KEY_ROLES = ['FULL_ADMIN', 'READONLY_ADMIN', 'API_KEY_WRITE'];

/** False only when the session's roles are known and none of them may create a key. */
async function mayCreateKeys(session: PasswordSession): Promise<boolean> {
  const roles = rolesOf(await session.me().catch(() => undefined));
  return roles === undefined || roles.some((role) => typeof role === 'string' && KEY_ROLES.includes(role));
}

/**
 * Logs in with a username and password, asking for a two-factor code when the
 * system wants one. Answers the username, or undefined when the user gives up.
 */
async function logIn(
  io: EnrollIo,
  session: PasswordSession,
  secrets: string[],
  options: EnrollOptions,
): Promise<string | undefined> {
  for (;;) {
    const username = await io.ask('  Username to log in as', usernameOptions(options));
    const password = await io.ask('  Password (input masked, not stored)', { secret: true });
    secrets.push(password);
    let answer = await net(() => session.login(username, password));
    while (answer.kind === 'otp') {
      const code = await io.ask('  Two-factor code', { secret: true });
      answer = await net(() => session.loginWithOtp(code));
      if (answer.kind === 'refused' && answer.retryOtp) {
        io.write('  ✗ That code was refused.\n');
        answer = { kind: 'otp' };
      }
    }
    if (answer.kind === 'success') {
      return username;
    }
    if (answer.kind === 'other') {
      throw new EnrollmentFailure(`the login answered ${answer.responseType}`);
    }
    const denied = answer.kind === 'denied';
    io.write(denied ? noAccessNotice(username) : '  ✗ The login was refused.\n');
    if (!(await io.confirm(denied ? '  Log in as another user?' : '  Try again?', true))) {
      return undefined;
    }
  }
}

/**
 * Opens a session and logs in as a user who may create a key. A user who may
 * not is told why, and another is asked for on a fresh session, since that one
 * is logged in. Answers undefined when the user gives up; `held` has the open
 * session for the caller to close.
 */
async function logInToCreate(
  io: EnrollIo,
  target: PinnedSpec,
  options: EnrollOptions,
  secrets: string[],
  held: { session?: PasswordSession },
): Promise<string | undefined> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  for (;;) {
    const opening = (options.openSession ?? openPasswordSession)(target);
    const session = await net(() => within(opening, timeoutMs, `Connecting to "${target.name}"`, (late) => late.close()));
    held.session = session;
    const username = await logIn(io, session, secrets, options);
    if (username === undefined || (await mayCreateKeys(session))) {
      return username;
    }
    io.write(noKeysNotice(username));
    held.session = undefined;
    session.close();
    if (!(await io.confirm('  Log in as another user?', true))) {
      return undefined;
    }
  }
}

export function keyName(localHostname: string): string {
  return `truenas-mcp (${localHostname})`;
}

/** A key as `api_key.query` lists it; only these fields are read. */
interface KeyRow {
  id: number;
  name: string;
  username?: unknown;
  keyhash?: unknown;
}

/** What identifies a created key in a later listing. */
export type KeptKey = Pick<CreatedKey, 'id' | 'name' | 'keyhash'>;

/**
 * Whether a listed key is one in `keep`: by its hash, which no other key
 * shares; by id and name where either side has no hash, which can also match
 * another system's key and so only costs a suffix.
 */
function isKept(row: KeyRow, keep: readonly KeptKey[]): boolean {
  return keep.some((kept) =>
    kept.keyhash !== undefined && typeof row.keyhash === 'string'
      ? kept.keyhash === row.keyhash
      : kept.id === row.id && kept.name === row.name,
  );
}

function keyRows(rows: unknown): KeyRow[] {
  if (!Array.isArray(rows)) {
    throw new EnrollmentFailure('the list of API keys could not be read');
  }
  return (rows as unknown[]).filter(
    (row): row is KeyRow =>
      typeof row === 'object' &&
      row !== null &&
      typeof (row as { id?: unknown }).id === 'number' &&
      typeof (row as { name?: unknown }).name === 'string',
  );
}

/**
 * The name the new key takes, and the key it replaces: this user's key under
 * the first name that is free or theirs. Middleware refuses a taken name. A
 * key in `keep` is never replaced, only passed over.
 */
export function chooseKey(
  rows: unknown,
  base: string,
  username: string,
  keep: readonly KeptKey[] = [],
): { name: string; replace?: number } {
  const keys = keyRows(rows);
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} #${n}`;
    const row = keys.find((key) => key.name === name);
    if (row === undefined) {
      return { name };
    }
    if (row.username === username && !isKept(row, keep)) {
      return { name, replace: row.id };
    }
  }
}

/** A name {@link keyName} gives, with or without {@link chooseKey}'s suffix. */
const OUR_KEY = /^truenas-mcp \(.*\)( #\d+)?$/;

/**
 * This user's other keys named as ours: left by setup on a machine since
 * renamed, by another machine, or for another system by another host name.
 * Nothing here can tell which of them are still in use.
 */
export function otherKeys(
  rows: unknown,
  name: string,
  username: string,
  keep: readonly KeptKey[] = [],
): { id: number; name: string }[] {
  return keyRows(rows)
    .filter((row) => row.username === username && row.name !== name && OUR_KEY.test(row.name) && !isKept(row, keep))
    .map(({ id, name: other }) => ({ id, name: other }));
}

/**
 * Lists the user's other keys and offers to delete each, keeping it unless
 * told otherwise. A deletion that fails is reported and passed over.
 */
async function offerOtherKeys(
  io: EnrollIo,
  session: PasswordSession,
  system: string,
  username: string,
  others: readonly { id: number; name: string }[],
): Promise<void> {
  if (others.length === 0) {
    return;
  }
  io.write(
    `  "${username}" also has ${others.length === 1 ? 'this key' : 'these keys'} from truenas-mcp on "${system}":\n` +
      others.map((key) => `    "${key.name}" (id ${key.id})\n`).join('') +
      `  Setup under an earlier host name, or on another machine, may have made ${others.length === 1 ? 'it' : 'them'}.\n` +
      '  Delete only a key nothing uses: a truenas-mcp that still does, here or elsewhere,\n' +
      '  stops working.\n',
  );
  for (const key of others) {
    if (!(await io.confirm(`  Delete "${key.name}"?`, false))) {
      continue;
    }
    try {
      await session.remove(key.id);
      io.write(`  ✓ Deleted "${key.name}".\n`);
    } catch (error) {
      io.write(`  ✗ Could not delete "${key.name}" (${messageOf(error)}); delete it on the system's API Keys page.\n`);
    }
  }
}

function keyOf(answer: unknown, name: string): { id: number; key: string; keyhash?: string } {
  const { id, key, keyhash } = (answer ?? {}) as { id?: unknown; key?: unknown; keyhash?: unknown };
  if (typeof id !== 'number' || typeof key !== 'string' || key === '') {
    throw new EnrollmentFailure(`the system answered without the key for "${name}"`);
  }
  return { id, key, ...(typeof keyhash === 'string' ? { keyhash } : {}) };
}

function keyNotice(
  system: string,
  plan: { name: string; replace?: number },
  username: string,
  keyEnv: string | undefined,
): string {
  const what =
    plan.replace === undefined
      ? `An API key named "${plan.name}" will be created on "${system}" on your behalf`
      : `The API key "${plan.name}" on "${system}" will be replaced on your behalf, and its\n` +
        '  current value will stop working';
  const kept =
    keyEnv === undefined
      ? 'It is written to\n  the config file; the password is not.\n'
      : `It is shown to\n  you once, to keep as ${keyEnv}; neither it nor the password is written.\n`;
  return (
    `  ${what}. It belongs to "${username}" and carries every permission\n` +
    `  "${username}" has: anyone holding it can do whatever that user can. ${kept}`
  );
}

/**
 * The password path: log in, create (or replace) the user's key, and log in
 * with it. Answers undefined when the user goes back to pasting a key. A key
 * that fails its login is deleted before this returns.
 */
async function mintKey(
  io: EnrollIo,
  target: PinnedSpec,
  options: EnrollOptions,
  keyEnv: string | undefined,
): Promise<{ username: string; apiKey: string; created: CreatedKey } | undefined> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const secrets: string[] = [];
  const pins = await installPins([target]);
  const held: { session?: PasswordSession } = {};
  try {
    const username = await logInToCreate(io, target, options, secrets, held);
    const open = held.session;
    if (username === undefined || open === undefined) {
      return undefined;
    }
    const rows = await net(() => open.keys());
    const plan = chooseKey(rows, keyName(options.localHostname ?? hostname()), username, options.keepKeys);
    io.write(keyNotice(target.name, plan, username, keyEnv));
    if (!(await io.confirm('  Create the key?', true))) {
      return undefined;
    }
    // Before the create, so nothing asked here can strand a key just made.
    await offerOtherKeys(io, open, target.name, username, otherKeys(rows, plan.name, username, options.keepKeys));
    const answer = await net(() => (plan.replace === undefined ? open.create(plan.name, username) : open.reset(plan.replace)));
    const { id, key, keyhash } = keyOf(answer, plan.name);
    secrets.push(key);
    const spec: PinnedSpec = { ...target, username, apiKey: key };
    try {
      const factory = pins.wrap(options.clientFactory ?? defaultClientFactory);
      const client = await within(factory(spec), timeoutMs, 'Logging in with the new key', (late) => late.close());
      client.close();
    } catch (error) {
      const removal = await open.remove(id).then(
        () => 'it was deleted',
        (failure: unknown) => `deleting it failed too (${messageOf(failure)}); delete key ${id} on the system's API Keys page`,
      );
      throw new EnrollmentFailure(`the new key "${plan.name}" did not log in (${messageOf(error)}), and ${removal}`);
    }
    io.write(`  ✓ Created API key "${plan.name}" for "${username}" and logged in with it.\n`);
    return {
      username,
      apiKey: key,
      created: { id, name: plan.name, ...(keyhash !== undefined ? { keyhash } : {}), spec },
    };
  } catch (error) {
    if (!(error instanceof EnrollmentFailure)) {
      throw error;
    }
    io.write(`  ✗ ${redact(error.message, secrets)}\n  Paste an API key instead.\n`);
    return undefined;
  } finally {
    held.session?.close();
    await pins.restore();
  }
}

/** Asks for one system: its name, hosts, certificate pin and credential. */
export async function enrollSystem(io: EnrollIo, options: EnrollOptions): Promise<Enrolled> {
  const name = await askName(io, options);
  const hostnames = await askHosts(io, options.defaultHost);
  const pin = await askPin(name, hostnames, io, options.readCertificate);
  if (pin.kind === 'unverified' && options.requireVerified === true) {
    throw new UnverifiedCertificateError(name);
  }
  const target: PinnedSpec = {
    name,
    hostnames,
    username: '',
    apiKey: '',
    ...(pin.kind === 'pinned' ? { tlsFingerprint: pin.fingerprint } : {}),
  };
  const keyEnv = await askKeyEnv(io, name, options);
  let minted: Awaited<ReturnType<typeof mintKey>>;
  if (pin.kind === 'unverified') {
    io.write('  Logging in with a password needs a pinned or trusted certificate, so paste an API key.\n');
  } else if (await choosePasswordPath(io, name)) {
    minted = await mintKey(io, target, options, keyEnv);
  }
  const { username, apiKey } = minted ?? (await askPastedKey(io, options));
  return {
    entry: {
      name,
      ...(hostnames.length === 1 ? { host: hostnames[0] } : { hostnames }),
      username,
      ...(keyEnv === undefined ? { apiKey } : { apiKeyEnv: keyEnv }),
      ...(target.tlsFingerprint !== undefined ? { tlsFingerprint: target.tlsFingerprint } : {}),
    },
    apiKey,
    unverified: pin.kind === 'unverified',
    ...(minted ? { created: minted.created } : {}),
  };
}

/** Deletes a key {@link enrollSystem} created, logging in with that key. */
export async function deleteCreatedKey(
  created: CreatedKey,
  clientFactory: ClientFactory = defaultClientFactory,
  timeoutMs = 10_000,
): Promise<void> {
  const pins = await installPins([created.spec]);
  try {
    const factory = pins.wrap(clientFactory);
    const client = await within(factory(created.spec), timeoutMs, 'Logging in with the key', (late) => late.close());
    try {
      await within(firstValueFrom(client.api.call('api_key.delete', [created.id])), timeoutMs, 'Deleting the key');
    } finally {
      client.close();
    }
  } catch (error) {
    throw new Error(redact(messageOf(error), [created.spec.apiKey]));
  } finally {
    await pins.restore();
  }
}
