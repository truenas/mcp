/**
 * What ties an install to the API keys it creates: the `clientName` its keys
 * are named for, fixed in the config at first setup, and each system's
 * `apiKeyId`, which setup replaces on a later run that reaches the same
 * system, known by its `hostId` where setup read one. Neither is read from the
 * host name once the config has them, so a container, whose host name is new
 * on every run, keeps replacing the same key.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { parseConfig, recordKeyIds, type ServerConfig } from '@/config';

/** Names the install where no config does yet, as in a container. */
export const CLIENT_NAME_ENV = 'TRUENAS_MCP_CLIENT_NAME';

/**
 * The id of the key a TrueNAS API key string belongs to: middleware makes
 * every key `<id>-<secret>`, and reads the id back from it the same way.
 * Only an id the config could record counts.
 */
export function keyIdOf(apiKey: string): number | undefined {
  const match = /^(\d+)-./.exec(apiKey);
  const id = match === null ? undefined : Number(match[1]);
  return id !== undefined && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** Docker and Podman each leave a file at the root of a container they run. */
export function inContainer(): boolean {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv');
}

/** A system's key as a config records it: on which system, under which id. */
export interface RecordedKey {
  hostnames: readonly string[];
  /** The system's `system.host_id`, where setup could read it. */
  hostId?: string;
  apiKeyId: number;
}

/**
 * The keys a parsed config records: by the id the key itself shows, which a
 * key pasted in by hand since keeps true, or else by `apiKeyId`.
 */
export function recordedKeys(config: ServerConfig): RecordedKey[] {
  return config.systems.flatMap((system) => {
    const apiKeyId = keyIdOf(system.apiKey) ?? system.apiKeyId;
    return apiKeyId === undefined
      ? []
      : [{ hostnames: system.hostnames, ...(system.hostId !== undefined ? { hostId: system.hostId } : {}), apiKeyId }];
  });
}

/**
 * Whether a recorded key is on the system setup is reaching: by the system's
 * host id where both sides know it, so another host for the same system still
 * matches, else by a host they share.
 */
export function isOnSystem(key: RecordedKey, hostnames: readonly string[], hostId: string | undefined): boolean {
  return key.hostId !== undefined && hostId !== undefined
    ? key.hostId === hostId
    : key.hostnames.some((host) => hostnames.includes(host));
}

/** A key the config `init` replaces records, with what proves it still logs in. */
export interface PriorKey extends RecordedKey {
  username: string;
  /** The key the config holds, or its variable holds here; never shown. */
  apiKey?: string;
}

/**
 * The client name and recorded keys of the config `init` is about to replace,
 * or none where there is no readable one. A key the config only names a
 * variable for counts where this process has the variable.
 */
export function priorInstall(
  path: string,
  env: Record<string, string | undefined> = process.env,
): { clientName?: string; keys: PriorKey[] } {
  let config: ServerConfig;
  try {
    config = parseConfig(readFileSync(path, 'utf8'), path, false);
  } catch {
    return { keys: [] };
  }
  for (const system of config.systems) {
    if (system.apiKeyEnv !== undefined) {
      system.apiKey = env[system.apiKeyEnv] ?? '';
    }
  }
  return {
    ...(config.clientName !== undefined ? { clientName: config.clientName } : {}),
    keys: config.systems.flatMap((system) =>
      recordedKeys({ systems: [system] }).map((key) => ({
        ...key,
        username: system.username,
        ...(system.apiKey !== '' ? { apiKey: system.apiKey } : {}),
      })),
    ),
  };
}

/**
 * Saves the id each system's key shows as its `apiKeyId` where that has none
 * or another, so a config written before setup recorded ids, or whose key was
 * pasted in by hand since, is replaced by the right id on its next setup.
 * Best effort: a config it cannot write, or another user owns, is only reported.
 */
export function migrateKeyIds(config: ServerConfig, path: string, uid = process.getuid?.()): void {
  const ids = new Map<string, number>();
  for (const system of config.systems) {
    const id = keyIdOf(system.apiKey);
    if (id !== undefined && id !== system.apiKeyId) {
      ids.set(system.name, id);
    }
  }
  if (ids.size === 0) {
    return;
  }
  if (!ownedHere(path, uid)) {
    // The rewrite would give the file this process's user, locking its owner out.
    console.error(
      `Note: did not save the API key ids to ${path}, which another user owns; setup reads them from the keys instead`,
    );
    return;
  }
  const broad = broadlyReadable(path);
  try {
    recordKeyIds(path, ids);
  } catch (error) {
    console.error(
      `Note: could not save the API key ids to ${path} ` +
        `(${error instanceof Error ? error.message : String(error)}); setup reads them from the keys instead`,
    );
    return;
  }
  if (broad) {
    // loadConfig has already warned that others can read it.
    console.error(`Note: saving the API key ids rewrote ${path} as mode 600, so others can no longer read it`);
  }
  for (const system of config.systems) {
    const id = ids.get(system.name);
    if (id !== undefined) {
      system.apiKeyId = id;
    }
  }
}

/** Whether this process's user owns the file, as on any platform without uids. */
function ownedHere(path: string, uid: number | undefined): boolean {
  try {
    return uid === undefined || statSync(path).uid === uid;
  } catch {
    return true;
  }
}

function broadlyReadable(path: string): boolean {
  try {
    return process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0;
  } catch {
    return false;
  }
}
