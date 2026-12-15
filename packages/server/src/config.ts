/**
 * Local config file — the standalone server's CredentialProvider: one JSON
 * file the user writes once, no cloud account.
 *
 *   {
 *     "systems": [
 *       { "name": "nas-a", "host": "nas-a.local", "username": "admin", "apiKey": "..." },
 *       { "name": "nas-b", "host": "nas-b.local", "username": "admin", "apiKeyEnv": "NAS_B_API_KEY" }
 *     ],
 *     "auditLog": "~/.local/state/truenas-mcp/audit.jsonl"
 *   }
 */

import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  Role,
  createDefaultCatalog,
  type CredentialProvider,
  type RoleMapper,
  type SystemSpec,
} from '@truenas/mcp-base';
import { normalizeFingerprint, pinsByHost } from '@/pinning';

export interface ConfiguredSystem extends SystemSpec {
  /** Offer this system no tool that changes it; see {@link ServerConfig.readOnly}. */
  readOnly?: boolean;
  /**
   * The SHA-256 fingerprint of the one TLS certificate accepted from this
   * system's hosts, whoever issued it (`pinning.ts`). `init` sets it.
   */
  tlsFingerprint?: string;
  /**
   * Accept whatever TLS certificate this system's hosts present. It covers
   * only those hosts, never the rest of the process, and excludes
   * `tlsFingerprint`.
   */
  allowSelfSigned?: boolean;
  /**
   * The environment variable `apiKey` was read from, where the file names one
   * instead of holding the key.
   */
  apiKeyEnv?: string;
  /**
   * The id on the system of the key setup made or was given, which a later
   * setup replaces (`key-identity.ts`).
   */
  apiKeyId?: number;
  /** The system's `system.host_id` as setup read it, which tells the system apart from its hosts. */
  hostId?: string;
}

/**
 * Where `apiKeyEnv` is read from. `false` checks only the file's shape and
 * leaves such a system's `apiKey` empty, for a caller that connects nothing.
 */
export type KeyEnvironment = Record<string, string | undefined> | false;

export interface ServerConfig {
  systems: ConfiguredSystem[];
  /**
   * Treat every system as read-only: a mutating tool is neither listed nor
   * run. A system's own `readOnly` does the same for that system alone.
   */
  readOnly?: boolean;
  /** The only tools offered, by name; every name must be a catalog tool. */
  tools?: string[];
  /** Optional JSONL audit log path. When unset, audit events go to stderr. */
  auditLog?: string;
  /**
   * Refuse mutating calls from clients without elicitation (the default),
   * rather than fall back to the in-chat plan+token flow, whose only human gate
   * is the host's own tool-call prompt.
   */
  requireElicitation?: boolean;
  /** What the API keys setup creates are named for, `truenas-mcp (<clientName>)`. */
  clientName?: string;
}

export function defaultConfigPath(): string {
  return join(homedir(), '.config', 'truenas-mcp', 'config.json');
}

export function expandTilde(path: string): string {
  if (path === '~') {
    return homedir();
  }
  if (path.startsWith('~/')) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

/** `--config` flag, then `TRUENAS_MCP_CONFIG`, then `~/.config/truenas-mcp/config.json`. */
export function resolveConfigPath(
  flag?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return expandTilde(flag ?? env['TRUENAS_MCP_CONFIG'] ?? defaultConfigPath());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

/** Rejected rather than ignored, so a typo like "apikey" is named where it is. */
function rejectUnknownKeys(value: Record<string, unknown>, known: string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    throw new Error(
      `${label} has unknown key(s): ${unknown.join(', ')} — expected only ${known.join(', ')}`,
    );
  }
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(`${label} must be a boolean`);
  }
  return value as boolean | undefined;
}

/** Longest `clientName`, so every key name it makes fits middleware's 200 characters. */
const MAX_CLIENT_NAME = 64;

export function clientNameProblem(name: string): string | undefined {
  return name.length > MAX_CLIENT_NAME ? `At most ${MAX_CLIENT_NAME} characters` : undefined;
}

/** The tool the server offers besides the catalog's: adding a system at runtime (`new-nas.ts`). */
export const NEW_NAS = 'new_nas';

/** This package's README, absolute so it resolves from npm and a terminal alike. */
export const README_URL = 'https://github.com/truenas/mcp/tree/main/packages/server#readme';

