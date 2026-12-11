import { JobTask, MutatingTool, PlanStep, Tool } from '@/catalog/tool';
import { ToolCatalog } from '@/catalog/catalog';
import { ConfirmationService, planKey } from '@/execution/confirmation';
import { fanOut, SystemResult } from '@/execution/fanout';
import {
  failureSentence,
  jobStartedOf,
  jobTaskId,
  JobTaskRef,
  progressText,
  readJobRecord,
  taskPhase,
} from '@/execution/job-tasks';
import { ResolvedSystem, SystemRegistry } from '@/registry/system-registry';
import {
  AuditEvent,
  AuditSink,
  fullAccessRoleMapper,
  noopAuditSink,
  RoleMapper,
  roleSatisfies,
} from '@/interfaces';

/** Phase-one output of a mutating tool: what would happen, per system. */
export interface Plan {
  tool: string;
  args: Record<string, unknown>;
  systems: string[];
  /** Per-system inspection outcome; a system can fail to plan. */
  steps: SystemResult<PlanStep[]>[];
}

export type ExecutionOutcome =
  | {
      type: 'PLAN';
      plan: Plan;
      /**
       * Key binding tool + args + systems, for {@link ConfirmationService.mint}
       * on approval. Kept outside {@link Plan} so an adapter can send the plan
       * to the LLM without the binding string.
       */
      key: string;
      message: string;
    }
  | {
      type: 'RESULTS';
      tool: string;
      results: SystemResult<unknown>[];
      /**
       * The tool's {@link Tool.resultGuidance}, on the first result this
       * executor returns for it that carries a SUCCESS. Absent also where this
       * result carried none and the guidance is still owed, so an adapter must
       * not read absence as "the caller has it".
       */
      guidance?: string;
    }
  | {
      /** A confirmed call answered as a task: the job is started and not watched. */
      type: 'TASK';
      tool: string;
      task: JobTaskRef;
      /** When the task was issued, as ISO 8601; {@link JobTaskState} carries the same. */
      createdAt: string;
    };

type ResultsOutcome = Extract<ExecutionOutcome, { type: 'RESULTS' }>;

/**
 * Where a task's job stands, read afresh from the system. `tool` is the tool
 * that started it, and `createdAt` when, as ISO 8601.
 */
export type JobTaskState =
  | { status: 'working'; tool: string; createdAt: string; message: string | null }
  /** The job ended in SUCCESS, FINISHED or FAILED; `failed` where FAILED or the result could not be built. */
  | { status: 'completed'; tool: string; createdAt: string; failed: boolean; outcome: ResultsOutcome }
  | { status: 'cancelled'; tool: string; createdAt: string }
  /** No such task: the system or job is not one this executor can answer for. */
  | { status: 'unknown'; message: string };

/** What an executor keeps of a task it started. */
interface IssuedTask {
  tool: MutatingTool & { task: JobTask };
  args: Record<string, unknown>;
  createdAt: string;
  /**
   * The job's start time as the system recorded it, read just after the
   * start, so a job that later holds the same id after a middleware restart
   * is not taken for this one. Null where that read failed.
   */
  jobStarted: string | null;
  /** Whether the job's end has been audited. */
  audited: boolean;
}

export interface ExecuteOptions {
  /**
   * Answer a confirmed call to a tool with a {@link JobTask}, on one system,
   * as a `TASK` once the job is named, rather than watching the job.
   */
  asTask?: boolean;
}

export interface ToolExecutorOptions {
  catalog: ToolCatalog;
  registry: SystemRegistry;
  confirmations: ConfirmationService;
  audit?: AuditSink;
  roleMapper?: RoleMapper;
  /** Injectable clock for audit timestamps; defaults to Date.now. */
  now?: () => number;
  /** Receives audit-sink failures (throw or rejection); defaults to console.error. */
  onAuditError?: (error: unknown, event: AuditEvent) => void;
}

/**
 * Dispatches tool calls: resolves target systems, enforces roles and the
 * plan/confirm gate, fans out, and audits. Both deployment modes drive their
 * MCP `tools/call` handling through this one class.
 */
