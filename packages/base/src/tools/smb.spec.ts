import { describe, expect, it } from 'vitest';
import { Role } from '@/interfaces';
import { smbClients } from '@/tools/index';
import { opsSystem } from '@/testing/ops-systems';
import type { OpsAnswer, OpsAnswers, OpsVersion } from '@/testing/ops-systems';

/**
 * These specs drive the client's own `smbStatus` mapping over a fake `api`, as
 * `containers.spec.ts` does, so the params asserted below are the ones the
 * real operation dispatches.
 */

/** The tool's result, as a record the cases can index into. */
type Result = Record<string, unknown>;

/** A `SESSIONS` row as `smbstatus --json` publishes one, per this tool's guess. */
const session = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: '3018231541',
  username: 'alice',
  remote_machine: '10.0.0.5',
  ...over,
});

/** A `SHARES` (tree connect) row, likewise. */
const tcon = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: '3018231541',
  service: 'projects',
  machine: '10.0.0.5',
  ...over,
});

const running = { emits: [[{ service: 'cifs', enable: true, state: 'RUNNING' }]] };

/** A system answering the two `smb.status` reads in dispatch order: sessions, then shares. */
const answers = (
  sessions: OpsAnswer,
  shares: OpsAnswer,
  service: OpsAnswer = running,
): OpsAnswers => ({
  'service.query': service,
  'smb.status': [sessions, shares],
});

const read = async (given: OpsAnswers, version: OpsVersion = 'v27.0.0'): Promise<Result> => {
  const { ctx } = opsSystem(version, given);
  return (await smbClients.handler(ctx, {})) as Result;
};

const rows = (...entries: unknown[]): OpsAnswer => ({ emits: [entries] });

describe('smb_clients', () => {
  it('is a read-only tool a read-only credential may run, and takes no arguments', () => {
    expect(smbClients).toMatchObject({
      name: 'smb_clients',
      mutating: false,
      requiredRole: Role.ReadOnly,
    });
    expect(smbClients.inputSchema).toEqual({ type: 'object', properties: {} });
    expect(smbClients.description.endsWith(smbClients.resultGuidance ?? '')).toBe(true);
  });

  it('reads sessions and shares as two calls, with no options that would change the shape', async () => {
    const { ctx, call } = opsSystem('v27.0.0', answers(rows(), rows()));
    await smbClients.handler(ctx, {});
    expect(call.mock.calls).toEqual([
      ['smb.status', ['SESSIONS', [], {}, {}]],
      ['smb.status', ['SHARES', [], {}, {}]],
    ]);
  });

  it('reports each session and share connection by named fields only', async () => {
    const result = await read(
      answers(
        rows(session({ uid: 3000, encryption: { cipher: '', degree: 'none' } })),
        rows(tcon({ tcon_id: '7', signing: { cipher: 'AES-128-GMAC', degree: 'partial' } })),
      ),
    );
    expect(result).toEqual({
      smb_service: { unavailable: null, state: 'RUNNING' },
      sessions: {
        unavailable: null,
        entries: [
          {
            session_id: '3018231541',
            username: 'alice',
            address: '10.0.0.5',
            unreported_fields: ['encryption', 'uid'],
          },
        ],
      },
      share_connections: {
        unavailable: null,
        entries: [
          {
            session_id: '3018231541',
            share: 'projects',
            address: '10.0.0.5',
            unreported_fields: ['signing', 'tcon_id'],
          },
        ],
      },
    });
  });

  it('reads a numeric session id as text, so the two sections still match', async () => {
    const result = await read(answers(rows(session({ session_id: 42 })), rows(tcon({ session_id: '42' }))));
    expect((result['sessions'] as Result)['entries']).toMatchObject([{ session_id: '42' }]);
    expect((result['share_connections'] as Result)['entries']).toMatchObject([{ session_id: '42' }]);
  });

  it('names a key whose value it could not read, and nulls the field', async () => {
    const result = await read(answers(rows(session({ username: 7 })), rows()));
    expect((result['sessions'] as Result)['entries']).toEqual([
      { session_id: '3018231541', username: null, address: '10.0.0.5', unreported_fields: ['username'] },
    ]);
  });

  it('keeps a row that is not a record, with every field null', async () => {
    // Dropping it would shorten the list towards "nobody is connected".
    const result = await read(answers(rows('alice'), rows(null)));
    const blank = { session_id: null, address: null, unreported_fields: null };
    expect((result['sessions'] as Result)['entries']).toEqual([{ ...blank, username: null }]);
    expect((result['share_connections'] as Result)['entries']).toEqual([{ ...blank, share: null }]);
  });

  it('reports a count or a single object as unreadable, never as no clients', async () => {
    const result = await read(answers({ emits: [3] }, { emits: [session()] }));
    const unreadable = {
      unavailable: 'the system answered with something other than a list of rows',
      entries: null,
    };
    expect(result['sessions']).toEqual(unreadable);
    expect(result['share_connections']).toEqual(unreadable);
  });

  it('answers one section when the other read is rejected', async () => {
    const result = await read(answers({ fails: new Error('smbstatus failed') }, rows(tcon())));
    expect(result['sessions']).toEqual({ unavailable: 'smbstatus failed', entries: null });
    expect((result['share_connections'] as Result)['entries']).toHaveLength(1);
  });

  it('tells a stopped service from a running one nobody is connected to', async () => {
    const stopped = { emits: [[{ service: 'cifs', enable: false, state: 'STOPPED' }]] };
    const idle = await read(answers(rows(), rows()));
    const off = await read(answers(rows(), rows(), stopped));
    expect(idle['smb_service']).toEqual({ unavailable: null, state: 'RUNNING' });
    expect(off['smb_service']).toEqual({ unavailable: null, state: 'STOPPED' });
    expect(off['sessions']).toEqual({ unavailable: null, entries: [] });
  });

  it('says so where the system lists no SMB service', async () => {
    const result = await read(answers(rows(), rows(), { emits: [[{ service: 'nfs', state: 'RUNNING' }]] }));
    expect(result['smb_service']).toEqual({ unavailable: 'the system listed no `cifs` service', state: null });
  });

  it('reports a failed service read in its own section and still lists sessions', async () => {
    const result = await read(answers(rows(session()), rows(), { fails: new Error('service.query refused') }));
    expect(result['smb_service']).toEqual({ unavailable: 'service.query refused', state: null });
    expect((result['sessions'] as Result)['entries']).toHaveLength(1);
  });

  it('reports the refusal on 25.10, where the method is private', async () => {
    const result = await read(
      answers({ fails: { reason: 'Not authorized' } }, { fails: { reason: 'Not authorized' } }),
      'v25.10.0',
    );
    expect(result['sessions']).toEqual({ unavailable: 'Not authorized', entries: null });
  });
});
