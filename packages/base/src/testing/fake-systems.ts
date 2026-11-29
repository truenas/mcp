import { vi } from 'vitest';
import { of, throwError } from 'rxjs';
import { SystemHandle, ToolContext } from '@/catalog/tool';

/** A SystemHandle answering `call` and `query` from one canned method→response map. */
export function fakeSystem(responses: Partial<Record<string, unknown>>): {
  ctx: ToolContext;
  call: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
} {
  const call = vi.fn((method: string) => of(responses[method]));
  const query = vi.fn((method: string) => of(responses[method]));
  const system = { name: 'nas', client: { api: { call, query } } } as unknown as SystemHandle;
  return { ctx: { system }, call, query };
}

/** A time as the middleware sends it: `{ $date: <epoch ms> }`. */
export function wireDate(iso: string): { $date: number } {
  return { $date: Date.parse(iso) };
}

/** Like {@link fakeSystem}, but a method named in `failures` fails with that error. */
export function failingSystem(
  rows: Partial<Record<string, unknown>>,
  failures: Partial<Record<string, unknown>> = {},
): { ctx: ToolContext; query: ReturnType<typeof vi.fn>; call: ReturnType<typeof vi.fn> } {
  const answer = (method: string) =>
    method in failures ? throwError(() => failures[method]) : of(rows[method]);
  const query = vi.fn(answer);
  const call = vi.fn(answer);
  const system = { name: 'nas', client: { api: { query, call } } } as unknown as SystemHandle;
  return { ctx: { system }, query, call };
}