export class ToolExecutor {
  private readonly catalog: ToolCatalog;
  private readonly registry: SystemRegistry;
  private readonly confirmations: ConfirmationService;
  private readonly audit: AuditSink;
  private readonly roleMapper: RoleMapper;
  private readonly now: () => number;
  private readonly onAuditError: (error: unknown, event: AuditEvent) => void;
  /**
   * Tools whose guidance has been delivered. "Once per session" holds only
   * because each session builds its own executor, as {@link ConfirmationService}
   * assumes for pending tokens; sharing an executor across sessions would have
   * to re-scope both.
   */
  private readonly guidanceDelivered = new Set<string>();
  /**
   * The tasks this executor started, by {@link jobTaskId}. Only these are
   * answered for: the job holds their state, but an id is guessable.
   */
  private readonly issued = new Map<string, IssuedTask>();

  constructor(options: ToolExecutorOptions) {
    this.catalog = options.catalog;
    this.registry = options.registry;
    this.confirmations = options.confirmations;
    this.audit = options.audit ?? noopAuditSink;
    this.roleMapper = options.roleMapper ?? fullAccessRoleMapper;
    this.now = options.now ?? (() => Date.now());
    this.onAuditError =
      options.onAuditError ??
      ((error, event) => {
        console.error(`Audit sink failed for ${event.tool}/${event.phase}:`, error);
      });
  }

  async execute(
    toolName: string,
    rawArgs: Record<string, unknown> = {},
    options: ExecuteOptions = {},
  ): Promise<ExecutionOutcome> {
    // An unknown tool or an invalid selector throws before any audit record.
    // TODO: audit these too, with their own event shape.
    const tool = this.catalog.get(toolName);
    const { systems: selector, confirmation_token: token, ...rawToolArgs } = rawArgs;
    // A target that is not connected is tried again here, never swapped for
    // another: one still down is an ERROR row of its own in the fan-out.
    const targets = await this.registry.reconnect(this.registry.resolve(selector));
    const { allowed, denied } = await this.partitionByRole(tool, targets);

    if (!tool.mutating) {
      // A role-denied system is per-system data beside the allowed results, and
      // gets its own audit event so the trail tells a missing role from an error.
      if (denied.length > 0) {
        this.record(tool, 'denied', rawToolArgs, denied);
      }
      const fanned = await fanOut(allowed, (system) => tool.handler({ system }, rawToolArgs));
      const byName = new Map([...fanned, ...denied].map((r) => [r.system, r]));
      const results = targets.map((t): SystemResult<unknown> => {
        const result = byName.get(t.name);
        /* v8 ignore start -- unreachable defensive guard: partitionByRole
           assigns every target to exactly one of allowed/denied, and fanOut
           returns one result per input system, so allowed ∪ denied always
           covers targets. No public-API path can reach this; it exists to
           fail loudly here instead of crashing later in record() if that
           invariant is ever broken by a refactor. */
        if (!result) {
          throw new Error(`Internal error: no result for system "${t.name}"`);
        }
        /* v8 ignore stop */
        return result;
      });
      if (fanned.length > 0) {
        this.record(tool, 'read', rawToolArgs, fanned);
      }
      return this.results(tool, results);
    }

    // Mutating: the role gate is all-or-nothing, since running on a silently
    // reduced subset would run something other than what was approved. It runs
    // before argument validation, so this event records the raw args.
    if (denied.length > 0) {
      this.record(tool, 'denied', rawToolArgs, denied);
      throw new Error(denied.map((d) => d.error.message).join('; '));
    }
    this.assertSingleSystem(tool, selector, targets, rawToolArgs);

    // Normalize before the key is computed, so a token survives LLM argument
    // reformatting on the confirm call. A validation throw is audited as a denial.
    let args: Record<string, unknown>;
    try {
      args = tool.normalizeArgs ? tool.normalizeArgs(rawToolArgs) : rawToolArgs;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.record(
        tool,
        'denied',
        rawToolArgs,
        targets.map((t) => ({
          system: t.name,
          status: 'ERROR' as const,
          error: { message, errname: null, errno: null },
        })),
      );
      throw error;
    }
    const key = planKey({ tool: tool.name, args, systems: targets.map((t) => t.name).sort() });

    // LLM providers send an unset optional parameter as null or '', and that
    // first call must yield a plan, not an "unknown token" rejection.
    if (token == null || token === '') {
      const steps = await fanOut(targets, (system) => tool.plan({ system }, args));
      this.record(tool, 'plan', args, steps);
      // Planning failed everywhere: there is nothing to approve.
      if (steps.every((step) => step.status === 'ERROR')) {
        return this.results(tool, steps);
      }
      const planned = steps
        .filter((step) => step.status === 'SUCCESS')
        .map((step) => step.system);
      const failed = targets
        .map((t) => t.name)
        .filter((name) => !planned.includes(name));
      const plan: Plan = {
        tool: tool.name,
        args,
        systems: targets.map((t) => t.name),
        steps,
      };
      return {
        type: 'PLAN',
        plan,
        // Binds only the planned systems, so a confirm call that still targets
        // one that failed to plan gets a different key and is rejected.
        key: planKey({ tool: tool.name, args, systems: [...planned].sort() }),
        message:
          'This is a plan — nothing has been executed. Present it to the user; ' +
          'after they approve, call the tool again with the confirmation_token.' +
          fleetSentence(planned) +
          (failed.length > 0
            ? ` Planning failed on ${failed.join(', ')} — the token is only valid ` +
              `for the successfully planned systems; the confirm call must set ` +
              `"systems" to exactly [${planned.join(', ')}].`
            : ''),
      };
    }

    try {
      this.confirmations.consume(String(token), key);
    } catch (error) {
      // A forged, expired, reused or drifted token is audited as a denial.
      const message = error instanceof Error ? error.message : String(error);
      this.record(
        tool,
        'denied',
        args,
        targets.map((t) => ({
          system: t.name,
          status: 'ERROR' as const,
          error: { message, errname: null, errno: null },
        })),
      );
      throw error;
    }
    const [target] = targets;
    if (options.asTask === true && tool.task !== undefined && targets.length === 1 && target !== undefined) {
      return this.startTask({ ...tool, task: tool.task }, args, target);
    }
    const results = await fanOut(targets, (system) => tool.execute({ system }, args), {
      mutation: true,
    });
    this.record(tool, 'execute', args, results);
    return this.results(tool, results);
  }

