import { randomBytes, randomUUID } from 'node:crypto';
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  isInputRequiredResult,
  Server,
  type CallToolRequest,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type RequestId,
  type ServerContext,
  type Tool as McpTool,
} from '@modelcontextprotocol/server';
import {
  Role,
  type AdvertisedTool,
  type ConfirmationService,
  type ExecutionOutcome,
  type ToolCatalog,
  type ToolExecutor,
  succeeded,
} from '@truenas/mcp-base';
import { NEW_NAS } from '@/config';
import { approvalRequest, approvedIn, renderPlan } from '@/gate';
import type { NewNas, NewNasRound } from '@/new-nas';
import { TaskIssuer, tasksDeclared } from '@/tasks';
import { VERSION } from '@/version';

export interface ServerDeps {
  catalog: ToolCatalog;
  executor: ToolExecutor;
  confirmations: ConfirmationService;
  /** Cap on waiting for a plan's approval; default 5 minutes (token TTL). */
  elicitationTimeoutMs?: number;
  /** Refuse mutating calls from clients without elicitation; only an explicit false allows the plan+token fallback. */
  requireElicitation?: boolean;
  /** The role tools are listed for; default Full. A tool it does not list is refused. */
  listRole?: Role;
  /** The only tools offered, by name; unset offers every tool `listRole` lists. */
  toolAllowlist?: readonly string[];
  /** `new_nas`, offered where `listRole` is Full and the allowlist names it. */
  newNas?: NewNas;
  /** Whether any system is registered, connected or not; default always. */
  hasSystems?: () => boolean;
}

type PlanOutcome = Extract<ExecutionOutcome, { type: 'PLAN' }>;
type ResultsOutcome = Extract<ExecutionOutcome, { type: 'RESULTS' }>;

/** What a call carries from one round to the next: what an approval binds, or a `new_nas` page. */
type RoundState =
  | { kind: 'approval'; tool: string; key: string; systems: string[]; nonce: string; expiresAt: number }
  | NewNasRound;

const DEFAULT_ELICITATION_TIMEOUT_MS = 5 * 60 * 1000;

function toMcpTool(tool: AdvertisedTool): McpTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema as McpTool['inputSchema'],
    annotations: {
      readOnlyHint: !tool.mutating,
      // Every mutating tool, reversible or not: hosts calibrate their native
      // confirmation prompt on it, the fallback path's human gate.
      destructiveHint: tool.mutating,
    },
  };
}

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

/** Results are an error to the client where no system's part of the call succeeded. */
function resultsResult(outcome: ResultsOutcome, prefix?: string): CallToolResult {
  const failed = outcome.results.length > 0 && !outcome.results.some(succeeded);
  return textResult(resultsText(outcome, prefix), failed);
}

/**
 * Renders a RESULTS outcome: an optional prefix, the per-system results as
 * JSON, and the tool's result guidance where the core attached it. This is the
 * only place a caller sees that guidance, which the core sends once per
 * session, so it must never be dropped.
 */
function resultsText(outcome: ResultsOutcome, prefix?: string): string {
  const body = JSON.stringify(outcome.results, null, 2);
  const data = prefix ? `${prefix}\n${body}` : body;
  if (outcome.guidance === undefined) {
    return data;
  }
  return (
    `${data}\n\n` +
    `How to read ${outcome.tool} results (sent once per session, keep it in mind ` +
    `for later calls):\n${outcome.guidance}`
  );
}

/**
 * The capabilities the client declared: on the request itself on revision
 * 2026-07-28, at `initialize` on a 2025 revision.
 */
export function clientCapabilities(server: Server, ctx: ServerContext): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  // Deprecated in favour of the envelope, which a 2025 revision does not send.
  return declared ?? server.getClientCapabilities();
}

/** The SDK's own lead-in to why it could not get the answer; dropped where present. */
const ASK_FAILED = "Fulfilling input required by 'tools/call' failed: ";

/**
 * Why the SDK could not get a 2025-revision client's answer, where the
 * handler's last return asked for one and `result` is an error the handler
 * did not return.
 */
export function askFailure(result: unknown): string | undefined {
  const { isError, content } = result as Partial<CallToolResult>;
  if (isError !== true) return undefined;
  const first = Array.isArray(content) ? content[0] : undefined;
  const text = first?.type === 'text' ? first.text : 'no reason given';
  return text.startsWith(ASK_FAILED) ? text.slice(ASK_FAILED.length) : text;
}

