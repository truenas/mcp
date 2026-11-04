import { describe, expect, it, vi } from 'vitest';
import { concat, EMPTY, NEVER, Observable, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { PlanStep, SystemHandle, ToolContext } from '@/catalog/tool';
import { fakeSystem, failingSystem } from '@/testing/fake-systems';
import { replicationRun, replicationStatus, replicationTopology } from '@/tools/index';

describe('replication_status', () => {
  /**
   * A replication task as `replication.query` reports one. `recursive`, `auto`,
   * `retention_policy`, `periodic_snapshot_tasks`, `has_encrypted_dataset_keys`
   * and `job` are here to be dropped: they are fields of the real payload the
   * tool does not name.
   */
  const task = (over: Record<string, unknown> = {}) => ({
    id: 1,
    name: 'nightly-to-backup',
    direction: 'PUSH',
    transport: 'SSH',
    enabled: true,
    source_datasets: ['tank/media'],
    target_dataset: 'backup/media',
    recursive: true,
    auto: true,
    retention_policy: 'SOURCE',
    periodic_snapshot_tasks: [],
    has_encrypted_dataset_keys: false,
    state: { state: 'FINISHED', datetime: { $date: 1756346400000 }, error: null },
    job: null,
    ...over,
  });

  const statuses = async (tasks: unknown[]): Promise<Record<string, unknown>[]> => {
    const { ctx } = fakeSystem({ ['replication.query']: tasks });
    return (await replicationStatus.handler(ctx, {})) as Record<string, unknown>[];
  };

  /** One task, differing only in the state record the system holds for it. */
  const forState = async (state: unknown): Promise<Record<string, unknown>> =>
    (await statuses([task({ state })]))[0];

  it('maps a task to its endpoints, transport and last run', async () => {
    expect(await statuses([task()])).toEqual([
      {
        id: 1,
        name: 'nightly-to-backup',
        direction: 'PUSH',
        transport: 'SSH',
        enabled: true,
        source_datasets: ['tank/media'],
        target_dataset: 'backup/media',
        state: 'FINISHED',
        finished_at: '2025-08-28T02:00:00.000Z',
        error: null,
      },
    ]);
  });

  it('surfaces no field a later release adds', async () => {
    const rows = await statuses([task({ future_field: 'added by a later TrueNAS release' })]);
    expect(Object.keys(rows[0])).toEqual([
      'id',
      'name',
      'direction',
      'transport',
      'enabled',
      'source_datasets',
      'target_dataset',
      'state',
      'finished_at',
      'error',
    ]);
  });

  it('asks for every task, with no filters and no options', async () => {
    const { ctx, query } = fakeSystem({ ['replication.query']: [task()] });
    await replicationStatus.handler(ctx, {});
    expect(query).toHaveBeenCalledWith('replication.query');
  });

  it('returns [] for a system with no replication tasks', async () => {
    expect(await statuses([])).toEqual([]);
  });

  it('marks a task that has never run rather than omitting it or failing it', async () => {
    // What the system holds for a task created and not yet run: pending, with
    // no time recorded against it.
    const row = await forState({ state: 'PENDING' });
    expect(row['state']).toBe('NEVER_RUN');
    expect(row['finished_at']).toBeNull();
    expect(row['error']).toBeNull();
  });

  it('reads a task pending again after running as PENDING, not as never run', async () => {
    // The recorded time is the evidence that something has happened to this
    // task before; it is not a finish time, so it is not reported as one.
    const row = await forState({ state: 'PENDING', datetime: { $date: 1756346400000 } });
    expect(row['state']).toBe('PENDING');
    expect(row['finished_at']).toBeNull();
  });

  it('reports a state it cannot read as null rather than as never run', async () => {
    // A task nothing can be said about must not read as one known to have
    // never replicated: that is a fact about the task, not about this tool.
    for (const unreadable of [undefined, null, 'FINISHED', 42, {}, { state: null }, { state: '' }]) {
      const row = await forState(unreadable);
      expect(row['state']).toBeNull();
      expect(row['finished_at']).toBeNull();
      expect(row['error']).toBeNull();
    }
  });

  it('distinguishes a running task from a finished one, and gives it no finish time', async () => {
    // The system records one time per task, and under RUNNING it is when the
    // current run started — reporting it as `finished_at` would name a real
    // timestamp as something it is not.
    const running = await forState({ state: 'RUNNING', datetime: { $date: 1756346400000 } });
    expect(running['state']).toBe('RUNNING');
    expect(running['finished_at']).toBeNull();
    const held = await forState({ state: 'HOLD', datetime: { $date: 1756346400000 } });
    expect(held['state']).toBe('HOLD');
    expect(held['finished_at']).toBeNull();
  });

  it('passes through a state a later release adds', async () => {
    const row = await forState({ state: 'SUSPENDED', datetime: { $date: 1756346400000 } });
    expect(row['state']).toBe('SUSPENDED');
    // Not one of the two states that describe an ended run, so no finish time.
    expect(row['finished_at']).toBeNull();
  });

  it('reports the finish time of a run that ended, in either shape the time arrives in', async () => {
    const enveloped = await forState({ state: 'ERROR', datetime: { $date: 1756346400000 } });
    expect(enveloped['state']).toBe('ERROR');
    expect(enveloped['finished_at']).toBe('2025-08-28T02:00:00.000Z');
    // The envelope only tags a number as a date; a bare one is the same instant.
    const bare = await forState({ state: 'FINISHED', datetime: 1756346400000 });
    expect(bare['finished_at']).toBe('2025-08-28T02:00:00.000Z');
  });

  it('reports a finish time it cannot read as null rather than as the epoch', async () => {
    const finished = async (datetime: unknown): Promise<unknown> =>
      (await forState({ state: 'FINISHED', datetime }))['finished_at'];
    expect(await finished('2025-08-28T02:00:00Z')).toBeNull();
    expect(await finished({ $date: '1756346400000' })).toBeNull();
    expect(await finished({})).toBeNull();
    expect(await finished(null)).toBeNull();
    expect(await finished(Number.NaN)).toBeNull();
    expect(await finished(Number.POSITIVE_INFINITY)).toBeNull();
    // Beyond what a Date can hold, where `toISOString` throws rather than
    // answering — one absurd row must not take the whole listing down.
    expect(await finished({ $date: 8.64e15 + 1 })).toBeNull();
    expect(await finished({ $date: -8.64e15 - 1 })).toBeNull();
    expect(await finished({ $date: 0 })).toBe('1970-01-01T00:00:00.000Z');
  });

  it('carries the error text of a failed run, and reads an empty one as none', async () => {
    const failed = await forState({
      state: 'ERROR',
      datetime: { $date: 1756346400000 },
      error: 'ssh connection refused',
    });
    expect(failed['error']).toBe('ssh connection refused');
    // An empty string names nothing a caller could act on; the ERROR state is
    // what says the run failed either way.
    for (const none of ['', null, undefined, 42, { message: 'nope' }]) {
      const row = await forState({ state: 'ERROR', error: none });
      expect(row['state']).toBe('ERROR');
      expect(row['error']).toBeNull();
    }
  });

  it('lists a disabled task, and reports a switch it cannot read as null', async () => {
    const [disabled] = await statuses([task({ enabled: false })]);
    expect(disabled['enabled']).toBe(false);
    // Not defaulted either way: a task whose switch is unreadable must not be
    // presented as definitely on or definitely off.
    const [unreported] = await statuses([task({ enabled: undefined })]);
    expect(unreported['enabled']).toBeNull();
  });

  it('reports the source datasets, keeping only the names among them', async () => {
    const sources = async (value: unknown): Promise<unknown> =>
      (await statuses([task({ source_datasets: value })]))[0]['source_datasets'];
    expect(await sources(['tank/media', 'tank/docs'])).toEqual(['tank/media', 'tank/docs']);
    expect(await sources(['tank/media', 7, null])).toEqual(['tank/media']);
    expect(await sources(undefined)).toEqual([]);
    expect(await sources('tank/media')).toEqual([]);
  });
});

describe('replication_topology', () => {
  /** The SSH private key a stored credential can hold, in the arm that holds one. */
  const PRIVATE_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE\n';

  /**
   * A stored SSH credential as `keychaincredential.query` reports one, and as a
   * replication task embeds one.
   *
   * `private_key` is a NUMBER on this arm — the id of the separate
   * `SSH_KEY_PAIR` credential that holds the key — and `remote_host_key`,
   * `username` and `connect_timeout` are here to be dropped: they are fields of
   * the real payload this tool does not name.
   */
  const credential = (over: Record<string, unknown> = {}) => ({
    id: 7,
    name: 'backup-node',
    type: 'SSH_CREDENTIALS',
    attributes: {
      host: 'backup.example.net',
      port: 2222,
      username: 'root',
      private_key: 3,
      remote_host_key: 'ssh-ed25519 AAAAC3Nza',
      connect_timeout: 10,
    },
    ...over,
  });

  /**
   * A replication task as `replication.query` reports one, carrying its
   * credential in full — the shape the pinned client declares.
   */
  const task = (over: Record<string, unknown> = {}) => ({
    id: 1,
    name: 'nightly-to-backup',
    direction: 'PUSH',
    transport: 'SSH',
    ssh_credentials: credential(),
    source_datasets: ['tank/media'],
    target_dataset: 'backup/media',
    recursive: true,
    auto: true,
    retention_policy: 'SOURCE',
    periodic_snapshot_tasks: [],
    has_encrypted_dataset_keys: false,
    state: { state: 'FINISHED', datetime: { $date: 1756346400000 } },
    job: null,
    ...over,
  });

  const answer = async (
    tasks: unknown[],
    credentials?: unknown,
  ): Promise<{ result: Record<string, unknown>; query: ReturnType<typeof fakeSystem>['query'] }> => {
    const { ctx, query } = fakeSystem({
      ['replication.query']: tasks,
      ['keychaincredential.query']: credentials,
    });
    const result = (await replicationTopology.handler(ctx, {})) as Record<string, unknown>;
    return { result, query };
  };

  const rows = async (tasks: unknown[], credentials?: unknown): Promise<Record<string, unknown>[]> =>
    (await answer(tasks, credentials)).result['tasks'] as Record<string, unknown>[];

  /** One task, differing only in what it says about its SSH credential. */
  const forCredential = async (
    ssh_credentials: unknown,
    credentials?: unknown,
  ): Promise<Record<string, unknown>> => (await rows([task({ ssh_credentials })], credentials))[0];

  it('names the peer from the credential the task carries', async () => {
    const { result, query } = await answer([task()]);
    expect(result).toEqual({
      credentials_unavailable: null,
      tasks: [
        {
          id: 1,
          name: 'nightly-to-backup',
          direction: 'PUSH',
          transport: 'SSH',
          source_datasets: ['tank/media'],
          target_dataset: 'backup/media',
          peer_status: 'NAMED',
          peer_host: 'backup.example.net',
          peer_port: 2222,
          credential_id: 7,
          credential_name: 'backup-node',
        },
      ],
    });
    // One call: the task row carried the whole credential, so there was
    // nothing to look up.
    expect(query).toHaveBeenCalledWith('replication.query');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('surfaces no field a later release adds', async () => {
    const reported = await rows([
      task({
        future_field: 'added by a later TrueNAS release',
        ssh_credentials: credential({ future_field: 'added to a credential' }),
      }),
    ]);
    expect(Object.keys(reported[0])).toEqual([
      'id',
      'name',
      'direction',
      'transport',
      'source_datasets',
      'target_dataset',
      'peer_status',
      'peer_host',
      'peer_port',
      'credential_id',
      'credential_name',
    ]);
  });

  it('returns a clean empty answer for a system with no replication tasks', async () => {
    const { result, query } = await answer([]);
    expect(result).toEqual({ credentials_unavailable: null, tasks: [] });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('reports a local task as local rather than as a failed peer lookup', async () => {
    const { result, query } = await answer([
      task({ transport: 'LOCAL', ssh_credentials: null, target_dataset: 'tank/copy' }),
    ]);
    const [local] = result['tasks'] as Record<string, unknown>[];
    expect(local['peer_status']).toBe('LOCAL');
    expect(local['peer_host']).toBeNull();
    expect(local['peer_port']).toBeNull();
    expect(local['credential_id']).toBeNull();
    expect(local['credential_name']).toBeNull();
    expect(result['credentials_unavailable']).toBeNull();
    // A local task needs no credential, so none is looked up for it.
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('does not read a transport it could not read as local', async () => {
    // Defaulting an unreadable transport to LOCAL would claim the task has no
    // peer, from a field that said nothing — and `local` is not `LOCAL`.
    for (const notLocal of [undefined, null, '', 42, 'local', 'SSH+NETCAT']) {
      const [row] = await rows([task({ transport: notLocal, ssh_credentials: null })]);
      expect(row['peer_status']).toBe('CREDENTIAL_NOT_REPORTED');
    }
    // The peer of a task that travels over netcat is still its SSH credential.
    const [netcat] = await rows([task({ transport: 'SSH+NETCAT' })]);
    expect(netcat['peer_status']).toBe('NAMED');
    expect(netcat['peer_host']).toBe('backup.example.net');
  });

  it('reports a task that names no credential it could read, rather than dropping it', async () => {
    for (const none of [undefined, null, 'backup-node', [], Number.NaN]) {
      const row = await forCredential(none);
      expect(row['peer_status']).toBe('CREDENTIAL_NOT_REPORTED');
      expect(row['peer_host']).toBeNull();
      expect(row['credential_id']).toBeNull();
      expect(row['credential_name']).toBeNull();
      // The task itself is still fully reported.
      expect(row['id']).toBe(1);
    }
  });

  it('looks the peer up where the task names its credential by id alone', async () => {
    const { result, query } = await answer([task({ ssh_credentials: 7 })], [credential()]);
    expect(result['tasks']).toEqual([
      expect.objectContaining({
        peer_status: 'NAMED',
        peer_host: 'backup.example.net',
        peer_port: 2222,
        credential_id: 7,
        credential_name: 'backup-node',
      }),
    ]);
    expect(result['credentials_unavailable']).toBeNull();
    expect(query).toHaveBeenCalledWith('keychaincredential.query');
  });

  it('reports a deleted credential as missing, keeping the task and the id', async () => {
    const row = await forCredential(7, [credential({ id: 9 })]);
    expect(row['peer_status']).toBe('CREDENTIAL_MISSING');
    expect(row['credential_id']).toBe(7);
    expect(row['credential_name']).toBeNull();
    expect(row['peer_host']).toBeNull();
    expect(row['peer_port']).toBeNull();
  });

  it('keeps a credential listing that failed separate from a credential that is gone', async () => {
    const { ctx } = failingSystem(
      { ['replication.query']: [task({ ssh_credentials: 7 })] },
      { ['keychaincredential.query']: new Error('connection reset') },
    );
    const result = (await replicationTopology.handler(ctx, {})) as Record<string, unknown>;
    expect(result['credentials_unavailable']).toBe('connection reset');
    const [row] = result['tasks'] as Record<string, unknown>[];
    expect(row['peer_status']).toBe('CREDENTIAL_UNREADABLE');
    expect(row['credential_id']).toBe(7);
    expect(row['credential_name']).toBeNull();
  });

  it('reads a credential listing that is not a list as unreadable', async () => {
    const { result } = await answer([task({ ssh_credentials: 7 })], { id: 7 });
    expect(result['credentials_unavailable']).toBe(
      'the system did not answer with a list of credentials',
    );
    const [row] = result['tasks'] as Record<string, unknown>[];
    expect(row['peer_status']).toBe('CREDENTIAL_UNREADABLE');
  });

  it('reports no reason where nothing needed looking up, and one where something did', async () => {
    // A read that never happened has no failure to report — the reason field
    // must not read as "the credentials could not be read" on a system whose
    // tasks all carried theirs.
    const { result } = await answer([task()], undefined);
    expect(result['credentials_unavailable']).toBeNull();
    const { result: looked } = await answer([task({ ssh_credentials: 7 })], undefined);
    expect(looked['credentials_unavailable']).toBe(
      'the system did not answer with a list of credentials',
    );
  });

  it('reports a credential that records no host it could read as host-not-reported', async () => {
    // The other arm of the credential's attributes union: a key pair carries a
    // key and no host at all.
    const keyPair = credential({
      name: 'replication-key',
      type: 'SSH_KEY_PAIR',
      attributes: { private_key: PRIVATE_KEY, public_key: 'ssh-ed25519 AAAAC3Nza' },
    });
    const row = await forCredential(keyPair);
    expect(row['peer_status']).toBe('HOST_NOT_REPORTED');
    expect(row['peer_host']).toBeNull();
    expect(row['peer_port']).toBeNull();
    // The credential was reached, so it is still identified.
    expect(row['credential_id']).toBe(7);
    expect(row['credential_name']).toBe('replication-key');
  });

  it('reports attributes it cannot read at all as host-not-reported', async () => {
    for (const attributes of [undefined, null, 'backup.example.net', ['backup.example.net']]) {
      const row = await forCredential(credential({ attributes }));
      expect(row['peer_status']).toBe('HOST_NOT_REPORTED');
      expect(row['peer_host']).toBeNull();
      expect(row['peer_port']).toBeNull();
    }
    // A record naming no host, or one this tool cannot read as a host.
    for (const host of [undefined, null, '', 42]) {
      const row = await forCredential(credential({ attributes: { host, port: 2222 } }));
      expect(row['peer_status']).toBe('HOST_NOT_REPORTED');
      expect(row['peer_host']).toBeNull();
      // The port is a fact the credential recorded; it is reported either way.
      expect(row['peer_port']).toBe(2222);
    }
  });

  it('reports a port only where the credential records one, and asserts no default', async () => {
    const ports = async (port: unknown): Promise<unknown> =>
      (await forCredential(credential({ attributes: { host: 'backup.example.net', port } })))[
        'peer_port'
      ];
    expect(await ports(2222)).toBe(2222);
    expect(await ports(22)).toBe(22);
    // Null is "the credential records no port", never "the port is 22".
    expect(await ports(undefined)).toBeNull();
    expect(await ports(null)).toBeNull();
    expect(await ports('2222')).toBeNull();
    expect(await ports(Number.NaN)).toBeNull();
  });

  it('identifies a credential whose own id it cannot read, without inventing one', async () => {
    const row = await forCredential(credential({ id: undefined }));
    expect(row['peer_status']).toBe('NAMED');
    expect(row['peer_host']).toBe('backup.example.net');
    expect(row['credential_id']).toBeNull();
    expect(row['credential_name']).toBe('backup-node');
  });

  it('never matches a task to a credential row whose id it could not read', async () => {
    // Such a row can never be the answer to a lookup by id, and keeping it
    // under a substitute key would name the wrong peer.
    const row = await forCredential(7, [
      'not a credential row',
      credential({ id: undefined }),
      credential({ id: '7' }),
    ]);
    expect(row['peer_status']).toBe('CREDENTIAL_MISSING');
    expect(row['peer_host']).toBeNull();
  });

  it('returns no key material under any input', async () => {
    // Both arms of the credential's attributes union, both reached: one
    // embedded in the task and one joined by id, each carrying a private key.
    const { result } = await answer(
      [
        task({
          id: 1,
          ssh_credentials: credential({
            attributes: {
              host: 'backup.example.net',
              port: 2222,
              private_key: PRIVATE_KEY,
              public_key: 'ssh-ed25519 AAAAC3Nza',
              remote_host_key: 'ssh-ed25519 AAAAC3NzaRemote',
              password: 'hunter2',
            },
          }),
        }),
        task({ id: 2, ssh_credentials: 9 }),
      ],
      [
        credential({
          id: 9,
          attributes: { host: 'offsite.example.net', private_key: PRIVATE_KEY },
        }),
      ],
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(serialized).not.toContain('private_key');
    expect(serialized).not.toContain('public_key');
    expect(serialized).not.toContain('remote_host_key');
    expect(serialized).not.toContain('hunter2');
    // Reached, in both shapes: the hosts are reported and only the hosts.
    const reported = result['tasks'] as Record<string, unknown>[];
    expect(reported.map((row) => row['peer_host'])).toEqual([
      'backup.example.net',
      'offsite.example.net',
    ]);
  });

  it('refuses a source dataset list it could not read in full, rather than shortening it', async () => {
    const sources = async (value: unknown): Promise<unknown> =>
      (await rows([task({ source_datasets: value })]))[0]['source_datasets'];
    expect(await sources(['tank/media', 'tank/docs'])).toEqual(['tank/media', 'tank/docs']);
    // A list one name short would say that dataset is not replicated to this
    // peer, which is the claim this tool is asked to answer.
    expect(await sources(['tank/media', 7])).toBeNull();
    expect(await sources(['tank/media', ''])).toBeNull();
    expect(await sources(undefined)).toBeNull();
    expect(await sources('tank/media')).toBeNull();
    // An empty list is a different answer and is returned as itself.
    expect(await sources([])).toEqual([]);
  });

  it('reports a task field it could not read as null rather than omitting it', async () => {
    const [row] = await rows([
      task({ id: undefined, name: '', direction: null, target_dataset: 42, transport: undefined }),
    ]);
    expect(row).toEqual(
      expect.objectContaining({
        id: null,
        name: null,
        direction: null,
        transport: null,
        target_dataset: null,
      }),
    );
  });

  it('names the peer of a pull task the same way it names a push task', async () => {
    const [pull] = await rows([
      task({ direction: 'PULL', source_datasets: ['remote/media'], target_dataset: 'tank/media' }),
    ]);
    expect(pull['direction']).toBe('PULL');
    expect(pull['peer_host']).toBe('backup.example.net');
    expect(pull['source_datasets']).toEqual(['remote/media']);
  });

  it('resolves each task independently across the shapes and failures in one listing', async () => {
    const { result } = await answer(
      [
        task({ id: 1 }),
        task({ id: 2, ssh_credentials: 9 }),
        task({ id: 3, ssh_credentials: 99 }),
        task({ id: 4, transport: 'LOCAL', ssh_credentials: null }),
        task({ id: 5, ssh_credentials: null }),
      ],
      [credential({ id: 9, name: 'offsite', attributes: { host: 'offsite.example.net' } })],
    );
    const reported = result['tasks'] as Record<string, unknown>[];
    expect(reported.map((row) => [row['id'], row['peer_status'], row['peer_host']])).toEqual([
      [1, 'NAMED', 'backup.example.net'],
      [2, 'NAMED', 'offsite.example.net'],
      [3, 'CREDENTIAL_MISSING', null],
      [4, 'LOCAL', null],
      [5, 'CREDENTIAL_NOT_REPORTED', null],
    ]);
  });
});

describe('replication_run', () => {
  /**
   * A replication task as `replication.query` answers with one, its SSH
   * credential embedded the way the pinned client declares it. `encryption_key`
   * is here so a plan that forwarded the row would be caught carrying it.
   */
  const task = {
    id: 3,
    name: 'nightly-to-backup',
    direction: 'PUSH',
    transport: 'SSH',
    enabled: true,
    source_datasets: ['tank/media', 'tank/docs'],
    target_dataset: 'backup/tank',
    recursive: true,
    retention_policy: 'SOURCE',
    lifetime_value: null,
    lifetime_unit: null,
    allow_from_scratch: false,
    encryption_key: 'SECRET-KEY-MATERIAL',
    ssh_credentials: {
      id: 2,
      name: 'backup-box',
      type: 'SSH_CREDENTIALS',
      attributes: { host: 'backup.example.net', port: 2222, private_key: 1 },
    },
    state: { state: 'FINISHED', datetime: { $date: 1756346400000 } },
  };

  /** A second task, to catch a filter that did not apply coming back as the table. */
  const otherTask = { ...task, id: 9, name: 'other-task' };

  /** A job as the client's tracking emits one. */
  const jobAt = (state: string, extra: Record<string, unknown> = {}) => ({
    id: 77,
    method: 'replication.run',
    state,
    result: null,
    error: null,
    time_finished: { $date: 1_756_000_000_000 },
    ...extra,
  });

  /**
   * A system listing `rows` for `replication.query` and `credentials` for
   * `keychaincredential.query`, starting a job through `callAndGetJobId` and
   * following it through `trackJob` — local for the reason
   * `snapshot-task-run.spec.ts` gives: a job is a stream, not one response.
   */
  function jobSystem(
    options: {
      rows?: unknown;
      credentials?: unknown;
      credentialsFail?: unknown;
      started?: Observable<number>;
      job?: Observable<unknown>;
    } = {},
  ): {
    ctx: ToolContext;
    query: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    track: ReturnType<typeof vi.fn>;
  } {
    const query = vi.fn((method: string) => {
      if (method === 'keychaincredential.query') {
        return 'credentialsFail' in options
          ? throwError(() => options.credentialsFail)
          : of(options.credentials ?? []);
      }
      return of(options.rows ?? [task]);
    });
    const start = vi.fn(() => options.started ?? of(77));
    const track = vi.fn(() => options.job ?? of(jobAt('SUCCESS')));
    const system = {
      name: 'nas',
      client: { api: { query, callAndGetJobId: start, trackJob: track } },
    } as unknown as SystemHandle;
    return { ctx: { system }, query, start, track };
  }

  const planStep = async (ctx: ToolContext, args: Record<string, unknown>): Promise<PlanStep> => {
    const steps = await replicationRun.plan(ctx, args);
    expect(steps).toHaveLength(1);
    return steps[0];
  };

  /** The plan's description for one task row. */
  const planText = async (row: Record<string, unknown> = task): Promise<string> =>
    (await planStep(jobSystem({ rows: [row] }).ctx, { id: 3 })).description;

  it('is a reversible mutating tool needing the full role, taking the id alone', () => {
    expect(replicationRun).toMatchObject({
      name: 'replication_run',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
    });
    const schema = replicationRun.inputSchema as { properties: object; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(['id']);
    expect(schema.required).toEqual(['id']);
  });

  it('says in its description that a run can destroy snapshots at the destination', () => {
    expect(replicationRun.description).toContain(
      'A RUN CAN DESTROY SNAPSHOTS AT THE DESTINATION, AND THE PLAN SAYS SO PLAINLY',
    );
    expect(replicationRun.description).toContain('THIS TOOL DOES NOT ENUMERATE WHAT A RUN WILL');
  });

  it('says in its description how a run still going is followed', () => {
    expect(replicationRun.description).toContain(
      'A RUN STILL GOING IS FOLLOWED BY THAT `job_id`, WHICH MATCHES `id` IN `tasks_recent_runs`',
    );
    expect(replicationRun.description).toContain('`task_id` in `replication_status`');
  });

  describe('normalizeArgs', () => {
    it('keeps the id and drops anything else', () => {
      expect(replicationRun.normalizeArgs?.({ id: 3, systems: 'all' })).toEqual({ id: 3 });
    });

    it.each([
      ['a missing id', {}],
      ['an id that is not a number', { id: '3' }],
      ['an id that is not whole', { id: 3.5 }],
    ])('rejects %s', (_name, args) => {
      expect(() => replicationRun.normalizeArgs?.(args)).toThrow('"id" is required');
    });
  });

  describe('plan', () => {
    it('names one call: the job, with the params it will run with', async () => {
      const step = await planStep(jobSystem().ctx, { id: 3 });
      expect(step.method).toBe('replication.run');
      expect(step.params).toEqual([3]);
    });

    it('names the task, what it replicates and where it sends it', async () => {
      const text = await planText();
      expect(text).toContain('Run the replication task "nightly-to-backup" (id 3) now.');
      expect(text).toContain(
        'It sends "tank/media", "tank/docs" from this system to "backup/tank" on host ' +
          '"backup.example.net" port 2222, over `SSH`.',
      );
    });

    it('states a name and a target the system reported nothing for as exactly that', async () => {
      const text = await planText({ ...task, name: undefined, target_dataset: null });
      expect(text).toContain('Run the replication task (the system reported none) (id 3) now.');
      expect(text).toContain('to (the system reported none) on host');
    });

    it('names the pulling end the other way round', async () => {
      expect(await planText({ ...task, direction: 'PULL' })).toContain(
        'It pulls "tank/media", "tank/docs" from host "backup.example.net" port 2222 into ' +
          '"backup/tank" on this system, over `SSH`.',
      );
    });

    it('does not guess a direction it could not read', async () => {
      const text = await planText({ ...task, direction: undefined });
      expect(text).toContain(
        'Its direction could not be read, so which end holds "tank/media", "tank/docs" and ' +
          'which holds "backup/tank" is not established here',
      );
      expect(text).not.toContain('It sends');
    });

    it('names a local task as replicating within this system', async () => {
      expect(await planText({ ...task, transport: 'LOCAL', ssh_credentials: null })).toContain(
        'It replicates "tank/media", "tank/docs" to "backup/tank", both on this system ' +
          '(transport `LOCAL`).',
      );
    });

    it('states sources and a transport it could not read as exactly that', async () => {
      const text = await planText({ ...task, source_datasets: ['tank/media', 7], transport: 5 });
      expect(text).toContain('It sends source datasets this tool could not read from this system');
      expect(text).toContain('over a transport the system did not report.');
    });

    it('looks up a credential named by id alone, as replication_topology does', async () => {
      const { ctx, query } = jobSystem({
        rows: [{ ...task, ssh_credentials: 2 }],
        credentials: [{ id: 2, name: 'backup-box', attributes: { host: 'backup.example.net' } }],
      });
      expect((await planStep(ctx, { id: 3 })).description).toContain(
        'to "backup/tank" on host "backup.example.net", over `SSH`.',
      );
      expect(query).toHaveBeenCalledWith('keychaincredential.query');
    });

    it('names the peer status where the credential lookup fails, rather than failing', async () => {
      const { ctx } = jobSystem({
        rows: [{ ...task, ssh_credentials: 2 }],
        credentialsFail: new Error('keychain unavailable'),
      });
      expect((await planStep(ctx, { id: 3 })).description).toContain(
        'on a peer this tool could not name (`peer_status` CREDENTIAL_UNREADABLE, as ' +
          '`replication_topology` reports it)',
      );
    });

    it('reads no credential where the row already carries it', async () => {
      const { ctx, query } = jobSystem();
      await planStep(ctx, { id: 3 });
      expect(query).not.toHaveBeenCalledWith('keychaincredential.query');
    });

    it.each([
      [true, 'It replicates those datasets AND THEIR CHILDREN.'],
      [false, 'It replicates those datasets only, not their children.'],
      ['yes', "Whether it also replicates those datasets' children could not be read"],
    ])('states recursion %s', async (recursive, sentence) => {
      expect(await planText({ ...task, recursive })).toContain(sentence);
    });

    it('says a SOURCE policy can destroy what the source no longer has', async () => {
      expect(await planText()).toContain(
        'Its retention policy is `SOURCE`: snapshots at the destination that no longer exist ' +
          'at the source CAN BE DESTROYED by this run.',
      );
    });

    it('states a CUSTOM lifetime as the task records it', async () => {
      expect(
        await planText({
          ...task,
          retention_policy: 'CUSTOM',
          lifetime_value: 2,
          lifetime_unit: 'WEEK',
        }),
      ).toContain(
        'Its retention policy is `CUSTOM`, 2 WEEK: snapshots at the destination older than ' +
          'that CAN BE DESTROYED by this run. Any per-schedule lifetimes the task also records ' +
          'are not read here.',
      );
    });

    it('still warns where a CUSTOM lifetime could not be read', async () => {
      expect(await planText({ ...task, retention_policy: 'CUSTOM' })).toContain(
        'Its retention policy is `CUSTOM`, with a lifetime this tool could not read: snapshots ' +
          'at the destination CAN BE DESTROYED by this run',
      );
    });

    it('says a NONE policy applies no retention', async () => {
      expect(await planText({ ...task, retention_policy: 'NONE' })).toContain(
        'Its retention policy is `NONE`, so this run applies no retention at the destination.',
      );
    });

    it.each([
      ['unreadable', undefined, 'Its retention policy could not be read'],
      ['unknown', 'KEEP_ODD', 'Its retention policy is `KEEP_ODD`, which this tool does not recognise'],
    ])('never reads an %s policy as harmless', async (_name, retention_policy, opening) => {
      expect(await planText({ ...task, retention_policy })).toContain(
        `${opening}, so whether this run destroys snapshots at the destination is NOT ` +
          'established — which is not the same as it destroying none.',
      );
    });

    it.each([
      [true, 'It ALLOWS REPLICATION FROM SCRATCH'],
      [false, "It does not allow replication from scratch, so it does not destroy the destination's"],
      [undefined, 'could not be read, so that is NOT ruled out.'],
    ])('states replication from scratch %s', async (allow_from_scratch, sentence) => {
      expect(await planText({ ...task, allow_from_scratch })).toContain(sentence);
    });

    it('puts what the run can destroy on the card (truenas-mcp#71)', async () => {
      const caution = async (row: Record<string, unknown>) =>
        (await planStep(jobSystem({ rows: [row] }).ctx, { id: 3 })).caution;
      expect(await caution(task)).toBe(
        'Can destroy snapshots at the destination under its retention policy',
      );
      expect(await caution({ ...task, allow_from_scratch: true })).toBe(
        'Can destroy every snapshot at the destination where it shares none with the source',
      );
      expect(await caution({ ...task, retention_policy: 'NONE' })).toBeUndefined();
    });

    it('says where its account of the destruction comes from, and that it enumerates nothing', async () => {
      const text = await planText();
      expect(text).toContain('READ FROM THE TRUENAS IMPLEMENTATION');
      expect(text).toContain('THIS PLAN DOES NOT SAY WHICH SNAPSHOTS WILL BE DESTROYED');
    });

    it('carries nothing of the row it was not asked to', async () => {
      const text = await planText();
      expect(text).not.toContain('SECRET-KEY-MATERIAL');
    });

    it('says the job is followed for a bounded time and then left running', async () => {
      const text = await planText();
      expect(text).toContain('for at most 30 seconds');
      expect(text).toContain('core.get_jobs');
      expect(text).toContain('The run continues after that whether or not it has finished.');
    });

    it('says the task was enabled when the plan was made', async () => {
      expect(await planText()).toContain('The task was enabled when this plan was made.');
    });

    it('fails, naming the task and the tool that switches it on, where it is disabled', async () => {
      const { ctx } = jobSystem({ rows: [{ ...task, enabled: false }] });
      await expect(replicationRun.plan(ctx, { id: 3 })).rejects.toThrow(
        'The replication task with id 3 on this system is disabled, and the middleware refuses ' +
          'to run a disabled task — switch it on with `scheduled_task_set_enabled` with `kind` ' +
          '`replication` first',
      );
    });

    it('does not read an unreadable enabled as a disabled task', async () => {
      expect(await planText({ ...task, enabled: undefined })).toContain(
        'Whether the task is enabled could not be read, and the middleware REFUSES to run a ' +
          'disabled task — so this call may be rejected',
      );
    });

    it('filters the read by id and finds the task by id in the response', async () => {
      const { ctx, query } = jobSystem({ rows: [otherTask, task] });
      expect((await planStep(ctx, { id: 3 })).description).toContain('"nightly-to-backup"');
      expect(query).toHaveBeenCalledWith('replication.query', [['id', '=', 3]]);
    });

    it('fails when the read lists no task with that id, naming the listing tool', async () => {
      const { ctx } = jobSystem({ rows: [otherTask] });
      await expect(replicationRun.plan(ctx, { id: 3 })).rejects.toThrow(
        'No replication task with id 3 on this system — the ids this tool takes come from ' +
          '`replication_status`',
      );
    });

    it('starts nothing', async () => {
      const { ctx, start } = jobSystem();
      await planStep(ctx, { id: 3 });
      expect(start).not.toHaveBeenCalled();
    });
  });

  describe('execute', () => {
    it('starts the job with the params the plan named and follows the correlated id', async () => {
      const { ctx, start, track, query } = jobSystem();
      await replicationRun.execute(ctx, { id: 3 });
      expect(start).toHaveBeenCalledWith('replication.run', [3]);
      expect(track).toHaveBeenCalledWith(77);
      expect(query).not.toHaveBeenCalled();
    });

    it('reports a run that succeeded, with its id and the bound that applied', async () => {
      const { ctx } = jobSystem({ job: of(jobAt('RUNNING'), jobAt('SUCCESS')) });
      expect(await replicationRun.execute(ctx, { id: 3 })).toEqual({
        task_id: 3,
        job_id: 77,
        watched_seconds: 30,
        ended: true,
        succeeded: true,
        state: 'SUCCESS',
        error: null,
        finished_at: '2025-08-24T01:46:40.000Z',
        watch_error: null,
      });
    });

    it('reports a failed job as a failure from its state', async () => {
      const { ctx } = jobSystem({ job: of(jobAt('FAILED', { error: 'target is busy' })) });
      expect(await replicationRun.execute(ctx, { id: 3 })).toMatchObject({
        ended: true,
        succeeded: false,
        state: 'FAILED',
        error: 'target is busy',
      });
    });

    it('reports a run still going when the watch runs out, with its job id', async () => {
      vi.useFakeTimers();
      try {
        const { ctx } = jobSystem({ job: concat(of(jobAt('RUNNING')), NEVER) });
        const pending = replicationRun.execute(ctx, { id: 3 });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await pending).toMatchObject({
          job_id: 77,
          ended: false,
          succeeded: null,
          state: 'RUNNING',
          finished_at: null,
          // The bound running out is not a dropped watch.
          watch_error: null,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the job id when following the job fails after it was named', async () => {
      const { ctx } = jobSystem({ job: throwError(() => new Error('connection dropped')) });
      expect(await replicationRun.execute(ctx, { id: 3 })).toMatchObject({
        job_id: 77,
        ended: false,
        succeeded: null,
        watch_error: 'connection dropped',
      });
    });

    it('establishes nothing from a job it never saw', async () => {
      const { ctx } = jobSystem({ started: EMPTY });
      expect(await replicationRun.execute(ctx, { id: 3 })).toMatchObject({
        job_id: null,
        ended: false,
        succeeded: null,
        state: null,
      });
    });

    it('lets a rejected call fail, since there is then no run to report on', async () => {
      const { ctx } = jobSystem({ started: throwError(() => new Error('Task is not enabled')) });
      await expect(replicationRun.execute(ctx, { id: 3 })).rejects.toThrow('Task is not enabled');
    });

    it('rejects arguments it cannot read before making any call', async () => {
      const { ctx, start } = jobSystem();
      await expect(replicationRun.execute(ctx, { id: 'three' })).rejects.toThrow('"id" is required');
      expect(start).not.toHaveBeenCalled();
    });
  });
});
