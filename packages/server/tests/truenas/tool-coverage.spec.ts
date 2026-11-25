import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { startVitest } from 'vitest/node';
import { CAPABILITIES, CAPABILITIES_KEY, type Capabilities } from './capabilities';
import {
  callsTool,
  formatToolCoverage,
  recordOutcome,
  testSource,
  type ToolOutcome,
  toolCoverage,
  withoutComments,
} from './tool-coverage';
import { toolCoverageLines } from './tool-reporter';

describe('recordOutcome', () => {
  it('records a plan, then a change over it, and never a plan over a change', () => {
    const planned = recordOutcome(undefined, 'dataset_create', 'planned');
    expect(planned).toEqual({ dataset_create: 'planned' });
    const changed = recordOutcome(planned, 'dataset_create', 'changed');
    expect(changed).toEqual({ dataset_create: 'changed' });
    expect(recordOutcome(changed, 'dataset_create', 'planned')).toEqual({ dataset_create: 'changed' });
    expect(recordOutcome(changed, 'pool_create', 'planned')).toEqual({ dataset_create: 'changed', pool_create: 'planned' });
  });
});

describe('callsTool', () => {
  it('finds a tool as an actThenRead, a planOnly, a decline or a callTool names it', () => {
    expect(callsTool("tool: 'pool_scrub_run',", 'pool_scrub_run')).toBe(true);
    expect(callsTool("journey.planOnly('disk_identify', {})", 'disk_identify')).toBe(true);
    expect(callsTool('journey.decline("snapshots_create", {})', 'snapshots_create')).toBe(true);
    expect(callsTool("callTool({ name: 'system_info' })", 'system_info')).toBe(true);
    expect(callsTool("tool: 'pool_scrub_run_x'", 'pool_scrub_run')).toBe(false);
    expect(callsTool("read('pool_scrub_run')", 'pool_scrub_run')).toBe(false);
  });

  it('finds none on a comment line, which keeps its number blank', () => {
    const source = withoutComments(["  // tool: 'alerts_dismiss'", "   * tool: 'alerts_dismiss'", "  tool: 'alerts_restore'"].join('\n'));
    expect(source.split('\n')).toEqual(['', '', "  tool: 'alerts_restore'"]);
    expect(callsTool(source, 'alerts_dismiss')).toBe(false);
  });
});

describe('testSource', () => {
  it('runs from the test to the next test or suite of the file, or to its end', () => {
    const lines = ['a', 'b', 'c', 'd', 'e'];
    expect(testSource(lines, 2, [1, 2, 4])).toBe('b\nc');
    expect(testSource(lines, 4, [1, 2, 4])).toBe('d\ne');
  });
});

describe('toolCoverage', () => {
  const mutating = ['dataset_create', 'pool_scrub_run', 'system_update_apply', 'alerts_dismiss', 'alerts_restore', 'user_create'];
  const recorded: Array<Record<string, ToolOutcome>> = [
    { dataset_create: 'changed', system_update_apply: 'planned' },
    { pool_scrub_run: 'changed' },
  ];
  const skipped = [
    { source: "tool: 'pool_scrub_run'", reason: 'the scrub had finished' },
    { source: "tool: 'alerts_dismiss'", reason: 'no alert' },
    { source: "tool: 'alerts_dismiss'\ntool: 'alerts_restore'", reason: 'no alert' },
    { source: "planOnly('system_update_apply')", reason: 'no update' },
  ];

  it('marks each tool changed, planned, skipped or not reached, with each skip reason once', () => {
    expect(toolCoverage(mutating, recorded, skipped, { user_create: 'no spec makes users' })).toEqual([
      { tool: 'dataset_create', status: 'changed', skips: [] },
      { tool: 'pool_scrub_run', status: 'changed', skips: ['the scrub had finished'] },
      { tool: 'system_update_apply', status: 'planned', skips: ['no update'] },
      { tool: 'alerts_dismiss', status: 'skipped', skips: ['no alert'] },
      { tool: 'alerts_restore', status: 'skipped', skips: ['no alert'] },
      { tool: 'user_create', status: 'skipped', skips: ['no tier-4 spec calls it: no spec makes users'] },
    ]);
    expect(toolCoverage(['user_create'], recorded, skipped, {})).toEqual([
      { tool: 'user_create', status: 'not reached', skips: [] },
    ]);
  });

  it('prints the counts, then the least covered tools first, each with why it skipped', () => {
    const coverage = toolCoverage([...mutating, 'group_create'], recorded, skipped, {});
    expect(formatToolCoverage(coverage).split('\n')).toEqual([
      'tier 4 mutating tools: 2 changed the system, 1 planned only, 2 skipped, 2 not reached',
      '  not reached         user_create',
      '  not reached         group_create',
      '  skipped             alerts_dismiss — no alert',
      '  skipped             alerts_restore — no alert',
      '  planned only        system_update_apply — also skipped: no update',
      '  changed the system  dataset_create',
      '  changed the system  pool_scrub_run — also skipped: the scrub had finished',
    ]);
  });
});

describe('toolCoverageLines in a vitest run', () => {
  // Starts a vitest run of its own, which outlasts the default timeout on a loaded runner.
  it('reads what tests and hooks recorded, and why each test calling a tool skipped', async () => {
    let lines: string[] = [];
    const root = fileURLToPath(new URL('./fixtures/tool-reporter/', import.meta.url));
    const capabilities = Object.fromEntries(
      CAPABILITIES.map((name) => [name, name === 'nvmeof' ? { present: false, why: 'TN_NVMEOF=1 not set' } : { present: true, how: 'given' }]),
    ) as Capabilities;
    // No cache, which would be written beside the fixtures.
    const vitest = await startVitest('test', [], {
      root,
      include: ['*.fixture.ts'],
      includeTaskLocation: true,
      cache: false,
      watch: false,
      config: false,
      provide: { [CAPABILITIES_KEY]: capabilities },
      reporters: [{ onTestRunEnd: (modules) => void (lines = toolCoverageLines(modules)) }],
    });
    await vitest.close();

    expect(lines[0]).toMatch(/^tier 4 mutating tools: 3 changed the system, 1 planned only, 2 skipped, \d+ not reached$/);
    expect(lines).toContain('  not reached         alerts_restore');
    expect(lines).toContain('  not reached         user_create');
    expect(lines).toContain('  skipped             alerts_dismiss — the system has raised no alert');
    expect(lines).toContain('  skipped             nvmeof_subsystem_create — needs nvmeof: TN_NVMEOF=1 not set');
    expect(lines).toContain('  planned only        system_update_apply — also skipped: the train has no update');
    expect(lines).toContain('  changed the system  pool_create');
    expect(lines).toContain('  changed the system  dataset_create');
    expect(lines).toContain(
      '  changed the system  pool_scrub_run — also skipped: the scrub had finished before it could be paused',
    );
  }, 30_000);
});