/** Form elicitation, which a bare `elicitation: {}` declares and URL mode alone does not. */
function formElicitation(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

/**
 * Wires the core to an MCP server. A mutating tool is confirmed:
 *
 * - by form elicitation where the client supports it: the user approves the plan in
 *   the host UI within the same call, and the token never reaches the LLM;
 * - otherwise it is refused, unless `requireElicitation` is explicitly false;
 * - in that fallback the plan and a token go to the LLM to re-call after the
 *   user approves in chat. The token is minted before any approval, so it binds
 *   the plan but does not gate it; the host's per-call prompt is the real gate.
 *
 * A confirmed call to a tool that can answer as a task does, where the request
 * declares the Tasks extension (`tasks.ts`).
 */
export function createServer({
  catalog,
  executor,
  confirmations,
  elicitationTimeoutMs = DEFAULT_ELICITATION_TIMEOUT_MS,
  requireElicitation,
  listRole = Role.Full,
  toolAllowlist,
  newNas,
  hasSystems = () => true,
}: ServerDeps): Server {
  // A round lasts as long as the longer wait, new_nas's page or an approval;
  // an approval's own state carries its shorter expiry.
  const roundTimeoutMs = Math.max(elicitationTimeoutMs, newNas?.timeoutMs ?? 0);
  // Signed, so a client cannot hand back state this server did not mint; one
  // process serves every round of a call, so a key of its own is enough.
  const rounds = createRequestStateCodec<RoundState>({
    key: randomBytes(32),
    ttlSeconds: Math.ceil(roundTimeoutMs / 1000),
    bind: (ctx) => ctx.mcpReq.method,
  });
  const server = new Server(
    { name: 'truenas-mcp', version: VERSION },
    {
      capabilities: { tools: {} },
      requestState: { verify: (state, ctx) => rounds.verify(state, ctx) },
      inputRequired: { roundTimeoutMs },
    },
  );
  /** The approval rounds already answered, by nonce. */
  const answered = new Set<string>();
  const allowlist = toolAllowlist === undefined ? undefined : new Set(toolAllowlist);
  const offered = (): AdvertisedTool[] =>
    catalog.list(listRole).filter((tool) => allowlist?.has(tool.name) ?? true);
  // Adding a system creates an API key on it, so read-only mode does not offer it.
  const newNasOffered =
    newNas !== undefined && listRole === Role.Full && (allowlist?.has(NEW_NAS) ?? true);

  /**
   * Why a tool is not offered. Undefined where it is offered, and for a name
   * no tool has, which the executor refuses as unknown.
   */
  function notOffered(name: string): string | undefined {
    const listed = (tools: AdvertisedTool[]): boolean => tools.some((tool) => tool.name === name);
    if (name === NEW_NAS && newNas !== undefined) {
      if (newNasOffered) {
        return undefined;
      }
    } else if (!listed(catalog.list(Role.Full)) || listed(offered())) {
      return undefined;
    }
    if (allowlist !== undefined && !allowlist.has(name)) {
      return `Tool "${name}" is not in this server's "tools" allowlist — nothing was executed.`;
    }
    return (
      `Tool "${name}" changes a system, and this server is read-only ("readOnly" in its ` +
      'config) — nothing was executed.'
    );
  }

  /** A config may start with no systems, so the first can be added with `new_nas`. */
  function noSystems(): string {
    return newNasOffered
      ? 'No TrueNAS system is configured yet — nothing was executed. Add one with the ' +
          '"new_nas" tool, and it can be used straight away.'
      : 'No TrueNAS system is configured — nothing was executed. Add one to "systems" in the ' +
          'config file ("truenas-mcp init" writes one), then restart the server.';
  }

  const tasks = new TaskIssuer({
    executor,
    notOffered,
    completedResult: (state) => resultsResult(state.outcome),
  });
  tasks.install(server);
  /** The requests whose handler last returned a question for the client. */
  const asking = new Set<RequestId>();
  // On a 2025 revision the SDK asks the client itself, and where that fails
  // or goes unanswered it ends the call without coming back to the handler.
  server.use('tools/call', async (request, ctx, next) => {
    try {
      const result = await next(request, ctx);
      const reason = asking.has(ctx.mcpReq.id) ? askFailure(result) : undefined;
      if (reason === undefined) return result;
      return (
        newNas?.hostFailed(ctx.mcpReq.id, reason) ??
        textResult(`The plan was not approved: the host could not ask the user (${reason}) — nothing was executed.`, true)
      );
    } finally {
      asking.delete(ctx.mcpReq.id);
    }
  });

  server.setRequestHandler('tools/list', () => ({
    tools: [...offered().map(toMcpTool), ...(newNas !== undefined && newNasOffered ? [newNas.tool] : [])],
  }));

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const result = await callTool(request, ctx);
    if (isInputRequiredResult(result)) asking.add(ctx.mcpReq.id);
    else asking.delete(ctx.mcpReq.id);
    return result;
  });

  async function callTool(
    request: CallToolRequest,
    ctx: ServerContext,
  ): Promise<CallToolResult | InputRequiredResult> {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const refusal = notOffered(name);
    if (refusal !== undefined) {
      return textResult(refusal, true);
    }
    const capabilities = clientCapabilities(server, ctx);
    const state = ctx.mcpReq.requestState<RoundState>();
    try {
      // No confirmation token: nothing changes until the user, on the page
      // the host opens, accepts the certificate and the key's creation.
      if (name === NEW_NAS && newNas !== undefined) {
        return await newNas.call({
          requestId: ctx.mcpReq.id,
          args,
          capabilities,
          signal: ctx.mcpReq.signal,
          round: state?.kind === 'new_nas' ? state : undefined,
          responses: ctx.mcpReq.inputResponses,
          mint: (round) => rounds.mint(round, ctx),
        });
      }
      if (!hasSystems() && catalog.list(Role.Full).some((tool) => tool.name === name)) {
        return textResult(noSystems(), true);
      }
      const asTask = tasksDeclared(capabilities);
      if (state?.kind === 'approval' && state.tool === name) {
        return await afterApproval(state, args, ctx, asTask);
      }
      const outcome = await executor.execute(name, args, { asTask });
      if (outcome.type === 'RESULTS') {
        return resultsResult(outcome);
      }
      if (outcome.type === 'TASK') {
        return tasks.issue(ctx, outcome);
      }
      // The plan is approved through a form, which a client declaring only URL
      // elicitation cannot show.
      if (formElicitation(capabilities)) {
        return await askApproval(outcome, ctx);
      }
      if (requireElicitation !== false) {
        return textResult(
          `Mutating tools are disabled for this client: it does not support form elicitation, so ` +
            `no plan could be approved by the user in the host UI. Nothing was executed. ` +
            `Read-only tools remain available. To run mutating tools, connect with an ` +
            `MCP host that supports form elicitation, or set "requireElicitation": false in the server ` +
            `config to allow the weaker in-chat approval flow.`,
          true,
        );
      }
      return planResult(outcome);
    } catch (error) {
      // Forwarded verbatim, assuming no message embeds a credential: API keys
      // live only in config and are never tool arguments.
      return textResult(error instanceof Error ? error.message : String(error), true);
    }
  }

  /**
   * The fallback path's plan and token, as text and as `structuredContent`,
   * so a client can read the token without parsing the prose. No tool
   * declares an `outputSchema`, so every other result stays text-only.
   */
  function planResult(outcome: PlanOutcome): CallToolResult {
    const token = confirmations.mint(outcome.key);
    const { tool, args, steps } = outcome.plan;
    return {
      ...textResult(
        `${outcome.message}\n\n${renderPlan(outcome.plan)}\n\n` +
          `Confirmation token (single-use, expires): ${token}\n` +
          'Present this plan to the user verbatim, and call the tool again with ' +
          'confirmation_token ONLY after they explicitly approve.\n' +
          '(Operator note: this client does not support form elicitation, so the ' +
          'human gate is your host prompting per tool call — if tool calls are ' +
          'auto-approved, the in-chat approval above is the only safeguard.)',
      ),
      structuredContent: {
        confirmation_token: token,
        expires_at: new Date(confirmations.expiresAt(token)).toISOString(),
        plan: { tool, args, steps },
      },
    };
  }

  /**
   * Puts the plan to the user. The state carries what a token will bind: the
   * key, and only the systems that planned, so the confirmed call targets
   * exactly those.
   */
  async function askApproval(outcome: PlanOutcome, ctx: ServerContext): Promise<InputRequiredResult> {
    const planned = outcome.plan.steps
      .filter((step) => step.status === 'SUCCESS')
      .map((step) => step.system);
    const state = await rounds.mint(
      {
        kind: 'approval',
        tool: outcome.plan.tool,
        key: outcome.key,
        systems: planned,
        nonce: randomUUID(),
        expiresAt: Date.now() + elicitationTimeoutMs,
      },
      ctx,
    );
    return approvalRequest(outcome.plan, state);
  }

  /**
   * The call again, with the user's answer. Only an accept mints a token, and
   * the confirmed call does not re-plan, so state drift since approval
   * surfaces as per-system execute errors, not a token mismatch.
   */
  async function afterApproval(
    state: Extract<RoundState, { kind: 'approval' }>,
    args: Record<string, unknown>,
    ctx: ServerContext,
    asTask: boolean,
  ): Promise<CallToolResult> {
    // The signed state can be sent again until it expires; one approval runs once.
    if (answered.has(state.nonce)) {
      return textResult('This approval has already been answered — nothing was executed. Call the tool again.', true);
    }
    answered.add(state.nonce);
    if (Date.now() > state.expiresAt) {
      return textResult('The plan was answered after its approval expired — nothing was executed. Call the tool again.', true);
    }
    if (!approvedIn(ctx.mcpReq.inputResponses)) {
      return textResult('The user declined the plan (or did not respond) — nothing was executed.');
    }
    const token = confirmations.mint(state.key);
    const executed = await executor.execute(
      state.tool,
      { ...args, systems: state.systems, confirmation_token: token },
      { asTask },
    );
    if (executed.type === 'TASK') {
      return tasks.issue(ctx, executed);
    }
    if (executed.type !== 'RESULTS') {
      throw new Error('Internal error: a confirmed call returned another plan');
    }
    const prefix = executed.results.some(succeeded)
      ? 'Approved by the user in the client UI.'
      : 'Approved by the user in the client UI, and it failed on every system.';
    return resultsResult(executed, prefix);
  }

  return server;
}
