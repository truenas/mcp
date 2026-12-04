import type { TrueNasApiClient } from '@truenas/api-client';
import { combineLatest, filter, firstValueFrom, map, of, timeout } from 'rxjs';
import { ApiSurface } from '@/catalog/tool';

/** How long after one reconnect attempt a system that is still down is tried again. */
export const RECONNECT_INTERVAL_MS = 30_000;

/** How long one reconnect attempt may take before it counts as failed. */
export const RECONNECT_TIMEOUT_MS = 10_000;

type Client = TrueNasApiClient<ApiSurface>;

/**
 * Whether a connected client has lost its session: the socket is down, or it
 * reopened and the system has not taken the login again. Read from the
 * client's own state, so a healthy system costs no request. A client that
 * exposes no connection state, as the specs' plain doubles do not, is taken
 * as connected.
 */
export function connectionLost(client: Client): boolean {
  const connection = client.connection as Client['connection'] | undefined;
  if (connection?.opened === undefined) return false;
  return !connection.opened.getValue() || !client.authenticated;
}

/**
 * Waits up to `ms` for a client that lost its session to have it back. The
 * client reopens the socket and logs in again on its own (and
 * `keepAuthenticated` repeats a rejected login), so this only watches.
 */
export function recovered(client: Client, ms: number): Promise<boolean> {
  return firstValueFrom(
    combineLatest([client.connection.opened, client.authenticator.authenticated$]).pipe(
      filter(([open, authenticated]) => open && authenticated),
      map(() => true),
      timeout({ first: ms, with: () => of(false) }),
    ),
  );
}

/** Why a client that lost its session did not get it back within `ms`. */
export function lostReason(client: Client, ms: number): string {
  const seconds = ms / 1000;
  if (client.connection.opened.getValue()) {
    return (
      `the connection came back but the system did not accept the login again within ${seconds}s — ` +
      'check that the API key still exists and has not been revoked or expired'
    );
  }
  const last = client.connection.lastErrorMessage.getValue();
  return (
    `the connection was lost and did not come back within ${seconds}s` +
    (last === null ? '' : ` (${last})`) +
    ' — check that the system is up, and the network between here and it'
  );
}

/**
 * Settles with `work`, or rejects once `ms` pass first. Whatever `work`
 * resolves with after that is handed to `discard`, so a connection that
 * arrives late is closed rather than leaked.
 */
export function within<T>(work: Promise<T>, ms: number, discard: (late: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(new Error(`connecting did not finish within ${ms / 1000}s`));
    }, ms);
    work.then(
      (value) => {
        if (late) {
          discard(value);
          return;
        }
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
