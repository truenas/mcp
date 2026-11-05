import { appendFile, chmod, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { type AuditEvent, type AuditSink } from '@truenas/mcp-base';
import type { ServerConfig } from '@/config';

export interface FlushableAuditSink extends AuditSink {
  /** Resolves once every record() accepted so far has been written. */
  flush(): Promise<void>;
}

/**
 * Appends one JSON line per audit event. A failure goes to the executor's
 * onAuditError handler. Writes are serialized through one tail promise, so
 * lines keep their order and shutdown can drain them with flush().
 */
export function jsonlAuditSink(path: string): FlushableAuditSink {
  let dirReady: Promise<unknown> | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let modeEnsured = false;

  const append = async (event: AuditEvent): Promise<void> => {
    dirReady ??= mkdir(dirname(path), { recursive: true });
    try {
      await dirReady;
    } catch (error) {
      // Let the next record retry the mkdir instead of failing forever.
      dirReady = undefined;
      throw error;
    }
    // Audit events carry tool arguments; match the config file's hygiene.
    await appendFile(path, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (!modeEnsured) {
      // The creation mode does not apply to a pre-existing file. A failure
      // warns rather than blocking auditing.
      modeEnsured = true;
      if (process.platform !== 'win32') {
        await chmod(path, 0o600).catch((error: unknown) => {
          console.error(
            `Warning: could not restrict ${path} to mode 600 ` +
              `(${error instanceof Error ? error.message : String(error)}) — ` +
              'the audit log may be readable by other users',
          );
        });
      }
    }
  };

  return {
    record(event) {
      // tail never rejects, so chaining off it cannot swallow this record's failure.
      const result = tail.then(() => append(event));
      tail = result.catch(() => undefined);
      return result;
    },
    async flush() {
      // Re-read until stable, so a record() enqueued during the drain is
      // drained too. Shutdown caps this with drainTimeoutMs.
      for (;;) {
        const current = tail;
        await current;
        if (current === tail) {
          return;
        }
      }
    },
  };
}

export function createAuditSink(config: ServerConfig): FlushableAuditSink {
  if (config.auditLog !== undefined) {
    return jsonlAuditSink(config.auditLog);
  }
  // Not the core's console sink: stdout is the MCP channel, so this adapter
  // owns the choice of stderr.
  return {
    record: (event) => {
      console.error(`[audit] ${JSON.stringify(event)}`);
    },
    flush: () => Promise.resolve(),
  };
}