/** Rejects a name no tool has, so a typo does not silently offer nothing. */
function parseToolAllowlist(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must be a non-empty array of tool names`);
  }
  const names = value.map((entry, i) => requireString(entry, `${label}[${i}]`));
  const known = new Set([
    NEW_NAS,
    ...createDefaultCatalog()
      .list(Role.Full)
      .map((tool) => tool.name),
  ]);
  const unknown = names.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(`${label} names unknown tool(s): ${unknown.join(', ')}`);
  }
  return names;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Why `name` cannot name an environment variable; never quotes it, since it may be a key. */
export function envNameProblem(name: string): string | undefined {
  return ENV_NAME.test(name)
    ? undefined
    : 'an environment variable name is letters, digits and "_", and does not start with a digit';
}

/** The system's key, from the file or from the variable it names; an error never quotes a value. */
function parseKey(
  value: Record<string, unknown>,
  name: string,
  label: string,
  env: KeyEnvironment,
): { apiKey: string; apiKeyEnv?: string } {
  if ((value['apiKey'] === undefined) === (value['apiKeyEnv'] === undefined)) {
    throw new Error(
      `${label} must have exactly one of "apiKey" (the key) or "apiKeyEnv" ` +
        '(the name of the environment variable that holds it)',
    );
  }
  if (value['apiKey'] !== undefined) {
    return { apiKey: requireString(value['apiKey'], `${label}.apiKey`) };
  }
  const apiKeyEnv = requireString(value['apiKeyEnv'], `${label}.apiKeyEnv`);
  const problem = envNameProblem(apiKeyEnv);
  if (problem !== undefined) {
    throw new Error(`${label}.apiKeyEnv must be an environment variable name: ${problem}`);
  }
  if (env === false) {
    return { apiKey: '', apiKeyEnv };
  }
  const apiKey = env[apiKeyEnv];
  if (apiKey === undefined || apiKey === '') {
    throw new Error(
      `${label}: the API key of "${name}" is read from the environment variable ${apiKeyEnv}, ` +
        "which is unset or empty — set it in the server's environment",
    );
  }
  return { apiKey, apiKeyEnv };
}

function parseSystem(value: unknown, label: string, env: KeyEnvironment): ConfiguredSystem {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be an object`);
  }
  rejectUnknownKeys(
    value,
    [
      'name',
      'host',
      'hostnames',
      'username',
      'apiKey',
      'apiKeyEnv',
      'apiKeyId',
      'hostId',
      'uuid',
      'readOnly',
      'tlsFingerprint',
      'allowSelfSigned',
    ],
    label,
  );
  const name = requireString(value['name'], `${label}.name`);
  const host = value['host'];
  const hostnames = value['hostnames'];
  if ((host === undefined) === (hostnames === undefined)) {
    throw new Error(`${label} must have exactly one of "host" (string) or "hostnames" (array)`);
  }
  let resolvedHostnames: string[];
  if (host !== undefined) {
    resolvedHostnames = [requireString(host, `${label}.host`)];
  } else {
    if (!Array.isArray(hostnames) || hostnames.length === 0) {
      throw new Error(`${label}.hostnames must be a non-empty array of strings`);
    }
    resolvedHostnames = hostnames.map((entry, i) =>
      requireString(entry, `${label}.hostnames[${i}]`),
    );
  }
  const spec: ConfiguredSystem = {
    name,
    hostnames: resolvedHostnames,
    username: requireString(value['username'], `${label}.username`),
    ...parseKey(value, name, label, env),
  };
  if (value['uuid'] !== undefined) {
    spec.uuid = requireString(value['uuid'], `${label}.uuid`);
  }
  if (value['apiKeyId'] !== undefined) {
    if (!Number.isSafeInteger(value['apiKeyId']) || (value['apiKeyId'] as number) < 1) {
      throw new Error(`${label}.apiKeyId must be a positive integer`);
    }
    spec.apiKeyId = value['apiKeyId'] as number;
  }
  if (value['hostId'] !== undefined) {
    spec.hostId = requireString(value['hostId'], `${label}.hostId`);
  }
  const readOnly = optionalBoolean(value['readOnly'], `${label}.readOnly`);
  if (readOnly !== undefined) {
    spec.readOnly = readOnly;
  }
  if (value['tlsFingerprint'] !== undefined) {
    spec.tlsFingerprint = parseFingerprint(value['tlsFingerprint'], label);
  }
  const allowSelfSigned = optionalBoolean(value['allowSelfSigned'], `${label}.allowSelfSigned`);
  if (allowSelfSigned !== undefined) {
    spec.allowSelfSigned = allowSelfSigned;
  }
  // Refused rather than letting one silently drop the other's protection.
  if (spec.tlsFingerprint !== undefined && spec.allowSelfSigned === true) {
    throw new Error(
      `${label} sets both "tlsFingerprint" and "allowSelfSigned": true. Keep "tlsFingerprint" to accept ` +
        'only that certificate, or remove it to accept any',
    );
  }
  if (spec.tlsFingerprint !== undefined || spec.allowSelfSigned === true) {
    requirePinnableHosts(spec, label);
  }
  return spec;
}

