import type { ConsoleCapture, ConsoleSession, KeptConsoles, KeptOutput, VmConsoleAttacher } from '@/interfaces';

/**
 * Keeps VM consoles attached in the background, so output printed while no
 * tool call listens can be read later. Each kept console holds one attach,
 * collected every {@link POLL_MS} into a buffer of the last
 * {@link KEPT_BYTES}. Nothing is ever sent through a kept attach.
 *
 * A console takes one attach at a time, so a fresh `attach` to a kept VM (the
 * write tool's) first detaches the keeper, marking a gap, then hands its
 * session over to be kept once the caller closes it; what the caller collects
 * is kept too. Keeping stops when the console ends, on `stop`, or when the
 * process exits.
 */

/** The most output kept per VM. */
export const KEPT_BYTES = 64 * 1024;
/** How often a kept attach is collected. */
const POLL_MS = 250;
/** The most one collect of a kept attach holds; past it, a gap is marked. */
const POLL_BYTES = 64 * 1024;

/** The last {@link KEPT_BYTES} of a console's output, addressed by absolute position. */
class KeptBuffer {
  private chunks: Uint8Array[] = [];
  private first: number;
  private last: number;
  private gapsAt: number[] = [];

  /** Starts at `at`, so positions go on from an earlier keeping's. */
  constructor(at: number) {
    this.first = at;
    this.last = at;
  }

  get end(): number {
    return this.last;
  }

  append(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.last += bytes.length;
    while (this.last - this.first > KEPT_BYTES) {
      const head = this.chunks[0] as Uint8Array;
      const excess = this.last - this.first - KEPT_BYTES;
      if (head.length <= excess) {
        this.chunks.shift();
        this.first += head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.first += excess;
      }
    }
    this.gapsAt = this.gapsAt.filter((at) => at >= this.first);
  }

  /** Output may be missing between what is kept so far and what comes next. */
  gap(): void {
    if (this.gapsAt.at(-1) !== this.last) this.gapsAt.push(this.last);
  }

  read(asked: number, maxBytes: number): Omit<KeptOutput, 'ended'> {
    const start = Math.max(asked, this.first);
    const end = Math.min(this.last, start + maxBytes);
    const bytes = new Uint8Array(end - start);
    let at = this.first;
    for (const chunk of this.chunks) {
      const lo = Math.max(start, at);
      const hi = Math.min(end, at + chunk.length);
      if (lo < hi) bytes.set(chunk.subarray(lo - at, hi - at), lo - start);
      at += chunk.length;
    }
    // A gap counts where a returned byte follows it, so each is reported once.
    const gaps = this.gapsAt.filter((point) => point >= start && point < end).length;
    return { bytes, start, end, dropped: start - asked, remaining: this.last - end, gaps };
  }
}

interface Keeping {
  buffer: KeptBuffer;
  /** Where the latest attach began, at the start or again after the console ended: a read with no cursor starts here. */
  attachedAt: number;
  /** The attach being collected, or null while none is (ended, or stepped aside). */
  session: ConsoleSession | null;
  /** The collect loop over `session`, settled once it stops. */
  pumping: Promise<void>;
  ended: boolean;
  /** Called on every change, so a waiting read can end early. */
  listeners: Set<() => void>;
}

