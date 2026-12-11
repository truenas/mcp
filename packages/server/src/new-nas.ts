/**
 * `new_nas`: adds a TrueNAS system to the running server and to its config
 * file. Its questions are `enrollment.ts`'s, asked on a loopback page
 * (`web-prompt.ts`) that the host opens through URL-mode elicitation, so a
 * password, two-factor code or API key never passes through the host or the
 * model. One call runs at a time: each installs and restores certificate pins
 * on the process's one global dispatcher.
 */

import { randomUUID } from 'node:crypto';
import {
  inputRequired,
  inputResponse,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type RequestId,
  type Tool as McpTool,
} from '@modelcontextprotocol/server';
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
import type { SessionOpener } from '@/password-session';
import { installPins, pinsByHost, type CertificateChangedError } from '@/pinning';
import { openWebPrompt, type WebPrompt, type WebPromptOptions } from '@/web-prompt';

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
  /** Cap on each connection, default 10s. */
  timeoutMs?: number;
  page?: Pick<WebPromptOptions, 'timeoutMs' | 'graceMs'>;
}

/** What the call's second round brings back: the page it opened. */
export interface NewNasRound {
  kind: 'new_nas';
  id: string;
}

/** One round of a `new_nas` call, as `createServer` hands it over. */
export interface NewNasCall {
  requestId: RequestId;
  args: Record<string, unknown>;
  capabilities: ClientCapabilities | undefined;
  /** The request's: the host cancelled the call, or stopped waiting for it. */
  signal?: AbortSignal;
  /** Set on the round after the page was asked for, from the call's verified state. */
  round: NewNasRound | undefined;
  /** The host's answers to what the first round asked. */
  responses: Record<string, unknown> | undefined;
  /** Seals a round's state, which comes back with the second round. */
  mint(round: NewNasRound): Promise<string>;
}

