import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { resultsBlock } from '../helpers/results';

/**
 * The read-only sweep's decisions, apart from the session that makes the
 * calls (read-only.spec.ts), so they are checked without a system
 * (sweep.spec.ts, in `yarn test`).
 *
 * Which tools are swept comes from `tools/list` alone, so a new read-only tool
 * is swept with no change here. What is kept by hand is keyed by ARGUMENT, not
 * by tool: where a required argument's value comes from. A tool needing an
 * argument with no source is skipped, and the reason names this file. The
 * exceptions are keyed by tool: CHOICE_ARGUMENTS, for a tool whose schema
 * cannot say what it needs, and TOOL_ARGUMENT_SOURCES, for one that takes
 * only some of what the argument's source lists.
 */

export type Row = Record<string, unknown>;

/** Where a required argument's value comes from: an earlier tool's result. */
export interface ArgumentSource {
  tool: string;
  /** What the system has none of when `pick` finds nothing, e.g. "dataset". */
  noun: string;
  /** The specs that call the tool needing this argument against one they
   * make, which the skip names in place of the system having none. */
  readBy?: string;
  /** The arguments to call with, read from the source's value, or null. */
  pick(value: unknown): Row | null;
}

export function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The rows of a list result: the value itself, or its `key` field. */
export function rows(value: unknown, key?: string): Row[] {
  const list = key === undefined ? value : isRow(value) ? value[key] : undefined;
  return Array.isArray(list) ? list.filter(isRow) : [];
}

export const ARGUMENT_SOURCES: Record<string, ArgumentSource> = {
  dataset: {
    tool: 'storage_list_datasets',
    noun: 'dataset',
    pick: (value) => {
      const row = rows(value).find((dataset) => typeof dataset['id'] === 'string');
      return row ? { dataset: row['id'] } : null;
    },
  },
  app_name: {
    tool: 'apps_list',
    noun: 'app',
    readBy: 'apps.spec.ts',
    pick: (value) => {
      const row = rows(value).find((app) => typeof app['name'] === 'string');
      return row ? { app_name: row['name'] } : null;
    },
  },
  vm: {
    // vm_logs reads libvirt VMs only, by the numeric id vms_list reports.
    tool: 'vms_list',
    noun: 'libvirt VM',
    readBy: 'vm-power.spec.ts',
    pick: (value) => {
      const row = rows(value, 'vms').find(
        (vm) => vm['source'] === 'vm' && typeof vm['id'] === 'number',
      );
      return row ? { vm: row['id'] } : null;
    },
  },
  share: {
    // An SMB share by name, an NFS share by path; the protocol is passed too,
    // so a name one share has and a path another exports is not ambiguous.
    tool: 'shares_list',
    noun: 'SMB or NFS share',
    readBy: 'smb-share-create.spec.ts and nfs-share-create.spec.ts',
    pick: (value) => {
      for (const share of rows(value, 'shares')) {
        const key = share['protocol'] === 'SMB' ? share['name'] : share['path'];
        if ((share['protocol'] === 'SMB' || share['protocol'] === 'NFS') && typeof key === 'string') {
          return { share: key, protocol: share['protocol'] };
        }
      }
      return null;
    },
  },
};

/**
 * Where one tool reads an argument from a source of its own instead of
 * ARGUMENT_SOURCES', because what it can be called with is narrower. Keyed by
 * tool, then argument.
 */
export const TOOL_ARGUMENT_SOURCES: Record<string, Record<string, ArgumentSource>> = {
  vm_console_read: {
    // A VM that is not running has no console, and the tool says so as an error.
    vm: {
      tool: 'vms_list',
      noun: 'running libvirt VM',
      readBy: 'vm-power.spec.ts',
      pick: (value) => {
        const row = rows(value, 'vms').find(
          (vm) => vm['source'] === 'vm' && typeof vm['id'] === 'number' && vm['state'] === 'RUNNING',
        );
        return row ? { vm: row['id'] } : null;
      },
    },
  },
};

/**
 * Arguments for a tool that takes exactly one of several, which its schema
 * cannot mark required, so it lists none and a bare call is refused. Keyed by
 * tool; each value is the one choice the sweep makes.
 */
export const CHOICE_ARGUMENTS: Record<string, Row> = {
  // `apps` or `search`. A search reads the catalog without naming an app the
  // appliance's catalog may lack; an empty match list still passes.
  app_catalog_details: { search: 'media' },
};