/** `inner`, with each VM's console keepable through `kept`. */
export function keepConsoles(inner: VmConsoleAttacher): VmConsoleAttacher {
  const keepings = new Map<number, Keeping>();
  /** Where each VM's next keeping starts: where its last one stopped. */
  const stoppedAt = new Map<number, number>();
  const current = (vmId: number, keeping: Keeping): boolean => keepings.get(vmId) === keeping;
  const notify = (keeping: Keeping): void => keeping.listeners.forEach((listener) => listener());

  const take = (keeping: Keeping, capture: ConsoleCapture): void => {
    keeping.buffer.append(capture.bytes);
    if (capture.truncated) keeping.buffer.gap();
    notify(keeping);
  };

  async function pump(vmId: number, keeping: Keeping, session: ConsoleSession): Promise<void> {
    for (;;) {
      let capture: ConsoleCapture;
      try {
        capture = await session.collect(POLL_MS);
      } catch {
        capture = { bytes: new Uint8Array(), truncated: false, ended: true };
      }
      if (!current(vmId, keeping)) return session.close();
      take(keeping, capture);
      if (keeping.session !== session) {
        // Stepped aside: what came next went to someone else.
        keeping.buffer.gap();
        return;
      }
      if (capture.ended) {
        session.close();
        keeping.session = null;
        keeping.ended = true;
        notify(keeping);
        return;
      }
    }
  }

  function keepOn(vmId: number, keeping: Keeping, session: ConsoleSession): void {
    keeping.session = session;
    keeping.ended = false;
    keeping.pumping = pump(vmId, keeping, session);
  }

  /** Detaches the keeper and waits for its last collect, so a fresh attach can take the console. */
  async function stepAside(keeping: Keeping): Promise<void> {
    const session = keeping.session;
    keeping.session = null;
    session?.close();
    await keeping.pumping;
  }

  /** Attaches the keeper again after a fresh attach failed; ends the keeping where that fails too. */
  function resume(vmId: number, keeping: Keeping): void {
    inner.attach(vmId, POLL_BYTES).then(
      (session) => (current(vmId, keeping) ? keepOn(vmId, keeping, session) : session.close()),
      () => {
        keeping.ended = true;
        notify(keeping);
      },
    );
  }

  /**
   * One collect on a session the keeper will get back: in slices, so all the
   * console sends is kept, while the caller gets at most `maxBytes` and its
   * wait still ends near the bound.
   */
  async function collectKept(
    session: ConsoleSession,
    keep: (capture: ConsoleCapture) => void,
    maxBytes: number,
    waitMs: number,
  ): Promise<ConsoleCapture> {
    const deadline = Date.now() + waitMs;
    const parts: Uint8Array[] = [];
    let total = 0;
    let capture: ConsoleCapture;
    do {
      capture = await session.collect(Math.max(0, Math.min(POLL_MS, deadline - Date.now())));
      keep(capture);
      parts.push(capture.bytes);
      total += capture.bytes.length;
    } while (total < maxBytes && !capture.ended && Date.now() < deadline);
    const bytes = new Uint8Array(Math.min(total, maxBytes));
    let at = 0;
    for (const part of parts) {
      if (at >= bytes.length) break;
      const piece = part.subarray(0, bytes.length - at);
      bytes.set(piece, at);
      at += piece.length;
    }
    return { bytes, truncated: total >= maxBytes, ended: capture.ended };
  }

  /**
   * A fresh attach to a kept VM: the keeper steps aside, and gets the session
   * back on close. It is attached with the keeper's own bound, since it goes on
   * being collected after the caller's.
   */
  async function attachKept(vmId: number, maxBytes: number, keeping: Keeping): Promise<ConsoleSession> {
    await stepAside(keeping);
    let session: ConsoleSession;
    try {
      session = await inner.attach(vmId, POLL_BYTES);
    } catch (error) {
      if (current(vmId, keeping)) resume(vmId, keeping);
      throw error;
    }
    const keep = (capture: ConsoleCapture): void => {
      if (current(vmId, keeping)) take(keeping, capture);
    };
    let closed = false;
    return {
      collect: (waitMs) => collectKept(session, keep, maxBytes, waitMs),
      send: (input) => session.send(input),
      close() {
        if (closed) return;
        closed = true;
        if (current(vmId, keeping) && keeping.session === null) keepOn(vmId, keeping, session);
        else session.close();
      },
    };
  }

  const starting = new Map<number, Promise<void>>();

  /** Bumped by each stop, so an attach a stop overtook is closed rather than kept. */
  const stops = new Map<number, number>();

  async function begin(vmId: number): Promise<void> {
    const stopsBefore = stops.get(vmId) ?? 0;
    const session = await inner.attach(vmId, POLL_BYTES);
    if ((stops.get(vmId) ?? 0) !== stopsBefore) {
      session.close();
      return;
    }
    const existing = keepings.get(vmId);
    if (existing !== undefined) {
      // What was kept before belongs to the console's earlier run, such as a boot before the VM stopped.
      existing.buffer.gap();
      existing.attachedAt = existing.buffer.end;
      keepOn(vmId, existing, session);
      return;
    }
    const at = stoppedAt.get(vmId) ?? 0;
    const keeping: Keeping = {
      buffer: new KeptBuffer(at),
      attachedAt: at,
      session: null,
      pumping: Promise.resolve(),
      ended: false,
      listeners: new Set(),
    };
    // Nothing was attached between the stop and this attach.
    if (stoppedAt.has(vmId)) keeping.buffer.gap();
    keepings.set(vmId, keeping);
    keepOn(vmId, keeping, session);
  }

  const kept: KeptConsoles = {
    state(vmId) {
      const keeping = keepings.get(vmId);
      if (keeping === undefined) return null;
      return keeping.ended ? 'ENDED' : 'KEEPING';
    },
    start(vmId) {
      const keeping = keepings.get(vmId);
      if (keeping !== undefined && !keeping.ended) return Promise.resolve();
      let pending = starting.get(vmId);
      if (pending === undefined) {
        pending = begin(vmId).finally(() => starting.delete(vmId));
        starting.set(vmId, pending);
      }
      return pending;
    },
    async read(vmId, from, maxBytes, waitMs) {
      const keeping = keepings.get(vmId);
      if (keeping === undefined) throw new Error(`Nothing is kept for the console of VM ${vmId}`);
      if (from !== null && from > keeping.buffer.end) {
        throw new Error(
          `Position ${from} is past the end of what is kept for the console of VM ${vmId}, at position ${keeping.buffer.end}`,
        );
      }
      const at = from ?? keeping.attachedAt;
      if (keeping.buffer.end <= at && !keeping.ended) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            keeping.listeners.delete(check);
            resolve();
          };
          const check = (): void => {
            if (keeping.ended || keeping.buffer.end - at >= maxBytes || !current(vmId, keeping)) done();
          };
          const timer = setTimeout(done, waitMs);
          keeping.listeners.add(check);
        });
      }
      return { ...keeping.buffer.read(at, maxBytes), ended: keeping.ended };
    },
    stop(vmId) {
      stops.set(vmId, (stops.get(vmId) ?? 0) + 1);
      const keeping = keepings.get(vmId);
      if (keeping === undefined) return;
      keepings.delete(vmId);
      stoppedAt.set(vmId, keeping.buffer.end);
      keeping.session?.close();
      keeping.session = null;
      notify(keeping);
    },
    stopAll() {
      for (const vmId of new Set([...keepings.keys(), ...starting.keys()])) kept.stop(vmId);
    },
  };

  return {
    attach(vmId, maxBytes) {
      const keeping = keepings.get(vmId);
      if (keeping === undefined || keeping.session === null) return inner.attach(vmId, maxBytes);
      return attachKept(vmId, maxBytes, keeping);
    },
    kept,
  };
}
