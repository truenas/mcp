/**
 * Confirmation tokens for the plan/confirm flow. A token binds the canonical
 * encoding of `{tool, args, systems}`, so a changed argument is rejected.
 * Tokens are single-use and expire.
 */

import type { Plan } from '@/execution/executor';

export class ConfirmationError extends Error {}

/** Deterministic JSON with sorted object keys, so the plan key is stable. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    // undefined becomes null, as JSON.stringify does in arrays; otherwise
    // [undefined] would collide with [].
    return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The canonical string a token is bound to. Not a hash, so nothing can collide. */
export function planKey(input: { tool: string; args: unknown; systems: string[] }): string {
  return stableStringify(input);
}

export interface ConfirmationServiceOptions {
  /** Token lifetime in ms. Default 5 minutes. */
  ttlMs?: number;
  /** Maximum pending tokens, default 100. Past it the oldest is evicted and its plan needs re-approval. */
  maxPending?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable token generator for tests. */
  randomId?: () => string;
}

/**
 * Mints and validates confirmation tokens. Minting is driven by the
 * environment's {@link ConfirmationGate}, on a real user approval, never by
 * the LLM; the executor only consumes.
 *
 * Tokens live in memory on this instance, so a restart or another instance
 * cannot confirm an earlier plan (fails closed). {@link ToolExecutor} makes the
 * same one-instance-per-session assumption for result guidance, where sharing
 * an instance would fail open instead: re-scope both together.
 */
export class ConfirmationService {
  private readonly ttlMs: number;
  private readonly maxPending: number;
  private readonly now: () => number;
  private readonly randomId: () => string;
  private pending = new Map<string, { key: string; expiresAt: number }>();

  constructor(options: ConfirmationServiceOptions = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000;
    this.maxPending = options.maxPending ?? 100;
    this.now = options.now ?? (() => Date.now());
    this.randomId = options.randomId ?? (() => globalThis.crypto.randomUUID());
  }

  /**
   * Mints a single-use token for a plan key.
   *
   * ADAPTER CONTRACT: call this only from the adapter's
   * {@link ConfirmationGate}, after a real user approved the plan. The core
   * cannot enforce this; minting anywhere else removes the human from the loop.
   */
  mint(key: string): string {
    this.sweep();
    // Evict oldest-first; a Map keeps insertion order.
    while (this.pending.size >= this.maxPending) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.pending.delete(oldest);
    }
    const token = this.randomId();
    this.pending.set(token, { key, expiresAt: this.now() + this.ttlMs });
    return token;
  }

  /**
   * When a pending token expires, in ms on this service's clock. Throws
   * {@link ConfirmationError} for a token that is unknown, consumed or evicted.
   */
  expiresAt(token: string): number {
    const entry = this.pending.get(token);
    if (!entry) {
      throw new ConfirmationError('Unknown confirmation token — it has no expiry to read');
    }
    return entry.expiresAt;
  }

  /** Evicts expired tokens so abandoned approvals don't accumulate forever. */
  private sweep(): void {
    const now = this.now();
    for (const [token, entry] of this.pending) {
      if (now > entry.expiresAt) {
        this.pending.delete(token);
      }
    }
  }

  /**
   * Validates and consumes a token. Throws {@link ConfirmationError} if the
   * token is unknown, expired, already used, or minted for a different plan.
   */
  consume(token: string, key: string): void {
    // Sweep after the lookup, so an expired token reports "expired", not "unknown".
    try {
      const entry = this.pending.get(token);
      if (!entry) {
        throw new ConfirmationError(
          'Unknown confirmation token — request a new plan and approval',
        );
      }
      // Consumed before the key comparison, so a mismatch gets one attempt.
      this.pending.delete(token);
      if (this.now() > entry.expiresAt) {
        throw new ConfirmationError(
          'Confirmation token expired — request a new plan and approval',
        );
      }
      if (entry.key !== key) {
        throw new ConfirmationError(
          'Confirmation token does not match this tool call — the arguments or target ' +
            'systems changed after the plan was approved; request a new plan',
        );
      }
    } finally {
      this.sweep();
    }
  }
}

/**
 * Where user approval happens, implemented by the environment. Mints via
 * {@link ConfirmationService} with the plan's key and returns the token, or
 * null if the user declined.
 */
export interface ConfirmationGate {
  requestApproval(plan: Plan, key: string): Promise<string | null>;
}