  /** The confirmed call made through the tool's {@link JobTask}, audited as its execute. */
  private async startTask(
    tool: MutatingTool & { task: JobTask },
    args: Record<string, unknown>,
    target: ResolvedSystem,
  ): Promise<ExecutionOutcome> {
    const [started] = (await fanOut([target], (system) => tool.task.start({ system }, args), {
      mutation: true,
    })) as [SystemResult<number>];
    this.record(tool, 'execute', args, [started]);
    if (started.status === 'ERROR') return this.results(tool, [started]);
    const ref = { system: started.system, jobId: started.value };
    const [read] = await fanOut([target], (system) => readJobRecord(system, ref.jobId));
    const createdAt = new Date(this.now()).toISOString();
    this.issued.set(jobTaskId(ref), {
      tool,
      args,
      createdAt,
      jobStarted: read.status === 'SUCCESS' ? jobStartedOf(read.value) : null,
      audited: false,
    });
    return { type: 'TASK', tool: tool.name, task: ref, createdAt };
  }

  /**
   * Where a task's job stands. A job that has ended is finished by the
   * task's tool into its result, and audited as the call's execute the first
   * time, as a watch would have audited it. A read that fails reports the
   * task as still working, since nothing ended.
   */
  async taskState(ref: JobTaskRef): Promise<JobTaskState> {
    const found = await this.taskTarget(ref);
    if ('status' in found) return found;
    const { issued, target, record } = found;
    const { tool } = issued;
    const known = { tool: tool.name, createdAt: issued.createdAt };
    const phase = taskPhase(record['state']);
    if (phase === 'cancelled') return { status: 'cancelled', ...known };
    if (phase === 'working') return { status: 'working', ...known, message: progressText(record) };
    const [result] = await fanOut([target], (system) => tool.task.finish({ system }, record));
    const failed = record['state'] === 'FAILED';
    const finished: SystemResult<unknown> =
      failed && result.status === 'SUCCESS'
        ? { ...result, jobFailures: [failureSentence(record, ref.jobId)] }
        : result;
    if (!issued.audited) {
      issued.audited = true;
      this.record(tool, 'execute', issued.args, [finished]);
    }
    return {
      status: 'completed',
      ...known,
      failed: failed || result.status === 'ERROR',
      outcome: this.results(tool, [finished]) as ResultsOutcome,
    };
  }

