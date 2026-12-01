/**
 * `truenas-mcp init` — interactive creation of the config file, so the
 * "one file the user writes once" doesn't have to be written by hand.
 */

import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import {
  SystemRegistry,
  assertValidSystemName,
  connectSystems,
  defaultClientFactory,
  type ClientFactory,
} from '@truenas/mcp-base';
import { askPin, type CertificateReader } from '@/certificate';
import { applyTlsPolicy, expandTilde, parseConfig } from '@/config';
import { installPins } from '@/pinning';

/** Interactive input (stdin) ended before the questions were answered. */
export class InputEndedError extends Error {
  constructor() {
    super('Input ended before all questions were answered');
  }
}

export interface InitOptions {
  /** Where to write the config file. */
  path: string;
  /** Overwrite an existing file without asking. */
  force?: boolean;
  /** Injectable I/O for tests; defaults to stdin/stdout. */
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Injectable for tests; defaults to the core's API-key factory. */
  clientFactory?: ClientFactory;
  /**
   * Cap on the connectivity verification, default 10s. The client's connection
   * layer retries indefinitely, so an unreachable host would otherwise hang.
   */
  verifyTimeoutMs?: number;
  /** Injectable for tests; defaults to a TLS connection to the host. */
  readCertificate?: CertificateReader;
}

interface AskOptions {
  def?: string;
  /** Default true; false lets an empty answer through as ''. */
  required?: boolean;
  /** Mask the echo with '*' while typing (API keys). */
  secret?: boolean;
  /** Returns a problem description to re-prompt with, or undefined if valid. */
  validate?: (value: string) => string | undefined;
}

/** The on-disk shape (parseConfig's input), not the parsed SystemSpec. */
interface FileSystemEntry {
  name: string;
  host?: string;
  hostnames?: string[];
  username: string;
  apiKey: string;
  tlsFingerprint?: string;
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

  try {
    if (existsSync(options.path) && options.force !== true) {
      if (!(await confirm(`${options.path} already exists — overwrite it?`, false))) {
        write('Aborted — the existing config was left untouched.\n');
        return false;
      }
    }
    // Fail on an unwritable destination before the API key is typed in.
    try {
      mkdirSync(dirname(options.path), { recursive: true });
      if (existsSync(options.path) && statSync(options.path).isDirectory()) {
        write(`${options.path} is a directory — the config path must be a file.\n`);
        return false;
      }
      accessSync(existsSync(options.path) ? options.path : dirname(options.path), constants.W_OK);
    } catch (error) {
      write(`Cannot write ${options.path}: ${error instanceof Error ? error.message : String(error)}\n`);
      return false;
    }
    write(`Creating ${options.path}\n\n`);

    const entries: FileSystemEntry[] = [];
    // Systems with neither a trusted certificate nor a pin.
    const unverified: string[] = [];
    do {
      write(entries.length === 0 ? 'First TrueNAS system:\n' : `System ${entries.length + 1}:\n`);
      const name = await ask('  Name (how the LLM will refer to it)', {
        ...(entries.length === 0 ? { def: 'truenas' } : {}),
        validate: (value) => {
          try {
            assertValidSystemName(value);
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
          if (entries.some((entry) => entry.name === value)) {
            return `"${value}" is already used by another system in this config`;
          }
          return undefined;
        },
      });
      const splitHosts = (value: string): string[] =>
        value
          .split(',')
          .map((host) => host.trim())
          .filter((host) => host !== '');
      // The client builds "wss://<host>/…", so only a bare host[:port] works.
      const hostProblem = (host: string): string | undefined => {
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
          return `"${host}" must be a bare host, without the URL scheme`;
        }
        let parsed: URL;
        try {
          parsed = new URL(`https://${host}`);
        } catch {
          return `"${host}" is not a valid hostname or IP address`;
        }
        if (
          parsed.username !== '' ||
          parsed.password !== '' ||
          parsed.pathname !== '/' ||
          parsed.search !== '' ||
          parsed.hash !== ''
        ) {
          return `"${host}" must be a bare host[:port], without a path or credentials`;
        }
        return undefined;
      };
      // Validated here so an answer like "," re-prompts rather than failing at the end.
      const hostnames = splitHosts(
        await ask('  Host (comma-separate fallback hosts)', {
          validate: (value) => {
            const hosts = splitHosts(value);
            if (hosts.length === 0) {
              return 'At least one host is required';
            }
            for (const host of hosts) {
              const problem = hostProblem(host);
              if (problem !== undefined) {
                return problem;
              }
            }
            return undefined;
          },
        }),
      );
      const pin = await askPin(name, hostnames, { write, confirm }, options.readCertificate);
      if (pin.kind === 'unverified') {
        unverified.push(name);
      }
      const username = await ask('  Username the API key belongs to', { def: 'truenas_admin' });
      const apiKey = await ask('  API key (input masked)', { secret: true });
      entries.push({
        name,
        ...(hostnames.length === 1 ? { host: hostnames[0] } : { hostnames }),
        username,
        apiKey,
        ...(pin.kind === 'pinned' ? { tlsFingerprint: pin.fingerprint } : {}),
      });
    } while (await confirm('Add another system?', false));

    write('\nRead-only mode offers only the tools that change nothing on any system.\n');
    const readOnly = await confirm('Read-only mode?', false);

    let allowSelfSigned = false;
    if (unverified.length > 0) {
      write(`\nNo certificate is pinned for ${unverified.join(', ')}, and this machine may not\n`);
      write('trust the one presented. Allowing self-signed certificates turns verification\n');
      write('off for every system without a pin, and for anything else the server connects\n');
      write('to. Pinning is safer: re-run "init" while each system is reachable, and pin it.\n');
      allowSelfSigned = await confirm('Allow self-signed certificates?', false);
    }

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

    const text = `${JSON.stringify(
      {
        systems: entries,
        ...(readOnly ? { readOnly: true } : {}),
        ...(allowSelfSigned ? { allowSelfSigned: true } : {}),
        ...(auditLog ? { auditLog } : {}),
      },
      null,
      2,
    )}\n`;
    // Through the real parser, so init never writes a config the server refuses.
    const config = parseConfig(text, options.path);

    mkdirSync(dirname(options.path), { recursive: true });
    writeFileSync(options.path, text, { mode: 0o600 });
    if (process.platform !== 'win32') {
      // writeFileSync's mode only applies on creation; enforce it on overwrite too.
      chmodSync(options.path, 0o600);
    }
    write(`\nWrote ${options.path} (mode 600 — it contains API keys)\n`);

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

    if (await confirm('Verify connectivity to the configured system(s) now?', true)) {
      const timeoutMs = options.verifyTimeoutMs ?? 10_000;
      const registry = new SystemRegistry();
      const restoreTls = applyTlsPolicy(config);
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
                    `Timed out after ${timeoutMs / 1000}s — system unreachable or not responding`,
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
        const unpinnedCertificate =
          config.allowSelfSigned !== true &&
          unverified.length > 0 &&
          /self[ -]?signed|certificate/i.test(message);
        if (unpinnedCertificate) {
          write('  Self-signed certificate? Re-run "init" while the system is reachable, and pin it.\n');
        }
        write('  The config file was written anyway — fix the values and re-run "init".\n');
        return false;
      } finally {
        clearTimeout(timer);
        restoreTls();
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
      return false;
    }
    throw error;
  } finally {
    rl.close();
  }
}
