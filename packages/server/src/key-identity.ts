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

/** Longest client name; middleware caps a key's name at 200 characters. */
const MAX_CLIENT_NAME = 64;

/**
 * The id of the key a TrueNAS API key string belongs to: middleware makes
 * every key `<id>-<secret>`, and reads the id back from it the same way.
 */
export function keyIdOf(apiKey: string): number | undefined {
  const match = /^(\d+)-./.exec(apiKey);
  return match === null ? undefined : Number(match[1]);
}

export function clientNameProblem(name: string): string | undefined {
  return name.length > MAX_CLIENT_NAME ? `At most ${MAX_CLIENT_NAME} characters` : undefined;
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

/** The keys a parsed config records, by `apiKeyId` or else from the key itself. */
export function recordedKeys(config: ServerConfig): RecordedKey[] {
  return config.systems.flatMap((system) => {
    const apiKeyId = system.apiKeyId ?? keyIdOf(system.apiKey);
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
 * Saves the `apiKeyId` of each system that has none and whose key shows it,
 * so a config written before setup recorded ids is replaced by id on its next
 * setup. Best effort: a config it cannot write is only reported.
 */
export function migrateKeyIds(config: ServerConfig, path: string): void {
  const ids = new Map<string, number>();
  for (const system of config.systems) {
    const id = system.apiKeyId === undefined ? keyIdOf(system.apiKey) : undefined;
    if (id !== undefined) {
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
