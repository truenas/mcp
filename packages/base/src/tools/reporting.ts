import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, ReadOnlyTool, SystemHandle } from '@/catalog/tool';
// `system_health_report` calls these handlers rather than the API. None of them
// imports this file, so there is no cycle.
import { alertsList } from '@/tools/alerts';
import {
  NO_REASON,
  booleanOrNull,
  errorText,
  incusVms,
  numberOrNull,
  plural,
  requestedInstant,
  textOrNull,
} from '@/tools/common';
import { poolTopology } from '@/tools/pools';
import { poolStatus } from '@/tools/storage';
import { updateStatus } from '@/tools/system';

/**
 * Reporting family: how busy a system was over a time range. A raw series is
 * never returned: each metric is four numbers and a fixed twelve buckets, so a
 * week costs the same as an hour. Metrics are derived from the graph's
 * dimensions, and a graph the reduction cannot be computed from is a marker,
 * never a wrong number.
 *
 * (unconfirmed) against a live middleware: which dimensions each graph carries,
 * that a row is `[timestamp, ...values]` aligned to `legend`, that the query
 * bounds are unix seconds, and the units of the memory, interface and disk
 * graphs. All but the units fail to a stated `unavailable`; the units would be
 * wrong rather than absent (`MEMORY_UNIT`, `NETWORK_UNIT`,
 * `DISK_THROUGHPUT_UNIT`).
 *
 * `reporting_space_trends` shares only the range grammar; the system records no
 * space graph (see {@link reportingSpaceTrends}).
 */

const DEFAULT_RANGE_MS = 60 * 60 * 1000;

/** Fixed rather than derived from the range, so a result's size is bounded. */
const BUCKETS = 12;

/** Interface listings are unbounded; taken in name order before the cap. */
const MAX_INTERFACES = 6;

/** The first six disks in name order, not the six most interesting. */
const MAX_DISKS = 6;

const NO_DATA = 'the system collected no data for this metric in this range';

const NO_INTERFACES = 'the system named no interface to graph';

const NO_DISKS = 'the system named no disk to graph';

/**
 * The legend lacked the dimension the metric is derived from. Distinct from
 * {@link NO_DATA}: decided from the legend, not the samples.
 */
const NO_DIMENSION = 'the system reported no series this metric can be derived from';

/** Milliseconds since the epoch. */
interface Range {
  start: number;
  end: number;
}

/**
 * The default start hangs off the end, not `now`, so a caller naming only an
 * end gets the hour before it.
 */
function resolveRange(args: Record<string, unknown>, now: number): Range {
  const end = requestedInstant(args['end'], 'end') ?? now;
  const start = requestedInstant(args['start'], 'start') ?? end - DEFAULT_RANGE_MS;
  if (start >= end) {
    throw new Error('"start" must be before "end"');
  }
  return { start, end };
}

/** `interface` and `disk` carry an identifier; `cpu` and `memory` none. */
type GraphName = 'cpu' | 'memory' | 'interface' | 'disk';

interface GraphAttempt {
  /**
   * Unfiltered: an entry's position maps it to a column, so dropping one would
   * shift every later series onto its neighbour's numbers.
   */
  legend: unknown[];
  rows: unknown[];
  error: string | null;
}

/**
 * One graph per call, though the method takes several, so one rejected graph
 * does not take the others down.
 *
 * (unconfirmed) the query bounds are unix seconds.
 */
async function readGraph(
  system: SystemHandle,
  name: GraphName,
  identifier: string | null,
  range: Range,
): Promise<GraphAttempt> {
  try {
    const answer = await firstValueFrom(
      // Inlined: hoisted to a `const`, the graph name widens to `string`.
      system.client.api.call('reporting.netdata_get_data', [
        [identifier === null ? { name } : { name, identifier }],
        { start: Math.floor(range.start / 1000), end: Math.ceil(range.end / 1000) },
      ]),
    );
    // Anything but a list holding a record reads as no data, not an error.
    const graph = Array.isArray(answer) ? (answer[0] as unknown) : undefined;
    if (typeof graph !== 'object' || graph === null) return { legend: [], rows: [], error: null };
    const held = graph as Record<string, unknown>;
    const legend = held['legend'];
    const rows = held['data'];
    return {
      legend: Array.isArray(legend) ? legend : [],
      rows: Array.isArray(rows) ? rows : [],
      error: null,
    };
  } catch (reason) {
    return { legend: [], rows: [], error: errorText(reason) };
  }
}

/**
 * (unconfirmed) the stamp is unix seconds. A value above 1e11 (the year 5138 in
 * seconds) is read as milliseconds instead.
 */
function rowMillis(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.abs(value) > 1e11 ? value : value * 1000;
}

/**
 * (unconfirmed) a row is `[timestamp, ...values]`. Whether the legend names the
 * timestamp column is read, not assumed: a legend opening with `time` aligns
 * column-for-column, otherwise it is shifted by one.
 */
function columns(legend: unknown[]): Map<string, number> {
  const first = legend[0];
  const offset = typeof first === 'string' && first.toLowerCase() === 'time' ? 0 : 1;
  const index = new Map<string, number>();
  legend.forEach((name, position) => {
    if (typeof name !== 'string') return;
    const key = name.toLowerCase();
    // A duplicate name keeps its first column.
    if (key === 'time' || index.has(key)) return;
    index.set(key, position + offset);
  });
  return index;
}

/** Keyed by the lowercased legend name. */
type Dimensions = Map<string, number>;

interface Point {
  at: number;
  value: number;
}

/**
 * The required dimension names travel with the computation: they tell a graph
 * lacking the series apart from one that collected nothing.
 */
interface Derivation {
  /** Lowercased legend names; one missing from the legend is {@link NO_DIMENSION}. */
  requires: string[];
  from: (dimensions: Dimensions) => number | null;
}

interface Samples {
  found: Point[];
  /** Rows inside the range, derivable or not. */
  inRange: number;
}

/**
 * Samples outside the range are dropped, not clamped: the system need not
 * answer with exactly the range asked for.
 */
function points(
  rows: unknown[],
  index: Map<string, number>,
  range: Range,
  derive: Derivation,
): Samples {
  const found: Point[] = [];
  let inRange = 0;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const at = rowMillis(row[0]);
    if (at === null || at < range.start || at > range.end) continue;
    inRange += 1;
    const dimensions: Dimensions = new Map();
    for (const [name, column] of index) {
      const value = row[column] as unknown;
      // Null (nothing collected) is absent, not zero, so a gap does not read as idle.
      if (typeof value === 'number' && Number.isFinite(value)) dimensions.set(name, value);
    }
    const value = derive.from(dimensions);
    if (value !== null) found.push({ at, value });
  }
  return { found, inRange };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

type MetricName = 'cpu_percent' | 'memory_available' | 'network_received' | 'network_sent';

type DiskMetricName =
  | 'read_throughput'
  | 'write_throughput'
  | 'read_iops'
  | 'write_iops'
  | 'read_latency'
  | 'write_latency';

interface UtilisationLabel {
  metric: MetricName;
  interface: string | null;
}

interface DiskLabel {
  metric: DiskMetricName;
  disk: string | null;
}

/** The label is spread first, so a metric reads with its identity ahead of its numbers. */
interface MetricBody {
  unit: string;
  min: number | null;
  max: number | null;
  mean: number | null;
  latest: number | null;
  buckets: (number | null)[];
  unavailable: string | null;
}

type MetricReport = UtilisationLabel & MetricBody;

type DiskMetricReport = DiskLabel & MetricBody;

function unavailable<L extends object>(label: L, unit: string, reason: string): L & MetricBody {
  return {
    ...label,
    unit,
    min: null,
    max: null,
    mean: null,
    latest: null,
    // Empty, not twelve nulls, which would read as twelve empty buckets.
    buckets: [],
    unavailable: reason,
  };
}

/**
 * `latest` is the newest sample, not the last sent: order is not guaranteed. An
 * empty bucket is null, not zero. Requires at least one sample.
 */
function summarise<L extends object>(
  label: L,
  unit: string,
  found: Point[],
  range: Range,
): L & MetricBody {
  const width = (range.end - range.start) / BUCKETS;
  const sums = new Array<number>(BUCKETS).fill(0);
  const counts = new Array<number>(BUCKETS).fill(0);
  let min = found[0].value;
  let max = found[0].value;
  let total = 0;
  let latest = found[0];
  for (const point of found) {
    if (point.value < min) min = point.value;
    if (point.value > max) max = point.value;
    total += point.value;
    if (point.at > latest.at) latest = point;
    // A sample exactly at the end lands in the last bucket.
    const bucket = Math.min(BUCKETS - 1, Math.floor((point.at - range.start) / width));
    sums[bucket] += point.value;
    counts[bucket] += 1;
  }
  return {
    ...label,
    unit,
    min: round1(min),
    max: round1(max),
    mean: round1(total / found.length),
    latest: round1(latest.value),
    buckets: sums.map((sum, bucket) => (counts[bucket] === 0 ? null : round1(sum / counts[bucket]))),
    unavailable: null,
  };
}

const PERCENT = 'percent';

/**
 * (unconfirmed) netdata records the interface chart in kilobits per second.
 * Values pass through, so a release recording another unit would be reported
 * wrongly rather than as absent.
 */
const NETWORK_UNIT = 'kilobits_per_second';

/**
 * (unconfirmed) the `cpu` graph is `truenas_cpu_usage.cpu`: an aggregate `cpu`
 * dimension, already the percentage of time neither idle nor iowait, and one
 * per core (`cpu0`…), which are not read. Clamped to 0..100.
 */
