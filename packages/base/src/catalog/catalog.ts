import { Role, roleSatisfies } from '@/interfaces';
import { RESERVED_ARGS } from '@/catalog/reserved-args';
import { Destructiveness, JobTask, MutatingTool, Tool } from '@/catalog/tool';
import { poolCreate } from '@/tools/pools';
import { vmConsoleWrite } from '@/tools/vm-console';

/**
 * The tools the destructive-action policy admits although they compose an
 * operation nothing takes back, each by its own decision. Held by identity, so
 * another tool registered under the same name is still rejected.
 * `pool_create` erases its disks; it refuses any disk in a pool, the boot pool
 * included, and its plan names each disk it erases. `vm_console_write` types
 * the keystrokes its caller composes into a guest's console, where they can do
 * anything the guest allows; its plan states every byte it sends (#219).
 */
const ADMITTED_IRREVERSIBLE: ReadonlySet<Tool> = new Set([poolCreate, vmConsoleWrite]);

/**
 * What `list` advertises: schema and metadata only, so an adapter cannot call a
 * handler around the executor's role and confirmation gates.
 */
export interface AdvertisedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mutating: boolean;
  /**
   * Present on a mutating tool: `reversible`, except `pool_create` and
   * `vm_console_write`. It records
   * the tool's OWN operation, not its effect on data (see
   * {@link Destructiveness}), so an adapter must not decide how loudly to warn
   * from this field alone: the effect is in `description` and each step's `caution`.
   */
  destructiveness?: Destructiveness;
}

export { RESERVED_ARGS };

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
    // Rejects a tool that COMPOSES an operation nothing takes back, not one
    // that triggers an operation someone else configured (see
    // Destructiveness); the message says so, and must not promise more.
    if (tool.mutating && tool.destructiveness === 'irreversible' && !ADMITTED_IRREVERSIBLE.has(tool)) {
      throw new Error(
        `Tool "${tool.name}" composes an operation nothing takes back; the ` +
          'destructive-action policy keeps such a tool out of the catalog unless it ' +
          'admits that very tool — direct users to the web UI',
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

  /** The tool whose {@link JobTask} starts jobs of `method`, if any. */
  taskTool(method: string): (MutatingTool & { task: JobTask }) | undefined {
    for (const tool of this.tools.values()) {
      if (tool.mutating && tool.task?.method === method) return tool as MutatingTool & { task: JobTask };
    }
    return undefined;
  }

  /**
   * Tools visible to a credential with the given role, with the reserved
   * executor arguments merged into each schema. The role is required because a
   * permissive default would fail open. Never carries `resultGuidance`.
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
