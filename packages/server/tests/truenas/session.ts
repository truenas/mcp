import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Stream } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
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

/** Writes a mode-0600 config registering the target as {@link SYSTEM}.
 * `requireElicitation: false` makes a mutating call return its plan and token. */
export function writeConfig(
  path: string,
  target: TrueNasTarget,
  auditLog: string,
  options: { requireElicitation?: false } = {},
): void {
  writeFileSync(
    path,
    JSON.stringify({
      systems: [
        {
          name: SYSTEM,
          host: target.host,
          username: target.username,
          apiKey: target.apiKey,
          ...(target.allowSelfSigned ? { allowSelfSigned: true } : {}),
        },
      ],
      auditLog,
      ...options,
    }),
    { mode: 0o600 },
  );
}

export function text(result: CallToolResult): string {
  return (result.content[0] as { type: 'text'; text: string }).text;
}

/** Polls the audit log from byte `from` on until that part holds `needle` or
 * ~5s pass, then returns that part; the caller's assertion fails if it never
 * held, and the read throws ENOENT if the server never wrote the file. */
export async function auditHolds(path: string, needle: string, from = 0): Promise<string> {
  const since = (): string => readFileSync(path).subarray(from).toString('utf8');
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (existsSync(path) && since().includes(needle)) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return since();
}

/** Env for the child with the suite's own and the server's variables
 * scrubbed: the credential reaches the server only through its config file,
 * and its certificate checks only through the system's `allowSelfSigned`,
 * not the TLS override the suite's own client sets in this process. */
export function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    const scrubbed =
      key.startsWith('TRUENAS_MCP_') || key.startsWith('TN_') || key === 'NODE_TLS_REJECT_UNAUTHORIZED';
    if (value !== undefined && !scrubbed) {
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
