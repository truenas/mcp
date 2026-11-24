import { readFileSync } from 'node:fs';
import type { SerializedError, UserConsoleLog } from 'vitest';
import type { Reporter, TestCase, TestModule, TestSpecification, TestSuite } from 'vitest/node';
import CapabilityReporter from './capability-reporter';
import {
  type Failure,
  failureBlock,
  header,
  type Outcome,
  resultLine,
  slowFiles,
  tallyLines,
  titlePath,
} from './list-format';

/**
 * Tier 4's console output (list-format.ts has the lines): a header, one line
 * per test as it finishes, then every failure in full, the slow files, the
 * capability summary (capability-reporter.ts) and the tally. A failed
 * beforeAll or afterAll is listed under its suite, and a module that failed
 * to load under its file. A test vitest skipped because its suite's beforeAll
 * failed never started, so it is counted as did not run and gets no line; one
 * skipped on purpose in that suite is still a skip.
 */

/** Playwright's defaults for `reportSlowTests`. */
const SLOW_FILE_MS = 300_000;
const SLOW_FILE_MAX = 5;

function names(node: TestCase | TestSuite): string[] {
  const path: string[] = [];
  let current: TestCase | TestSuite | TestModule = node;
  while (current.type !== 'module') {
    path.unshift(current.name);
    current = current.parent;
  }
  return path;
}

function title(node: TestCase | TestSuite): string {
  return titlePath(node.module.moduleId, node.location, names(node));
}

function readSource(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** True when a suite around the test, or its module, reported an error: a hook failed. */
function suiteFailed(test: TestCase): boolean {
  let node: TestSuite | TestModule = test.parent;
  while (node.type !== 'module') {
    if (node.errors().length > 0) {
      return true;
    }
    node = node.parent;
  }
  return node.errors().length > 0;
}

/** True for `it.skip`, `skipIf`, `needs(...)` and `describe.skip`; a test a failed beforeAll kept from starting is still `run`. */
function skippedOnPurpose(test: TestCase): boolean {
  return test.options.mode === 'skip' || test.options.mode === 'todo';
}

/** Failures in document order: a module's own errors, a suite's hook errors, a failed test. */
function failuresIn(node: TestModule | TestSuite): Failure[] {
  const failures: Failure[] = [];
  if (node.errors().length > 0) {
    const where =
      node.type === 'module'
        ? titlePath(node.moduleId, undefined, node.children.size === 0 ? [] : ['beforeAll or afterAll hook'])
        : `${title(node)} > beforeAll or afterAll hook`;
    failures.push({ title: where, errors: node.errors() });
  }
  for (const child of node.children) {
    if (child.type === 'suite') {
      failures.push(...failuresIn(child));
    } else if (child.result().state === 'failed') {
      failures.push({ title: title(child), errors: child.result().errors ?? [] });
    }
  }
  return failures;
}

export default class ListReporter implements Reporter {
  private started = 0;
  private index = 0;
  private readonly ready = new Set<string>();
  private readonly printed = new Set<string>();
  private passed = 0;
  private skipped = 0;
  private readonly flaky: string[] = [];

  private readonly print: (line: string) => void;

  /** vitest passes a reporter named by path its options from the config, `{}` without any. */
  constructor(options: { print?: (line: string) => void } = {}) {
    this.print = options.print ?? ((line) => process.stdout.write(`${line}\n`));
  }

  onTestRunStart(specifications: readonly TestSpecification[]): void {
    this.started = performance.now();
    this.print(header(specifications.length));
    this.print('');
  }

  /** A spec's own console output, such as the read-only sweep's summary, passed through as written. */
  onUserConsoleLog(log: UserConsoleLog): void {
    (log.type === 'stdout' ? process.stdout : process.stderr).write(log.content);
  }

  onTestCaseReady(test: TestCase): void {
    this.ready.add(test.id);
  }

  onTestCaseResult(test: TestCase): void {
    // One skipped without being readied may be a failed beforeAll's: the
    // module's end tells, once the suite's error is in.
    if (test.result().state !== 'skipped' || this.ready.has(test.id)) {
      this.report(test);
    }
  }

  onTestModuleEnd(module: TestModule): void {
    for (const test of module.children.allTests()) {
      if (!this.printed.has(test.id) && test.result().state === 'skipped' && (skippedOnPurpose(test) || !suiteFailed(test))) {
        this.report(test);
      }
    }
  }

  onTestRunEnd(modules: readonly TestModule[], unhandled: readonly SerializedError[]): void {
    const failures = modules.flatMap(failuresIn);
    const all = [...failures, ...unhandled.map((error) => ({ title: 'an error not a part of any test', errors: [error] }))];
    this.print('');
    all.forEach((failure, at) => this.printAll(failureBlock(at + 1, failure, readSource)));
    const files = modules.map((module) => ({ file: titlePath(module.moduleId, undefined, []), durationMs: module.diagnostic().duration }));
    this.printAll(slowFiles(files, SLOW_FILE_MS, SLOW_FILE_MAX));
    new CapabilityReporter().onTestRunEnd(modules);
    const unreported = modules.flatMap((module) => [...module.children.allTests()]).filter((test) => !this.printed.has(test.id));
    const interrupted = unreported.filter((test) => test.result().state === 'pending' && this.ready.has(test.id));
    this.printAll(
      tallyLines({
        failed: failures.map((failure) => failure.title),
        interrupted: interrupted.map(title),
        flaky: this.flaky,
        skipped: this.skipped,
        didNotRun: unreported.length - interrupted.length,
        passed: this.passed,
        unhandled: unhandled.length,
        durationMs: performance.now() - this.started,
      }),
    );
  }

  private report(test: TestCase): void {
    const result = test.result();
    const outcome: Outcome = result.state === 'pending' ? 'skipped' : result.state;
    this.printed.add(test.id);
    this.index += 1;
    if (outcome === 'skipped') {
      this.skipped += 1;
    } else if (outcome === 'passed' && test.diagnostic()?.flaky === true) {
      this.flaky.push(title(test));
    } else if (outcome === 'passed') {
      this.passed += 1;
    }
    const note = result.state === 'skipped' ? result.note : undefined;
    this.print(resultLine(this.index, outcome, test.diagnostic()?.duration ?? 0, title(test), note));
  }

  private printAll(lines: readonly string[]): void {
    lines.forEach((line) => this.print(line));
  }
}
