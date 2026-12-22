import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool as McpTool,
} from '@modelcontextprotocol/sdk/types.js';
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
import { ElicitationGate, renderPlan } from '@/gate';
import { INIT_IN_CONTAINER, type NewNas } from '@/new-nas';
import { VERSION } from '@/version';

export interface ServerDeps {
  catalog: ToolCatalog;
  executor: ToolExecutor;
  confirmations: ConfirmationService;
  /** Cap on waiting for an elicitation answer; default 5 minutes (token TTL). */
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
 * Wires the core to a stdio-hosted MCP server. A mutating tool is confirmed:
 *
 * - by form elicitation where the client supports it: the user approves the plan in
 *   the host UI within the same call, and the token never reaches the LLM;
 * - otherwise it is refused, unless `requireElicitation` is explicitly false;
 * - in that fallback the plan and a token go to the LLM to re-call after the
 *   user approves in chat. The token is minted before any approval, so it binds
 *   the plan but does not gate it; the host's per-call prompt is the real gate.
 */
export function createServer({
  catalog,
  executor,
  confirmations,
  elicitationTimeoutMs,
  requireElicitation,
  listRole = Role.Full,
  toolAllowlist,
  newNas,
  hasSystems = () => true,
}: ServerDeps): Server {
  const server = new Server(
    { name: 'truenas-mcp', version: VERSION },
    { capabilities: { tools: {} } },
  );
  const gate = new ElicitationGate(server, confirmations, elicitationTimeoutMs);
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
    if (newNasOffered && newNas?.inContainer === true) {
      return (
        'No TrueNAS system is configured yet — nothing was executed. truenas-mcp is running in ' +
        `a container, so ${INIT_IN_CONTAINER} The "new_nas" tool can add one only where the ` +
        'container runs with --network host on Linux, since the page it opens is served inside ' +
        'the container.'
      );
    }
    return newNasOffered
      ? 'No TrueNAS system is configured yet — nothing was executed. Add one with the ' +
          '"new_nas" tool, and it can be used straight away.'
      : 'No TrueNAS system is configured — nothing was executed. Add one to "systems" in the ' +
          'config file ("truenas-mcp init" writes one), then restart the server.';
  }

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...offered().map(toMcpTool), ...(newNas !== undefined && newNasOffered ? [newNas.tool] : [])],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const refusal = notOffered(name);
    if (refusal !== undefined) {
      return textResult(refusal, true);
    }
    try {
      // No confirmation token: nothing changes until the user, on the page
      // the host opens, accepts the certificate and the key's creation.
      if (name === NEW_NAS && newNas !== undefined) {
        return await newNas.call(server, args, extra.signal);
      }
      if (!hasSystems() && catalog.list(Role.Full).some((tool) => tool.name === name)) {
        return textResult(noSystems(), true);
      }
      const outcome = await executor.execute(name, args);
      if (outcome.type === 'RESULTS') {
        return resultsResult(outcome);
      }
      // The plan is approved through a form, which a client declaring only URL
      // elicitation cannot show. The SDK reads a bare `elicitation: {}` as form.
      if (server.getClientCapabilities()?.elicitation?.form) {
        return await approveAndExecute(outcome);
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
  });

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

  async function approveAndExecute(outcome: PlanOutcome): Promise<CallToolResult> {
    const token = await gate.requestApproval(outcome.plan, outcome.key);
    if (token === null) {
      return textResult('The user declined the plan (or did not respond) — nothing was executed.');
    }
    // The token binds only the successfully planned systems, so the confirmed
    // call targets exactly those. It does not re-plan, so state drift since
    // approval surfaces as per-system execute errors, not a token mismatch.
    const planned = outcome.plan.steps
      .filter((step) => step.status === 'SUCCESS')
      .map((step) => step.system);
    const executed = await executor.execute(outcome.plan.tool, {
      ...outcome.plan.args,
      systems: planned,
      confirmation_token: token,
    });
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
