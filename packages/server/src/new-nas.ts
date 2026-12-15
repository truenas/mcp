/**
 * `new_nas`: adds a TrueNAS system to the running server and to its config
 * file. Its questions are `enrollment.ts`'s, asked on a loopback page
 * (`web-prompt.ts`) that the host opens through URL-mode elicitation, so a
 * password, two-factor code or API key never passes through the host or the
 * model. One call runs at a time: each installs and restores certificate pins
 * on the process's one global dispatcher.
 */

import { randomUUID } from 'node:crypto';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { CallToolResult, Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';
import {
  SystemRegistry,
  connectSystems,
  defaultClientFactory,
  type AuditSink,
  type ClientFactory,
  type ConsoleFactory,
  type ContentReaderFactory,
  type FileTransfererFactory,
} from '@truenas/mcp-base';
import type { CertificateReader } from '@/certificate';
import {
  NEW_NAS,
  appendSystemToFile,
  systemsInFile,
  type ConfiguredSystem,
  type ServerConfig,
} from '@/config';
import {
  deleteCreatedKey,
  enrollSystem,
  keyEnvNotice,
  within,
  type CreatedKey,
  type Enrolled,
} from '@/enrollment';
import { inContainer, recordedKeys } from '@/key-identity';
import type { SessionOpener } from '@/password-session';
import { installPins, pinsByHost, type CertificateChangedError } from '@/pinning';
import { openWebPrompt, type WebPrompt, type WebPromptNotice, type WebPromptOptions } from '@/web-prompt';

export interface NewNasDeps {
  registry: SystemRegistry;
  /** The running config; an added system joins its `systems`. */
  config: ServerConfig;
  configPath: string;
  clientFactory?: ClientFactory;
  contentReaderFactory?: ContentReaderFactory;
  consoleFactory?: ConsoleFactory;
  fileTransfererFactory?: FileTransfererFactory;
  /** Hears a refusal by the added system's pin, as the startup pins' listener does. */
  onRefused?: (refusal: CertificateChangedError) => void;
  audit?: AuditSink;
  readCertificate?: CertificateReader;
  openSession?: SessionOpener;
  localHostname?: string;
  inContainer?: boolean;
  /** Cap on each connection, default 10s. */
  timeoutMs?: number;
  page?: Pick<WebPromptOptions, 'timeoutMs' | 'graceMs'>;
}

export interface NewNas {
  tool: McpTool;
  /** Whether the server runs in a container, where the page is out of reach without host networking. */
  inContainer?: boolean;
  /** `signal` is the request's: the host cancelled the call, or stopped waiting for it. */
  call(server: Server, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult>;
}

const TOOL: McpTool = {
  name: NEW_NAS,
  description:
    'Add a TrueNAS system to this server for the rest of the session, and save it to the ' +
    "server's config file. The user's MCP host opens a local page where the user gives the " +
    "system's name and address, accepts its TLS certificate, and either logs in with a " +
    'password, which creates an API key for that user, or pastes an existing API key. ' +
    'Passwords, codes and keys go only to that page, never through this conversation: do ' +
    'not ask the user for them. "name" and "host" only fill in the first answers on the page. ' +
    'Needs a host that supports URL elicitation.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The name to suggest for the system' },
      host: {
        type: 'string',
        description: 'The host[:port] to suggest; comma-separate fallback hosts',
      },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: true },
};

/** How a system is added in a container, where `init` needs a terminal of its own. */
export const INIT_IN_CONTAINER =
  'add systems with "init" in a terminal: "docker run -it … init", with the same config volume ' +
  'and user as the server, then restart the server.';

/**
 * The page listens on the container's own loopback, which only `--network
 * host` on Linux shares with the user's machine. The server cannot tell
 * whether that is in use, so it says so rather than hide the tool.
 */
const IN_CONTAINER =
  'truenas-mcp is running in a container, so the page new_nas opens can be reached only where ' +
  `the container runs with --network host on Linux. Otherwise ${INIT_IN_CONTAINER}`;

