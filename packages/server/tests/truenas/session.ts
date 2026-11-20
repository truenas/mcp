import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Stream } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { TrueNasTarget } from './environment';

/** What the tier-4 specs share: the built binary, its config and its environment. */

const root = fileURLToPath(new URL('../..', import.meta.url));
export const distCli = join(root, 'dist', 'cli.js');

/** The name every tier-4 config gives the one system it registers. */
export const SYSTEM = 'tier4';

export function assertBuilt(): void {
  if (!existsSync(distCli)) {
    throw new Error('dist/cli.js not found — run "yarn build" before "yarn test:truenas"');
  }
}

/** Writes a mode-0600 config registering the target as {@link SYSTEM}. */
export function writeConfig(path: string, target: TrueNasTarget, auditLog: string): void {
  writeFileSync(
    path,
    JSON.stringify({
      systems: [
        { name: SYSTEM, host: target.host, username: target.username, apiKey: target.apiKey },
      ],
      auditLog,
      ...(target.allowSelfSigned ? { allowSelfSigned: true } : {}),
    }),
    { mode: 0o600 },
  );
}

/** Env for the child with the suite's own and the server's variables
 * scrubbed: the credential reaches the server only through its config file. */
export function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('TRUENAS_MCP_') && !key.startsWith('TN_')) {
      env[key] = value;
    }
  }
  return env;
}

export function collect(stream: Stream | null): { text(): string } {
  const chunks: Buffer[] = [];
  stream?.on('data', (chunk: Buffer) => chunks.push(chunk));
  return { text: () => Buffer.concat(chunks).toString() };
}