function parseFingerprint(value: unknown, label: string): string {
  const fingerprint = normalizeFingerprint(requireString(value, `${label}.tlsFingerprint`));
  if (fingerprint === undefined) {
    throw new Error(
      `${label}.tlsFingerprint must be a SHA-256 fingerprint: 64 hex digits, colons optional`,
    );
  }
  return fingerprint;
}

function requirePinnableHosts(spec: ConfiguredSystem, label: string): void {
  for (const host of spec.hostnames) {
    if (!URL.canParse(`https://${host}`)) {
      throw new Error(`${label}: "${host}" is not a host[:port] a certificate can be checked for`);
    }
  }
}

/**
 * The process-wide switch per-system `allowSelfSigned` replaced; named rather than ignored. Only
 * `true` ever turned checks off, so any other value is told just to delete the line.
 */
function rejectTopLevelAllowSelfSigned(raw: Record<string, unknown>, source: string): void {
  const value = raw['allowSelfSigned'];
  if (value === undefined) {
    return;
  }
  if (value !== true) {
    throw new Error(
      `${source}: the top-level "allowSelfSigned" is no longer supported, and only true ever had an ` +
        'effect, so this one changed nothing. Delete the line',
    );
  }
  throw new Error(
    `${source}: the top-level "allowSelfSigned" is no longer supported, since it turned ` +
      'certificate checks off for the whole process. Remove it, and set "allowSelfSigned": true ' +
      'on each system in "systems" that needs it, or pin that system\'s certificate with ' +
      '"tlsFingerprint" (re-run "truenas-mcp init")',
  );
}

export function parseConfig(
  text: string,
  source = 'config',
  env: KeyEnvironment = process.env,
): ServerConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isPlainObject(raw)) {
    throw new Error(`${source} must be a JSON object`);
  }
  rejectTopLevelAllowSelfSigned(raw, source);
  rejectUnknownKeys(raw, ['systems', 'auditLog', 'requireElicitation', 'readOnly', 'tools', 'clientName'], source);
  const systems = raw['systems'];
  // Empty is allowed: the server starts, and new_nas adds the first system.
  if (!Array.isArray(systems)) {
    throw new Error(`${source}: "systems" must be an array`);
  }
  const config: ServerConfig = {
    systems: systems.map((entry, i) => parseSystem(entry, `${source}: systems[${i}]`, env)),
  };
  try {
    pinsByHost(config.systems);
  } catch (error) {
    throw new Error(`${source}: ${(error as Error).message}`);
  }
  const readOnly = optionalBoolean(raw['readOnly'], `${source}: readOnly`);
  if (readOnly !== undefined) {
    config.readOnly = readOnly;
  }
  if (raw['tools'] !== undefined) {
    config.tools = parseToolAllowlist(raw['tools'], `${source}: tools`);
  }
  if (raw['auditLog'] !== undefined) {
    config.auditLog = expandTilde(requireString(raw['auditLog'], `${source}: auditLog`));
  }
  const requireElicitation = optionalBoolean(
    raw['requireElicitation'],
    `${source}: requireElicitation`,
  );
  if (requireElicitation !== undefined) {
    config.requireElicitation = requireElicitation;
  }
  if (raw['clientName'] !== undefined) {
    const clientName = requireString(raw['clientName'], `${source}: clientName`);
    const problem = clientNameProblem(clientName);
    if (problem !== undefined) {
      throw new Error(`${source}: clientName: ${problem}`);
    }
    config.clientName = clientName;
  }
  return config;
}