  /**
   * Aborts a task's job through `job_abort`'s own `execute`, so its refusals
   * hold (a job off its list, or not abortable, is refused, sending nothing),
   * audited as its execute. The person stopping the task in the host is the
   * approval. Throws where the catalog has no `job_abort` or it refused;
   * otherwise answers with the job's state after the call.
   */
  async cancelTask(ref: JobTaskRef): Promise<JobTaskState> {
    const found = await this.taskTarget(ref);
    if ('status' in found) return found;
    if (taskPhase(found.record['state']) !== 'working') return this.taskState(ref);
    const abort = this.catalog.get('job_abort');
    if (!abort.mutating) throw new Error('Internal error: job_abort is not a mutating tool');
    const args = { id: ref.jobId };
    const { denied } = await this.partitionByRole(abort, [found.target]);
    if (denied.length > 0) {
      this.record(abort, 'denied', args, denied);
      throw new Error(denied.map((d) => d.error.message).join('; '));
    }
    const [aborted] = await fanOut([found.target], (system) => abort.execute({ system }, args), {
      mutation: true,
    });
    this.record(abort, 'execute', args, [aborted]);
    if (aborted.status === 'ERROR') throw new Error(aborted.error.message);
    return this.taskState(ref);
  }

  /** The task's record here, its system and its job's record, or why there is no such task. */
  private async taskTarget(
    ref: JobTaskRef,
  ): Promise<
    | { issued: IssuedTask; target: ResolvedSystem; record: Record<string, unknown> }
    | Extract<JobTaskState, { status: 'unknown' | 'working' }>
  > {
    const name = jobTaskId(ref);
    // Only a confirmed call starts a task, so a job named any other way is not one.
    const issued = this.issued.get(name);
    if (issued === undefined) {
      return { status: 'unknown', message: `No task ${name}: this server did not issue it` };
    }
    const { tool } = issued;
    const { denied } = await this.partitionByRole(tool, this.registry.resolve(ref.system));
    if (denied.length > 0) {
      return { status: 'unknown', message: `No task ${name}: ${denied.map((d) => d.error.message).join('; ')}` };
    }
    const [target] = (await this.registry.reconnect(this.registry.resolve(ref.system))) as [ResolvedSystem];
    const [read] = await fanOut([target], (system) => readJobRecord(system, ref.jobId));
    if (read.status === 'ERROR') {
      return {
        status: 'working',
        tool: tool.name,
        createdAt: issued.createdAt,
        message: `The job could not be read just now: ${read.error.message}`,
      };
    }
    const record = read.value;
    const gone = `No task ${name}: the system no longer lists the job this task started`;
    if (record === null || record['method'] !== tool.task.method) {
      return { status: 'unknown', message: gone };
    }
    // A middleware restart numbers jobs from the start again.
    if (issued.jobStarted !== null && jobStartedOf(record) !== issued.jobStarted) {
      return { status: 'unknown', message: gone };
    }
    return { issued, target, record };
  }

  /**
   * Builds a RESULTS outcome, attaching the tool's result guidance the first
   * time in this session a result carries a SUCCESS: a result with no data has
   * nothing to read, so it must not spend the one delivery.
   */
  private results(tool: Tool, results: SystemResult<unknown>[]): ExecutionOutcome {
    const outcome = { type: 'RESULTS' as const, tool: tool.name, results };
    if (tool.resultGuidance === undefined || this.guidanceDelivered.has(tool.name)) {
      return outcome;
    }
    if (!results.some((result) => result.status === 'SUCCESS')) {
      return outcome;
    }
    this.guidanceDelivered.add(tool.name);
    return { ...outcome, guidance: tool.resultGuidance };
  }

