import { createTrueNasClient, type TrueNasApiClient } from '@truenas/api-client';
import {
  catchError,
  distinctUntilChanged,
  EMPTY,
  exhaustMap,
  firstValueFrom,
  of,
  switchMap,
  takeUntil,
  timer,
} from 'rxjs';
import { ApiSurface, SystemHandle } from '@/catalog/tool';
import {
  CredentialProvider,
  FileContentReader,
  FileTransferer,
  SystemSpec,
  VmConsoleAttacher,
} from '@/interfaces';
import { connectFailureReason, hostProblem } from '@/registry/connect-failure';
import {
  connectionLost,
  lostReason,
  RECONNECT_INTERVAL_MS,
  RECONNECT_TIMEOUT_MS,
  recovered,
  within,
} from '@/registry/reconnect';

/** How a tool call addresses systems: one name, a list of names, or `all`. */
export type SystemSelector = string | string[] | undefined;

/** Rejects names the registry cannot accept; shared by add() and the pre-connect validation. */
export function assertValidSystemName(name: string): void {
  if (name === 'all') {
    throw new Error('"all" is a reserved system name (the fan-out wildcard)');
  }
}

/**
 * A configured system that is not connected: it failed to connect or
 * authenticate, or lost its connection and did not get it back. `reason`
 * never carries the system's credential.
 */
export interface UnavailableSystem {
  name: string;
  reason: string;
  /** When connecting it was last tried, in epoch milliseconds. */
  triedAt: number;
  /** From when a call to it tries again, or null where nothing can reconnect it. */
  retryAt: number | null;
}

/** What a selector resolves to: a connected system, or one that is not. */
export type ResolvedSystem = SystemHandle | UnavailableSystem;

export function isUnavailable(system: ResolvedSystem): system is UnavailableSystem {
  return 'reason' in system;
}

/** The error a call aimed at an unavailable system answers with. */
export function unavailableMessage(system: UnavailableSystem): string {
  const tried = new Date(system.triedAt).toISOString();
  return (
    `System "${system.name}" is not connected: ${system.reason}. Nothing was sent to it. ` +
    (system.retryAt === null
      ? `Connecting it was last tried at ${tried}, and nothing tries again.`
      : `Connecting it was last tried at ${tried}; a call to it from ` +
        `${new Date(system.retryAt).toISOString()} on tries again.`)
  );
}

/**
 * Connects an unavailable system afresh, its side channels included. Rejects
 * with an Error whose message is the reason, without the credential. The
 * registry gives up on it after {@link RECONNECT_TIMEOUT_MS} and closes a
 * handle that arrives later.
 */
export type Reconnect = () => Promise<SystemHandle>;

/** Holds 1..N named systems, each with its own client and credentials and no shared state. */
export class SystemRegistry {
  private systems = new Map<string, ResolvedSystem>();
  private reconnectors = new Map<string, Reconnect>();
  /** The last failed wait on a connected system's client, by name, while it stays down. */
  private lost = new Map<string, UnavailableSystem>();
  private attempts = new Map<string, Promise<ResolvedSystem>>();

  add(handle: SystemHandle): void {
    this.register(handle);
  }

  /**
   * Keeps a system that failed to connect addressable, so calls to it say why,
   * and with `reconnect`, so a later call can connect it.
   */
  addUnavailable(
    system: { name: string; reason: string },
    reconnect?: Reconnect,
  ): UnavailableSystem {
    const triedAt = Date.now();
    const entry: UnavailableSystem = {
      name: system.name,
      reason: system.reason,
      triedAt,
      retryAt: reconnect === undefined ? null : triedAt + RECONNECT_INTERVAL_MS,
    };
    this.register(entry);
    if (reconnect !== undefined) this.reconnectors.set(system.name, reconnect);
    return entry;
  }

  private register(entry: ResolvedSystem): void {
    assertValidSystemName(entry.name);
    if (this.systems.has(entry.name)) {
      throw new Error(`System "${entry.name}" is already registered`);
    }
    this.systems.set(entry.name, entry);
  }

  /** A connected system's handle; throws for an unknown or unavailable one. */
  get(name: string): SystemHandle {
    const entry = this.systems.get(name);
    if (!entry) {
      throw new Error(
        `Unknown system "${name}" — registered systems: ${this.names().join(', ') || '(none)'}`,
      );
    }
    if (isUnavailable(entry)) {
      throw new Error(unavailableMessage(entry));
    }
    return entry;
  }

  /** Every registered system, connected or not. */
  names(): string[] {
    return [...this.systems.keys()];
  }

  /** Every system not connected when it was last tried. */
  unavailable(): UnavailableSystem[] {
    return [...this.systems.values()]
      .map((entry) => (isUnavailable(entry) ? entry : this.lost.get(entry.name)))
      .filter((entry) => entry !== undefined);
  }

