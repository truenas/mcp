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
export function isOnSystem(
  key: RecordedKey | PriorSystem,
  hostnames: readonly string[],
  hostId: string | undefined,
): boolean {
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

/** A system the config `init` adds to has, and the key it records, where it records one. */
export interface PriorSystem {
  name: string;
  hostnames: readonly string[];
  hostId?: string;
  /** The variable the entry reads its key from, where it names one. */
  apiKeyEnv?: string;
  key?: PriorKey;
}

/** What `init` reads from the config at its path, where one is there to read. */
export interface PriorInstall {
  clientName?: string;
  keys: PriorKey[];
  systems: PriorSystem[];
}

/**
 * The client name, systems and recorded keys of the config at `path`, or none
 * where there is no readable one. A key the config only names a variable for
 * counts where this process has the variable.
 */
export function priorInstall(path: string, env: Record<string, string | undefined> = process.env): PriorInstall {
  let config: ServerConfig;
  try {
    config = parseConfig(readFileSync(path, 'utf8'), path, false);
  } catch {
    return { keys: [], systems: [] };
  }
  const systems = config.systems.map((system): PriorSystem => {
    if (system.apiKeyEnv !== undefined) {
      system.apiKey = env[system.apiKeyEnv] ?? '';
    }
    const [key] = recordedKeys({ systems: [system] }).map((recorded) => ({
      ...recorded,
      username: system.username,
      ...(system.apiKey !== '' ? { apiKey: system.apiKey } : {}),
    }));
    return {
      name: system.name,
      hostnames: system.hostnames,
      ...(system.hostId !== undefined ? { hostId: system.hostId } : {}),
      ...(system.apiKeyEnv !== undefined ? { apiKeyEnv: system.apiKeyEnv } : {}),
      ...(key !== undefined ? { key } : {}),
    };
  });
  return {
    ...(config.clientName !== undefined ? { clientName: config.clientName } : {}),
    keys: systems.flatMap((system) => (system.key === undefined ? [] : [system.key])),
    systems,
  };
}

/**
 * Saves the id each system's key shows as its `apiKeyId` where that has none
 * or another, so a config written before setup recorded ids, or whose key was
 * pasted in by hand since, is replaced by the right id on its next setup.
 * Best effort: a config it cannot write, or whose owner or mode the rewrite
 * would change, is only reported.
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
  const left = whyLeft(path, uid);
  if (left !== undefined) {
    console.error(`Note: did not save the API key ids to ${path}, ${left}; setup reads them from the keys instead`);
    return;
  }
  try {
    recordKeyIds(path, ids);
  } catch (error) {
    console.error(
      `Note: could not save the API key ids to ${path} ` +
        `(${error instanceof Error ? error.message : String(error)}); setup reads them from the keys instead`,
    );
    return;
  }
  for (const system of config.systems) {
    const id = ids.get(system.name);
    if (id !== undefined) {
      system.apiKeyId = id;
    }
  }
}

/**
 * Why the file is left as it is, where the rewrite, a new file mode 600 of
 * this process's user, would change who may read it; undefined otherwise, as
 * on a platform without uids.
 */
function whyLeft(path: string, uid: number | undefined): string | undefined {
  if (uid === undefined) {
    return undefined;
  }
  try {
    const { uid: owner, mode } = statSync(path);
    if (owner !== uid) {
      return 'which another user owns';
    }
    return (mode & 0o077) === 0 ? undefined : 'which others may read, since a rewrite would make it mode 600';
  } catch {
    return undefined;
  }
}
