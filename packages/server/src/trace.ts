import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

/** Creates the trace file up front, so an unusable path fails at startup, not at the first frame. */
export function prepareTraceFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  // Frames include confirmation tokens and tool arguments — created 0600.
  appendFileSync(path, '', { mode: 0o600 });
  if (process.platform !== 'win32') {
    // The creation mode does not apply to a pre-existing file.
    chmodSync(path, 0o600);
  }
}

/**
 * Debug facility: appends every JSON-RPC frame, both directions, as JSONL.
 * Synchronous appends keep the frame order exact.
 *
 * Must be called AFTER the server is connected: the SDK assigns
 * `transport.onmessage` during connect, and this wraps whatever is there.
 */
export function enableTracing(transport: Transport, path: string): void {
  const record = (dir: 'recv' | 'send', message: unknown): void => {
    try {
      appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), dir, message })}\n`, {
        mode: 0o600,
      });
    } catch {
      // Tracing must never break the server.
    }
  };
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    record('send', message);
    return send(message, options);
  };
  const onmessage = transport.onmessage;
  transport.onmessage = (message, extra) => {
    record('recv', message);
    onmessage?.(message, extra);
  };
}
