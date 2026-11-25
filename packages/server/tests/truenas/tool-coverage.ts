/**
 * What a tier-4 run did with each mutating tool, printed at its end
 * (tool-reporter.ts), so the coverage claim of pairings.spec.ts, which counts
 * a tool as tested where any spec calls it, can be checked against the run.
 * A journey records on its test, or on its suite from a hook, each tool it
 * planned and each it changed the system with (journey.ts). A tool with
 * neither is skipped, with the reasons of the skipped tests whose source
 * calls it, or not reached. Any tool also lists those skip reasons, so a
 * skipped variant, such as a scrub's pause, is seen beside the one that ran.
 *
 * This file needs no system and imports nothing from vitest's runtime, so
 * tool-coverage.spec.ts checks it in `yarn test`.
 */

export type ToolOutcome = 'planned' | 'changed';

declare module 'vitest' {
  export interface TaskMeta {
    /** The mutating tools a test, or a suite's hook, planned or changed the system with (journey.ts). */
    tools?: Record<string, ToolOutcome>;
  }
}

/** `tools` with `tool` recorded as `outcome`; a change outranks a plan. */
export function recordOutcome(
  tools: Readonly<Record<string, ToolOutcome>> | undefined,
  tool: string,
  outcome: ToolOutcome,
): Record<string, ToolOutcome> {
  return { ...tools, [tool]: tools?.[tool] === 'changed' ? 'changed' : outcome };
}

/** `source` with each comment line blank, so every other line keeps its number. */
export function withoutComments(source: string): string {
  return source
    .split('\n')
    .map((line) => (/^\s*(\/\/|\/?\*)/.test(line) ? '' : line))
    .join('\n');
}

/**
 * True where `source` calls `tool`: as the `tool` of an actThenRead, the first
 * argument of planOnly or decline, or the `name` of a callTool. Strip comment
 * lines first (`withoutComments`).
 */
export function callsTool(source: string, tool: string): boolean {
  return new RegExp(`(\\btool: |\\bplanOnly\\(|\\bdecline\\(|\\bname: )['"]${tool}['"]`).test(source);
}

/**
 * The source of the test starting at line `start` (1-based) of `lines`: up to
 * the next line in `starts`, where a test or suite of the same file starts, or
 * to the end of the file.
 */
export function testSource(lines: readonly string[], start: number, starts: readonly number[]): string {
  const next = Math.min(...starts.filter((line) => line > start), lines.length + 1);
  return lines.slice(start - 1, next - 1).join('\n');
}

/** A skipped test: its own source, and why it skipped. */
export interface SkippedTest {
  source: string;
  reason: string;
}

export type ToolStatus = 'changed' | 'planned' | 'skipped' | 'not reached';

export interface ToolCoverage {
  tool: string;
  status: ToolStatus;
  /** Why each test that calls it skipped, without repeats. */
  skips: string[];
}

/**
 * Each of `mutating`, in order: changed where a record says so, planned where
 * one says only that, skipped where a test calling it skipped or `untested`
 * names it, and not reached otherwise.
 */
export function toolCoverage(
  mutating: readonly string[],
  recorded: ReadonlyArray<Readonly<Record<string, ToolOutcome>>>,
  skipped: readonly SkippedTest[],
  untested: Readonly<Record<string, string>>,
): ToolCoverage[] {
  return mutating.map((tool) => {
    const outcomes = recorded.map((tools) => tools[tool]);
    const skips = [...new Set(skipped.filter((test) => callsTool(test.source, tool)).map((test) => test.reason))];
    if (Object.hasOwn(untested, tool)) {
      skips.push(`no tier-4 spec calls it: ${untested[tool]}`);
    }
    const status: ToolStatus = outcomes.includes('changed')
      ? 'changed'
      : outcomes.includes('planned')
        ? 'planned'
        : skips.length > 0
          ? 'skipped'
          : 'not reached';
    return { tool, status, skips };
  });
}

const LABELS: Record<ToolStatus, string> = {
  changed: 'changed the system',
  planned: 'planned only',
  skipped: 'skipped',
  'not reached': 'not reached',
};

const ORDER: readonly ToolStatus[] = ['not reached', 'skipped', 'planned', 'changed'];

/**
 * A count per status, then one line per tool, the least covered first: what
 * happened to it, and each reason a test calling it skipped. A tool not
 * reached was called only by tests that failed or did not run.
 */
export function formatToolCoverage(coverage: readonly ToolCoverage[]): string {
  const counts = [...ORDER]
    .reverse()
    .map((status) => `${coverage.filter((row) => row.status === status).length} ${LABELS[status]}`);
  const lines = ORDER.flatMap((status) =>
    coverage
      .filter((row) => row.status === status)
      .map((row) => {
        const label = row.status === 'skipped' ? '' : 'also skipped: ';
        const why = row.skips.length === 0 ? '' : ` — ${label}${row.skips.join('; ')}`;
        return `  ${LABELS[status].padEnd(18)}  ${row.tool}${why}`;
      }),
  );
  return [`tier 4 mutating tools: ${counts.join(', ')}`, ...lines].join('\n');
}