/** Reads each `apiKeyEnv` from `env`, the process's own environment unless given. */
export function loadConfig(path: string, env: KeyEnvironment = process.env): ServerConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Config file not found at ${path} — create it with "truenas-mcp init", or write ` +
          '{ "systems": [] } there to start with none and add them with the new_nas tool ' +
          `(${README_URL}), or point at another file with --config / TRUENAS_MCP_CONFIG`,
      );
    }
    throw error;
  }
  warnIfBroadlyReadable(path);
  return parseConfig(text, path, env);
}

/**
 * The systems' names, the variables their keys are read from, and the client
 * name, in the config file at `path` as it is on disk now.
 */
export function systemsInFile(path: string): { names: string[]; keyEnvs: string[]; clientName?: string } {
  const { systems, clientName } = parseConfig(readFileSync(path, 'utf8'), path, false);
  return {
    names: systems.map((system) => system.name),
    keyEnvs: systems.flatMap((system) => (system.apiKeyEnv === undefined ? [] : [system.apiKeyEnv])),
    ...(clientName !== undefined ? { clientName } : {}),
  };
}

type RawConfig = Record<string, unknown> & { systems: Record<string, unknown>[] };

/**
 * Rewrites the config file at `path` with what `change` makes of it, keeping
 * every other entry and key. The new text goes to a file beside it, mode 0600,
 * which is renamed over it, so nothing ever reads half a config.
 */
function rewriteFile(path: string, change: (raw: RawConfig, current: ServerConfig) => RawConfig): void {
  const target = realpathSync(path);
  const text = readFileSync(target, 'utf8');
  const current = parseConfig(text, path, false);
  const next = `${JSON.stringify(change(JSON.parse(text) as RawConfig, current), null, 2)}\n`;
  parseConfig(next, path, false);
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, next, { mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      // The creation mode is narrowed by the umask, never widened; this pins it.
      chmodSync(temporary, 0o600);
    }
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Adds one system, in its on-disk shape, to the config file at `path`, and the
 * client name its key was named for where the file has none yet.
 */
export function appendSystemToFile(path: string, entry: { name: string }, clientName?: string): void {
  addSystemsToFile(path, [{ entry }], clientName);
}

/** A system to add, in its on-disk shape, in place of the entry `replaces` names where it names one. */
export interface AddedSystem {
  entry: { name: string };
  replaces?: string;
}

/**
 * Adds systems to the config file at `path` in one rewrite: each in place of
 * the entry it replaces, or else after the rest. Every other entry and
 * top-level key is kept as it is on disk, and the client name is added where
 * the file has none yet.
 */
export function addSystemsToFile(path: string, added: readonly AddedSystem[], clientName?: string): void {
  rewriteFile(path, (raw, current) => {
    const replacing = new Map(added.flatMap((system) => (system.replaces === undefined ? [] : [[system.replaces, system.entry]])));
    for (const name of replacing.keys()) {
      if (!current.systems.some((system) => system.name === name)) {
        throw new Error(`${path} no longer has the system "${name}" to replace`);
      }
    }
    const kept = current.systems.filter((system) => !replacing.has(system.name)).map((system) => system.name);
    for (const { entry } of added) {
      if (kept.includes(entry.name)) {
        throw new Error(`${path} already has a system named "${entry.name}"`);
      }
    }
    return {
      ...raw,
      ...(clientName !== undefined && current.clientName === undefined ? { clientName } : {}),
      systems: [
        ...raw.systems.map((entry) => replacing.get(entry['name'] as string) ?? entry),
        ...added.filter((system) => system.replaces === undefined).map((system) => system.entry),
      ],
    };
  });
}

/** Sets `apiKeyId` on each named system in the config file at `path`. */
export function recordKeyIds(path: string, ids: ReadonlyMap<string, number>): void {
  rewriteFile(path, (raw) => ({
    ...raw,
    systems: raw.systems.map((entry) => {
      const id = ids.get(entry['name'] as string);
      return id === undefined ? entry : { ...entry, apiKeyId: id };
    }),
  }));
}

/** The file holds API keys; warn on stderr if others can read it. */
function warnIfBroadlyReadable(path: string): void {
  if (process.platform === 'win32') {
    return;
  }
  try {
    if ((statSync(path).mode & 0o077) !== 0) {
      console.error(
        `Warning: ${path} is readable by other users and contains API keys — ` +
          `consider "chmod 600 ${path}"`,
      );
    }
  } catch {
    // Advisory only — never block startup on a stat failure.
  }
}

/**
 * Read-only where the config or the system's own entry says so; Full
 * otherwise. Read on each call, since `new_nas` adds systems to `systems`.
 */
export function configRoleMapper(config: ServerConfig): RoleMapper {
  return {
    roleFor: (name) =>
      Promise.resolve(
        config.readOnly === true || config.systems.some((system) => system.name === name && system.readOnly === true)
          ? Role.ReadOnly
          : Role.Full,
      ),
  };
}

/**
 * The role tools are listed for: Full while any system can be changed, and
 * with none configured, where `new_nas` can add one.
 */
export function listingRole(config: ServerConfig): Role {
  const everyReadOnly =
    config.readOnly === true ||
    (config.systems.length > 0 && config.systems.every((system) => system.readOnly === true));
  return everyReadOnly ? Role.ReadOnly : Role.Full;
}

export function fileCredentialProvider(config: ServerConfig): CredentialProvider {
  return {
    getSystems: () => Promise.resolve(config.systems),
  };
}