  /**
   * Brings resolved targets up to date before a call. A connected system is
   * answered as it is, from its client's own state. One that is not (it failed
   * to connect, or lost its connection) is tried again at most once every
   * {@link RECONNECT_INTERVAL_MS}, for at most {@link RECONNECT_TIMEOUT_MS};
   * inside that window, its last failure answers without trying. A system
   * that never connected is connected afresh; one that lost its connection is
   * waited for, since its client reconnects on its own. Calls arriving during
   * an attempt share it. Still down, a system is answered as unavailable.
   */
  async reconnect(targets: ResolvedSystem[]): Promise<ResolvedSystem[]> {
    return Promise.all(targets.map((target) => this.current(target)));
  }

  private current(target: ResolvedSystem): Promise<ResolvedSystem> {
    const entry = this.systems.get(target.name) ?? target;
    if (!isUnavailable(entry) && !connectionLost(entry.client)) {
      this.lost.delete(entry.name);
      return Promise.resolve(entry);
    }
    const pending = this.attempts.get(entry.name);
    if (pending !== undefined) return pending;
    const last = isUnavailable(entry) ? entry : this.lost.get(entry.name);
    if (last !== undefined && (last.retryAt === null || Date.now() < last.retryAt)) {
      return Promise.resolve(last);
    }
    const attempt = (isUnavailable(entry) ? this.connectAgain(entry) : this.awaitRecovery(entry))
      .finally(() => this.attempts.delete(entry.name));
    this.attempts.set(entry.name, attempt);
    return attempt;
  }

  /** Connects a system that never connected, replacing its entry with the outcome. */
  private async connectAgain(entry: UnavailableSystem): Promise<ResolvedSystem> {
    // current() reaches here only where retryAt is set, which only a reconnector does.
    const reconnect = this.reconnectors.get(entry.name) as Reconnect;
    const triedAt = Date.now();
    let next: ResolvedSystem;
    try {
      next = await within(reconnect(), RECONNECT_TIMEOUT_MS, closeHandle);
    } catch (error) {
      next = {
        name: entry.name,
        reason: error instanceof Error ? error.message : String(error),
        triedAt,
        retryAt: triedAt + RECONNECT_INTERVAL_MS,
      };
    }
    if (this.systems.get(entry.name) !== entry) {
      // Closed, or replaced, while connecting: nothing will use this outcome.
      if (!isUnavailable(next)) closeHandle(next);
      return entry;
    }
    this.systems.set(entry.name, next);
    return next;
  }

  /** Waits for a connected system's client to get its session back. */
  private async awaitRecovery(handle: SystemHandle): Promise<ResolvedSystem> {
    const triedAt = Date.now();
    if (await recovered(handle.client, RECONNECT_TIMEOUT_MS)) {
      this.lost.delete(handle.name);
      return handle;
    }
    const down: UnavailableSystem = {
      name: handle.name,
      reason: lostReason(handle.client, RECONNECT_TIMEOUT_MS),
      triedAt,
      retryAt: triedAt + RECONNECT_INTERVAL_MS,
    };
    if (this.systems.get(handle.name) === handle) this.lost.set(handle.name, down);
    return down;
  }

  /**
   * Resolves a tool call's `systems` argument, straight from the LLM, to
   * registry entries. May be omitted with one system registered. Never
   * resolves to zero systems. An unavailable system resolves like any other,
   * so a fan-out reports it rather than leaving it out.
   */
  resolve(selector: unknown): ResolvedSystem[] {
    if (
      selector !== undefined &&
      typeof selector !== 'string' &&
      !(Array.isArray(selector) && selector.every((name) => typeof name === 'string'))
    ) {
      throw new Error(
        `Invalid "systems" value ${JSON.stringify(selector)} — ` +
          'must be a system name, a list of names, or "all"',
      );
    }
    if (this.systems.size === 0) {
      throw new Error('No systems are registered');
    }
    if (selector === undefined) {
      if (this.systems.size === 1) {
        return [...this.systems.values()];
      }
      throw new Error(
        `Multiple systems are registered (${this.names().join(', ')}); ` +
          'specify "systems" as a name, a list of names, or "all"',
      );
    }
    // LLMs emit ["all"] too, since the schema advertises both shapes.
    if (selector === 'all' || (Array.isArray(selector) && selector.includes('all'))) {
      return [...this.systems.values()];
    }
    // Deduped so `["a", "a"]` cannot execute a mutation twice on one system.
    const names = [...new Set(Array.isArray(selector) ? selector : [selector])];
    if (names.length === 0) {
      throw new Error('"systems" must name at least one system');
    }
    // get() is only reached to throw its unknown-system error.
    return names.map((name) => this.systems.get(name) ?? this.get(name));
  }

