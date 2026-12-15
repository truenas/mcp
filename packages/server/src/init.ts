/**
 * `truenas-mcp init` — interactive creation of the config file, so the
 * "one file the user writes once" doesn't have to be written by hand. Each
 * system's questions are `enrollment.ts`; this file owns the terminal, the
 * questions about the whole config, and writing it.
 */

import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { SystemRegistry, connectSystems, defaultClientFactory, type ClientFactory } from '@truenas/mcp-base';
import type { CertificateReader } from '@/certificate';
import { addSystemsToFile, expandTilde, parseConfig } from '@/config';
import {
  deleteCreatedKey,
  enrollSystem,
  keyEnvNotice,
  keptReplaced,
  type AskOptions,
  type CreatedKey,
  type Enrolled,
  type SystemEntry,
} from '@/enrollment';
import { carriedSettings, chooseMode, keepSettings, retireReplaced } from '@/init-mode';
import { inContainer, priorInstall } from '@/key-identity';
import type { SessionOpener } from '@/password-session';
import { installPins } from '@/pinning';
import { SkippedSystemError } from '@/same-system';

/** Interactive input (stdin) ended before the questions were answered. */
export class InputEndedError extends Error {
  constructor() {
    super('Input ended before all questions were answered');
  }
}

export interface InitOptions {
  /** Where to write the config file. */
  path: string;
  /** Start over without asking, replacing an existing config once done. */
  force?: boolean;
  /** Add to an existing config without asking; fails where it cannot be read. */
  add?: boolean;
  /** Injectable I/O for tests; defaults to stdin/stdout. */
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Injectable for tests; defaults to the core's API-key factory. */
  clientFactory?: ClientFactory;
  /**
   * Cap on the connectivity verification, and on each connection the password
   * path opens, default 10s. The client's connection layer retries
   * indefinitely, so an unreachable host would otherwise hang.
   */
  verifyTimeoutMs?: number;
  /** Injectable for tests; defaults to a TLS connection to the host. */
  readCertificate?: CertificateReader;
  /** Injectable for tests; defaults to a password login over the api-client. */
  openSession?: SessionOpener;
  /** Injectable for tests; defaults to this machine's host name, which names created keys where nothing else does. */
  localHostname?: string;
  /** Injectable for tests; defaults to whether this process runs in a container. */
  inContainer?: boolean;
}

