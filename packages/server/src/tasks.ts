/**
 * The MCP Tasks extension (`io.modelcontextprotocol/tasks`, revision
 * 2026-07-28) over the executor's job tasks. A task is a system and a job
 * (`unicorn:48213`): nothing is kept here, so any session over the same
 * systems answers for it, and the job's own record is the task's state.
 */

import {
  fromJsonSchema,
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type RequestId,
  type Server,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { jobTaskId, parseJobTaskId, type JobTaskRef, type JobTaskState, type ToolExecutor } from '@truenas/mcp-base';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';

/** How often a client is asked to read a task again; a job-backed tool runs for minutes. */
export const TASK_POLL_INTERVAL_MS = 10_000;

const TASK_ID_PARAMS = fromJsonSchema<{ taskId: string }>({
  type: 'object',
  properties: { taskId: { type: 'string' } },
  required: ['taskId'],
});

type CompletedState = Extract<JobTaskState, { status: 'completed' }>;

export interface TaskServing {
  executor: ToolExecutor;
  /** Why a tool is not offered on this server, or undefined where it is. */
  notOffered: (tool: string) => string | undefined;
  /** The `tools/call` result of a task whose job has ended. */
  completedResult: (state: CompletedState) => CallToolResult;
}

/** The fields of a task this server reports, at the moment it is read. */
function taskFields(
  ref: JobTaskRef,
  status: 'working' | 'completed' | 'cancelled',
  startedAt: string | null,
): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    taskId: jobTaskId(ref),
    status,
    // The job's start where the system says it; nothing else is kept.
    createdAt: startedAt ?? now,
    lastUpdatedAt: now,
    ttlMs: null,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
}

/**
 * Answers `tools/call` with a task, and serves `tasks/get` and
 * `tasks/cancel`. A handler that started a task calls {@link TaskIssuer.issue}
 * and returns what it gets; middleware swaps that for the task, since a
 * handler's own result must still be a `CallToolResult`.
 */
export class TaskIssuer {
  private readonly issued = new Map<RequestId, JobTaskRef>();

  constructor(private readonly serving: TaskServing) {}

  /** Records the task for this request; the returned result is never sent. */
  issue(ctx: ServerContext, ref: JobTaskRef): CallToolResult {
    this.issued.set(ctx.mcpReq.id, ref);
    return { content: [] };
  }

  install(server: Server): void {
    server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } } as Parameters<Server['registerCapabilities']>[0]);
    server.use('tools/call', async (request, ctx, next) => {
      try {
        const result = await next(request, ctx);
        const ref = this.issued.get(ctx.mcpReq.id);
        return ref === undefined ? result : { resultType: 'task', ...taskFields(ref, 'working', null) };
      } finally {
        this.issued.delete(ctx.mcpReq.id);
      }
    });
    server.setRequestHandler('tasks/get', { params: TASK_ID_PARAMS }, async ({ taskId }) => {
      const ref = taskRef(taskId);
      return { resultType: 'complete', ...this.detailed(ref, await this.known(ref)) };
    });
    server.setRequestHandler('tasks/cancel', { params: TASK_ID_PARAMS }, async ({ taskId }) => {
      const ref = taskRef(taskId);
      const before = await this.known(ref);
      if (before.status === 'working') {
        refuseUnknown(await this.serving.executor.cancelTask(ref));
      }
      return { resultType: 'complete' };
    });
  }

  /** The task's state, refusing a task this server could not have issued. */
  private async known(ref: JobTaskRef): Promise<Exclude<JobTaskState, { status: 'unknown' }>> {
    const state = refuseUnknown(await this.serving.executor.taskState(ref));
    const refusal = state.tool === null ? undefined : this.serving.notOffered(state.tool);
    if (refusal !== undefined) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No task ${jobTaskId(ref)}: ${refusal}`);
    }
    return state;
  }

  private detailed(ref: JobTaskRef, state: Exclude<JobTaskState, { status: 'unknown' }>): Record<string, unknown> {
    const fields = taskFields(ref, state.status, state.startedAt);
    switch (state.status) {
      case 'working':
        return state.message === null ? fields : { ...fields, statusMessage: state.message };
      case 'cancelled':
        return fields;
      case 'completed':
        return { ...fields, result: this.serving.completedResult(state) };
    }
  }
}

function taskRef(taskId: string): JobTaskRef {
  const ref = parseJobTaskId(taskId);
  if (ref === null) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No task ${JSON.stringify(taskId)}: not a task id this server issues`);
  }
  return ref;
}

function refuseUnknown<T extends JobTaskState>(state: T): Exclude<T, { status: 'unknown' }> {
  if (state.status === 'unknown') {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, state.message);
  }
  return state as Exclude<T, { status: 'unknown' }>;
}

/** Whether the request's client capabilities name the extension. */
export function tasksDeclared(capabilities: unknown): boolean {
  if (typeof capabilities !== 'object' || capabilities === null) return false;
  const extensions = (capabilities as Record<string, unknown>)['extensions'];
  return typeof extensions === 'object' && extensions !== null && TASKS_EXTENSION in extensions;
}
