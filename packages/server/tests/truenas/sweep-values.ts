import { rows } from './sweep';

/**
 * What the read-only sweep checks in a tool's value once checkResult has
 * passed it (read-only.spec.ts), keyed by tool, and checked without a system
 * in sweep.spec.ts. Each check reads a shape a unit spec's fixture can get
 * wrong and only a real system's answer can show, such as the middleware's
 * `{ $date }` times.
 */
export type ValueCheck = (value: unknown) => string | null;

const TIME_FIELDS = ['started_at', 'finished_at'];

/** The first entry whose time field is neither null nor a string `Date.parse` reads, as a reason. */
function unreadableTime(value: unknown): string | null {
  if (!Array.isArray(value)) return `not a list: ${JSON.stringify(value)}`;
  for (const entry of rows(value)) {
    for (const field of TIME_FIELDS) {
      const time = entry[field];
      const readable = time === null || (typeof time === 'string' && !Number.isNaN(Date.parse(time)));
      if (!readable) {
        return `pool ${String(entry['pool'])}'s ${field} is ${JSON.stringify(time)}, not a timestamp or null`;
      }
    }
  }
  return null;
}

/** Derived from dimension names a unit spec's legend can only guess at. */
const HOST_METRICS = ['cpu_percent', 'memory_available'];

/**
 * The first of CPU and memory that was not measured over the last hour, as a
 * reason. The range alone comes back whether or not either was derived.
 */
function unmeasuredHost(value: unknown): string | null {
  const metrics = rows(value, 'metrics');
  for (const name of HOST_METRICS) {
    const entry = metrics.find((row) => row['metric'] === name);
    if (entry === undefined) return `no ${name} metric: ${JSON.stringify(value)}`;
    if (entry['unavailable'] !== null || typeof entry['mean'] !== 'number') {
      return `${name} was not measured: ${JSON.stringify(entry)}`;
    }
  }
  return null;
}

export const VALUE_CHECKS: Record<string, ValueCheck> = {
  storage_scrub_history: unreadableTime,
  pool_resilver_status: unreadableTime,
  reporting_utilisation: unmeasuredHost,
};

/** The tool's value check's reason, or null where it passes or the tool has none. */
export function checkValue(tool: string, value: unknown): string | null {
  return VALUE_CHECKS[tool]?.(value) ?? null;
}