/** Returns false when aborted or when the post-write verification failed. */
export async function runInit(options: InitOptions): Promise<boolean> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const write = (text: string): void => void output.write(text);

  // While `masked` holds the prompt, every readline echo is replaced by
  // redrawing the line as prompt + one '*' per character, so secrets are masked.
  let masked: string | null = null;
  const rl = createInterface({
    input,
    output: new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        if (masked === null) {
          output.write(chunk);
        } else {
          output.write(`\u001B[2K\r${masked}${'*'.repeat(rl.line.length)}`);
        }
        done();
      },
    }),
    terminal: 'isTTY' in input && (input as NodeJS.ReadStream).isTTY === true,
  });

  // Buffer lines instead of using rl.question(): answers arriving while no
  // question is pending (piped stdin, paste-ahead) would otherwise be dropped.
  const buffered: string[] = [];
  const pending: { resolve: (line: string) => void; reject: (error: Error) => void }[] = [];
  let inputEnded = false;
  rl.on('line', (line) => {
    const waiter = pending.shift();
    if (waiter) {
      waiter.resolve(line);
    } else {
      buffered.push(line);
    }
  });
  rl.on('close', () => {
    inputEnded = true;
    for (const waiter of pending.splice(0)) {
      waiter.reject(new InputEndedError());
    }
  });
  const nextLine = (): Promise<string> => {
    const line = buffered.shift();
    if (line !== undefined) {
      return Promise.resolve(line);
    }
    if (inputEnded) {
      return Promise.reject(new InputEndedError());
    }
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  };

  const ask = async (question: string, opts: AskOptions = {}): Promise<string> => {
    for (;;) {
      const prompt = opts.def !== undefined ? `${question} [${opts.def}]: ` : `${question}: `;
      write(prompt);
      masked = opts.secret === true ? prompt : null;
      let raw: string;
      try {
        raw = await nextLine();
      } finally {
        if (masked !== null) {
          masked = null;
          write('\n');
        }
      }
      const value = raw.trim() === '' && opts.def !== undefined ? opts.def : raw.trim();
      if (value === '') {
        if (opts.required === false) {
          return '';
        }
        write('  A value is required\n');
        continue;
      }
      const problem = opts.validate?.(value);
      if (problem !== undefined) {
        write(`  ${problem}\n`);
        continue;
      }
      return value;
    }
  };

  const confirm = async (question: string, def: boolean): Promise<boolean> => {
    for (;;) {
      write(`${question} [${def ? 'Y/n' : 'y/N'}]: `);
      const raw = (await nextLine()).trim().toLowerCase();
      if (raw === '') {
        return def;
      }
      if (raw === 'y' || raw === 'yes') {
        return true;
      }
      if (raw === 'n' || raw === 'no') {
        return false;
      }
      write('  Please answer y or n\n');
    }
  };

  // Keys created for systems in this run, deleted unless the config is written.
  const created: CreatedKey[] = [];
  let written = false;
  try {
    const mode = await chooseMode(options.path, options, { write, ask, confirm });
    if (mode === undefined) {
      return false;
    }
    const adding = mode === 'add';
    // Fail on an unwritable destination before the API key is typed in.
    try {
      mkdirSync(dirname(options.path), { recursive: true });
      if (existsSync(options.path) && statSync(options.path).isDirectory()) {
        write(`${options.path} is a directory — the config path must be a file.\n`);
        return false;
      }
      accessSync(existsSync(options.path) ? options.path : dirname(options.path), constants.W_OK);
      if (adding) {
        // An added config is written beside the file and renamed over it.
        accessSync(dirname(realpathSync(options.path)), constants.W_OK);
      }
    } catch (error) {
      write(`Cannot write ${options.path}: ${error instanceof Error ? error.message : String(error)}\n`);
      return false;
    }
    write(adding ? `Adding to ${options.path}\n\n` : `Creating ${options.path}\n\n`);
    // Starting over, the keys the file being replaced records are replaced by
    // id; adding, they are kept but for an entry the user replaces. Either
    // way, under the file's client name.
    const prior = priorInstall(options.path);
    let clientName = prior.clientName;
    // Settings starting over asks nothing about, offered to the new config.
    const carried = adding ? {} : carriedSettings(options.path);
    // The systems an added config keeps, less those this run replaces.
    const existing = adding ? [...prior.systems] : [];

    // Each with its key, held here whether or not its entry holds it.
    const systems: Enrolled[] = [];
    const entries: SystemEntry[] = [];
    // Systems with neither a trusted certificate, a pin nor allowSelfSigned.
    const unverified: string[] = [];
    const taken = (name: string): boolean =>
      entries.some((entry) => entry.name === name) || existing.some((system) => system.name === name);
    do {
      write(adding ? 'System to add:\n' : entries.length === 0 ? 'First TrueNAS system:\n' : `System ${entries.length + 1}:\n`);
      let enrolled: Enrolled;
      try {
        enrolled = await enrollSystem(
          { write, ask, confirm },
          {
            taken,
            keyEnvTaken: (name) =>
              entries.some((entry) => entry.apiKeyEnv === name) || existing.some((system) => system.apiKeyEnv === name),
            ...(entries.length === 0 && !taken('truenas') ? { defaultName: 'truenas' } : {}),
            defaultUsername: 'truenas_admin',
            readCertificate: options.readCertificate,
            clientFactory: options.clientFactory,
            openSession: options.openSession,
            ...(clientName !== undefined ? { clientName } : {}),
            localHostname: options.localHostname,
            inContainer: options.inContainer,
            ...(adding ? { existing, keysInUse: prior.keys } : { replaceKeys: prior.keys }),
            keepKeys: created,
            timeoutMs: options.verifyTimeoutMs,
          },
        );
      } catch (error) {
        if (!(error instanceof SkippedSystemError)) {
          throw error;
        }
        write(`  ${error.message}.\n`);
        continue;
      }
      systems.push(enrolled);
      entries.push(enrolled.entry);
      clientName ??= enrolled.clientName;
      if (enrolled.replaces !== undefined) {
        existing.splice(existing.indexOf(enrolled.replaces), 1);
      }
      if (enrolled.unverified) {
        if (await confirmSelfSigned(enrolled.entry.name, { write, confirm })) {
          enrolled.entry.allowSelfSigned = true;
        } else {
          unverified.push(enrolled.entry.name);
        }
      }
      if (enrolled.created) {
        created.push(enrolled.created);
      }
    } while (await confirm('Add another system?', false));

    if (adding && entries.length === 0) {
      write(`\nNothing to add — ${options.path} was left as it was.\n`);
      return true;
    }
    // An added config keeps its own read-only mode and audit log.
    const { readOnly, auditLog } = adding ? { readOnly: false, auditLog: '' } : await askWhole(write, ask, confirm);
    const kept = await keepSettings(carried, { write, confirm });

    const text = `${JSON.stringify(
      {
        ...(clientName !== undefined ? { clientName } : {}),
        systems: entries,
        ...(readOnly ? { readOnly: true } : {}),
        ...(auditLog ? { auditLog } : {}),
        ...kept,
      },
      null,
      2,
    )}\n`;
    // Through the real parser, so init never writes a config the server refuses.
    // The variables entries name need not be set here, so the keys come from enrollment.
    const parsed = parseConfig(text, options.path, false);
    const keys = new Map(systems.map((enrolled) => [enrolled.entry.name, enrolled.apiKey]));
    const config = {
      ...parsed,
      systems: parsed.systems.map((system) => ({ ...system, apiKey: keys.get(system.name) ?? system.apiKey })),
    };

    if (adding) {
      try {
        // Read again and renamed over, so the systems it has, and any new_nas added meanwhile, are kept.
        addSystemsToFile(
          options.path,
          systems.map((enrolled) => ({
            entry: enrolled.entry,
            ...(enrolled.replaces !== undefined ? { replaces: enrolled.replaces.name } : {}),
          })),
          clientName,
        );
      } catch (error) {
        write(`\n✗ Could not add to ${options.path}: ${error instanceof Error ? error.message : String(error)}\n`);
        return false;
      }
      written = true;
    } else {
      mkdirSync(dirname(options.path), { recursive: true });
      writeFileSync(options.path, text, { mode: 0o600 });
      written = true;
      if (process.platform !== 'win32') {
        // writeFileSync's mode only applies on creation; enforce it on overwrite too.
        chmodSync(options.path, 0o600);
      }
    }
    const keyEnvs = entries.flatMap((entry) => (entry.apiKeyEnv === undefined ? [] : [entry.apiKeyEnv]));
    write(
      keyEnvs.length === entries.length
        ? `\nWrote ${options.path} (mode 600)\n`
        : `\nWrote ${options.path} (mode 600 — it contains API keys)\n`,
    );
    if (keyEnvs.length > 0) {
      // Only now, with the config written, is a created key no longer deleted on failure.
      write(systems.map((enrolled) => keyEnvNotice(enrolled)).join(''));
      write(`The server starts only once its environment sets ${keyEnvs.join(', ')}.\n`);
      write(
        'Have your vault set them when it launches the server, never as values in your MCP host\'s config;\n' +
          'see "Keeping keys out of the config file" in the README.\n',
      );
    }
    // Only now, with the config that recorded them replaced and each new key shown, may the old keys go.
    await retireReplaced(options.path, systems, write, options);

    if (config.auditLog !== undefined) {
      // The runtime sink fails quietly, so probe the target now as it will write.
      try {
        mkdirSync(dirname(config.auditLog), { recursive: true });
        appendFileSync(config.auditLog, '', { mode: 0o600 });
        if (process.platform !== 'win32') {
          // The creation mode does not apply to a pre-existing file.
          chmodSync(config.auditLog, 0o600);
        }
        write(`✓ Audit log ${config.auditLog} is writable\n`);
      } catch (error) {
        write(
          `✗ Cannot write audit log ${config.auditLog}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        write('  The config file was written anyway — fix the path and re-run "init".\n');
        return false;
      }
    }

    if (await confirm(`Verify connectivity to the ${adding ? 'added' : 'configured'} system(s) now?`, true)) {
      const timeoutMs = options.verifyTimeoutMs ?? 10_000;
      const registry = new SystemRegistry();
      const pins = await installPins(config.systems);
      // Tracked so a timeout can close clients not yet in the registry, whose
      // retrying sockets would keep the event loop alive.
      const created: Awaited<ReturnType<ClientFactory>>[] = [];
      const factory = pins.wrap(options.clientFactory ?? defaultClientFactory);
      const trackingFactory: ClientFactory = async (spec) => {
        const client = await factory(spec);
        created.push(client);
        return client;
      };
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          connectSystems(
            registry,
            { getSystems: () => Promise.resolve(config.systems) },
            trackingFactory,
          ),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `Timed out after ${timeoutMs / 1000}s — system unreachable or not responding; ` +
                      'check the host and port, and the network between here and the system',
                  ),
                ),
              timeoutMs,
            );
          }),
        ]);
        write(`✓ Connected and authenticated: ${registry.names().join(', ')}\n`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        write(`✗ ${message}\n`);
        const unpinnedCertificate = unverified.length > 0 && /self[ -]?signed|certificate/i.test(message);
        if (unpinnedCertificate) {
          write('  Self-signed certificate? Re-run "init" while the system is reachable, and pin it.\n');
        }
        write('  The config file was written anyway — fix the values and re-run "init".\n');
        return false;
      } finally {
        clearTimeout(timer);
        // A client stuck inside its factory is unreachable here; the CLI's
        // explicit exit after init covers it.
        for (const client of created) {
          try {
            client.close();
          } catch {
            // Best-effort; connectSystems may have closed it already.
          }
        }
        await pins.restore();
      }
    }

    write('\nDone. Point your MCP host at truenas-mcp (README has a Claude Desktop snippet).\n');
    return true;
  } catch (error) {
    if (error instanceof InputEndedError) {
      write('\nInput ended before setup finished — aborting.\n');
      if (options.inContainer ?? inContainer()) {
        write('In a container, run "init" with "docker run -it" so it can ask its questions.\n');
      }
      return false;
    }
    throw error;
  } finally {
    rl.close();
    if (!written) {
      await deleteCreated(created, write, options);
    }
  }
}

/** The questions about the whole config, asked only when starting over. */
async function askWhole(
  write: (text: string) => void,
  ask: (question: string, options?: AskOptions) => Promise<string>,
  confirm: (question: string, def: boolean) => Promise<boolean>,
): Promise<{ readOnly: boolean; auditLog: string }> {
  write('\nRead-only mode offers only the tools that change nothing on any system.\n');
  const readOnly = await confirm('Read-only mode?', false);
  const auditLog = await ask(
    'JSONL audit log path (a file, e.g. ~/.local/state/truenas-mcp/audit.jsonl; empty = audit to stderr)',
    {
      required: false,
      validate: (value) => {
        const expanded = expandTilde(value);
        if (existsSync(expanded) && statSync(expanded).isDirectory()) {
          return `${value} is a directory — enter a path for the JSONL file itself`;
        }
        return undefined;
      },
    },
  );
  return { readOnly, auditLog };
}

/** Asks whether a system nothing verifies may present any certificate. */
async function confirmSelfSigned(
  name: string,
  io: { write: (text: string) => void; confirm: (question: string, def: boolean) => Promise<boolean> },
): Promise<boolean> {
  io.write(`  No certificate is pinned for "${name}", and this machine may not trust the one\n`);
  io.write('  it presents. Allowing a self-signed certificate turns verification off for this\n');
  io.write('  system\'s hosts alone. Pinning is safer: re-run "init" while it is reachable, and pin it.\n');
  return io.confirm(`  Allow a self-signed certificate for "${name}"?`, false);
}

/**
 * Deletes the keys created for a config that was never written; a key nobody
 * holds only piles up. A key replaced in place is kept, since the config left
 * on disk records it, saying whether running `init` again finds it.
 */
async function deleteCreated(
  created: readonly CreatedKey[],
  write: (text: string) => void,
  options: InitOptions,
): Promise<void> {
  for (const key of created) {
    if (key.replaced !== undefined) {
      write(
        `The API key "${key.name}" on "${key.spec.name}" was replaced, so the key the existing config holds for it\n` +
          `no longer works. ${keptReplaced(key.replaced)}.\n`,
      );
      continue;
    }
    try {
      await deleteCreatedKey(key, options.clientFactory, options.verifyTimeoutMs);
      write(`Deleted the API key "${key.name}" created on "${key.spec.name}", since the config was not written.\n`);
    } catch (error) {
      write(
        `✗ Could not delete the API key "${key.name}" (id ${key.id}) created on "${key.spec.name}": ` +
          `${error instanceof Error ? error.message : String(error)}\n` +
          "  Delete it on the system's API Keys page.\n",
      );
    }
  }
}
