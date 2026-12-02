import type { DefaultApiDirectory, TrueNasApiClient } from '@truenas/api-client';
import { of } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { containers } from './admin-apps';

const REGISTRY = [{ name: 'alpine', versions: [{ version: '3.22' }] }];

/** A client whose container.create job ends as `job`, and whose container.query answers `rows`. */
function fakeClient(result: unknown, rows: unknown[], job: object = { state: 'SUCCESS', result }): TrueNasApiClient<DefaultApiDirectory> {
  const api = {
    call: (method: string) => of(method === 'container.image.query_registry' ? REGISTRY : rows),
    job: () => of(job),
  };
  return { api } as unknown as TrueNasApiClient<DefaultApiDirectory>;
}

describe('createContainer', () => {
  it("returns the id the job's result names", async () => {
    const admin = containers(fakeClient({ id: 7, name: 'c' }, []));
    await expect(admin.createContainer('c', 'tank')).resolves.toBe(7);
  });

  it('looks the container up by name when the job answers null', async () => {
    const rows = [
      { id: 3, name: 'other' },
      { id: 9, name: 'c' },
    ];
    const admin = containers(fakeClient(null, rows));
    await expect(admin.createContainer('c', 'tank')).resolves.toBe(9);
  });

  it('fails with the result and the rows when neither names the container', async () => {
    const admin = containers(fakeClient(null, [{ id: 3, name: 'other' }]));
    await expect(admin.createContainer('c', 'tank')).rejects.toThrow(
      'container.create answered no id: null, and container.query lists no "c": [{"id":3,"name":"other"}]',
    );
  });

  it("fails with the job's state and error when the job did not succeed", async () => {
    const job = { state: 'FAILED', result: null, error: 'image pull failed' };
    const admin = containers(fakeClient(null, [{ id: 9, name: 'c' }], job));
    await expect(admin.createContainer('c', 'tank')).rejects.toThrow(
      'container.create ended "FAILED", not SUCCESS: "image pull failed"',
    );
  });
});