const cpuPercent: Derivation = {
  requires: ['cpu'],
  from: (dimensions) => {
    const busy = dimensions.get('cpu');
    if (busy === undefined) return null;
    return Math.min(100, Math.max(0, busy));
  },
};

/**
 * (unconfirmed) the `memory` graph is `truenas_meminfo.available`, whose one
 * dimension is the kernel's `MemAvailable` in bytes. The total is in another
 * chart the graph does not return, so no percentage is derived.
 */
const memoryAvailable: Derivation = {
  requires: ['available'],
  from: (dimensions) => dimensions.get('available') ?? null,
};

const MEMORY_UNIT = 'bytes';

/**
 * The magnitude, because netdata draws one direction of a two-way chart below
 * the axis: sent and write rates arrive negative.
 */
function magnitude(dimension: string): Derivation {
  return {
    requires: [dimension],
    from: (dimensions) => {
      const value = dimensions.get(dimension);
      return value === undefined ? null : Math.abs(value);
    },
  };
}

/** (unconfirmed) netdata records the disk chart in KiB/s; see {@link NETWORK_UNIT}. */
const DISK_THROUGHPUT_UNIT = 'kibibytes_per_second';

const IOPS_UNIT = 'operations_per_second';

const LATENCY_UNIT = 'milliseconds';

interface DiskMeasurement {
  metric: DiskMetricName;
  unit: string;
  derive: Derivation;
}

/**
 * All six come from the `disk` graph, the only per-disk I/O graph in the
 * client's graph-name union.
 *
 * (unconfirmed) every dimension name. `reads` and `writes` are netdata's own;
 * the other four are guesses, absent on the releases checked, and a missing one
 * reports {@link NO_DIMENSION}.
 */
const DISK_MEASUREMENTS: DiskMeasurement[] = [
  { metric: 'read_throughput', unit: DISK_THROUGHPUT_UNIT, derive: magnitude('reads') },
  { metric: 'write_throughput', unit: DISK_THROUGHPUT_UNIT, derive: magnitude('writes') },
  { metric: 'read_iops', unit: IOPS_UNIT, derive: magnitude('read_ops') },
  { metric: 'write_iops', unit: IOPS_UNIT, derive: magnitude('write_ops') },
  { metric: 'read_latency', unit: LATENCY_UNIT, derive: magnitude('read_await') },
  { metric: 'write_latency', unit: LATENCY_UNIT, derive: magnitude('write_await') },
];

interface Graphed {
  names: string[];
  truncated: boolean;
  error: string | null;
}

/** Sorted before the cap, so the choice does not depend on listing order. */
function graphedNames(rows: unknown[], cap: number): Omit<Graphed, 'error'> {
  const named = rows.flatMap((row) => {
    if (typeof row !== 'object' || row === null) return [];
    const name = textOrNull((row as Record<string, unknown>)['name']);
    return name === null ? [] : [name];
  });
  named.sort();
  return { names: named.slice(0, cap), truncated: named.length > cap };
}

/**
 * Bridges, VLANs and aggregations are kept, so an aggregation and its members
 * can both appear and overlap.
 */
async function interfaceNames(system: SystemHandle): Promise<Graphed> {
  try {
    // Not shared with `diskNames`: a method name through a variable widens to
    // `string` and selects no `query` overload.
    const rows = await firstValueFrom(system.client.api.query('interface.query'));
    return { ...graphedNames(rows, MAX_INTERFACES), error: null };
  } catch (reason) {
    return { names: [], truncated: false, error: errorText(reason) };
  }
}

/** The device name, which is what the disk graph is identified by; pool or not. */
async function diskNames(system: SystemHandle): Promise<Graphed> {
  try {
    const rows = await firstValueFrom(system.client.api.query('disk.query'));
    return { ...graphedNames(rows, MAX_DISKS), error: null };
  } catch (reason) {
    return { names: [], truncated: false, error: errorText(reason) };
  }
}