/** Fixed when the tool is made, so `tools/list` stays the same for the session. */
function advertised(container: boolean): McpTool {
  return container ? { ...TOOL, description: `${TOOL.description} ${IN_CONTAINER}` } : TOOL;
}

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function suggestion(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value !== undefined && typeof value !== 'string') {
    throw new Error(`"${key}" must be a string`);
  }
  return value === '' ? undefined : value;
}

/** Connected with the key enrollment holds, since a variable the entry names is not in this process's environment. */
function specOf({ entry, apiKey }: Enrolled): ConfiguredSystem {
  return {
    name: entry.name,
    hostnames: entry.hostnames ?? [entry.host as string],
    username: entry.username,
    apiKey,
    ...(entry.apiKeyEnv !== undefined ? { apiKeyEnv: entry.apiKeyEnv } : {}),
    ...(entry.apiKeyId !== undefined ? { apiKeyId: entry.apiKeyId } : {}),
    ...(entry.hostId !== undefined ? { hostId: entry.hostId } : {}),
    ...(entry.tlsFingerprint !== undefined ? { tlsFingerprint: entry.tlsFingerprint } : {}),
    ...(entry.readOnly === true ? { readOnly: true } : {}),
  };
}

/**
 * Connects the enrolled system, writes it to the config file and registers
 * it, in that order, so a failure leaves neither the file nor the registry
 * changed. Its pin stays installed only once it is registered.
 */
async function addSystem(enrolled: Enrolled, deps: NewNasDeps): Promise<void> {
  const { entry } = enrolled;
  const spec = specOf(enrolled);
  pinsByHost([...deps.config.systems, spec]);
  const pins = await installPins([spec], deps.onRefused);
  const connecting = new SystemRegistry();
  const clients: Awaited<ReturnType<ClientFactory>>[] = [];
  const factory = pins.wrap(deps.clientFactory ?? defaultClientFactory);
  try {
    await within(
      connectSystems(
        connecting,
        { getSystems: () => Promise.resolve([spec]) },
        async (target) => {
          const client = await factory(target);
          clients.push(client);
          return client;
        },
        deps.contentReaderFactory,
        deps.consoleFactory,
        deps.fileTransfererFactory,
      ),
      deps.timeoutMs ?? 10_000,
      `Connecting to "${spec.name}"`,
      // Connected after all: closed, since nothing will register it.
      () => connecting.closeAll(),
    );
    appendSystemToFile(deps.configPath, entry, enrolled.clientName);
  } catch (error) {
    for (const client of clients) {
      try {
        client.close();
      } catch {
        // Best-effort; connectSystems may have closed it already.
      }
    }
    await pins.restore();
    throw error;
  }
  deps.registry.add(connecting.get(spec.name));
  deps.config.systems.push(spec);
  if (deps.config.clientName === undefined && enrolled.clientName !== undefined) {
    deps.config.clientName = enrolled.clientName;
  }
}

/** What the call did, for the model: never the key, only its name and owner. */
function summary(enrolled: Enrolled, deps: NewNasDeps): string {
  const { entry, created } = enrolled;
  const hosts = (entry.hostnames ?? [entry.host]).join(', ');
  const certificate =
    entry.tlsFingerprint === undefined ? 'its trusted TLS certificate' : 'its TLS certificate pinned';
  const key =
    created === undefined
      ? `the API key the user pasted for "${entry.username}"`
      : `a new API key "${created.name}" created for "${entry.username}", which carries that user's permissions`;
  const keyEnv =
    entry.apiKeyEnv === undefined
      ? ''
      : ` The config file names the environment variable ${entry.apiKeyEnv} for its key rather than ` +
        "holding it, so the server's environment must set it before the server next starts.";
  // Mutating tools are listed: createServer offers new_nas only where it lists for Full.
  const offered =
    deps.config.tools === undefined
      ? ' Every tool is offered for it, including those that change it. To limit that, set'
      : ' Every tool the top-level "tools" names is offered for it, including any that change it. ' +
        'To limit that, set';
  const tools =
    entry.readOnly === true || deps.config.readOnly === true
      ? ' It is read-only: every tool that would change it is refused.'
      : `${offered} "readOnly": true on its entry in the config file, or list the only tools to ` +
        'offer in the top-level "tools", and restart the server.';
  return (
    `Added "${entry.name}" (${hosts}) with ${certificate} and ${key}. It is connected now, ` +
    `and saved to ${deps.configPath}; address it as "${entry.name}" in "systems".${keyEnv}${tools}`
  );
}

