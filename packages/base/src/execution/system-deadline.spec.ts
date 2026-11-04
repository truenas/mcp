import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrueNasApiClient } from '@truenas/api-client';
import { defer, firstValueFrom, NEVER, Observable, of, Subject, switchMap, timer, toArray, map } from 'rxjs';
import { SystemHandle } from '@/catalog/tool';
import { CALL_CEILING_MS, guardSystem, RESPONSE_DEADLINE_MS } from '@/execution/system-deadline';

/**
 * A request as the client makes one: queued on subscribe, and taken out of
 * the queue on unsubscribe, which is what keeps it from being sent once a
 * socket reopens.
 */
function queueingApi() {
  const queued = new Set<Subject<unknown>>();
  const made: string[] = [];
  const request = (method: string) =>
    new Observable<unknown>((subscriber) => {
      made.push(method);
      const reply = new Subject<unknown>();
      queued.add(reply);
      const subscription = reply.subscribe(subscriber);
      return () => {
        queued.delete(reply);
        subscription.unsubscribe();
      };
    });
  return { queued, made, request };
}

function handleWith(client: object): SystemHandle {
  return { name: 'nas', client: client as unknown as TrueNasApiClient };
}

describe('guardSystem', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('withdraws a queued request and makes no later one once a request goes unanswered', async () => {
    const fake = queueingApi();
    const guard = guardSystem(handleWith({ api: { call: fake.request } }));
    const { api } = guard.system.client;

    const read = firstValueFrom(api.call('system.info'));
    const stillWaiting = firstValueFrom(api.call('pool.query'));
    const readFailed = expect(read).rejects.toThrow(
      'System "nas" did not respond: a request went unanswered for 30 seconds',
    );
    const waitingEnded = expect(stillWaiting).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(RESPONSE_DEADLINE_MS);
    await readFailed;
    await waitingEnded;

    expect(guard.reason()).toBe('a request went unanswered for 30 seconds');
    expect(fake.queued.size).toBe(0);

    await expect(firstValueFrom(api.call('pool.snapshot.create', [{ dataset: 'tank', name: 'x' }]))).rejects.toThrow();
    expect(fake.made).toEqual(['system.info', 'pool.query']);
    guard.release();
  });

  it('leaves a system that answers inside the deadline alone', async () => {
    const guard = guardSystem(
      handleWith({ api: { call: () => timer(RESPONSE_DEADLINE_MS - 1).pipe(map(() => 'late but here')) } }),
    );
    const read = firstValueFrom(guard.system.client.api.call('system.info'));
    await vi.advanceTimersByTimeAsync(RESPONSE_DEADLINE_MS - 1);
    await expect(read).resolves.toBe('late but here');
    expect(guard.reason()).toBeNull();
    guard.release();
  });

  it('does not time a stream that may stay quiet, and ends it at the ceiling', async () => {
    const fake = queueingApi();
    const guard = guardSystem(handleWith({ api: { trackJob: fake.request } }));
    let tracking = 'running';
    guard.system.client.api.trackJob(7).subscribe({ complete: () => (tracking = 'ended') });

    await vi.advanceTimersByTimeAsync(RESPONSE_DEADLINE_MS * 2);
    expect(guard.reason()).toBeNull();
    expect(tracking).toBe('running');

    await vi.advanceTimersByTimeAsync(CALL_CEILING_MS);
    await guard.expired;
    expect(guard.reason()).toBe('its part of this call did not finish within 120 seconds');
    expect(tracking).toBe('ended');
    expect(fake.queued.size).toBe(0);
  });

  it('lets a composed operation already started finish its later stage after giving up', async () => {
    const fake = queueingApi();
    // The shape of a v26+ restart: a stop, then a start dialled only once the stop has finished.
    const containerRestart = () =>
      fake.request('container.stop').pipe(
        toArray(),
        switchMap(() => defer(() => fake.request('container.start'))),
      );
    const guard = guardSystem(handleWith({ api: { call: fake.request }, ops: { containerRestart } }));
    const { api, ops } = guard.system.client;
    let restart = 'running';
    ops.containerRestart('c1', { force: false }).subscribe({ complete: () => (restart = 'ended') });
    const read = firstValueFrom(api.call('system.info')).catch(() => 'failed');

    await vi.advanceTimersByTimeAsync(RESPONSE_DEADLINE_MS);
    await expect(read).resolves.toBe('failed');
    expect(guard.reason()).not.toBeNull();

    const [stop] = fake.queued;
    stop.complete();
    expect(fake.made).toEqual(['container.stop', 'system.info', 'container.start']);
    expect(restart).toBe('running');
    guard.release();
  });

  it('times the single-reply ops reads, and makes no operation once given up', async () => {
    const fake = queueingApi();
    const guard = guardSystem(handleWith({ ops: { containerQuery: fake.request, containerStop: fake.request } }));
    const { ops } = guard.system.client;
    const read = expect(firstValueFrom(ops.containerQuery())).rejects.toThrow(/did not respond/);
    await vi.advanceTimersByTimeAsync(RESPONSE_DEADLINE_MS);
    await read;

    let stop = 'running';
    ops.containerStop('c1', { force: false }).subscribe({ complete: () => (stop = 'ended') });
    expect(stop).toBe('ended');
    expect(fake.made).toHaveLength(1);
    guard.release();
  });

  it('stops the ceiling on release and leaves running streams alone', async () => {
    const fake = queueingApi();
    const guard = guardSystem(handleWith({ ops: { containerRestart: fake.request } }));
    guard.system.client.ops.containerRestart('c1', { force: false }).subscribe();
    guard.release();
    await vi.advanceTimersByTimeAsync(CALL_CEILING_MS);
    expect(guard.reason()).toBeNull();
    expect(fake.queued.size).toBe(1);
  });

  it('passes through what is not a request', async () => {
    const connection = { hostname$: of('nas.local') };
    const guard = guardSystem(
      handleWith({
        api: { label: 'api', describe: (name: string) => `method ${name}` },
        connection,
        ops: undefined,
      }),
    );
    const client = guard.system.client as unknown as Record<string, unknown>;
    const api = client['api'] as { label: string; describe: (name: string) => string };
    expect(api.label).toBe('api');
    expect(api.describe('x')).toBe('method x');
    expect(client['connection']).toBe(connection);
    expect(client['ops']).toBeUndefined();
    guard.release();
  });

  it('keeps the rest of the handle', () => {
    const files = { read: vi.fn() };
    const guard = guardSystem({ ...handleWith({ api: {} }), files } as unknown as SystemHandle);
    expect(guard.system.name).toBe('nas');
    expect(guard.system.files).toBe(files);
    guard.release();
  });

  it('times every single-reply verb, not only call', async () => {
    const guard = guardSystem(handleWith({ api: { query: () => NEVER } }));
    const read = firstValueFrom(guard.system.client.api.query('pool.query'));
    const failed = expect(read).rejects.toThrow(/did not respond/);
    await vi.advanceTimersByTimeAsync(RESPONSE_DEADLINE_MS);
    await failed;
    guard.release();
  });
});
