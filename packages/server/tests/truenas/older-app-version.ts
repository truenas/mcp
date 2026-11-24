import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Admin } from './admin';
import type { Verdict } from './capabilities';

/**
 * The `older-app-version` capability and the fixture behind it. The TrueNAS
 * catalog keeps only the newest version of each app, and `app.create` takes
 * only a version the catalog lists, so after the suite's `catalog.sync` the
 * fixture copies the newest version's directory in the system's catalog
 * clone under a lower version number, over ssh, which older-app-version.py
 * does on the system. The app journeys then install that version and upgrade
 * and roll back between the two. The next `catalog.sync` or revert undoes it.
 *
 * The suite lends its own key to `TN_USERNAME` with password-less sudo for
 * the edit and puts the account's ssh access back after it. `TN_SSH`, the
 * `host:port` of the system's ssh, is what the appliance runner exports
 * with `ssh: true`.
 */

export const SSH_VAR = 'TN_SSH';

/** Where the middleware clones the official catalog, on the applications' pool. */
export const CATALOG_PATH = '/mnt/.ix-apps/truenas_catalog';

const SCRIPT = new URL('./older-app-version.py', import.meta.url);

/** Train, app and version names, which reach the remote shell as words. */
const WORD = /^[\w.-]+$/;

export function readSsh(env: NodeJS.ProcessEnv): { host: string; port: number } | { missing: string } {
  const value = env[SSH_VAR];
  if (!value) {
    return { missing: `${SSH_VAR} is not set` };
  }
  const match = /^(.+):(\d+)$/.exec(value);
  return match?.[1] !== undefined && match[2] !== undefined
    ? { host: match[1], port: Number(match[2]) }
    : { missing: `${SSH_VAR} is "${value}", not host:port` };
}

/** Present where the suite can add an older version to the catalog: an appliance, its ssh, and ssh on PATH. */
export function olderAppVersion(env: NodeJS.ProcessEnv, isOnPath: (command: string) => boolean, appliance: Verdict): Verdict {
  const purpose = 'the suite adds an older app version to the system catalog over ssh';
  if (!appliance.present) {
    return { present: false, why: `${purpose}, which only an appliance's revert undoes: ${appliance.why}` };
  }
  const ssh = readSsh(env);
  if ('missing' in ssh) {
    return { present: false, why: `${purpose}, and ${ssh.missing}` };
  }
  if (!env['TN_USERNAME']) {
    return { present: false, why: `${purpose} as TN_USERNAME, which is not set` };
  }
  const absent = ['ssh', 'ssh-keygen'].filter((command) => !isOnPath(command));
  if (absent.length > 0) {
    return { present: false, why: `${purpose}, and ${absent.join(' and ')} not on PATH` };
  }
  return { present: true, how: `the suite copies the catalog's newest version lower over ssh to ${ssh.host}:${ssh.port}` };
}

/** A version below `version`: its last non-zero part, one lower. */
export function olderThan(version: string): string {
  const parts = version.split('.');
  if (!parts.every((part) => /^\d+$/.test(part))) {
    throw new Error(`cannot number a version below "${version}": not dot-separated numbers`);
  }
  const last = parts.length - 1 - [...parts].reverse().findIndex((part) => Number(part) > 0);
  if (last === parts.length) {
    throw new Error(`no version is below "${version}"`);
  }
  parts[last] = String(Number(parts[last]) - 1);
  return parts.join('.');
}

/** Runs a command to completion, with `input` on its stdin; rejects with its stderr unless it exits 0. */
function run(command: string, args: readonly string[], input = ''): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited ${signal ?? code}: ${stderr.trim().slice(-2_000)}`));
      }
    });
    child.stdin.end(input);
  });
}

/**
 * Adds a version below `newest` of the app to the system's catalog, as a copy
 * of `newest`, and returns it, logging in over ssh as `TN_USERNAME`. Call it
 * after `catalog.sync`, which would wipe it, and only where
 * `older-app-version` is present.
 */
export async function addOlderVersion(
  admin: Pick<Admin, 'sshAccess' | 'setSshAccess'>,
  catalogApp: { train: string; app: string; newest: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const ssh = readSsh(env);
  if ('missing' in ssh) {
    throw new Error(ssh.missing);
  }
  const username = env['TN_USERNAME'];
  if (!username) {
    throw new Error('TN_USERNAME is not set');
  }
  const older = olderThan(catalogApp.newest);
  const words = [catalogApp.train, catalogApp.app, catalogApp.newest, older];
  if (!words.every((word) => WORD.test(word))) {
    throw new Error(`refusing to pass ${JSON.stringify(words)} to a remote shell`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'truenas-mcp-e2e-ssh-'));
  try {
    const key = join(dir, 'key');
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'truenas-mcp-e2e', '-f', key]);
    const before = await admin.sshAccess(username);
    const sudo = [...new Set([...before.sudo_commands_nopasswd, 'ALL'])];
    await admin.setSshAccess(username, { sshpubkey: readFileSync(`${key}.pub`, 'utf8').trim(), sudo_commands_nopasswd: sudo });
    try {
      await run(
        'ssh',
        [
          ...['-i', key, '-p', String(ssh.port), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'],
          ...['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR'],
          `${username}@${ssh.host}`,
          ...['sudo', '-n', 'python3', '-', CATALOG_PATH, ...words],
        ],
        readFileSync(SCRIPT, 'utf8'),
      );
    } finally {
      await admin.setSshAccess(username, before);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return older;
}
