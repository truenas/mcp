/**
 * What ties an install to the API keys it creates: the `clientName` its keys
 * are named for, fixed in the config at first setup, and each system's
 * `apiKeyId`, which setup replaces on a later run. Neither is read from the
 * host name once the config has them, so a container, whose host name is new
 * on every run, keeps replacing the same key.
 */

import { existsSync, readFileSync } from 'node:fs';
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

/** A system's key as a config records it: on which hosts, under which id. */
export interface RecordedKey {
  hostnames: readonly string[];
  apiKeyId: number;
}

/**
 * The keys a parsed config records: by the id the key itself shows, which a
 * key pasted in by hand since keeps true, or else by `apiKeyId`.
 */
export function recordedKeys(config: ServerConfig): RecordedKey[] {
  return config.systems.flatMap((system) => {
    const apiKeyId = keyIdOf(system.apiKey) ?? system.apiKeyId;
    return apiKeyId === undefined ? [] : [{ hostnames: system.hostnames, apiKeyId }];
  });
}

/**
 * The client name and recorded keys of the config `init` is about to replace,
 * or none where there is no readable one. A key the config only names a
 * variable for counts where this process has the variable.
 */
export function priorInstall(
  path: string,
  env: Record<string, string | undefined> = process.env,
): { clientName?: string; keys: RecordedKey[] } {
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
    keys: recordedKeys(config),
  };
}

/**
 * Saves the id each system's key shows as its `apiKeyId` where that has none
 * or another, so a config written before setup recorded ids, or whose key was
 * pasted in by hand since, is replaced by the right id on its next setup.
 * Best effort: a config it cannot write is only reported.
 */
export function migrateKeyIds(config: ServerConfig, path: string): void {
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
