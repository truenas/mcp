import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { startVitest } from 'vitest/node';
import { failureBlock, formatDuration, header, resultLine, slowFiles, tallyLines, titlePath } from './list-format';
import ListReporter from './list-reporter';

const CWD = '/work/packages/server';
const FILE = `${CWD}/tests/truenas/pool-scrub.spec.ts`;

describe('formatDuration', () => {
  it.each([
    [0, '0ms'],
    [999, '999ms'],
    [999.6, '1.0s'],
    [3_655, '3.7s'],
    [59_990, '1.0m'],
    [134_867, '2.2m'],
    [3_600_000, '1.0h'],
  ])('%d ms reads %s', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe('a test line', () => {
  const title = titlePath(FILE, { line: 381, column: 3 }, ['pool_scrub_run', 'pauses a scrub'], CWD);

  it('names the file relative to the working directory, then each suite and the title', () => {
    expect(title).toBe('tests/truenas/pool-scrub.spec.ts:381:3 > pool_scrub_run > pauses a scrub');
  });

  it('puts the mark first, then the padded index, then the duration at a fixed column', () => {
    expect(resultLine(7, 'passed', 3_655, title)).toBe(`✅    7  [  3.7s] > ${title}`);
    expect(resultLine(137, 'failed', 234_000, title)).toBe(`❌  137  [  3.9m] > ${title}`);
    expect(resultLine(8, 'skipped', 0, title)).toBe(`➖    8  [   0ms] > ${title}`);
    expect(resultLine(9, 'passed', 999, title)).toBe(`✅    9  [ 999ms] > ${title}`);
  });

  it('follows a skip with its reason in brackets', () => {
    expect(resultLine(8, 'skipped', 0, title, 'the scrub had finished')).toBe(`➖    8  [   0ms] > ${title} [the scrub had finished]`);
  });

  it('heads the run with the file count and one worker', () => {
    expect(header(1)).toBe('Running 1 test file using 1 worker');
    expect(header(54)).toBe('Running 54 test files using 1 worker');
  });
});

describe('a failure', () => {
  const source = ['line 1', 'line 2', "  it('pauses', async () => {", '    expect(state).toBe(2);', '  });', 'line 6'].join('\n');
  const error = {
    name: 'AssertionError',
    message: 'expected 1 to be 2 // Object.is equality',
    diff: '- Expected\n+ Received\n\n- 2\n+ 1',
    stack: [
      'AssertionError: expected 1 to be 2 // Object.is equality',
      `    at ${CWD}/node_modules/@vitest/expect/dist/index.js:1:1`,
      `    at ${FILE}:4:19`,
      '    at node:internal/process/task_queues:95:5',
    ].join('\n'),
  };

  it('prints the message, the diff, the source around the line, then the stack without node_modules', () => {
    const lines = failureBlock(1, { title: 'tests/truenas/pool-scrub.spec.ts:3:3 > pauses', errors: [error] }, () => source, CWD);
    expect(lines).toEqual([
      '  1) tests/truenas/pool-scrub.spec.ts:3:3 > pauses',
      '',
      '    AssertionError: expected 1 to be 2 // Object.is equality',
      '',
      '    - Expected',
      '    + Received',
      '',
      '    - 2',
      '    + 1',
      '',
      '      2 | line 2',
      "      3 |   it('pauses', async () => {",
      '    > 4 |     expect(state).toBe(2);',
      '        |                   ^',
      '      5 |   });',
      '      6 | line 6',
      '',
      '    at tests/truenas/pool-scrub.spec.ts:4:19',
      '',
    ]);
  });

  it('leaves the snippet out when the source cannot be read', () => {
    const lines = failureBlock(2, { title: 'x', errors: [error] }, () => undefined, CWD);
    expect(lines).not.toContain('    > 4 |     expect(state).toBe(2);');
    expect(lines).toContain('    at tests/truenas/pool-scrub.spec.ts:4:19');
  });
});

describe('the end of the run', () => {
  it('lists the slow files, slowest first, up to the maximum', () => {
    const files = [
      { file: 'a.spec.ts', durationMs: 400_000 },
      { file: 'b.spec.ts', durationMs: 100_000 },
      { file: 'c.spec.ts', durationMs: 900_000 },
    ];
    expect(slowFiles(files, 300_000, 5)).toEqual(['  Slow test file: c.spec.ts (15.0m)', '  Slow test file: a.spec.ts (6.7m)']);
    expect(slowFiles(files, 300_000, 1)).toEqual(['  Slow test file: c.spec.ts (15.0m)']);
  });

  it('tallies in Playwright’s order and words, leaving out zero counts', () => {
    const lines = tallyLines({
      failed: ['a.spec.ts:3:3 > fails', 'b.spec.ts:1:1 > setup > beforeAll or afterAll hook'],
      interrupted: [],
      flaky: [],
      skipped: 4,
      didNotRun: 2,
      passed: 10,
      unhandled: 1,
      durationMs: 192_000,
    });
    expect(lines).toEqual([
      '  2 failed',
      '    a.spec.ts:3:3 > fails',
      '    b.spec.ts:1:1 > setup > beforeAll or afterAll hook',
      '  4 skipped',
      '  2 did not run',
      '  10 passed (3.2m)',
      '  1 error was not a part of any test',
    ]);
  });
});

describe('ListReporter in a vitest run', () => {
  // Starts a vitest run of its own, which outlasts the default timeout on a loaded runner.
  it('prints a line per test, a skip beside a failed hook, the hook failure among the failures, and the tally', async () => {
    const lines: string[] = [];
    const root = fileURLToPath(new URL('./fixtures/list-reporter/', import.meta.url));
    // No cache, which would be written beside the fixtures; one file at a time, as tier 4 runs.
    const vitest = await startVitest('test', [], {
      root,
      include: ['*.fixture.ts'],
      includeTaskLocation: true,
      fileParallelism: false,
      cache: false,
      watch: false,
      config: false,
      reporters: [new ListReporter({ print: (line) => lines.push(line) })],
    });
    await vitest.close();
    const output = lines.join('\n').replaceAll(`${process.cwd()}/`, '');

    expect(lines[0]).toBe('Running 2 test files using 1 worker');
    expect(output).toMatch(/✅ {4}1 {2}\[ *\d+ms\] > .*journey\.fixture\.ts:6:3 > a journey > passes$/m);
    expect(output).toMatch(/❌ {4}2 {2}\[.*\] > .*:10:3 > a journey > fails$/m);
    expect(output).toMatch(/➖ {4}3 {2}\[.*\] > .*:14:3 > a journey > skips with a reason \[the scrub had finished before it could be paused\]$/m);
    expect(output).toMatch(/➖ {4}4 {2}\[.*\] > .*:34:3 > a journey without its capability > is skipped$/m);
    expect(output).toMatch(/➖ {4}5 {2}\[.*\] > .*:28:6 > a journey whose setup fails > lacks its capability$/m);
    expect(output).not.toMatch(/> never runs/);
    expect(output).toMatch(/^ {2}2\) .*journey\.fixture\.ts:19:1 > a journey whose setup fails > beforeAll or afterAll hook$/m);
    expect(output).toContain('    Error: pool_create was refused');
    expect(output).toMatch(/^ {2}3\) .*unloadable\.fixture\.ts$/m);
    expect(output).toContain('    Error: TN_HOST names no system');
    expect(output).toMatch(
      /^ {2}3 failed\n.*> fails\n.*> beforeAll or afterAll hook\n.*unloadable\.fixture\.ts\n {2}3 skipped\n {2}1 did not run\n {2}1 passed \(.*\)$/m,
    );
  }, 30_000);
});
