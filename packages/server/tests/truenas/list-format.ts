import { relative } from 'node:path';

/**
 * The lines tier 4's list reporter prints (list-reporter.ts), after
 * truenas/webui's e2e/support/list-reporter.ts, which follows Playwright's
 * list reporter: one line per test with the duration at a fixed column, every
 * failure in full, then the tally. Pure, so list-reporter.spec.ts checks it
 * without running a suite.
 */

export type Outcome = 'passed' | 'failed' | 'skipped';

const MARKS: Record<Outcome, string> = { passed: '✅', failed: '❌', skipped: '➖' };

/** An error as vitest hands it to a reporter; only these fields are read. */
export interface ReportedError {
  name?: string;
  message: string;
  stack?: string;
  diff?: string;
}

export interface Failure {
  /** `file:line:col > describe > title`, as on the test's own line. */
  title: string;
  errors: readonly ReportedError[];
}

export interface Tally {
  failed: string[];
  interrupted: string[];
  flaky: string[];
  skipped: number;
  didNotRun: number;
  passed: number;
  /** Errors vitest raised outside any test, module or hook. */
  unhandled: number;
  durationMs: number;
}

/** Playwright's format: `999ms`, `3.9s`, `3.9m`, `1.2h`. */
export function formatDuration(ms: number): string {
  if (Math.round(ms) < 1000) {
    return `${Math.round(ms)}ms`;
  }
  for (const [unit, size] of [['s', 1000], ['m', 60_000]] as const) {
    const value = (ms / size).toFixed(1);
    if (Number(value) < 60) {
      return `${value}${unit}`;
    }
  }
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

export function header(files: number): string {
  // fileParallelism is off in vitest.truenas.config.ts, so always one worker.
  return `Running ${files} test file${files === 1 ? '' : 's'} using 1 worker`;
}

/** `file:line:col > describe > title`, the file relative to `cwd`. */
export function titlePath(
  file: string,
  location: { line: number; column: number } | undefined,
  names: readonly string[],
  cwd = process.cwd(),
): string {
  const where = location === undefined ? relative(cwd, file) : `${relative(cwd, file)}:${location.line}:${location.column}`;
  return [where, ...names].join(' > ');
}

/** One test's line; a skip's reason follows its title in brackets. */
export function resultLine(index: number, outcome: Outcome, durationMs: number, title: string, note?: string): string {
  const reason = note === undefined || note === '' ? '' : ` [${note}]`;
  return `${MARKS[outcome]}  ${String(index).padStart(3)}  [ ${formatDuration(durationMs).padStart(5)}] > ${title}${reason}`;
}

interface Frame {
  file: string;
  line: number;
  column: number;
}

const FRAME = /^\s*at (?:.*\()?(?:file:\/\/)?(\/[^()]+?):(\d+):(\d+)\)?$/;

function stackLines(stack: string | undefined): string[] {
  return (stack ?? '')
    .split('\n')
    .filter((line) => /^\s*at /.test(line) && !line.includes('node_modules') && !line.includes('node:'));
}

function firstFrame(lines: readonly string[]): Frame | undefined {
  for (const line of lines) {
    const match = FRAME.exec(line);
    if (match !== null) {
      return { file: match[1], line: Number(match[2]), column: Number(match[3]) };
    }
  }
  return undefined;
}

/** Playwright's source snippet: two lines either side, a caret under the column. */
function snippet(frame: Frame, readSource: (file: string) => string | undefined): string[] {
  const source = readSource(frame.file)?.split('\n');
  if (source === undefined || frame.line > source.length) {
    return [];
  }
  const first = Math.max(1, frame.line - 2);
  const last = Math.min(source.length, frame.line + 2);
  const width = String(last).length;
  const lines: string[] = [];
  for (let number = first; number <= last; number++) {
    const gutter = `${number === frame.line ? '>' : ' '} ${String(number).padStart(width)} |`;
    lines.push(`    ${gutter} ${source[number - 1]}`.trimEnd());
    if (number === frame.line) {
      lines.push(`      ${' '.repeat(width)} | ${' '.repeat(Math.max(0, frame.column - 1))}^`);
    }
  }
  return lines;
}

function errorLines(error: ReportedError, readSource: (file: string) => string | undefined, cwd: string): string[] {
  const indent = (text: string): string[] => text.split('\n').map((line) => `    ${line}`.trimEnd());
  const lines = indent(`${error.name ?? 'Error'}: ${error.message}`);
  if (error.diff !== undefined && error.diff !== '') {
    lines.push('', ...indent(error.diff));
  }
  const stack = stackLines(error.stack);
  const frame = firstFrame(stack);
  const code = frame === undefined ? [] : snippet(frame, readSource);
  if (code.length > 0) {
    lines.push('', ...code);
  }
  if (stack.length > 0) {
    lines.push('', ...stack.map((line) => `    ${line.trim().replaceAll(`${cwd}/`, '')}`));
  }
  return lines;
}

/** A numbered failure: its title, then each error's message, snippet and stack. */
export function failureBlock(
  number: number,
  failure: Failure,
  readSource: (file: string) => string | undefined,
  cwd = process.cwd(),
): string[] {
  const lines = [`  ${number}) ${failure.title}`];
  for (const error of failure.errors) {
    lines.push('', ...errorLines(error, readSource, cwd));
  }
  return [...lines, ''];
}

/** Playwright's slow-file lines, for the files at or over `thresholdMs`, slowest first, at most `max`. */
export function slowFiles(files: ReadonlyArray<{ file: string; durationMs: number }>, thresholdMs: number, max: number): string[] {
  return [...files]
    .filter((file) => file.durationMs >= thresholdMs)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, max)
    .map((file) => `  Slow test file: ${file.file} (${formatDuration(file.durationMs)})`);
}

/** The run's last lines, in Playwright's order and words; a zero count is left out. */
export function tallyLines(tally: Tally): string[] {
  const lines: string[] = [];
  for (const [word, titles] of [['failed', tally.failed], ['interrupted', tally.interrupted], ['flaky', tally.flaky]] as const) {
    if (titles.length > 0) {
      lines.push(`  ${titles.length} ${word}`, ...titles.map((title) => `    ${title}`));
    }
  }
  if (tally.skipped > 0) {
    lines.push(`  ${tally.skipped} skipped`);
  }
  if (tally.didNotRun > 0) {
    lines.push(`  ${tally.didNotRun} did not run`);
  }
  lines.push(`  ${tally.passed} passed (${formatDuration(tally.durationMs)})`);
  if (tally.unhandled > 0) {
    const verb = tally.unhandled === 1 ? 'error was' : 'errors were';
    lines.push(`  ${tally.unhandled} ${verb} not a part of any test`);
  }
  return lines;
}
