import { describe, expect, it, vi } from 'vitest';
import { of } from 'rxjs';
import type { MutatingTool, SystemHandle, ToolContext } from '@/catalog/tool';
import { Role } from '@/interfaces';
import { createDefaultCatalog } from '@/tools/index';

/**
 * Every tool that answers as a task, with arguments and the params its call
 * sends. Each task's `finish` reads those params back from the job's record,
 * so this is the round trip each one must keep.
 */
const CASES: Record<string, { args: Record<string, unknown>; params: unknown[] }> = {
  pool_scrub_run: { args: { pool: 'tank', action: 'PAUSE' }, params: ['tank', 'PAUSE'] },
  replication_run: { args: { id: 3 }, params: [3] },
  cloudsync_run: { args: { id: 4, dry_run: true }, params: [4, { dry_run: true }] },
  snapshot_task_run: { args: { id: 5 }, params: [5] },
  system_update_apply: { args: {}, params: [{ reboot: false }] },
  app_upgrade: {
    args: { app_name: 'plex', app_version: '1.2.3', snapshot_hostpaths: false },
    params: ['plex', { app_version: '1.2.3', snapshot_hostpaths: false }],
  },
};

const taskTools = (): MutatingTool[] =>
  createDefaultCatalog()
    .list(Role.Full)
    .map((advertised) => createDefaultCatalog().get(advertised.name))
    .filter((tool): tool is MutatingTool => tool.mutating && tool.task !== undefined);

/** A job as `core.get_jobs` lists it, and as the client's tracking ends it. */
const record = (method: string, params: unknown[], state = 'SUCCESS'): Record<string, unknown> => ({
  id: 77,
  method,
  arguments: params,
  state,
  error: state === 'FAILED' ? 'refused' : null,
  result: null,
  time_finished: { $date: 1_756_000_000_000 },
});

function system(method: string, params: unknown[], state?: string): { ctx: ToolContext; start: ReturnType<typeof vi.fn> } {
  const start = vi.fn(() => of(77));
  const api = {
    callAndGetJobId: start,
    trackJob: vi.fn(() => of(record(method, params, state))),
    query: vi.fn(() => of([])),
    call: vi.fn(() => of([])),
  };
  return { ctx: { system: { name: 'nas', client: { api } } as unknown as SystemHandle }, start };
}

describe('tools that answer as a task', () => {
  it('are exactly these', () => {
    expect(taskTools().map((tool) => tool.name).sort()).toEqual(Object.keys(CASES).sort());
  });

  for (const [name, { args, params }] of Object.entries(CASES)) {
    describe(name, () => {
      const tool = (): MutatingTool & { task: NonNullable<MutatingTool['task']> } =>
        taskTools().find((candidate) => candidate.name === name) as MutatingTool & {
          task: NonNullable<MutatingTool['task']>;
        };

      it('starts its method with the params execute sends, and returns the job id', async () => {
        const { task } = tool();
        const viaTask = system(task.method, params);
        expect(await task.start(viaTask.ctx, args)).toBe(77);
        const viaExecute = system(task.method, params);
        await tool().execute(viaExecute.ctx, args);
        expect(viaTask.start.mock.calls).toEqual(viaExecute.start.mock.calls);
        expect(viaTask.start).toHaveBeenCalledWith(task.method, params);
      });

      for (const state of ['SUCCESS', 'FAILED']) {
        it(`finishes a job ended ${state} into the result execute returns for it`, async () => {
          const { task, execute } = tool();
          const watched = await execute(system(task.method, params, state).ctx, args);
          const finished = await task.finish(system(task.method, params).ctx, record(task.method, params, state));
          expect(finished).toEqual(watched);
        });
      }
    });
  }
});