/** The arguments a tool requires, without the executor's own `systems`. */
export function requiredArguments(tool: Tool): string[] {
  const required = tool.inputSchema.required ?? [];
  return required.filter((name) => name !== 'systems');
}

/**
 * The tools `tools/list` marks read-only, those needing no argument first:
 * they are the sources the rest read their arguments from.
 */
export function sweepOrder(tools: Tool[]): Tool[] {
  const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint === true);
  return [
    ...readOnly.filter((tool) => requiredArguments(tool).length === 0),
    ...readOnly.filter((tool) => requiredArguments(tool).length > 0),
  ];
}

/**
 * The arguments to call a tool with, from the values of the tools that have
 * passed so far, or why it is skipped.
 */
export function argumentsFor(
  tool: Tool,
  passed: ReadonlyMap<string, unknown>,
): { args: Row } | { skip: string } {
  let args: Row = { ...CHOICE_ARGUMENTS[tool.name] };
  for (const name of requiredArguments(tool)) {
    const source = TOOL_ARGUMENT_SOURCES[tool.name]?.[name] ?? ARGUMENT_SOURCES[name];
    if (source === undefined) {
      return {
        skip:
          `no source for its required argument "${name}"; ` +
          'add one to ARGUMENT_SOURCES in tests/truenas/sweep.ts',
      };
    }
    if (!passed.has(source.tool)) {
      return { skip: `"${name}" is read from ${source.tool}, which did not pass` };
    }
    const picked = source.pick(passed.get(source.tool));
    if (picked === null) {
      return {
        skip:
          source.readBy === undefined
            ? `the system has no ${source.noun} to read: ${source.tool} reported none`
            : `read by ${source.readBy} against one made there; ` +
              `${source.tool} reported no ${source.noun} here`,
      };
    }
    args = { ...args, ...picked };
  }
  return { args };
}

/**
 * Whether one read-only call passed: it asked for no confirmation, did not
 * fail, and answered SUCCESS for the one system called. Its value is not
 * judged: an empty list, or a feature reported missing, is the tool's answer.
 */
export function checkResult(
  result: CallToolResult,
  system: string,
  elicited: boolean,
): { value: unknown } | { failure: string } {
  const text = result.content
    .map((part) => (part.type === 'text' ? part.text : `[${part.type}]`))
    .join('\n');
  if (elicited) {
    return { failure: 'asked for confirmation; a read-only tool must never plan' };
  }
  // A call whose one system failed is also isError, so the entry is read
  // first: its message is the reason. An error with no entries is the server's.
  let entries: unknown;
  try {
    entries = JSON.parse(resultsBlock(text).json);
  } catch {
    const what = result.isError === true ? 'the call failed' : 'no per-system results';
    return { failure: `${what}: ${text}` };
  }
  if (!Array.isArray(entries) || entries.length !== 1 || !isRow(entries[0])) {
    return { failure: `expected one result, for ${system}: ${text}` };
  }
  const [entry] = entries as Row[];
  if (entry?.['system'] !== system) {
    return { failure: `the result is not for ${system}: ${text}` };
  }
  if (entry['status'] !== 'SUCCESS') {
    const error = isRow(entry['error']) ? entry['error']['message'] : undefined;
    return { failure: `${String(entry['status'])}: ${String(error ?? text)}` };
  }
  if (entry['jobFailures'] !== undefined) {
    return { failure: `a job it started failed: ${JSON.stringify(entry['jobFailures'])}` };
  }
  return { value: entry['value'] };
}

export type SweepOutcome =
  | { tool: string; status: 'PASS' }
  | { tool: string; status: 'FAIL' | 'SKIP'; reason: string };

/** One line per tool, in the order swept, then the counts. */
export function formatSummary(outcomes: SweepOutcome[]): string {
  const count = (status: SweepOutcome['status']): number =>
    outcomes.filter((outcome) => outcome.status === status).length;
  const lines = outcomes.map((outcome) =>
    outcome.status === 'PASS'
      ? `PASS  ${outcome.tool}`
      : `${outcome.status}  ${outcome.tool} — ${outcome.reason}`,
  );
  return [
    `read-only sweep: ${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIP')} skipped`,
    ...lines,
  ].join('\n');
}
