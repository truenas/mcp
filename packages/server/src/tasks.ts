/**
 * The MCP Tasks extension (`io.modelcontextprotocol/tasks`, revision
 * 2026-07-28) over the executor's job tasks. A task is a system and a job
 * (`unicorn:48213`), and the job's own record is the task's state. The
 * process's executor answers for the tasks it started, in any session.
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
  createdAt: string,
): Record<string, unknown> {
  return {
    taskId: jobTaskId(ref),
    status,
    createdAt,
    lastUpdatedAt: new Date().toISOString(),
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
  private readonly issued = new Map<RequestId, { ref: JobTaskRef; createdAt: string }>();

  constructor(private readonly serving: TaskServing) {}

  /** Records the task for this request; the returned result is never sent. */
  issue(ctx: ServerContext, task: { task: JobTaskRef; createdAt: string }): CallToolResult {
    this.issued.set(ctx.mcpReq.id, { ref: task.task, createdAt: task.createdAt });
    return { content: [] };
  }

  install(server: Server): void {
    server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } } as Parameters<Server['registerCapabilities']>[0]);
    server.use('tools/call', async (request, ctx, next) => {
      try {
        const result = await next(request, ctx);
        const issued = this.issued.get(ctx.mcpReq.id);
        return issued === undefined
          ? result
          : { resultType: 'task', ...taskFields(issued.ref, 'working', issued.createdAt) };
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
        // Cancelling is job_abort's call, so it is refused where job_abort is not offered.
        const refusal = this.serving.notOffered('job_abort');
        if (refusal !== undefined) {
          throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Task ${taskId} cannot be cancelled here: ${refusal}`);
        }
        refuseUnknown(await this.serving.executor.cancelTask(ref));
      }
      return { resultType: 'complete' };
    });
  }

  /** The task's state, refusing a task this server could not have issued. */
  private async known(ref: JobTaskRef): Promise<Exclude<JobTaskState, { status: 'unknown' }>> {
    const state = refuseUnknown(await this.serving.executor.taskState(ref));
    const refusal = this.serving.notOffered(state.tool);
    if (refusal !== undefined) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No task ${jobTaskId(ref)}: ${refusal}`);
    }
    return state;
  }

  private detailed(ref: JobTaskRef, state: Exclude<JobTaskState, { status: 'unknown' }>): Record<string, unknown> {
    const fields = taskFields(ref, state.status, state.createdAt);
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