  /** Closes every client. One throwing close() never prevents closing the rest. */
  closeAll(): void {
    const errors: unknown[] = [];
    for (const entry of this.systems.values()) {
      if (isUnavailable(entry)) {
        continue;
      }
      try {
        entry.consoles?.kept?.stopAll();
        entry.client.close();
      } catch (error) {
        errors.push(error);
      }
    }
    this.systems.clear();
    this.reconnectors.clear();
    this.lost.clear();
    if (errors.length > 0) {
      throw new AggregateError(errors, `Failed to close ${errors.length} client(s)`);
    }
  }
}

/** Creates a connected, authenticated client for one spec. Injectable for tests. */
export type ClientFactory = (spec: SystemSpec) => Promise<TrueNasApiClient<ApiSurface>>;

export const defaultClientFactory: ClientFactory = async (spec) => {
  const client = await createTrueNasClient<ApiSurface>({
    uuid: spec.uuid ?? spec.name,
    hostnames: spec.hostnames,
    enabled: true,
    systemName: spec.name,
  });
  try {
    const response = await firstValueFrom(
      client.authenticator.loginWithApiKey({ username: spec.username, key: spec.apiKey }),
    );
    // The authenticator only throws on AUTH_ERR; EXPIRED / OTP_REQUIRED /
    // REDIRECT resolve normally and must not count as authenticated.
    if (String(response.response_type) !== 'SUCCESS') {
      throw new Error(`Authentication failed (${response.response_type})`);
    }
  } catch (error) {
    client.close();
    throw error;
  }
  keepAuthenticated(client, spec);
  return client;
};

/** How long a reopened socket is left to the client's own relogin. */
const RELOGIN_GRACE_MS = 5_000;
/** How often a session still unauthenticated on an open socket logs in again. */
const RELOGIN_INTERVAL_MS = 30_000;

/**
 * Logs in again while the socket is open and the session is not authenticated,
 * until it is, or the socket closes, or the client is closed.
 *
 * The client relogs once when a socket reopens and swallows a rejection, so a
 * system that refuses that login while still starting after a reboot would
 * otherwise answer every later call `ENOTAUTHENTICATED`.
 */
function keepAuthenticated(client: TrueNasApiClient<ApiSurface>, spec: SystemSpec): void {
  const { connection, authenticator } = client;
  connection.opened$
    .pipe(
      switchMap((open) => (open ? authenticator.authenticated$ : of(true))),
      distinctUntilChanged(),
      switchMap((authenticated) =>
        authenticated
          ? EMPTY
          : timer(RELOGIN_GRACE_MS, RELOGIN_INTERVAL_MS).pipe(
              exhaustMap(() =>
                authenticator
                  .loginWithApiKey({ username: spec.username, key: spec.apiKey })
                  .pipe(catchError(() => EMPTY)),
              ),
            ),
      ),
      takeUntil(connection.closeConnection),
    )
    .subscribe();
}

/** How a system is addressed, without the credential it is reached with. */
export type SystemTarget = Pick<SystemSpec, 'name' | 'hostnames'>;

/**
 * Builds the bounded-content seam for one connected system, or `undefined` to
 * leave it without one. Handed the hostnames and not the {@link SystemSpec},
 * so the content seam never holds the API key.
 */
export type ContentReaderFactory = (
  target: SystemTarget,
  client: TrueNasApiClient<ApiSurface>,
) => FileContentReader | undefined;

/**
 * Builds the VM console seam for one connected system, or `undefined` to leave
 * it without one. Like {@link ContentReaderFactory}, it never sees the API key.
 */
export type ConsoleFactory = (
  target: SystemTarget,
  client: TrueNasApiClient<ApiSurface>,
) => VmConsoleAttacher | undefined;

/**
 * Builds the file transfer seam for one connected system, or `undefined` to
 * leave it without one. Like {@link ContentReaderFactory}, it never sees the API key.
 */
export type FileTransfererFactory = (
  target: SystemTarget,
  client: TrueNasApiClient<ApiSurface>,
) => FileTransferer | undefined;

/**
 * Populates a registry from a {@link CredentialProvider}. Systems connect
 * concurrently; one failure aborts the whole call and closes the clients that
 * did connect.
 */