export interface NewNas {
  tool: McpTool;
  /** How long the page waits for the user; a host may answer its round only after. */
  timeoutMs: number;
  call(call: NewNasCall): Promise<CallToolResult | InputRequiredResult>;
  /**
   * The call `requestId` ended without coming back for its page: the host
   * could not open it. Closes the page, and returns the call's result, or
   * undefined where that call opened no page still waiting.
   */
  hostFailed(requestId: RequestId, reason: string): CallToolResult | undefined;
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
    appendSystemToFile(deps.configPath, entry);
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

/**
 * Asks whether the system is read-only, first, beside what limits the key
 * itself and where to keep it, which the questions after this one decide.
 */
async function askReadOnly(prompt: WebPrompt): Promise<boolean> {
  prompt.write(
    '  Read-only mode refuses every tool that would change this system.\n' +
      '  Whatever truenas-mcp offers, the API key carries every permission of the user\n' +
      '  it belongs to. For least privilege, log in below as a user with fewer rights,\n' +
      '  or paste a key that belongs to one.\n' +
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

/**
 * A page being answered: the questions run from the first round on, and the
 * second round, once the host has opened the page, waits for them.
 */
interface OpenPage {
  /** The request whose first round opened it. */
  requestId: RequestId;
  prompt: WebPrompt;
  /** Settles once the page is done with; never rejects. */
  result: Promise<CallToolResult>;
  /** Set once the call has gone abandoned: nothing may be added after it. */
  abandoned: boolean;
}

async function enroll(
  deps: NewNasDeps,
  args: Record<string, unknown>,
  defaults: { name: string | undefined; host: string | undefined; onDisk: ReturnType<typeof systemsInFile> },
  page: OpenPage,
): Promise<CallToolResult> {
  const { prompt } = page;
  const { name: defaultName, host: defaultHost, onDisk } = defaults;
  let enrolled: Enrolled | undefined;
  try {
    const readOnly = await askReadOnly(prompt);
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
      localHostname: deps.localHostname,
      timeoutMs: deps.timeoutMs,
    });
    enrolled = readOnly ? { ...answered, entry: { ...answered.entry, readOnly: true } } : answered;
    await confirmKeyStored(prompt, enrolled);
    if (page.abandoned) {
      throw new Error(ABANDONED);
    }
    await addSystem(enrolled, deps);
    const text = summary(enrolled, deps);
    prompt.finish(`✓ ${text} Return to your MCP host.`);
    await record(deps, args, enrolled.entry.name, 'ok');
    return textResult(text);
  } catch (error) {
    const removal = enrolled?.created === undefined ? '' : await removeKey(enrolled.created, deps);
    const message = `${messageOf(error)}${removal}`;
    prompt.finish(`✗ ${message}`);
    await record(deps, args, enrolled?.entry.name ?? defaultName ?? '', message);
    return textResult(`Nothing was added: ${message}`, true);
  } finally {
    prompt.close();
  }
}

/** The key the page is asked for under, in the first round's input requests. */
const PAGE = 'page';

/**
 * The second round: the host has answered whether it opened the page. A
 * page it did not open is closed; otherwise the call waits for the page,
 * and a host that stops waiting abandons it.
 */
async function awaitPage(page: OpenPage, call: NewNasCall): Promise<CallToolResult> {
  const answer = inputResponse(call.responses, PAGE);
  if (answer.kind !== 'elicit' || answer.action !== 'accept') {
    page.prompt.abort('The user did not open the page; nothing was added.');
  }
  abandonOn(page, call.signal);
  return page.result;
}

/**
 * Abandons the page once `signal` aborts, until the page is done with. Both
 * rounds' signals count: a 2025-revision call's rounds share one.
 */
function abandonOn(page: OpenPage, signal: AbortSignal | undefined): void {
  // Whatever the page goes on to do would be reported to nobody.
  const abandon = (): void => {
    page.abandoned = true;
    page.prompt.abort(ABANDONED);
  };
  if (signal === undefined) return;
  if (signal.aborted) {
    abandon();
    return;
  }
  signal.addEventListener('abort', abandon, { once: true });
  void page.result.finally(() => signal.removeEventListener('abort', abandon));
}

/** The tool, for `createServer` to offer where the config is not read-only. */
export function newNasTool(deps: NewNasDeps): NewNas {
  /** Pages by the id their round state carries; a page leaves once its call has its result. */
  const pages = new Map<string, OpenPage>();
  let busy = false;
  const pageTimeoutMs = deps.page?.timeoutMs ?? 10 * 60 * 1000;

  /** The first round: opens the page, starts its questions, and asks the host to open it. */
  async function open(call: NewNasCall): Promise<CallToolResult | InputRequiredResult> {
    let defaults: Parameters<typeof enroll>[2];
    try {
      defaults = {
        name: suggestion(call.args, 'name'),
        host: suggestion(call.args, 'host'),
        onDisk: systemsInFile(deps.configPath),
      };
    } catch (error) {
      return textResult(`Nothing was added: ${messageOf(error)}`, true);
    }
    busy = true;
    let prompt: WebPrompt;
    try {
      prompt = await openWebPrompt({ title: 'Add a TrueNAS system to truenas-mcp', ...deps.page });
    } catch (error) {
      busy = false;
      throw error;
    }
    // A cancel that came while the page was opening.
    if (call.signal?.aborted === true) {
      prompt.close();
      busy = false;
      return textResult(`Nothing was added: ${ABANDONED}`, true);
    }
    const id = randomUUID();
    const page: OpenPage = {
      requestId: call.requestId,
      prompt,
      abandoned: false,
      result: Promise.resolve(textResult('')),
    };
    page.result = enroll(deps, call.args, defaults, page).finally(() => {
      busy = false;
      // Kept a while for a second round still on its way, then dropped.
      setTimeout(() => pages.delete(id), pageTimeoutMs).unref();
    });
    pages.set(id, page);
    abandonOn(page, call.signal);
    return inputRequired({
      inputRequests: {
        [PAGE]: inputRequired.elicitUrl({
          url: prompt.url,
          message:
            'TrueNAS MCP wants to add a TrueNAS system. Open this page, served by truenas-mcp on ' +
            'this machine, to enter its address and credentials; they go to truenas-mcp only.',
        }),
      },
      requestState: await call.mint({ kind: 'new_nas', id }),
    });
  }

  return {
    tool: TOOL,
    timeoutMs: pageTimeoutMs,
    hostFailed(requestId, reason) {
      for (const [id, page] of pages) {
        if (page.requestId !== requestId) continue;
        pages.delete(id);
        const message = `The host could not open the page (${reason}); nothing was added.`;
        page.abandoned = true;
        page.prompt.abort(message);
        return textResult(`Nothing was added: ${message}`, true);
      }
      return undefined;
    },
    async call(call) {
      if (call.round !== undefined) {
        const page = pages.get(call.round.id);
        if (page === undefined) {
          return textResult('The page this call opened has closed, and nothing was added; call new_nas again.', true);
        }
        pages.delete(call.round.id);
        return awaitPage(page, call);
      }
      if (call.capabilities?.elicitation?.url === undefined) {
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
      return open(call);
    },
  };
}