/** Above every question, so it is read before any credential is entered. */
const ACCOUNT_NOTICE: WebPromptNotice = {
  text:
    'The MCP server will be able to do anything this account can do on your NAS. ' +
    'Choose an account with only the access you want it to have.',
  link: {
    href: 'https://www.truenas.com/docs/scale/api/',
    label: 'Setting up an account and API key with limited access',
  },
};

/**
 * Asks whether the system is read-only, first, beside where to keep the key,
 * which the questions after this one decide.
 */
async function askReadOnly(prompt: WebPrompt): Promise<boolean> {
  prompt.write(
    '  Read-only mode refuses every tool that would change this system; the API key\n' +
      '  still carries every permission of the user it belongs to.\n' +
      '  Where the config file is on a disk other users or agent sessions can read,\n' +
      '  keep the key in an environment variable rather than in the file.\n',
  );
  return prompt.confirm('  Make this system read-only?', false);
}

async function removeKey(created: CreatedKey, deps: NewNasDeps): Promise<string> {
  try {
    await deleteCreatedKey(created, deps.clientFactory, deps.timeoutMs);
    return ` The API key "${created.name}" created for it was deleted.`;
  } catch (error) {
    return (
      ` The API key "${created.name}" (id ${created.id}) created for it could not be deleted ` +
      `(${messageOf(error)}); delete it on the system's API Keys page.`
    );
  }
}

async function record(deps: NewNasDeps, args: Record<string, unknown>, system: string, outcome: string): Promise<void> {
  try {
    await deps.audit?.record({
      at: Date.now(),
      tool: NEW_NAS,
      phase: 'execute',
      mutating: true,
      args,
      outcomes: [{ system, outcome }],
    });
  } catch (error) {
    console.error(`Audit sink failed for ${NEW_NAS}/execute:`, error);
  }
}

const ABANDONED = 'The host stopped waiting for the call; nothing was added.';

/**
 * Shows where a key the entry only names goes, on the page only. A created key
 * is in it, so the system is saved only once the user says they have stored
 * it: a page closed after that can no longer lose the key's only copy.
 */
async function confirmKeyStored(prompt: WebPrompt, enrolled: Enrolled): Promise<void> {
  prompt.write(keyEnvNotice(enrolled));
  const { entry, created } = enrolled;
  if (created === undefined || entry.apiKeyEnv === undefined) {
    return;
  }
  if (!(await prompt.confirm(`  Have you stored the key as ${entry.apiKeyEnv}?`, false))) {
    throw new Error(`The key was not stored as ${entry.apiKeyEnv}; nothing was added.`);
  }
}

