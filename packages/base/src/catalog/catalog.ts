import { Role, roleSatisfies } from '@/interfaces';
import { Destructiveness, Tool } from '@/catalog/tool';
import { poolCreate } from '@/tools/pools';

/**
 * The tools the destructive-action policy admits although they compose an
 * irreversibly destructive operation, each by its own ticket's decision. Held
 * by identity rather than by name, so a different tool registered under the
 * same name is rejected like any other.
 *
 * `pool_create` (truenas-mcp#30) erases the disks it builds a pool from. It is
 * admitted because it refuses every disk that belongs to a pool, the boot pool
 * included, and its plan names each disk it will erase; `tools/pools.ts` holds
 * what the exception rests on.
 */
const ADMITTED_IRREVERSIBLE: ReadonlySet<Tool> = new Set([poolCreate]);

/**
 * What `list` advertises: schema and metadata only, no callable handlers.
 * Handing adapters the handlers would invite calling them directly, bypassing
 * the executor's role and confirmation gates.
 */
export interface AdvertisedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mutating: boolean;
  /**
   * Present on a mutating tool: `reversible`, save for the one tool the
   * destructive-action policy admits as `irreversible`, `pool_create`, which
   * erases the disks it is given. {@link Destructiveness} states what that does and
   * does not record: it is about the tool's OWN operation, never about the data
   * that operation acts on. **An adapter deciding how loudly to warn must not
   * read this field alone**; what an operation does to the data is in
   * `description`, which is where a tool triggering one is required to state it.
   */
  destructiveness?: Destructiveness;
}

/** Executor-level argument names; tools may not declare properties with these names. */
export const RESERVED_ARGS = ['systems', 'confirmation_token'] as const;

const systemsSchema = {
  description:
    'Target system(s): a registry name, a list of names, or "all". ' +
    'May be omitted when exactly one system is registered.',
  oneOf: [
    { type: 'string' },
    { type: 'array', items: { type: 'string' } },
  ],
};

/** `systems` for a tool that runs on one system per call; the executor refuses anything else. */
const singleSystemSchema = {
  type: 'string',
  description:
    'The one target system, by registry name. This tool runs on one system per call: ' +
    '"all" and a list naming more than one are refused. May be omitted when exactly one ' +
    'system is registered.',
};

const confirmationTokenSchema = {
  type: 'string',
  description:
    'Confirmation token for a previously returned plan. Omit to get a plan; ' +
    'call again with the token after the user approves it.',
};

/**
 * The curated tool catalog. Hand-designed tools only — never auto-generated
 * wrappers over the middleware surface.
 */
export class ToolCatalog {
  private tools = new Map<string, Tool>();

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered`);
    }
    // What this rejects is a tool that COMPOSES an irreversibly destructive
    // operation — one that chooses what is destroyed. It is not the wider
    // promise that nothing in the catalog can trigger such an operation someone
    // else authored: `cloudsync_run` registers as `reversible` and starts a task
    // whose own `transfer_mode` may delete data for good. {@link Destructiveness}
    // is where that distinction is stated; this check enforces one side of it,
    // and the message says which so a reader does not take it for both. The
    // tools in `ADMITTED_IRREVERSIBLE` are the policy's exceptions.
    if (tool.mutating && tool.destructiveness === 'irreversible' && !ADMITTED_IRREVERSIBLE.has(tool)) {
      throw new Error(
        `Tool "${tool.name}" composes an irreversibly destructive operation; the ` +
          'destructive-action policy keeps such a tool out of the catalog — direct ' +
          'users to the web UI',
      );
    }
    const properties = tool.inputSchema['properties'];
    for (const reserved of RESERVED_ARGS) {
      if (properties && typeof properties === 'object' && reserved in properties) {
        throw new Error(`Tool "${tool.name}" declares reserved argument "${reserved}"`);
      }
    }
    this.tools.set(tool.name, tool);
  }

  get(name: string): Tool {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Unknown tool "${name}"`);
    }
    return tool;
  }

  /**
   * Tools visible to a credential with the given role, with the reserved
   * executor arguments merged into each advertised schema. This is the list an
   * adapter converts 1:1 into MCP `Tool` objects — the LLM never sees a tool
   * the role cannot use (S3.2). The role is deliberately required: this is a
   * safety filter, and a permissive default would fail open.
   */
  list(role: Role): AdvertisedTool[] {
    return [...this.tools.values()]
      .filter((tool) => roleSatisfies(role, tool.requiredRole))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: this.advertisedSchema(tool),
        mutating: tool.mutating,
        ...(tool.mutating ? { destructiveness: tool.destructiveness } : {}),
      }));
  }

  private advertisedSchema(tool: Tool): Record<string, unknown> {
    const schema = tool.inputSchema;
    const properties = {
      ...(schema['properties'] as Record<string, unknown> | undefined),
      systems: tool.mutating && tool.singleSystem ? singleSystemSchema : systemsSchema,
      ...(tool.mutating ? { confirmation_token: confirmationTokenSchema } : {}),
    };
    return { ...schema, properties };
  }
}
