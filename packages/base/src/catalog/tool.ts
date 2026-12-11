import type { DefaultApiDirectory, TrueNasApiClient } from '@truenas/api-client';
import { Role } from '@/interfaces';
import type { FileContentReader, FileTransferer, VmConsoleAttacher } from '@/interfaces';

/**
 * The API surface the tools are written against: the client's default, the
 * *oldest* supported TrueNAS version, so against a newer server the types
 * understate what is available rather than promise methods that are not there.
 * Widen it only with a decision about the minimum supported TrueNAS version.
 */
export type ApiSurface = DefaultApiDirectory;

/** A named, connected, authenticated system from the registry. */
export interface SystemHandle {
  name: string;
  client: TrueNasApiClient<ApiSurface>;
  /**
   * Bounded file content, present only where the adapter's
   * `ContentReaderFactory` built a reader for this system. A tool that needs
   * content must say so when this is absent.
   */
  files?: FileContentReader;
  /**
   * Puts files onto the system from URLs, present only where the adapter's
   * `FileTransfererFactory` built one. A tool that needs it must say so when absent.
   */
  transfers?: FileTransferer;
  /**
   * VM serial consoles, present only where the adapter's `ConsoleFactory`
   * built one for this system. A tool that needs it must say so when absent.
   */
  consoles?: VmConsoleAttacher;
}

/**
 * What a tool handler sees. Handlers are written single-system; the executor's
 * fan-out runs them once per target system.
 */
export interface ToolContext {
  system: SystemHandle;
}

/**
 * One API call a mutating tool intends to make, as shown to the user in the
 * plan phase.
 *
 * A host shows `summary`, `caution` and `kind` on the approval card and
 * `description` in a details view. The tool writes all of them from the same
 * inputs as the call, so the model or host cannot understate a destructive step.
 * `summary` and `kind` are optional until every tool carries them; see
 * `src/testing/plan-summaries.ts`.
 */
export interface PlanStep {
  /** TrueNAS API method, e.g. `pool.snapshot.create`. */
  method: string;
  /** Exact params the call will be made with. */
  params: unknown;
  /** The full account of the call: every precondition, hedge and thing it does not do. */
  description: string;
  /** One plain line, verb first, naming things in the person's own terms. */
  summary?: string;
  /** The one consequence a person must not miss, where there is one. Not a precaution. */
  caution?: string;
  /** `check` for a step that changes nothing, such as a read before or after the call. */
  kind?: 'change' | 'check';
}

/**
 * How hard a mutating tool's OWN operation is to undo, which is not what that
 * operation does to the data.
 *
 * `irreversible` is rejected at registration: a tool that COMPOSES an
 * operation nothing takes back is not in the catalog, except those the policy
 * admits by identity in `catalog/catalog.ts` (`pool_create`, which erases its
 * disks, and `vm_console_write`, whose keystrokes a guest acts on past
 * undoing). A tool that only TRIGGERS an operation someone else
 * configured, such as `cloudsync_run` running a task whose `transfer_mode`
 * deletes, is `reversible`: it moves the moment, not the effect.
 *
 * So do not read this field alone to decide how loudly to warn: the effect on
 * the data is in the tool's `description` and in each plan step's `caution`.
 */
export type Destructiveness = 'reversible' | 'irreversible';

interface ToolBase {
  /**
   * Catalog name, `family_tool_name`. Underscores only: LLM provider APIs
   * restrict tool names to `[a-zA-Z0-9_-]`, though MCP permits dots.
   */
  name: string;
  /**
   * Selection text, carried in every `tools/list`: what the tool is for and
   * what a caller must know to choose it. Held to a size budget checked in
   * `src/tools/index.spec.ts`.
   */
  description: string;
  /**
   * How to READ this tool's result: the null/empty/unreadable conventions and
   * what a field does not establish. Delivered with the first result of the
   * tool in a session (see {@link ToolExecutor}), never advertised, because
   * `tools/list` costs context on every session.
   *
   * Anything that bears on whether to call the tool at all stays in
   * `description`; a cross-tool pointer may sit in both.
   */
  resultGuidance?: string;
  /**
   * JSON Schema for the tool's own arguments. The executor-level arguments
   * (`systems`, `confirmation_token`) are injected by the catalog; do not
   * declare them here.
   *
   * Arguments are recorded verbatim in the audit trail, so a tool must not
   * accept a secret as an argument.
   */
  inputSchema: Record<string, unknown>;
  /** Minimum role the credential needs for the tool to be advertised. */
  requiredRole: Role;
}

/** A tool that only inspects state. Runs in a single phase. */
export interface ReadOnlyTool extends ToolBase {
  mutating: false;
  handler(ctx: ToolContext, args: Record<string, unknown>): Promise<unknown>;
}

/**
 * A tool that changes state, in two phases: `plan` inspects and returns the
 * exact calls to be made; `execute` runs only after the executor has validated
 * a confirmation token minted from that plan.
 *
 * The token binds tool + args + systems, not the plan steps, so `execute` must
 * be a function of (args, system): it may refuse on what it reads, but must not
 * branch to different calls on state read at execution time.
 */
export interface MutatingTool extends ToolBase {
  mutating: true;
  destructiveness: Destructiveness;
  /**
   * Canonicalizes arguments before the confirmation key is computed and before
   * plan/execute run. LLM providers reformat optional arguments between calls,
   * which would otherwise reject a validly approved token. Should apply
   * defaults and drop unknown keys; may throw on invalid arguments.
   */
  normalizeArgs?(args: Record<string, unknown>): Record<string, unknown>;
  /**
   * Runs on exactly one system per call: the executor refuses `"all"` and any
   * selector naming more than one system before planning. For a tool keyed on
   * a per-system id or with a disruptive effect.
   */
  singleSystem?: true;
  plan(ctx: ToolContext, args: Record<string, unknown>): Promise<PlanStep[]>;
  execute(ctx: ToolContext, args: Record<string, unknown>): Promise<unknown>;
  /** Present where the tool can answer as a task rather than watch its job; see {@link JobTask}. */
  task?: JobTask;
}

/**
 * How a job-backed tool answers as a task: `start` makes the call `execute`
 * makes and returns as soon as the system names the job, and `finish` builds
 * the result `execute` would have returned from the job's final record. The
 * job is all that is kept, so `finish` reads the tool's arguments back from
 * the record's `arguments`.
 */
export interface JobTask {
  /** The middleware method whose job `start` starts; a job running another is not this tool's. */
  method: string;
  /** Resolves with the job's id once the system names it; a failure before that throws. */
  start(ctx: ToolContext, args: Record<string, unknown>): Promise<number>;
  /**
   * The tool's result for a job that has ended, from its record as
   * `core.get_jobs` lists it. Like `execute`, it reads the outcome and may
   * read the system after it; a read failing there is data, not a throw.
   */
  finish(ctx: ToolContext, record: Record<string, unknown>): Promise<unknown>;
}

export type Tool = ReadOnlyTool | MutatingTool;
