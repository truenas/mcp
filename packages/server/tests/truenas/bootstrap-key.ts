import { createTrueNasClient, type DefaultApiDirectory } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import {
  createKey,
  deleteKey,
  handOver,
  type KeyApi,
  type Output,
  parseArgs,
  redact,
  USAGE,
} from './api-key';

/**
 * Signs in to the TrueNAS in TN_HOST as TN_USERNAME with TN_PASSWORD and
 * creates an API key for the tier-4 suite, or with `--delete` removes the one
 * it made (see USAGE in api-key.ts). Nothing secret reaches argv, stderr or
 * an error message.
 */

const output: Output = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};
/** Cut out of any error message printed. */
const secrets = [process.env['TN_PASSWORD'], process.env['TN_API_KEY']];

async function main(): Promise<void> {
  const command = parseArgs(process.argv.slice(2), process.env);
  const host = process.env['TN_HOST'];
  const username = process.env['TN_USERNAME'];
  const password = process.env['TN_PASSWORD'];
  if (!host || !username || !password) {
    throw new Error('set TN_HOST, TN_USERNAME and TN_PASSWORD');
  }
  if (process.env['TN_ALLOW_SELF_SIGNED'] === '1') {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
  }

  // The client retries an unreachable host forever, so fail fast here first.
  try {
    await fetch(`https://${host}/api/versions`, { signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    throw new Error(`cannot reach https://${host}/api/versions: ${String(cause)}`);
  }

  const client = await createTrueNasClient<DefaultApiDirectory>({
    uuid: 'tier4-key',
    hostnames: [host],
    enabled: true,
    systemName: 'tier4-key',
  });
  try {
    const login = await firstValueFrom(client.authenticator.loginWithUserPass(username, password));
    if (String(login.response_type) !== 'SUCCESS') {
      throw new Error(`authentication failed (${login.response_type})`);
    }
    const api: KeyApi = {
      create: (name, user) => firstValueFrom(client.api.call('api_key.create', [{ name, username: user }])),
      query: (id) => firstValueFrom(client.api.call('api_key.query', [[['id', '=', id]]])),
      remove: (id) => firstValueFrom(client.api.call('api_key.delete', [id])),
    };

    if (command.kind === 'delete') {
      const id = Number(process.env['TN_API_KEY_ID']);
      if (!Number.isInteger(id) || id <= 0) {
        throw new Error('set TN_API_KEY_ID to the id of the key to delete');
      }
      output.stderr(await deleteKey(api, id));
      return;
    }
    const created = await createKey(api, username, new Date());
    secrets.push(created.key);
    try {
      const where = handOver(created, { githubEnv: process.env['GITHUB_ENV'], outPath: command.outPath }, output);
      output.stderr(`Created API key ${created.id} (${created.name}) and wrote it to ${where}`);
    } catch (error) {
      // A key nobody received would only pile up on the system.
      await api.remove(created.id);
      throw error;
    }
  } finally {
    client.close();
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  output.stderr(redact(message, secrets));
  output.stderr(USAGE);
  process.exitCode = 1;
}