async function enroll(
  server: Server,
  deps: NewNasDeps,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<CallToolResult> {
  let defaultName: string | undefined;
  let defaultHost: string | undefined;
  let onDisk: ReturnType<typeof systemsInFile>;
  try {
    defaultName = suggestion(args, 'name');
    defaultHost = suggestion(args, 'host');
    onDisk = systemsInFile(deps.configPath);
  } catch (error) {
    return textResult(`Nothing was added: ${messageOf(error)}`, true);
  }
  const prompt = await openWebPrompt({
    title: 'Add a TrueNAS system to truenas-mcp',
    notice: ACCOUNT_NOTICE,
    ...deps.page,
  });
  // Whatever the page goes on to do would be reported to nobody.
  const abandon = (): void => prompt.abort(ABANDONED);
  // A function, since the signal can change between the checks.
  const abandoned = (): boolean => signal?.aborted === true;
  signal?.addEventListener('abort', abandon, { once: true });
  const elicitationId = randomUUID();
  const where = deps.inContainer === true ? ` ${IN_CONTAINER}` : '';
  let enrolled: Enrolled | undefined;
  try {
    // A cancel that came while the page was opening, before the listener.
    if (abandoned()) {
      throw new Error(ABANDONED);
    }
    // Asked alongside the questions, which wait for the page: a host may
    // answer only once the page is done with.
    void server
      .elicitInput(
        {
          mode: 'url',
          elicitationId,
          url: prompt.url,
          message:
            deps.inContainer === true
              ? 'TrueNAS MCP wants to add a TrueNAS system. Open this page, served by truenas-mcp, ' +
                `to enter its address and credentials; they go to truenas-mcp only.${where}`
              : 'TrueNAS MCP wants to add a TrueNAS system. Open this page, served by truenas-mcp on ' +
                'this machine, to enter its address and credentials; they go to truenas-mcp only.',
        },
        { timeout: deps.page?.timeoutMs ?? 10 * 60 * 1000 },
      )
      .then(
        (result) => {
          if (result.action !== 'accept') {
            prompt.abort(`The user did not open the page; nothing was added.${where}`);
          }
        },
        (error: unknown) =>
          prompt.abort(`The host could not open the page (${messageOf(error)}); nothing was added.${where}`),
      );
    const readOnly = await askReadOnly(prompt);
    const clientName = onDisk.clientName ?? deps.config.clientName;
    const answered = await enrollSystem(prompt, {
      taken: (name) => deps.registry.names().includes(name) || onDisk.names.includes(name),
      keyEnvTaken: (name) =>
        deps.config.systems.some((system) => system.apiKeyEnv === name) || onDisk.keyEnvs.includes(name),
      ...(defaultName !== undefined ? { defaultName } : {}),
      ...(defaultHost !== undefined ? { defaultHost } : {}),
      requireVerified: true,
      readCertificate: deps.readCertificate,
      clientFactory: deps.clientFactory,
      openSession: deps.openSession,
      ...(clientName !== undefined ? { clientName } : {}),
      localHostname: deps.localHostname,
      inContainer: deps.inContainer,
      keysInUse: recordedKeys(deps.config),
      timeoutMs: deps.timeoutMs,
    });
    enrolled = readOnly ? { ...answered, entry: { ...answered.entry, readOnly: true } } : answered;
    await confirmKeyStored(prompt, enrolled);
    if (abandoned()) {
      throw new Error(ABANDONED);
    }
    await addSystem(enrolled, deps);
    const text = summary(enrolled, deps);
    prompt.finish(`✓ ${text} Return to your MCP host.`);
    await server.createElicitationCompletionNotifier(elicitationId)().catch(() => undefined);
    await record(deps, args, enrolled.entry.name, 'ok');
    return textResult(text);
  } catch (error) {
    const removal = enrolled?.created === undefined ? '' : await removeKey(enrolled.created, deps);
    const message = `${messageOf(error)}${removal}`;
    prompt.finish(`✗ ${message}`);
    await record(deps, args, enrolled?.entry.name ?? defaultName ?? '', message);
    return textResult(`Nothing was added: ${message}`, true);
  } finally {
    signal?.removeEventListener('abort', abandon);
    prompt.close();
  }
}

/** The tool, for `createServer` to offer where the config is not read-only. */
export function newNasTool(options: NewNasDeps): NewNas {
  const deps = { ...options, inContainer: options.inContainer ?? inContainer() };
  let busy = false;
  return {
    tool: advertised(deps.inContainer),
    inContainer: deps.inContainer,
    async call(server, args, signal) {
      if (server.getClientCapabilities()?.elicitation?.url === undefined) {
        return textResult(
          'This MCP host does not support URL elicitation, so it cannot open the page where the ' +
            'user enters credentials, and nothing was added. Credentials never go through the ' +
            'conversation: add the system to the config file by hand, or write a new one with ' +
            '"truenas-mcp init", and restart the server.',
          true,
        );
      }
      if (busy) {
        return textResult(
          'Another new_nas call is still waiting on its page; finish or cancel that one first.',
          true,
        );
      }
      busy = true;
      try {
        return await enroll(server, deps, args, signal);
      } finally {
        busy = false;
      }
    },
  };
}