  /**
   * Refuses and audits a {@link MutatingTool.singleSystem} tool aimed at more
   * than one system or at `"all"`, even where `"all"` resolves to one system.
   */
  private assertSingleSystem(
    tool: MutatingTool,
    selector: unknown,
    targets: ResolvedSystem[],
    rawToolArgs: Record<string, unknown>,
  ): void {
    if (!tool.singleSystem) return;
    const wildcard = selector === 'all' || (Array.isArray(selector) && selector.includes('all'));
    if (!wildcard && targets.length === 1) return;
    const message =
      `Tool "${tool.name}" runs on one system per call: set "systems" to exactly one system's ` +
      `name${wildcard ? ', not "all"' : ` — this call named ${targets.length}`}`;
    this.record(
      tool,
      'denied',
      rawToolArgs,
      targets.map((t) => ({
        system: t.name,
        status: 'ERROR' as const,
        error: { message, errname: null, errno: null },
      })),
    );
    throw new Error(message);
  }

  /** Splits targets into role-satisfying systems and structured denials. */
  private async partitionByRole(
    tool: Tool,
    targets: ResolvedSystem[],
  ): Promise<{ allowed: ResolvedSystem[]; denied: (SystemResult<never> & { status: 'ERROR' })[] }> {
    // A failed role lookup denies that one system rather than the whole batch.
    const checks = await Promise.all(
      targets.map(async (system) => {
        try {
          return { system, role: await this.roleMapper.roleFor(system.name) };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { system, lookupError: `Role lookup failed for "${system.name}": ${message}` };
        }
      }),
    );
    const allowed: ResolvedSystem[] = [];
    const denied: (SystemResult<never> & { status: 'ERROR' })[] = [];
    for (const check of checks) {
      if (check.lookupError === undefined && roleSatisfies(check.role, tool.requiredRole)) {
        allowed.push(check.system);
      } else {
        denied.push({
          system: check.system.name,
          status: 'ERROR',
          error: {
            message:
              check.lookupError ??
              `Tool "${tool.name}" requires role "${tool.requiredRole}" but the ` +
                `credential for "${check.system.name}" has "${check.role}"`,
            errname: null,
            errno: null,
          },
        });
      }
    }
    return { allowed, denied };
  }

  /**
   * Emits an audit event. Sink failures go to onAuditError and never propagate:
   * after an execute the mutation has landed, and a tool error would invite a
   * double-applying retry.
   */
  private record(
    tool: Tool,
    phase: 'read' | 'plan' | 'execute' | 'denied',
    args: Record<string, unknown>,
    results: SystemResult<unknown>[],
  ): void {
    const event: AuditEvent = {
      at: this.now(),
      tool: tool.name,
      phase,
      mutating: tool.mutating,
      args,
      outcomes: results.map((r) => ({ system: r.system, outcome: auditOutcome(r) })),
    };
    try {
      const result = this.audit.record(event);
      if (result && typeof result.then === 'function') {
        result.then(undefined, (error) => this.onAuditError(error, event));
      }
    } catch (error) {
      this.onAuditError(error, event);
    }
  }
}

/**
 * How many systems a plan changes, where it is more than one, so an approver
 * does not read one system's steps as the whole change.
 */
function fleetSentence(planned: string[]): string {
  if (planned.length < 2) return '';
  return (
    ` This plan changes ${planned.length} systems (${planned.join(', ')}). Each system's ` +
    'steps are listed under its own name and can differ from the others; show the user ' +
    'every system\'s steps.'
  );
}

/** `ok`, the error message, or why a job the call started failed. */
function auditOutcome(result: SystemResult<unknown>): string {
  if (result.status === 'ERROR') return result.error.message;
  return result.jobFailures === undefined ? 'ok' : result.jobFailures.join('; ');
}
