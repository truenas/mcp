/**
 * Whether `init` starts a config over or adds to the one at its path, which
 * of its settings starting over carries, and, once an added config is
 * written, what becomes of the keys the entries it replaced held. A config is only ever changed by that one write, so `init`
 * stopping before it leaves the file and every key it records working.
 */

import { existsSync, readFileSync } from 'node:fs';
import type { ClientFactory } from '@truenas/mcp-base';
import { parseConfig, type ServerConfig } from '@/config';
import { deleteKey, type AskOptions, type Enrolled } from '@/enrollment';
import { recordedKeys } from '@/key-identity';

/** `add` keeps the config's systems and adds to them; `replace` writes a new config over it. */
export type InitMode = 'add' | 'replace';

export interface ModeIo {
  write(text: string): void;
  ask(question: string, options?: AskOptions): Promise<string>;
  confirm(question: string, def: boolean): Promise<boolean>;
}

/** The names of the systems in the config at `path`, or undefined where it cannot be read as one. */
function systemNames(path: string): string[] | undefined {
  try {
    return parseConfig(readFileSync(path, 'utf8'), path, false).systems.map((system) => system.name);
  } catch {
    return undefined;
  }
}

/**
 * The mode `init` runs in, from its flags or else by asking where a config is
 * there to add to; undefined where it stops. A file that is not a readable
 * config is only ever replaced, and its parse error is not shown, since the
 * text it quotes may be a key.
 */
export async function chooseMode(
  path: string,
  flags: { add?: boolean; force?: boolean },
  io: ModeIo,
): Promise<InitMode | undefined> {
  if (!existsSync(path) || flags.force === true) {
    return 'replace';
  }
  const names = systemNames(path);
  if (names === undefined) {
    if (flags.add === true) {
      io.write(`Cannot add to ${path}: it is not a config truenas-mcp can read. Fix it, or start over with --replace.\n`);
      return undefined;
    }
    if (!(await io.confirm(`${path} already exists — overwrite it?`, false))) {
      io.write('Aborted — the existing config was left untouched.\n');
      return undefined;
    }
    return 'replace';
  }
  if (flags.add === true) {
    return 'add';
  }
  const listed = names.length === 0 ? 'no systems yet' : `${names.length === 1 ? 'one system' : `${names.length} systems`}: ${names.map((name) => `"${name}"`).join(', ')}`;
  io.write(
    `${path} already has a config, with ${listed}.\n` +
      '  1  Add systems to it, keeping those it has and their keys\n' +
      '  2  Start over: set up every system again, and replace it once done\n' +
      '  3  Stop, and leave it as it is\n',
  );
  const choice = await io.ask('Choice', {
    def: '1',
    validate: (value) => (['1', '2', '3'].includes(value) ? undefined : 'Answer 1, 2 or 3'),
  });
  if (choice === '3') {
    io.write('Aborted — the existing config was left untouched.\n');
    return undefined;
  }
  return choice === '1' ? 'add' : 'replace';
}

/** The top-level settings starting over asks nothing about, and so carries over unless told not to. */
export type CarriedSettings = Pick<ServerConfig, 'requireElicitation' | 'tools'>;

/** What leaving each setting out means for the new config. */
const WITHOUT: Record<keyof CarriedSettings, string> = {
  requireElicitation: 'mutating calls need form elicitation',
  tools: 'every tool is offered',
};

/** The carried settings the config at `path` sets; none where it cannot be read. */
export function carriedSettings(path: string): CarriedSettings {
  try {
    const { requireElicitation, tools } = parseConfig(readFileSync(path, 'utf8'), path, false);
    return {
      ...(requireElicitation !== undefined ? { requireElicitation } : {}),
      ...(tools !== undefined ? { tools } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Names each setting the config being replaced sets that starting over does
 * not ask about, with its value, and asks whether the new config keeps them;
 * the settings it keeps.
 */
export async function keepSettings(settings: CarriedSettings, io: Omit<ModeIo, 'ask'>): Promise<CarriedSettings> {
  const keys = (Object.keys(WITHOUT) as (keyof CarriedSettings)[]).filter((key) => settings[key] !== undefined);
  if (keys.length === 0) {
    return {};
  }
  io.write(
    `\nThe config being replaced also sets:\n${keys.map((key) => `  "${key}": ${JSON.stringify(settings[key])}\n`).join('')}`,
  );
  if (await io.confirm(keys.length === 1 ? 'Keep it in the new config?' : 'Keep them in the new config?', true)) {
    return settings;
  }
  io.write(`  The new config leaves ${keys.length === 1 ? 'it' : 'them'} out: ${keys.map((key) => WITHOUT[key]).join(', and ')}.\n`);
  return {};
}

/** The key ids the config at `path` records, or undefined where it cannot be read. */
function recordedIds(path: string): number[] | undefined {
  try {
    return recordedKeys(parseConfig(readFileSync(path, 'utf8'), path, false)).map((key) => key.apiKeyId);
  } catch {
    return undefined;
  }
}

/**
 * Once an added config is written: deletes each key a created one
 * supersedes, and names any other key a replaced entry held, which is left
 * where it is, since nothing here proves it is this install's alone. A key
 * the written config still records, as a pasted key may be, is neither.
 */
export async function retireReplaced(
  path: string,
  systems: readonly Enrolled[],
  write: (text: string) => void,
  options: { clientFactory?: ClientFactory; verifyTimeoutMs?: number },
): Promise<void> {
  const recorded = recordedIds(path);
  if (recorded === undefined) {
    return;
  }
  for (const { entry, created, replaces } of systems) {
    const old = replaces?.key?.apiKeyId;
    if (replaces === undefined || (old !== undefined && recorded.includes(old))) {
      continue;
    }
    if (created?.supersedes !== undefined) {
      try {
        await deleteKey(created.spec, created.supersedes, options.clientFactory, options.verifyTimeoutMs);
        write(`Deleted the API key (id ${created.supersedes}) the entry for "${replaces.name}" held on "${entry.name}".\n`);
      } catch (error) {
        write(
          `✗ Could not delete the API key (id ${created.supersedes}) the entry for "${replaces.name}" held: ` +
            `${error instanceof Error ? error.message : String(error)}\n` +
            "  Delete it on the system's API Keys page.\n",
        );
      }
    } else if (old !== undefined && old !== entry.apiKeyId) {
      write(
        `The API key (id ${old}) the entry for "${replaces.name}" held is still on "${entry.name}": ` +
          "delete it on the system's API Keys page once nothing uses it.\n",
      );
    }
  }
}