export async function connectSystems(
  registry: SystemRegistry,
  provider: CredentialProvider,
  clientFactory: ClientFactory = defaultClientFactory,
  contentReaderFactory?: ContentReaderFactory,
  consoleFactory?: ConsoleFactory,
  fileTransfererFactory?: FileTransfererFactory,
): Promise<void> {
  const specs = await provider.getSystems();
  validateSpecs(registry, specs);
  const results = await connectEach(specs, clientFactory, {
    contentReaderFactory,
    consoleFactory,
    fileTransfererFactory,
  });

  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length > 0) {
    for (const result of results) {
      if (result.status === 'fulfilled') {
        try {
          result.value.client.close();
        } catch {
          // Best-effort rollback: one throwing close must not leak the rest.
        }
      }
    }
    const reasons = results
      .map((result, i) =>
        result.status === 'rejected'
          ? `${specs[i].name}: ${connectFailureReason(specs[i], result.reason)}`
          : undefined,
      )
      .filter(Boolean);
    throw new Error(`Failed to connect: ${reasons.join('; ')}`);
  }

  for (const result of results) {
    if (result.status === 'fulfilled') {
      registry.add(result.value.handle);
    }
  }
}

/**
 * Like {@link connectSystems}, but a system that fails to connect is
 * registered as unavailable instead of aborting the rest, with what a later
 * call needs to connect it ({@link SystemRegistry.reconnect}). Answers the
 * systems that failed, in provider order.
 */
export async function connectAvailableSystems(
  registry: SystemRegistry,
  provider: CredentialProvider,
  clientFactory: ClientFactory = defaultClientFactory,
  contentReaderFactory?: ContentReaderFactory,
  consoleFactory?: ConsoleFactory,
  fileTransfererFactory?: FileTransfererFactory,
): Promise<UnavailableSystem[]> {
  const specs = await provider.getSystems();
  validateSpecs(registry, specs);
  const seams = { contentReaderFactory, consoleFactory, fileTransfererFactory };
  const results = await connectEach(specs, clientFactory, seams);
  const unavailable: UnavailableSystem[] = [];
  results.forEach((result, i) => {
    const spec = specs[i];
    if (result.status === 'fulfilled') {
      registry.add(result.value.handle);
    } else {
      const reason = connectFailureReason(spec, result.reason);
      unavailable.push(
        registry.addUnavailable({ name: spec.name, reason }, reconnectWith(spec, clientFactory, seams)),
      );
    }
  });
  return unavailable;
}

/** A fresh connect of one spec; the registry bounds it by {@link RECONNECT_TIMEOUT_MS}. */
function reconnectWith(spec: SystemSpec, clientFactory: ClientFactory, seams: SeamFactories): Reconnect {
  return async () => {
    try {
      return (await connectOne(spec, clientFactory, seams)).handle;
    } catch (error) {
      throw new Error(connectFailureReason(spec, error));
    }
  };
}

/** Best-effort: closing a client nothing will use must not throw into the caller. */
function closeHandle(handle: SystemHandle): void {
  try {
    handle.consoles?.kept?.stopAll();
    handle.client.close();
  } catch {
    // Nothing is left to report it to.
  }
}

/** Runs before anything connects, so registering cannot throw and leak connected clients. */
function validateSpecs(registry: SystemRegistry, specs: SystemSpec[]): void {
  const seen = new Set<string>(registry.names());
  for (const spec of specs) {
    assertValidSystemName(spec.name);
    if (seen.has(spec.name)) {
      throw new Error(`System name "${spec.name}" is duplicated or already registered`);
    }
    seen.add(spec.name);
  }
}

/** The side-channel factories each connected system is offered to. */
interface SeamFactories {
  contentReaderFactory: ContentReaderFactory | undefined;
  consoleFactory: ConsoleFactory | undefined;
  fileTransfererFactory: FileTransfererFactory | undefined;
}

async function connectEach(specs: SystemSpec[], clientFactory: ClientFactory, seams: SeamFactories) {
  return Promise.allSettled(specs.map((spec) => connectOne(spec, clientFactory, seams)));
}

/** Connects one spec and builds its side channels; at startup and on every reconnect alike. */
async function connectOne(spec: SystemSpec, clientFactory: ClientFactory, seams: SeamFactories) {
  const problem = spec.hostnames.map(hostProblem).find((found) => found !== undefined);
  if (problem !== undefined) {
    throw new Error(problem);
  }
  const client = await clientFactory(spec);
  try {
    // Built here so a throwing factory is a connect failure, not a throw
    // part-way through the add loop.
    const target = { name: spec.name, hostnames: spec.hostnames };
    const handle: SystemHandle = { name: spec.name, client };
    const files = seams.contentReaderFactory?.(target, client);
    if (files !== undefined) handle.files = files;
    const consoles = seams.consoleFactory?.(target, client);
    if (consoles !== undefined) handle.consoles = consoles;
    const transfers = seams.fileTransfererFactory?.(target, client);
    if (transfers !== undefined) handle.transfers = transfers;
    return { spec, client, handle };
  } catch (error) {
    try {
      client.close();
    } catch {
      // Best-effort: a throwing close must not replace the real reason.
    }
    throw error;
  }
}