export const reportingUtilisation: ReadOnlyTool = {
  name: 'reporting_utilisation',
  description:
    'CPU, memory and network utilisation of a TrueNAS system OVER A TIME ' +
    'RANGE, from the metrics the system records for itself. `system_info` ' +
    'reports the instant; this reports the interval, and is what answers ' +
    '"was it busy at 3am?". `metrics` holds one entry per measurement, each ' +
    'with: `metric`, which of the four it is; `interface`, the interface a ' +
    'network metric was measured on and NULL ON CPU AND MEMORY; `unit`, what ' +
    'the numbers are in; `min`, `max` and `mean` over the whole range; ' +
    '`latest`, the value at the most recent sample IN THE RANGE, which is not ' +
    'the value now unless the range ends now; and `buckets`. `cpu_percent` is ' +
    'the percentage of CPU time that was neither idle NOR WAITING ON I/O, ' +
    'across all cores together, so 100 is every core fully busy; a system ' +
    'stalled on slow storage can read low, and it does not say which core or ' +
    'which workload. `memory_available` is NOT A PERCENTAGE: it is the bytes ' +
    'the kernel estimates new work could take without swapping, so LOWER IS ' +
    'LESS HEADROOM; `system_info` reports the physical total. Whether the ZFS ' +
    'ARC counts as available is NOT ESTABLISHED, so with a large ARC it may ' +
    'read low for memory the system would give back. `network_received` and ' +
    '`network_sent` are throughput in each direction on ONE INTERFACE, as a magnitude, ' +
    'and they cover at most six interfaces IN NAME ORDER — ' +
    '`truncated_interfaces` is true when the system has more than that and some ' +
    'were left out. Bridges, VLANs and link aggregations are reported ' +
    'alongside the physical ports beneath them, so ADDING THE INTERFACES ' +
    'TOGETHER DOUBLE-COUNTS traffic that crossed both; compare interfaces ' +
    'rather than summing them. `buckets` is twelve entries on every metric that ' +
    'was measured: the ' +
    'range is divided into twelve equal intervals and each entry is the MEAN of ' +
    'the samples inside its interval, oldest first, so the width of one is a ' +
    'twelfth of the range and is given as `bucket_seconds`. A bucket the system ' +
    'collected nothing in is NULL, WHICH IS NOT ZERO — no measurement was ' +
    'taken, and the metric may have been at any value. Raw samples are never ' +
    'returned, so the result is the same size whatever range is asked for. ' +
    '`unavailable` is null on a metric that was ' +
    'measured, and otherwise names why there is nothing to report — the system ' +
    'collected no data in the range, its graph carried no series this metric ' +
    'could be derived from, the read itself failed with the reason the ' +
    'system gave, or — on the network metrics, which then carry a null ' +
    '`interface` — the system named no interface to graph at all. WHERE IT IS ' +
    'NON-NULL, `min`, `max`, `mean` and `latest` ARE ' +
    'ALL NULL AND `buckets` IS EMPTY, and that is never a system that was idle: ' +
    'nothing was measured. Metrics fail independently, so a result can report ' +
    'CPU and memory while every network metric is unavailable. `start` and ' +
    '`end` are the range actually reported on, as ISO 8601 UTC timestamps. ' +
    'Give `start` and `end` to bound the range; OMITTED, THE LAST HOUR ending ' +
    'now, and a `start` with no `end` runs to now while an `end` with no ' +
    '`start` covers the hour before it. This tool reads recorded metrics. It ' +
    'does not report per-process, per-app or per-VM usage, per-disk throughput, ' +
    'or per-share traffic, and it changes nothing about what the system records.',
  inputSchema: {
    type: 'object',
    properties: {
      start: {
        type: 'string',
        description:
          'The beginning of the range, as an ISO 8601 timestamp — ' +
          '"2026-08-29T09:00:00Z" — or a date, "2026-08-29", which is ' +
          'midnight. A time given without a timezone is read as UTC. Omitted, ' +
          'one hour before the end of the range.',
      },
      end: {
        type: 'string',
        description:
          'The end of the range, in the same forms as `start`. Omitted, now.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const range = resolveRange(args, Date.now());
    const interfaces = await interfaceNames(system);
    const [cpu, memory, ...network] = await Promise.all([
      readGraph(system, 'cpu', null, range),
      readGraph(system, 'memory', null, range),
      ...interfaces.names.map((name) => readGraph(system, 'interface', name, range)),
    ]);

    const metrics: MetricReport[] = [
      graphMetric<UtilisationLabel>({ metric: 'cpu_percent', interface: null }, PERCENT, cpu, range, cpuPercent),
      graphMetric<UtilisationLabel>(
        { metric: 'memory_available', interface: null },
        MEMORY_UNIT,
        memory,
        range,
        memoryAvailable,
      ),
    ];
    if (interfaces.names.length === 0) {
      // Still reported, with the reason: absent metrics would read as no network.
      const reason = interfaces.error ?? NO_INTERFACES;
      metrics.push(
        unavailable<UtilisationLabel>(
          { metric: 'network_received', interface: null },
          NETWORK_UNIT,
          reason,
        ),
        unavailable<UtilisationLabel>(
          { metric: 'network_sent', interface: null },
          NETWORK_UNIT,
          reason,
        ),
      );
    }
    interfaces.names.forEach((name, position) => {
      const graph = network[position];
      metrics.push(
        graphMetric<UtilisationLabel>(
          { metric: 'network_received', interface: name },
          NETWORK_UNIT,
          graph,
          range,
          magnitude('received'),
        ),
        graphMetric<UtilisationLabel>(
          { metric: 'network_sent', interface: name },
          NETWORK_UNIT,
          graph,
          range,
          magnitude('sent'),
        ),
      );
    });

    return {
      start: new Date(range.start).toISOString(),
      end: new Date(range.end).toISOString(),
      bucket_seconds: round1((range.end - range.start) / BUCKETS / 1000),
      metrics,
      truncated_interfaces: interfaces.truncated,
    };
  },
};

export const reportingDiskIo: ReadOnlyTool = {
  name: 'reporting_disk_io',
  description:
    'Per-disk throughput, IOPS and latency on a TrueNAS system OVER A TIME ' +
    'RANGE, from the metrics the system records for itself. This is what ' +
    'answers "which disk is slow" and "was that disk slow at 3am" — latency ' +
    'is how a failing disk announces itself before SMART does, and it is what ' +
    'explains a slow pool when every capacity and health figure looks fine. ' +
    '`metrics` holds one entry per measurement per disk, each with: `metric`, ' +
    'which of the six it is; `disk`, the device name it was measured on; ' +
    '`unit`, what the numbers are in; `min`, `max` and `mean` over the whole ' +
    'range; `latest`, the value at the most recent sample IN THE RANGE, which ' +
    'is not the value now unless the range ends now; and `buckets`. ' +
    '`read_throughput` and `write_throughput` are data moved per second in ' +
    'each direction, reported as a magnitude. `read_iops` and `write_iops` are ' +
    'operations per second, and `read_latency` and `write_latency` the average ' +
    'wait per operation in milliseconds. THE IOPS AND LATENCY METRICS ARE ' +
    'COMMONLY UNAVAILABLE: they come from the same per-disk graph as ' +
    'throughput, and a system whose graph records throughput only reports them ' +
    'with `unavailable` set rather than omitting them — that is a fact about ' +
    'what the system records, NOT about the disk, and it is not worth ' +
    'retrying. At most six disks are covered, IN NAME ORDER — not the six ' +
    'busiest — and `truncated_disks` is true when the system has more than ' +
    'that and some were left out, so on a large shelf this reports a slice ' +
    'chosen alphabetically. Every disk the system knows is eligible whether or ' +
    'not it is in a pool; `disks_list` is what says which pool a disk belongs ' +
    'to, and this tool does not say. `buckets` is twelve entries on every ' +
    'metric that was measured: the range is divided into twelve equal ' +
    'intervals and each entry is the MEAN of the samples inside its interval, ' +
    'oldest first, so the width of one is a twelfth of the range and is given ' +
    'as `bucket_seconds`. A bucket the system collected nothing in is NULL, ' +
    'WHICH IS NOT ZERO — no measurement was taken, and the disk may have been ' +
    'at any rate. Raw samples are never returned: an hour is hundreds of them ' +
    'per metric, so the summary and the twelve buckets are the whole answer ' +
    'and the result is the same size whatever range is asked for. ' +
    '`unavailable` is null on a metric that was measured, and otherwise names ' +
    'why there is nothing to report — the system collected no data for that ' +
    'disk in the range, its graph carried no series this metric could be ' +
    'derived from, the read itself failed with the reason the system gave, or ' +
    '— on entries that then carry a null `disk` — the system named no disk to ' +
    'graph at all. WHERE IT IS NON-NULL, `min`, `max`, `mean` and `latest` ARE ' +
    'ALL NULL AND `buckets` IS EMPTY, and that is never a disk that was idle: ' +
    'nothing was measured. Metrics fail independently, so one disk can report ' +
    'while another is unavailable, and a disk can report throughput while its ' +
    'own IOPS and latency are not. `start` and `end` are the range actually ' +
    'reported on, as ISO 8601 UTC timestamps, so an unavailable metric is ' +
    'readable against the window it was asked for. Give `start` and `end` to ' +
    'bound the range; OMITTED, THE LAST HOUR ending now, and a `start` with no ' +
    '`end` runs to now while an `end` with no `start` covers the hour before ' +
    'it. This tool reads recorded metrics. It does not report SMART attributes ' +
    'or disk temperature, per-pool or per-dataset activity, or which workload ' +
    'caused the I/O, and it changes nothing about what the system records.',
  inputSchema: {
    type: 'object',
    properties: {
      start: {
        type: 'string',
        description:
          'The beginning of the range, as an ISO 8601 timestamp — ' +
          '"2026-08-29T09:00:00Z" — or a date, "2026-08-29", which is ' +
          'midnight. A time given without a timezone is read as UTC. Omitted, ' +
          'one hour before the end of the range.',
      },
      end: {
        type: 'string',
        description: 'The end of the range, in the same forms as `start`. Omitted, now.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const range = resolveRange(args, Date.now());
    const disks = await diskNames(system);
    const graphs = await Promise.all(
      disks.names.map((name) => readGraph(system, 'disk', name, range)),
    );

    const metrics: DiskMetricReport[] = [];
    if (disks.names.length === 0) {
      // Still reported, with the reason: absent metrics would read as no disks.
      const reason = disks.error ?? NO_DISKS;
      for (const measurement of DISK_MEASUREMENTS) {
        metrics.push(
          unavailable<DiskLabel>({ metric: measurement.metric, disk: null }, measurement.unit, reason),
        );
      }
    }
    disks.names.forEach((name, position) => {
      const graph = graphs[position];
      for (const measurement of DISK_MEASUREMENTS) {
        metrics.push(
          graphMetric<DiskLabel>(
            { metric: measurement.metric, disk: name },
            measurement.unit,
            graph,
            range,
            measurement.derive,
          ),
        );
      }
    });

    return {
      start: new Date(range.start).toISOString(),
      end: new Date(range.end).toISOString(),
      bucket_seconds: round1((range.end - range.start) / BUCKETS / 1000),
      metrics,
      truncated_disks: disks.truncated,
    };
  },
};

/**
 * A failed read, a missing series and no samples are kept apart. The missing
 * series is decided from the legend: once {@link points} drops nulls, an
 * all-null row (a collection gap) looks like a row without the dimension. No
 * row in the range at all is {@link NO_DATA}, the weaker claim.
 */
function graphMetric<L extends object>(
  label: L,
  unit: string,
  graph: GraphAttempt,
  range: Range,
  derive: Derivation,
): L & MetricBody {
  if (graph.error !== null) return unavailable(label, unit, graph.error);
  const carried = columns(graph.legend);
  const samples = points(graph.rows, carried, range, derive);
  if (samples.found.length > 0) return summarise(label, unit, samples.found, range);
  if (samples.inRange > 0 && derive.requires.some((name) => !carried.has(name))) {
    return unavailable(label, unit, NO_DIMENSION);
  }
  return unavailable(label, unit, NO_DATA);
}

/**
 * Space trends, from snapshots. No reporting graph is pool or dataset space, but
 * each snapshot records when it was taken and the bytes the dataset referenced
 * then. So samples fall when snapshots were taken, `used` has no history (a
 * snapshot's `used` is its own unique space), and pool levels are current
 * readings stamped `as_of`.
 */

/** Chosen by size, not name order: the largest datasets are where space goes. */
const MAX_DATASETS = 10;

/**
 * Per dataset, the newest in the range; `snapshots_list`'s maximum `limit`.
 * Hitting it moves `observed_start` later rather than skewing a number.
 */
const MAX_SNAPSHOTS = 1000;

/**
 * Per dataset, read whole and sorted here, since no field orders snapshots in
 * time soundly. Past it the rows read are the system's choice, so the window
 * may not be contiguous or reach the newest.
 */
const READ_CEILING = 10_000;

const MILLIS_PER_DAY = 24 * 60 * 60 * 1000;

const NO_SNAPSHOTS = 'the system holds no snapshot of this dataset in this range';

const ONE_INSTANT =
  'the system holds no two snapshots of this dataset taken at different times in this range';

/**
 * Snapshots left out, past {@link READ_CEILING} or {@link MAX_SNAPSHOTS}, may
 * hold the second instant, so neither {@link NO_SNAPSHOTS} nor
 * {@link ONE_INSTANT} can be claimed.
 */
const TRUNCATED_READ =
  'the system holds more snapshots of this dataset than were used, and no two of ' +
  'the ones used fall at different times in this range';

/**
 * About what was obtained, not the pool's snapshots: the datasets may have
 * yielded nothing because their reads failed or were cut short.
 */
const NO_CHANGE_MEASURED =
  'no dataset reported for this pool yielded a change in this range; each of them names why';

/**
 * `MAX_DATASETS` caps the whole system, so another pool's large datasets can
 * crowd a pool out entirely; {@link NO_CHANGE_MEASURED} would be vacuous here.
 */
const NO_DATASETS_REPORTED =
  'no dataset of this pool is among the ones reported, so nothing was measured for it';

const NOT_LISTED = 'the system did not list this pool';

/** The declared property object types `parsed` as `unknown`. */
interface ZfsProperty {
  parsed?: unknown;
  rawvalue?: unknown;
}

/** Null rather than zero: an unreadable size must not read as empty. */
function propertyBytes(property: unknown): number | null {
  const parsed = (property as ZfsProperty | undefined)?.parsed;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

function property(properties: unknown, name: string): unknown {
  return typeof properties === 'object' && properties !== null
    ? (properties as Record<string, unknown>)[name]
    : undefined;
}

/**
 * `rawvalue` is ZFS's own whole seconds; `parsed`, the middleware's rendering,
 * has changed format between releases.
 */
function creationMillis(properties: unknown): number | null {
  const raw = (property(properties, 'creation') as ZfsProperty | undefined)?.rawvalue;
  // Digits only: `Number('')` is 0, the epoch.
  const seconds =
    typeof raw === 'number' ? raw : typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) : null;
  if (seconds === null || !Number.isFinite(seconds)) return null;
  const millis = seconds * 1000;
  // Beyond a `Date`'s range `toISOString` throws and would fail the whole result.
  return Number.isFinite(millis) && Math.abs(millis) <= 8.64e15 ? millis : null;
}

interface DatasetRow {
  id: string;
  pool: string;
  used: number | null;
}

interface DatasetListing {
  /** Every dataset named; what `datasets_total` counts. */
  all: DatasetRow[];
  /** The largest, up to the cap. */
  reported: DatasetRow[];
  truncated: boolean;
  error: string | null;
}

/** Ties, and two unreadable sizes, break on name. */
function byLargestFirst(a: DatasetRow, b: DatasetRow): number {
  if (a.used !== b.used) {
    // Unreadable last, not as empty: it may be the largest.
    if (a.used === null) return 1;
    if (b.used === null) return -1;
    return b.used - a.used;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * A row with no readable `id` is dropped; one with no readable `pool` is
 * attributed by the first segment of its id.
 */
async function datasetListing(system: SystemHandle): Promise<DatasetListing> {
  try {
    // The response is already flat; walking `children` would count each
    // dataset again.
    const rows = await firstValueFrom(
      system.client.api.query('pool.dataset.query', [], {
        extra: { retrieve_children: true, properties: ['used'] },
      }),
    );
    const all = rows.flatMap((row) => {
      if (typeof row !== 'object' || row === null) return [];
      const held = row as Record<string, unknown>;
      const id = textOrNull(held['id']);
      if (id === null) return [];
      return [{ id, pool: textOrNull(held['pool']) ?? id.split('/')[0], used: propertyBytes(held['used']) }];
    });
    const largest = [...all].sort(byLargestFirst);
    return {
      all,
      reported: largest.slice(0, MAX_DATASETS),
      truncated: largest.length > MAX_DATASETS,
      error: null,
    };
  } catch (reason) {
    return { all: [], reported: [], truncated: false, error: errorText(reason) };
  }
}

interface PoolLevels {
  used: number | null;
  free: number | null;
  total: number | null;
}

interface PoolListing {
  levels: Map<string, PoolLevels>;
  error: string | null;
}

/** Current, stamped `as_of`: there is no pool history to read. */
async function poolListing(system: SystemHandle): Promise<PoolListing> {
  try {
    const pools = await firstValueFrom(system.client.api.query('pool.query'));
    const levels = new Map<string, PoolLevels>();
    for (const pool of pools) {
      const name = textOrNull(pool.name);
      if (name === null) continue;
      levels.set(name, {
        used: numberOrNull(pool.allocated),
        free: numberOrNull(pool.free),
        total: numberOrNull(pool.size),
      });
    }
    return { levels, error: null };
  } catch (reason) {
    return { levels: new Map(), error: errorText(reason) };
  }
}

interface Sample {
  at: number;
  bytes: number;
}

interface History {
  /** The newest inside the range, up to {@link MAX_SNAPSHOTS}, newest first. */
  samples: Sample[];
  /** Past {@link READ_CEILING} or {@link MAX_SNAPSHOTS}: some were left out. */
  truncated: boolean;
  error: string | null;
}

/**
 * Per dataset, so one heavily snapshotted dataset cannot crowd out the rest.
 *
 * No `order_by`: no field orders snapshots in time soundly (`createtxg` is a
 * string, and the receiver's on a replication target; `creation` is nested in
 * `properties`). So everything is read up to {@link READ_CEILING} and sorted
 * here before {@link MAX_SNAPSHOTS} applies; the middleware lists every
 * snapshot from ZFS before `limit` anyway.
 */
async function snapshotHistory(
  system: SystemHandle,
  dataset: string,
  range: Range,
): Promise<History> {
  try {
    const rows = await firstValueFrom(
      system.client.api.query('pool.snapshot.query', [['dataset', '=', dataset]], {
        // The extra row only says the listing was cut short.
        limit: READ_CEILING + 1,
        extra: { properties: ['creation', 'referenced'] },
      }),
    );
    const inRange: Sample[] = [];
    for (const row of rows.slice(0, READ_CEILING)) {
      const properties = row['properties'];
      const at = creationMillis(properties);
      const bytes = propertyBytes(property(properties, 'referenced'));
      if (at === null || bytes === null) continue;
      if (at < range.start || at > range.end) continue;
      inRange.push({ at, bytes });
    }
    inRange.sort((a, b) => b.at - a.at);
    return {
      samples: inRange.slice(0, MAX_SNAPSHOTS),
      truncated: rows.length > READ_CEILING || inRange.length > MAX_SNAPSHOTS,
      error: null,
    };
  } catch (reason) {
    return { samples: [], truncated: false, error: errorText(reason) };
  }
}

interface Trend {
  referenced_start_bytes: number | null;
  referenced_end_bytes: number | null;
  change_bytes: number | null;
  change_bytes_per_day: number | null;
  observed_start: string | null;
  observed_end: string | null;
  snapshots_observed: number;
  unavailable: string | null;
}

/** The numbers a pool's aggregate is summed from. */
interface Measured {
  pool: string;
  change: number;
  perDay: number;
  startAt: number;
  endAt: number;
}

function noTrend(reason: string, observed: number): Trend {
  return {
    referenced_start_bytes: null,
    referenced_end_bytes: null,
    change_bytes: null,
    change_bytes_per_day: null,
    observed_start: null,
    observed_end: null,
    snapshots_observed: observed,
    unavailable: reason,
  };
}

/**
 * The ends and the rate are over the observed window, not the range: dividing
 * 10 GiB grown in an hour by a month would understate the rate.
 */
function trendOf(row: DatasetRow, history: History): { trend: Trend; measured: Measured | null } {
  if (history.error !== null) return { trend: noTrend(history.error, 0), measured: null };
  // A cut-short listing still supports a change found between two snapshots.
  if (history.samples.length === 0) {
    const reason = history.truncated ? TRUNCATED_READ : NO_SNAPSHOTS;
    return { trend: noTrend(reason, 0), measured: null };
  }
  let first = history.samples[0];
  let last = history.samples[0];
  for (const sample of history.samples) {
    if (sample.at < first.at) first = sample;
    if (sample.at > last.at) last = sample;
  }
  if (first.at === last.at) {
    const reason = history.truncated ? TRUNCATED_READ : ONE_INSTANT;
    return { trend: noTrend(reason, history.samples.length), measured: null };
  }
  const change = last.bytes - first.bytes;
  const perDay = Math.round(change / ((last.at - first.at) / MILLIS_PER_DAY));
  return {
    trend: {
      referenced_start_bytes: first.bytes,
      referenced_end_bytes: last.bytes,
      change_bytes: change,
      change_bytes_per_day: perDay,
      observed_start: new Date(first.at).toISOString(),
      observed_end: new Date(last.at).toISOString(),
      snapshots_observed: history.samples.length,
      unavailable: null,
    },
    measured: { pool: row.pool, change, perDay, startAt: first.at, endAt: last.at },
  };
}

function poolReason(measured: number, reportedDatasets: number): string | null {
  if (measured > 0) return null;
  return reportedDatasets === 0 ? NO_DATASETS_REPORTED : NO_CHANGE_MEASURED;
}

function percentOf(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) return null;
  return round1((used / total) * 100);
}

export const reportingSpaceTrends: ReadOnlyTool = {
  name: 'reporting_space_trends',
  description:
    'How pool and dataset space usage has MOVED over a time range, which is a ' +
    'different question from how full something is now — a pool at 60% that ' +
    'gained 30 points this month is a problem, and one that has sat at 85% for ' +
    'two years is not. THE HISTORY COMES FROM ZFS SNAPSHOTS, not from a ' +
    'recorded space graph: the system keeps no space series of any kind, so ' +
    'what is available is the bytes each snapshot records its dataset as ' +
    'REFERENCING at the instant it was taken. Everything about the answer ' +
    'follows from that. `datasets` holds one entry per dataset, each with: ' +
    '`dataset` and `pool`, matching `id` and `pool` in `storage_list_datasets`; ' +
    '`used_bytes`, the CURRENT size of the dataset with its descendants and ' +
    'snapshots; `referenced_start_bytes` and `referenced_end_bytes`, what the ' +
    'dataset itself referenced at the first and last snapshot found in the ' +
    'range; `change_bytes`, the second minus the first, NEGATIVE where the ' +
    'dataset shrank; `change_bytes_per_day`, that change as a rate, so a ' +
    'projection needs no arithmetic over a series; `observed_start` and ' +
    '`observed_end`, the instants those two snapshots were actually taken; and ' +
    '`snapshots_observed`, how many snapshots of it were used that fell in the ' +
    'range AND carried a readable time and size — one the system reported ' +
    'neither of is not counted, because it places nothing. THE ' +
    'OBSERVED WINDOW IS NOT THE RANGE, and the rate is per day of that window ' +
    'rather than of the range: a month-long range over a dataset snapshotted ' +
    'twice on its first day describes that day. `referenced` is the data the ' +
    'dataset itself holds, which is what ZFS records at snapshot time; `used` ' +
    'has no history at all, and neither does free space, so `used_bytes` is a ' +
    'reading taken now and stamped `as_of` rather than a value at either end ' +
    'of the range. At most ten datasets are reported, THE LARGEST BY CURRENT ' +
    '`used_bytes` — not the fastest growing, which cannot be known before ' +
    'reading them — and `truncated_datasets` is true when the system has more. ' +
    'Per dataset, the NEWEST THOUSAND snapshots in the range are used, so the ' +
    'window observed for one with more starts later than the range; up to ' +
    '10000 are read to find them, and past that the system picks which, so ' +
    'the window may also end early or have gaps. `truncated_snapshots` is ' +
    'true when either cap was hit. ' +
    'Such a dataset that yielded no change SAYS SO IN ' +
    '`unavailable` rather than reporting that the system holds no snapshot of ' +
    'it — the part not used cannot be spoken for. `pools` holds one entry per ' +
    'pool, each ' +
    'with: `used_bytes`, `free_bytes`, `total_bytes` and `used_percent`, the ' +
    "pool's space AS OF NOW rather than over the range, with " +
    '`levels_unavailable` naming why where they could not be read; ' +
    '`referenced_change_bytes` and `referenced_change_bytes_per_day`, the SUM ' +
    'of those figures over the datasets reported for that pool; ' +
    '`observed_start` and `observed_end`, the earliest and latest instants any ' +
    'of them was observed at, which means the summed figures cover windows ' +
    'that may differ between datasets; and `datasets_observed` against ' +
    '`datasets_total`, which is how far the sum covers the pool at all. THAT ' +
    'SUM IS NOT THE CHANGE IN THE POOL\'S USED SPACE, and is not a bound on it ' +
    'in either direction: it omits every dataset not reported and every dataset ' +
    'with too few snapshots — EACH OF WHICH MAY HAVE GROWN OR SHRUNK, so the ' +
    'sum can fall on either side of the pool\'s own change — and it omits space ' +
    'held only by snapshots of data since deleted. Read it as the direction the ' +
    'datasets it names are moving in, against `datasets_observed`, and read ' +
    '`used_percent` for how full the pool is now. `unavailable` is null on an ' +
    'entry with a change to report and otherwise names why there is none — the ' +
    'system holds no snapshot of that dataset in the range, or none at two ' +
    'different times, or some were left out, or it failed with the reason ' +
    'the system gave. On a POOL it says instead that none of the datasets ' +
    'reported for it yielded a change — each of those names its own reason — ' +
    'or that none of its datasets is among the ones reported at all, which the ' +
    'ten-dataset cap can do to a pool holding only small ones. ' +
    'WHERE IT IS NON-NULL EVERY MEASUREMENT IS NULL — the two referenced ' +
    'figures, the change, the rate and both instants — and that is never a ' +
    'dataset that did not change: nothing was measured. `snapshots_observed` ' +
    'is still reported there, and is what says whether the reason was none at ' +
    'all or too few. ' +
    '`used_bytes` and the pool levels are read separately and are reported ' +
    'whatever `unavailable` says. Entries fail independently, so one dataset ' +
    'can report while another cannot. `start` and `end` are the range asked ' +
    'about, as ISO 8601 UTC timestamps. Give them to bound it; OMITTED, THE ' +
    'LAST HOUR ending now, which for this tool is almost never what is wanted ' +
    '— snapshots are hours or days apart, so ask for weeks or months. This ' +
    'tool reads what snapshots record. It does not report which files grew, ' +
    'per-share or per-app usage, quota headroom — `datasets_quota_report` ' +
    'answers that — or what a pool held before its oldest surviving snapshot, ' +
    'and it changes nothing.',
  inputSchema: {
    type: 'object',
    properties: {
      start: {
        type: 'string',
        description:
          'The beginning of the range, as an ISO 8601 timestamp — ' +
          '"2026-08-29T09:00:00Z" — or a date, "2026-08-29", which is ' +
          'midnight. A time given without a timezone is read as UTC. Omitted, ' +
          'one hour before the end of the range.',
      },
      end: {
        type: 'string',
        description: 'The end of the range, in the same forms as `start`. Omitted, now.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const now = Date.now();
    const range = resolveRange(args, now);
    const [datasets, pools] = await Promise.all([datasetListing(system), poolListing(system)]);
    // Every pool either listing named, so one failed read cannot hide the other.
    const names = [...new Set([...datasets.all.map((row) => row.pool), ...pools.levels.keys()])];
    names.sort();
    // Failures are carried by pool entries; with none to carry one, throw
    // rather than answer what reads as a system with no storage.
    const failure = datasets.error ?? pools.error;
    if (names.length === 0 && failure !== null) throw new Error(failure);

    const histories = await Promise.all(
      datasets.reported.map((row) => snapshotHistory(system, row.id, range)),
    );
    const measured: Measured[] = [];
    const reported = datasets.reported.map((row, position) => {
      const answer = trendOf(row, histories[position]);
      if (answer.measured !== null) measured.push(answer.measured);
      return { dataset: row.id, pool: row.pool, used_bytes: row.used, ...answer.trend };
    });

    return {
      start: new Date(range.start).toISOString(),
      end: new Date(range.end).toISOString(),
      as_of: new Date(now).toISOString(),
      pools: names.map((name) => {
        const levels = pools.levels.get(name);
        const mine = measured.filter((entry) => entry.pool === name);
        const ours = reported.filter((row) => row.pool === name);
        return {
          pool: name,
          used_bytes: levels?.used ?? null,
          free_bytes: levels?.free ?? null,
          total_bytes: levels?.total ?? null,
          used_percent: percentOf(levels?.used ?? null, levels?.total ?? null),
          levels_unavailable: levels === undefined ? (pools.error ?? NOT_LISTED) : null,
          referenced_change_bytes:
            mine.length === 0 ? null : mine.reduce((total, entry) => total + entry.change, 0),
          referenced_change_bytes_per_day:
            mine.length === 0 ? null : mine.reduce((total, entry) => total + entry.perDay, 0),
          observed_start:
            mine.length === 0
              ? null
              : new Date(Math.min(...mine.map((entry) => entry.startAt))).toISOString(),
          observed_end:
            mine.length === 0
              ? null
              : new Date(Math.max(...mine.map((entry) => entry.endAt))).toISOString(),
          datasets_observed: mine.length,
          // Null rather than zero where the listing failed.
          datasets_total:
            datasets.error === null
              ? datasets.all.filter((row) => row.pool === name).length
              : null,
          unavailable: datasets.error ?? poolReason(mine.length, ours.length),
        };
      }),
      datasets: reported,
      truncated_datasets: datasets.truncated,
      truncated_snapshots: histories.some((history) => history.truncated),
    };
  },
};

/**
 * App and VM usage: what each workload consumes. No listing row carries a
 * consumption figure. Per-app CPU and memory are only in the `app.stats` event
 * source, which this tool does not subscribe to; libvirt VM memory is
 * `vm.get_memory_usage`, the one figure obtainable; VM CPU has no method, and
 * incus instances have neither figure. A figure not obtained is null beside a
 * per-figure marker, never zero or omitted, and allocation is never reported
 * as consumption.
 */

type WorkloadKind = 'app' | 'vm';

type WorkloadSource = 'app' | 'vm' | 'virt_instance';

/** Only the libvirt state is tested against it, to decide the memory read. */
const RUNNING = 'RUNNING';

const NO_APP_STATS =
  'this system exposes per-app CPU and memory only through a subscription, which this tool does not open';

const NO_INSTANCE_STATS =
  'this system exposes no CPU or memory consumption for a legacy incus-backed VM that this tool can read';

const NO_VM_CPU =
  'this system exposes no per-virtual-machine CPU consumption that this tool can read';

/** Not RUNNING covers stopped (consuming nothing) and suspended (possibly holding all). */
const VM_NOT_RUNNING =
  'the system reports this virtual machine as not RUNNING, so no memory was read for it — a ' +
  'stopped machine is consuming none, and a suspended one may still be holding what it had';

/** An unreadable state is not evidence the machine is stopped. */
const NO_VM_STATE =
  'the system reported no state for this virtual machine, so its memory was not read';

const NO_VM_ID = 'the system reported no identifier for this virtual machine to read its memory by';

const NO_MEMORY_FIGURE = 'the system answered with no memory figure this tool could read';

/**
 * Typed from the API surface so a renamed field fails to compile rather than
 * nulling silently. `AppEntry` is narrowed to what {@link fromApp} reads, so
 * dropping a field from the listing's `select` stops compiling.
 */
type AppEntry = Pick<ApiSurface['call']['app.query']['entity'], 'id' | 'name' | 'state'>;
type VmEntry = ApiSurface['call']['vm.query']['entity'];
type VirtInstanceEntry = ApiSurface['call']['virt.instance.query']['entity'];

interface UsageRow {
  kind: WorkloadKind;
  source: WorkloadSource;
  id: string | number | null;
  name: string | null;
  state: string | null;
  cpu_percent: number | null;
  cpu_unavailable: string | null;
  memory_used_bytes: number | null;
  memory_unavailable: string | null;
}

interface UsageFailure {
  source: WorkloadSource;
  error: string;
}

interface Listing<T> {
  rows: T[];
  failure: UsageFailure | null;
}

/**
 * No listing fails the tool: a system may have only one VM stack. A thunk, so
 * a call that throws synchronously is caught too.
 */
async function listing<T>(source: WorkloadSource, read: () => Promise<T[]>): Promise<Listing<T>> {
  try {
    return { rows: await read(), failure: null };
  } catch (reason) {
    return { rows: [], failure: { source, error: errorText(reason) } };
  }
}

interface MemoryRead {
  bytes: number | null;
  unavailable: string | null;
}

/**
 * (unconfirmed) the figure is bytes; a release reporting kibibytes would be
 * wrong rather than absent.
 *
 * Only a machine reported RUNNING is asked: the call fails on a domain that is
 * not there, and the state is the better reason.
 */
async function vmMemory(
  system: SystemHandle,
  id: number | null,
  state: string | null,
): Promise<MemoryRead> {
  if (id === null) return { bytes: null, unavailable: NO_VM_ID };
  if (state === null) return { bytes: null, unavailable: NO_VM_STATE };
  if (state !== RUNNING) return { bytes: null, unavailable: VM_NOT_RUNNING };
  try {
    const answer = await firstValueFrom(system.client.api.call('vm.get_memory_usage', [id]));
    const bytes = numberOrNull(answer);
    return bytes === null ? { bytes: null, unavailable: NO_MEMORY_FIGURE } : { bytes, unavailable: null };
  } catch (reason) {
    return { bytes: null, unavailable: errorText(reason) };
  }
}

function fromApp(entry: AppEntry): UsageRow {
  return {
    kind: 'app',
    source: 'app',
    id: textOrNull(entry.id),
    name: textOrNull(entry.name),
    state: textOrNull(entry.state),
    cpu_percent: null,
    cpu_unavailable: NO_APP_STATS,
    memory_used_bytes: null,
    memory_unavailable: NO_APP_STATS,
  };
}

/**
 * Derived once and used both to decide the memory read and to fill the entry,
 * so the reported state cannot contradict the memory marker.
 */
interface VmReading {
  id: number | null;
  state: string | null;
}

/**
 * `status` is typed, not read by string key, so a renamed field fails to
 * compile. Declared non-null, but read through the optional chain anyway.
 */
function vmReading(entry: VmEntry): VmReading {
  const status = entry.status as Partial<VmEntry['status']> | null | undefined;
  return { id: numberOrNull(entry.id), state: textOrNull(status?.state) };
}

function fromVm(entry: VmEntry, reading: VmReading, memory: MemoryRead): UsageRow {
  return {
    kind: 'vm',
    source: 'vm',
    id: reading.id,
    name: textOrNull(entry.name),
    state: reading.state,
    cpu_percent: null,
    cpu_unavailable: NO_VM_CPU,
    memory_used_bytes: memory.bytes,
    memory_unavailable: memory.unavailable,
  };
}

function fromInstance(entry: VirtInstanceEntry): UsageRow {
  return {
    kind: 'vm',
    source: 'virt_instance',
    id: textOrNull(entry.id),
    name: textOrNull(entry.name),
    state: textOrNull(entry.status),
    cpu_percent: null,
    cpu_unavailable: NO_VM_CPU,
    memory_used_bytes: null,
    memory_unavailable: NO_INSTANCE_STATS,
  };
}

export const reportingAppVmUsage: ReadOnlyTool = {
  name: 'reporting_app_vm_usage',
  description:
    'What each application and virtual machine on a TrueNAS system is ' +
    'consuming right now, attributed per workload. This is what answers "which ' +
    'app is eating my memory" — `reporting_utilisation` reports the host TOTAL ' +
    'over a range and cannot attribute any of it, and `apps_list` and ' +
    '`vms_list` report what each workload was GIVEN rather than what it is ' +
    'using. `entries` holds one entry per app and per virtual machine, in one ' +
    'list: `kind` is `app` or `vm`, and `source` is which listing it came from ' +
    '— `app`, `vm` for libvirt VMs, the current stack, or `virt_instance` ' +
    'for legacy incus VMs, on v25.10 only. Apps are listed first, then `vm` entries, then ' +
    '`virt_instance` ones, each in the order the system listed them. `id` is ' +
    'the identifier that listing uses and is unique only within its own ' +
    '`source`, so two entries may share a `name` or an `id` while being ' +
    'different things. `state` is the state word the system itself used, ' +
    'untranslated: an app is `RUNNING`, `STOPPED`, `CRASHED`, `DEPLOYING` or ' +
    '`STOPPING`; an incus instance one of `RUNNING`, `STOPPED`, `STARTING`, ' +
    '`STOPPING`, `FROZEN`, `FREEZING`, `THAWED`, `ABORTING`, `ERROR` or ' +
    '`UNKNOWN`; a libvirt VM the middleware\'s own narrower vocabulary, in ' +
    'which a VM that died commonly reads `STOPPED` — `vms_list` is what carries ' +
    'libvirt\'s own state beside it. `memory_used_bytes` is the memory the ' +
    'workload is actually using, IN BYTES, and `cpu_percent` its share of CPU. ' +
    'MOST OF THOSE FIGURES CANNOT BE READ ON THIS API, AND WHERE ONE CANNOT IT ' +
    'IS NULL WITH `memory_unavailable` OR `cpu_unavailable` NAMING WHY — WHICH ' +
    'IS NEVER A WORKLOAD CONSUMING NOTHING. Specifically: no CPU figure is ' +
    'available for any workload; memory is available only for a RUNNING ' +
    'libvirt-backed VM; and per-app CPU and memory are exposed by the system ' +
    'only through a subscription this tool does not open, so an app reports its ' +
    'name and state and no consumption at all. A libvirt VM the system reports ' +
    'as anything other than RUNNING is not asked about, and `memory_unavailable` ' +
    'says so: A STOPPED MACHINE IS CONSUMING NOTHING, WHILE A SUSPENDED ONE MAY ' +
    'STILL BE HOLDING WHAT IT HAD, and `state` is what tells those apart. A VM ' +
    'whose state could not be read says that instead, and is not reported as ' +
    'stopped. A memory read that failed carries the reason the system gave. ' +
    'Entries fail independently, so one VM can report its memory while another ' +
    'cannot. AN EMPTY `entries` LIST WITH AN EMPTY `failures` LIST IS A SYSTEM ' +
    'RUNNING NO APPS AND NO VMs. `failures` names each listing that could not ' +
    'be read at all, as `source` and the `error` the system gave, and WHILE IT ' +
    'IS NOT EMPTY THE LIST IS INCOMPLETE — a system whose VMs all live in the ' +
    'stack that failed reports none of them. A system with no incus method ' +
    'has no incus stack, which is not a failure. Containers are excluded, as ' +
    'in `vms_list`. This tool reports consumption ' +
    'now, not over a range: `reporting_utilisation` is the host over time, ' +
    '`reporting_disk_io` is per-disk activity, and `vms_list` and `apps_list` ' +
    'are what a workload is allocated and what version it runs. It does not ' +
    'report per-process usage, per-container or per-device breakdowns, disk or ' +
    'network traffic per workload, and it starts, stops and changes nothing. NO ' +
    'field beyond those named here is returned, whatever a later TrueNAS ' +
    'release adds to any of the three records.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const [apps, vms, instances] = await Promise.all([
      listing('app', () =>
        firstValueFrom(
          system.client.api.query('app.query', [], { select: ['id', 'name', 'state'] }),
        ),
      ),
      listing('vm', () => firstValueFrom(system.client.api.query('vm.query'))),
      listing('virt_instance', () => incusVms(system)),
    ]);

    const readings = vms.rows.map(vmReading);
    // Only running VMs with a readable id make a call.
    const memories = await Promise.all(
      readings.map((reading) => vmMemory(system, reading.id, reading.state)),
    );

    return {
      entries: [
        ...apps.rows.map(fromApp),
        ...vms.rows.map((entry, position) => fromVm(entry, readings[position], memories[position])),
        ...instances.rows.map(fromInstance),
      ],
      failures: [apps.failure, vms.failure, instances.failure].filter(
        (failure): failure is UsageFailure => failure !== null,
      ),
    };
  },
};

/**
 * `system_health_report`: a composite over `storage_pool_status`,
 * `storage_pool_topology`, `alerts_list` and `system_update_status`.
 *
 * - Every read is caught; a failed section carries `unavailable`.
 * - Counts and reasons cover everything; only detail lists are capped.
 * - A dismissed alert is counted and never judged.
 * - `OK` means every section was read and raised nothing; anything not
 *   established is an `unknown` reason, making the verdict `UNKNOWN`.
 * - Fields are re-read through guards by name, never passed through.
 */

/** Caps the detail lists only; each carries a `truncated` flag. */
const MAX_LISTED = 10;

/** TrueNAS raises its own `ZpoolCapacityWarning` at 80%. */
const CAPACITY_WARNING_PERCENT = 80;
const CAPACITY_CRITICAL_PERCENT = 90;

/** Least severe first: position is the rank, and the bands start below. */
const ALERT_LEVELS = [
  'INFO',
  'NOTICE',
  'WARNING',
  'ERROR',
  'CRITICAL',
  'ALERT',
  'EMERGENCY',
] as const;

const CRITICAL_FROM = ALERT_LEVELS.indexOf('ERROR');

const WARNING_FROM = ALERT_LEVELS.indexOf('WARNING');

const DEVICE_ONLINE = 'ONLINE';

/**
 * Healthy on a spare only. `INUSE` hides nothing: the disk it replaced is a
 * leaf of the same tree, counted in its own state.
 */
const SPARE_STATES = ['AVAIL', 'INUSE'];

/** Listed, not "not ONLINE", so a state a later release adds is unranked. */
const DEVICE_FAILED = ['FAULTED', 'DEGRADED', 'OFFLINE', 'UNAVAIL', 'REMOVED'];

/** `unknown` is "not established", never "fine". */
type Severity = 'critical' | 'warning' | 'unknown';

/** Exported for `fleet_health_rollup`, which counts unreadable sections. */
export const HEALTH_SECTIONS = ['pools', 'alerts', 'disks', 'updates'] as const;

type SectionName = (typeof HEALTH_SECTIONS)[number];

interface Reason {
  section: SectionName;
  severity: Severity;
  detail: string;
}

type Verdict = 'CRITICAL' | 'WARNING' | 'UNKNOWN' | 'OK';

interface SectionRead<T> {
  value: T | null;
  unavailable: string | null;
}

/**
 * A thunk, so a handler that throws synchronously is caught. `shape` runs in
 * the same `try`: a handler answering an unexpected container makes its reader
 * throw, and the section is stated as unreadable.
 */
async function section<T>(
  read: () => Promise<unknown>,
  shape: (answer: unknown) => T,
): Promise<SectionRead<T>> {
  try {
    return { value: shape(await read()), unavailable: null };
  } catch (reason) {
    return { value: null, unavailable: errorText(reason) };
  }
}

interface PoolEntry {
  name: string | null;
  status: string | null;
  healthy: boolean | null;
  size_bytes: number | null;
  allocated_bytes: number | null;
  used_percent: number | null;
}

/** `used_percent` is null, never zero, where it cannot be stated. */
function poolEntries(answer: unknown): PoolEntry[] {
  return (answer as Record<string, unknown>[]).map((row) => {
    const size = numberOrNull(row['size_bytes']);
    const allocated = numberOrNull(row['allocated_bytes']);
    return {
      name: textOrNull(row['name']),
      status: textOrNull(row['status']),
      healthy: booleanOrNull(row['healthy']),
      size_bytes: size,
      allocated_bytes: allocated,
      used_percent:
        size !== null && allocated !== null && size > 0
          ? round1((allocated / size) * 100)
          : null,
    };
  });
}

const UNNAMED_POOL = 'a pool the system did not name';

/** Over every pool, not only the listed ones. */
function poolReasons(entries: PoolEntry[]): Reason[] {
  const reasons: Reason[] = [];
  for (const pool of entries) {
    const named = pool.name ?? UNNAMED_POOL;
    if (pool.healthy === false) {
      reasons.push({
        section: 'pools',
        severity: 'critical',
        detail: `pool ${named} is not healthy; the system reports its status as ${
          pool.status ?? 'nothing this report could read'
        }`,
      });
    } else if (pool.healthy === null) {
      reasons.push({
        section: 'pools',
        severity: 'unknown',
        detail: `pool ${named} did not report whether it is healthy`,
      });
    }
    if (pool.used_percent === null) {
      reasons.push({
        section: 'pools',
        severity: 'unknown',
        detail: `pool ${named} reported no size and allocation this report could read, so how full it is is not established`,
      });
    } else if (pool.used_percent >= CAPACITY_CRITICAL_PERCENT) {
      reasons.push({
        section: 'pools',
        severity: 'critical',
        detail: `pool ${named} is ${pool.used_percent}% full`,
      });
    } else if (pool.used_percent >= CAPACITY_WARNING_PERCENT) {
      reasons.push({
        section: 'pools',
        severity: 'warning',
        detail: `pool ${named} is ${pool.used_percent}% full`,
      });
    }
  }
  return reasons;
}

interface AlertEntry {
  level: string | null;
  klass: string | null;
  formatted: string | null;
  dismissed: boolean | null;
}

function alertEntries(answer: unknown): AlertEntry[] {
  return (answer as Record<string, unknown>[]).map((row) => ({
    level: textOrNull(row['level']),
    klass: textOrNull(row['klass']),
    formatted: textOrNull(row['formatted']),
    dismissed: booleanOrNull(row['dismissed']),
  }));
}

/** -1 for a level this report does not rank, or none. */
function alertRank(level: string | null): number {
  return level === null ? -1 : ALERT_LEVELS.indexOf(level as (typeof ALERT_LEVELS)[number]);
}

/** Null for informational levels. An unranked level is `unknown`, never ignored. */
function alertSeverity(rank: number): Severity | null {
  if (rank < 0) return 'unknown';
  if (rank >= CRITICAL_FROM) return 'critical';
  if (rank >= WARNING_FROM) return 'warning';
  return null;
}

/** Most severe first. */
function alertCounts(entries: AlertEntry[]): { level: string | null; count: number }[] {
  const counts = new Map<string | null, number>();
  for (const alert of entries) counts.set(alert.level, (counts.get(alert.level) ?? 0) + 1);
  return [...counts.entries()]
    .map(([level, count]) => ({ level, count }))
    .sort(
      (a, b) =>
        alertRank(b.level) - alertRank(a.level) ||
        (a.level ?? '').localeCompare(b.level ?? ''),
    );
}

const UNNAMED_LEVEL = 'a severity the system did not name';

/** From the complete counts, so the cap on `most_severe` cannot hide a level. */
function alertReasons(counts: { level: string | null; count: number }[]): Reason[] {
  const reasons: Reason[] = [];
  for (const { level, count } of counts) {
    const severity = alertSeverity(alertRank(level));
    if (severity === null) continue;
    reasons.push({
      section: 'alerts',
      severity,
      detail:
        severity === 'unknown'
          ? `the system has raised ${plural(count, 'alert')} at ${
              level ?? UNNAMED_LEVEL
            }, a severity this report does not rank`
          : `the system has raised ${plural(count, `${level} alert`)}`,
    });
  }
  return reasons;
}

interface DeviceEntry {
  pool: string | null;
  name: string | null;
  disk: string | null;
  status: string | null;
}

interface DeviceTally {
  total: number;
  healthy: number;
  unhealthy: number;
  unranked: number;
  /** Every device not healthy, in walk order. */
  notable: DeviceEntry[];
}

/** `category` is the vdev role, needed to read {@link SPARE_STATES}. */
function deviceState(
  status: string | null,
  category: string | null,
): 'healthy' | 'unhealthy' | 'unranked' {
  if (status === null) return 'unranked';
  if (status === DEVICE_ONLINE) return 'healthy';
  if (category === 'spare' && SPARE_STATES.includes(status)) return 'healthy';
  if (DEVICE_FAILED.includes(status)) return 'unhealthy';
  return 'unranked';
}

function countDevice(tally: DeviceTally, entry: DeviceEntry, category: string | null): void {
  tally.total += 1;
  const state = deviceState(entry.status, category);
  if (state === 'healthy') {
    tally.healthy += 1;
    return;
  }
  if (state === 'unhealthy') tally.unhealthy += 1;
  else tally.unranked += 1;
  tally.notable.push(entry);
}

/**
 * Counts leaves only: a degraded mirror is degraded because of a member, so
 * counting both would report one failure twice.
 *
 * A leaf has an empty `devices`. `storage_pool_topology` builds that array on
 * every node, so anything else throws here rather than counting a grouping
 * vdev as a disk, and {@link section} states the disks section unreadable. A
 * leaf with unreadable fields still counts, as unranked.
 */
function walkDevices(
  node: Record<string, unknown>,
  category: string | null,
  pool: string | null,
  tally: DeviceTally,
): void {
  const children = node['devices'] as Record<string, unknown>[];
  if (children.length > 0) {
    for (const child of children) walkDevices(child, category, pool, tally);
    return;
  }
  countDevice(
    tally,
    {
      pool,
      name: textOrNull(node['name']),
      disk: textOrNull(node['disk']),
      status: textOrNull(node['status']),
    },
    category,
  );
}

function deviceTally(answer: unknown): DeviceTally {
  const tally: DeviceTally = { total: 0, healthy: 0, unhealthy: 0, unranked: 0, notable: [] };
  for (const pool of answer as Record<string, unknown>[]) {
    const name = textOrNull(pool['name']);
    for (const vdev of pool['vdevs'] as Record<string, unknown>[]) {
      walkDevices(vdev, textOrNull(vdev['category']), name, tally);
    }
  }
  return tally;
}

/** From the complete counts, not the capped list. */
function deviceReasons(tally: DeviceTally): Reason[] {
  const reasons: Reason[] = [];
  if (tally.unhealthy > 0) {
    reasons.push({
      section: 'disks',
      severity: 'critical',
      detail: `ZFS reports ${plural(tally.unhealthy, 'device')} beneath the pools in a state it treats as a failure`,
    });
  }
  if (tally.unranked > 0) {
    reasons.push({
      section: 'disks',
      severity: 'unknown',
      detail: `${plural(tally.unranked, 'device')} beneath the pools reported a state this report does not rank`,
    });
  }
  return reasons;
}

/**
 * Both failure channels: `check_error` for the update check, `version_error`
 * for the separate read of the running version.
 */
interface UpdateReport {
  update_available: boolean | null;
  current_version: string | null;
  new_version: string | null;
  check_error: string | null;
  version_error: string | null;
}

function updateReport(answer: unknown): UpdateReport {
  const row = answer as Record<string, unknown>;
  return {
    update_available: booleanOrNull(row['update_available']),
    current_version: textOrNull(row['current_version']),
    new_version: textOrNull(row['new_version']),
    check_error: textOrNull(row['check_error']),
    version_error: textOrNull(row['version_error']),
  };
}

/**
 * An available update is not a finding: a pending update is not a fault. A
 * check or version read that failed is `unknown`.
 */
function updateReasons(report: UpdateReport): Reason[] {
  const reasons: Reason[] = [];
  if (report.update_available === null) {
    reasons.push({
      section: 'updates',
      severity: 'unknown',
      detail: `the update check did not complete, so whether this system is up to date is not established: ${
        report.check_error ?? NO_REASON
      }`,
    });
  }
  if (report.version_error !== null) {
    reasons.push({
      section: 'updates',
      severity: 'unknown',
      detail: `the running version could not be read, so what this system is on is not established: ${report.version_error}`,
    });
  }
  return reasons;
}

/**
 * From the reasons alone. Established findings outrank `UNKNOWN`; the unknowns
 * stay in `reasons` at every verdict.
 */
function verdictOf(reasons: Reason[]): Verdict {
  if (reasons.some((reason) => reason.severity === 'critical')) return 'CRITICAL';
  if (reasons.some((reason) => reason.severity === 'warning')) return 'WARNING';
  if (reasons.some((reason) => reason.severity === 'unknown')) return 'UNKNOWN';
  return 'OK';
}

function unavailableReason(name: SectionName, unavailable: string): Reason {
  return {
    section: name,
    severity: 'unknown',
    detail: `the ${name} section could not be read, so nothing about it is established: ${unavailable}`,
  };
}

export const systemHealthReport: ReadOnlyTool = {
  name: 'system_health_report',
  description:
    "One call that answers \"review this TrueNAS system's health and tell me " +
    'about any issues or capacity concerns". It composes four read-only tools ' +
    'and adds nothing of its own: `storage_pool_status` for pool health and ' +
    'capacity, `storage_pool_topology` for the state of the devices beneath ' +
    'those pools, `alerts_list` for what the system is complaining about, and ' +
    '`system_update_status` for whether it is behind. Each of those tools ' +
    'reports its subject in far more detail; this reports enough of each to ' +
    'reach a verdict, and naming a finding here is the cue to call that tool ' +
    'for the rest. `verdict` is the headline: `CRITICAL` where something is ' +
    'already broken, `WARNING` where something needs attention before it ' +
    'breaks, `UNKNOWN` where nothing bad was found AND SOMETHING COULD NOT BE ' +
    'ESTABLISHED, and `OK` — which is the narrow claim that EVERY SECTION WAS ' +
    'READ AND NONE OF THEM RAISED ANYTHING. `UNKNOWN` IS NEVER "HEALTHY": it ' +
    'is a report with a hole in it, and `reasons` names the hole. `reasons` is ' +
    'every finding that produced the verdict, and the verdict is derived from ' +
    'it and from nothing else — `severity` is `critical`, `warning` or ' +
    '`unknown`, `section` is which of `pools`, `alerts`, `disks` and `updates` ' +
    'found it, and `detail` states it in words. FINDINGS AT `unknown` ARE ' +
    'PRESENT AT EVERY VERDICT, so a `CRITICAL` report still says which parts ' +
    'of itself are incomplete. `reasons` IS EMPTY ONLY WHEN `verdict` IS `OK`. ' +
    'Each of the four sections carries `unavailable`: null where it was read, ' +
    'and otherwise the reason it could not be, IN WHICH CASE EVERY OTHER FIELD ' +
    'OF THAT SECTION IS NULL — null there means "not read", never "nothing to ' +
    'report". THIS TOOL NEVER FAILS BECAUSE ONE SUBSYSTEM DID; a report that ' +
    'throws when part of a system is unreachable is useless exactly when it is ' +
    'needed. `pools.entries` is one entry per pool with the `name`, `status` ' +
    'and `healthy` of `storage_pool_status`, its `size_bytes` and ' +
    '`allocated_bytes`, and `used_percent` — how full it is, to one decimal ' +
    'place, and null where that cannot be computed rather than zero. A pool at ' +
    `or above ${CAPACITY_WARNING_PERCENT}% is a warning and one at or above ` +
    `${CAPACITY_CRITICAL_PERCENT}% is critical. \`pools.reported\` is how many ` +
    'pools the system reported. `alerts.total` counts every alert listed and ' +
    '`alerts.dismissed` those dismissed, WHICH NEVER MOVE THE VERDICT (an ' +
    'unreadable flag is not dismissed). `alerts.by_level` counts the rest per ' +
    'level, worst first, and `alerts.most_severe` lists the worst with ' +
    'the `level`, `klass`, `formatted` message and `dismissed` flag of ' +
    '`alerts_list`. ' +
    '`ERROR`, `CRITICAL`, `ALERT` and `EMERGENCY` are critical, ' +
    '`WARNING` is a warning, `INFO` and `NOTICE` produce no finding, and a ' +
    'level this tool does not recognise is reported at `unknown` RATHER THAN ' +
    'IGNORED. `disks` counts the LEAF devices beneath every pool — a grouping ' +
    'vdev is not counted, because a degraded mirror is degraded because of a ' +
    'member and counting both would report one failed disk twice. `total`, ' +
    '`healthy`, `unhealthy` and `unranked` are those counts, and `worst` names ' +
    'the devices that are not healthy, each with the `pool` it is in, its ' +
    '`name` in the vdev tree, the `disk` it sits on — null where the system can ' +
    'no longer resolve one, which is what a pulled or dead device looks like — ' +
    'and its `status`. `FAULTED`, `DEGRADED`, `OFFLINE`, `UNAVAIL` and ' +
    '`REMOVED` are failures; `ONLINE` is healthy, as are `AVAIL` and `INUSE` ON ' +
    'A SPARE, where they mean an idle spare and one swapped in for a failed ' +
    'disk — THE DISK IT REPLACED IS COUNTED SEPARATELY IN WHATEVER STATE IT IS ' +
    'IN. Any other state is `unranked`, which is this report saying it does not ' +
    'know what that state means. THIS SECTION IS NOT SMART DATA: it is what ZFS ' +
    'says about devices that are in a pool, so a disk attached to the system ' +
    'and belonging to no pool does not appear here at all, and a disk failing ' +
    'in a way ZFS has not yet noticed reads as `ONLINE`. `updates` carries ' +
    '`update_available`, `current_version`, `new_version`, `check_error` and ' +
    '`version_error` exactly as `system_update_status` reports them. AN ' +
    'AVAILABLE UPDATE IS DELIBERATELY NOT A FINDING and does not move the ' +
    'verdict, because being a release behind is not a fault. THE SECTION HAS ' +
    'TWO FAILURE CHANNELS AND EACH IS ITS OWN FINDING AT `unknown`: a check ' +
    'that did not complete, named by `check_error`, which leaves ' +
    '`update_available` null — that system may have gone unchecked for months ' +
    '— and the SEPARATE read of the version it is running now, named by ' +
    '`version_error`, which leaves `current_version` null. The two are ' +
    'independent: a system can answer the update check and still fail to say ' +
    'what it is running. ' +
    'EVERY COUNT AND EVERY REASON IS COMPUTED OVER EVERYTHING THE SECTION READ, ' +
    `and only the three lists are capped, at ${MAX_LISTED} entries each with a ` +
    '`truncated` flag saying whether anything was left out. So truncation can ' +
    'drop the line describing a finding and can never drop the finding, which ' +
    'is in `reasons` and in the counts either way. `pools` and `disks` come ' +
    'from two SEPARATE reads of the pools, taken at slightly different ' +
    'instants, so a pool imported or exported between them can appear in one ' +
    'and not the other. This tool only reads. It does not scrub, replace a ' +
    'disk, dismiss an alert, free space or install an update. NO field beyond ' +
    'those named here is returned, whatever a later TrueNAS release adds to any ' +
    'of the four underlying responses.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler(ctx) {
    const [pools, alerts, disks, updates] = await Promise.all([
      section(() => poolStatus.handler(ctx, {}), poolEntries),
      section(() => alertsList.handler(ctx, {}), alertEntries),
      section(() => poolTopology.handler(ctx, {}), deviceTally),
      section(() => updateStatus.handler(ctx, {}), updateReport),
    ]);

    // An operator's dismissal is an acknowledgement, so only an explicit
    // `true` keeps an alert out of the judgement; an unreadable flag is judged.
    const judged =
      alerts.value === null ? null : alerts.value.filter((alert) => alert.dismissed !== true);
    const counts = judged === null ? null : alertCounts(judged);
    // Worst first, so the cap keeps the worst; stable within a level.
    const bySeverity =
      judged === null ? null : [...judged].sort((a, b) => alertRank(b.level) - alertRank(a.level));

    const reasons: Reason[] = [
      ...(pools.unavailable === null ? [] : [unavailableReason('pools', pools.unavailable)]),
      ...(pools.value === null ? [] : poolReasons(pools.value)),
      ...(alerts.unavailable === null ? [] : [unavailableReason('alerts', alerts.unavailable)]),
      ...(counts === null ? [] : alertReasons(counts)),
      ...(disks.unavailable === null ? [] : [unavailableReason('disks', disks.unavailable)]),
      ...(disks.value === null ? [] : deviceReasons(disks.value)),
      ...(updates.unavailable === null ? [] : [unavailableReason('updates', updates.unavailable)]),
      ...(updates.value === null ? [] : updateReasons(updates.value)),
    ];

    return {
      verdict: verdictOf(reasons),
      reasons,
      pools: {
        unavailable: pools.unavailable,
        reported: pools.value === null ? null : pools.value.length,
        entries: pools.value === null ? null : pools.value.slice(0, MAX_LISTED),
        truncated: pools.value === null ? null : pools.value.length > MAX_LISTED,
      },
      alerts: {
        unavailable: alerts.unavailable,
        total: alerts.value === null ? null : alerts.value.length,
        dismissed: alerts.value === null || judged === null ? null : alerts.value.length - judged.length,
        by_level: counts,
        most_severe: bySeverity === null ? null : bySeverity.slice(0, MAX_LISTED),
        truncated: bySeverity === null ? null : bySeverity.length > MAX_LISTED,
      },
      disks: {
        unavailable: disks.unavailable,
        total: disks.value?.total ?? null,
        healthy: disks.value?.healthy ?? null,
        unhealthy: disks.value?.unhealthy ?? null,
        unranked: disks.value?.unranked ?? null,
        worst: disks.value === null ? null : disks.value.notable.slice(0, MAX_LISTED),
        truncated: disks.value === null ? null : disks.value.notable.length > MAX_LISTED,
      },
      updates: {
        unavailable: updates.unavailable,
        update_available: updates.value?.update_available ?? null,
        current_version: updates.value?.current_version ?? null,
        new_version: updates.value?.new_version ?? null,
        check_error: updates.value?.check_error ?? null,
        version_error: updates.value?.version_error ?? null,
      },
    };
  },
};
