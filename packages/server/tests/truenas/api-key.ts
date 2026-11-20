import { appendFileSync, closeSync, fchmodSync, openSync, writeSync } from 'node:fs';

/**
 * Turning an appliance's password into an API key for the tier-4 suite,
 * without the key reaching a command line or a log. The connection lives in
 * bootstrap-key.ts; everything here runs without a system.
 */

/** Every key this script makes is named with this prefix, and `--delete`
 * refuses a key without it. */
export const KEY_PREFIX = 'truenas-mcp-e2e-';

/** The few calls the script makes, so a spec can stand in for a system. */
export interface KeyApi {
  create(name: string, username: string): Promise<unknown>;
  query(id: number): Promise<unknown>;
  remove(id: number): Promise<unknown>;
}

/** Where the lines are written. `stdout` carries only the mask command. */
export interface Output {
  stdout(line: string): void;
  stderr(line: string): void;
}

export function keyName(now: Date): string {
  return `${KEY_PREFIX}${now.toISOString().replaceAll(/[:.]/g, '-')}`;
}

/** Cuts every secret out of a message before it is printed. */
export function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret) {
      result = result.replaceAll(secret, '[redacted]');
    }
  }
  return result;
}

/**
 * Creates a key for `username`. Only the create answer carries the key, and
 * only once, so it is read here or never.
 */
export async function createKey(
  api: KeyApi,
  username: string,
  now: Date,
): Promise<{ id: number; name: string; key: string }> {
  const name = keyName(now);
  const answer = (await api.create(name, username)) as { id?: unknown; key?: unknown } | null;
  const id = answer?.id;
  const key = answer?.key;
  if (typeof id !== 'number' || typeof key !== 'string' || key === '') {
    throw new Error(`api_key.create answered without an id and a key for ${name}`);
  }
  return { id, name, key };
}

/**
 * Deletes key `id` when it is one this script made. A key already gone is
 * not an error; a key named otherwise is refused.
 */
export async function deleteKey(api: KeyApi, id: number): Promise<string> {
  const rows = await api.query(id);
  const row = Array.isArray(rows)
    ? (rows as { id?: unknown; name?: unknown }[]).find((entry) => entry?.id === id)
    : undefined;
  if (row === undefined) {
    return `API key ${id} not found; nothing to delete`;
  }
  if (typeof row.name !== 'string' || !row.name.startsWith(KEY_PREFIX)) {
    throw new Error(`API key ${id} is not named ${KEY_PREFIX}…; refusing to delete it`);
  }
  await api.remove(id);
  return `Deleted API key ${id} (${row.name})`;
}

/** The lines both destinations hold, in the `NAME=value` form of GITHUB_ENV
 * and of a shell's `set -a; . file`. */
export function envLines(id: number, key: string): string {
  if (/\s/.test(key)) {
    throw new Error('api_key.create answered a key containing whitespace');
  }
  return `TN_API_KEY=${key}\nTN_API_KEY_ID=${id}\n`;
}

/**
 * Hands the key over. Under GitHub Actions (`GITHUB_ENV` set) it is masked
 * first and appended to `GITHUB_ENV`; otherwise it is written to `outPath`,
 * mode 0600 even where the file already existed.
 */
export function handOver(
  created: { id: number; key: string },
  destination: { githubEnv?: string; outPath?: string },
  output: Output,
): string {
  const lines = envLines(created.id, created.key);
  if (destination.githubEnv) {
    output.stdout(`::add-mask::${created.key}`);
    appendFileSync(destination.githubEnv, lines);
    return 'GITHUB_ENV';
  }
  if (!destination.outPath) {
    throw new Error('no destination: GITHUB_ENV is unset and no --out file was named');
  }
  const fd = openSync(destination.outPath, 'w', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, lines);
  } finally {
    closeSync(fd);
  }
  return destination.outPath;
}

export type Command = { kind: 'create'; outPath?: string } | { kind: 'delete' };

export const USAGE = [
  'Usage: truenas:key [--out FILE]   create a key; write it to GITHUB_ENV, else to FILE (mode 0600)',
  '       truenas:key --delete       delete the key named by TN_API_KEY_ID',
  'Reads TN_HOST, TN_USERNAME and TN_PASSWORD; TN_ALLOW_SELF_SIGNED=1 accepts a self-signed certificate.',
].join('\n');

export function parseArgs(argv: readonly string[], env: NodeJS.ProcessEnv): Command {
  if (argv.length === 1 && argv[0] === '--delete') {
    return { kind: 'delete' };
  }
  if (argv.length === 0) {
    if (!env['GITHUB_ENV']) {
      throw new Error('GITHUB_ENV is unset: name a file with --out');
    }
    return { kind: 'create' };
  }
  if (argv.length === 2 && argv[0] === '--out' && argv[1]) {
    if (env['GITHUB_ENV']) {
      throw new Error('GITHUB_ENV is set: the key goes there, so --out is not taken');
    }
    return { kind: 'create', outPath: argv[1] };
  }
  throw new Error(`unrecognised arguments: ${argv.join(' ')}`);
}
