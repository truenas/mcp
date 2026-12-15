/**
 * Adding to a config that already has the system being set up: `init`'s add
 * mode asks whether the new entry replaces the one the config has or the
 * system is skipped. The system is known by its host id where both sides have
 * one, and else by a host the two entries share.
 */

import type { EnrollIo } from '@/enrollment';
import { isOnSystem, type PriorSystem } from '@/key-identity';

/** The user chose to skip a system the config already has; nothing was created for it. */
export class SkippedSystemError extends Error {
  constructor(readonly system: string) {
    super(`Skipped "${system}", which the config already has`);
    this.name = 'SkippedSystemError';
  }
}

/** The system the config has that setup is reaching, where it has one. */
export function sameSystem(
  existing: readonly PriorSystem[],
  hostnames: readonly string[],
  hostId: string | undefined,
): PriorSystem | undefined {
  return existing.find((system) => isOnSystem(system, hostnames, hostId));
}

/**
 * Where the config already has the system, asks whether this entry replaces
 * that one, answering it, or throws {@link SkippedSystemError}. Skipping is
 * the default, since it changes nothing.
 */
export async function askSameSystem(
  io: EnrollIo,
  name: string,
  hostnames: readonly string[],
  hostId: string | undefined,
  existing: readonly PriorSystem[],
): Promise<PriorSystem | undefined> {
  const same = sameSystem(existing, hostnames, hostId);
  if (same === undefined) {
    return undefined;
  }
  const how =
    same.hostId !== undefined && hostId !== undefined
      ? 'its TrueNAS host id'
      : `the host ${same.hostnames.find((host) => hostnames.includes(host)) ?? ''} they share`;
  io.write(
    `  "${name}" is the same system as "${same.name}", which the config already has (known by\n` +
      `  ${how}).\n` +
      `    1  Replace the entry for "${same.name}" with this one\n` +
      `    2  Skip this system, and keep "${same.name}" as it is\n`,
  );
  const choice = await io.ask('  Choice', {
    def: '2',
    validate: (value) => (value === '1' || value === '2' ? undefined : 'Answer 1 or 2'),
  });
  if (choice === '2') {
    throw new SkippedSystemError(name);
  }
  return same;
}
