import { readFileSync } from 'node:fs';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import {
  ARGUMENT_SOURCES,
  argumentsFor,
  CHOICE_ARGUMENTS,
  checkResult,
  formatSummary,
  requiredArguments,
  sweepOrder,
  TOOL_ARGUMENT_SOURCES,
  type ArgumentSource,
} from './sweep';
import { FILTER_CASES, filterArguments, filterCaseName, type FilterCase } from './sweep-filters';
import { checkValue } from './sweep-values';

function tool(name: string, readOnly: boolean, required: string[] = []): Tool {
  return {
    name,
    inputSchema: { type: 'object', properties: {}, required: [...required, 'systems'] },
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly },
  };
}

function answer(entries: unknown, isError = false): CallToolResult {
  const text = `${JSON.stringify(entries, null, 2)}\n\nHow to read x results:\n[guidance]`;
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

describe('sweepOrder', () => {
  it('keeps only read-only tools, those needing no argument first', () => {
    const tools = [
      tool('dataset_permissions', true, ['dataset']),
      tool('snapshots_create', false),
      tool('storage_list_datasets', true),
      tool('unannotated', true),
    ];
    delete tools[3]?.annotations;
    expect(sweepOrder(tools).map((t) => t.name)).toEqual([
      'storage_list_datasets',
      'dataset_permissions',
    ]);
  });

  it('does not count the executor argument as required', () => {
    expect(requiredArguments(tool('system_info', true))).toEqual([]);
  });
});

describe('argumentsFor', () => {
  it('calls a tool needing no argument with none', () => {
    expect(argumentsFor(tool('system_info', true), new Map())).toEqual({ args: {} });
  });

  it('reads an argument from the source tool that passed', () => {
    const passed = new Map([['storage_list_datasets', [{ id: 'tank' }, { id: 'tank/a' }]]]);
    expect(argumentsFor(tool('dataset_permissions', true, ['dataset']), passed)).toEqual({
      args: { dataset: 'tank' },
    });
  });

  it('skips, naming the source, when the source did not pass', () => {
    expect(argumentsFor(tool('dataset_permissions', true, ['dataset']), new Map())).toEqual({
      skip: '"dataset" is read from storage_list_datasets, which did not pass',
    });
  });

  it('skips, naming the spec that reads it, when the source listed nothing', () => {
    const passed = new Map<string, unknown>([['apps_list', []]]);
    expect(argumentsFor(tool('app_logs', true, ['app_name']), passed)).toEqual({
      skip: 'read by apps.spec.ts against one made there; apps_list reported no app here',
    });
  });

  it('names specs that exist and call the tool each source feeds', () => {
    const reads: [ArgumentSource | undefined, string][] = [
      [ARGUMENT_SOURCES['app_name'], 'app_logs'],
      [ARGUMENT_SOURCES['vm'], 'vm_logs'],
      [ARGUMENT_SOURCES['share'], 'share_access'],
      [TOOL_ARGUMENT_SOURCES['vm_console_read']?.['vm'], 'vm_console_read'],
    ];
    for (const [argument, toolName] of reads) {
      const specs = argument?.readBy?.split(' and ') ?? [];
      expect(specs.length, toolName).toBeGreaterThan(0);
      for (const spec of specs) {
        const source = readFileSync(new URL(spec, import.meta.url), 'utf8');
        expect(source, spec).toContain(`'${toolName}'`);
      }
    }
  });

  it('reads an argument from the tool\'s own source where it has one', () => {
    const vms = { vms: [{ source: 'vm', id: 3, state: 'STOPPED' }, { source: 'vm', id: 4, state: 'RUNNING' }] };
    const passed = new Map<string, unknown>([['vms_list', vms]]);
    expect(argumentsFor(tool('vm_console_read', true, ['vm']), passed)).toEqual({ args: { vm: 4 } });
    // Every other tool taking `vm` still reads the shared source.
    expect(argumentsFor(tool('vm_logs', true, ['vm']), passed)).toEqual({ args: { vm: 3 } });
  });

  it('skips the console read, naming its spec, where no libvirt VM is running', () => {
    const passed = new Map<string, unknown>([['vms_list', { vms: [{ source: 'vm', id: 3, state: 'STOPPED' }] }]]);
    expect(argumentsFor(tool('vm_console_read', true, ['vm']), passed)).toEqual({
      skip: 'read by vm-power.spec.ts against one made there; vms_list reported no running libvirt VM here',
    });
  });

  it('skips, saying the system has none, when no spec reads it', () => {
    const passed = new Map<string, unknown>([['storage_list_datasets', []]]);
    expect(argumentsFor(tool('dataset_permissions', true, ['dataset']), passed)).toEqual({
      skip: 'the system has no dataset to read: storage_list_datasets reported none',
    });
  });

  it('calls a tool taking one of several arguments with its chosen one', () => {
    expect(argumentsFor(tool('app_catalog_details', true), new Map())).toEqual({
      args: CHOICE_ARGUMENTS['app_catalog_details'],
    });
    expect(CHOICE_ARGUMENTS['app_catalog_details']).toEqual({ search: 'media' });
  });

  it('skips, naming this file, an argument with no source', () => {
    const planned = argumentsFor(tool('new_tool', true, ['widget']), new Map());
    expect(planned).toEqual({
      skip:
        'no source for its required argument "widget"; ' +
        'add one to ARGUMENT_SOURCES in tests/truenas/sweep.ts',
    });
  });
});

describe('ARGUMENT_SOURCES', () => {
  const pick = (name: string, value: unknown): unknown => ARGUMENT_SOURCES[name]?.pick(value);

  it('reads an app by name', () => {
    expect(pick('app_name', [{ name: null }, { name: 'plex' }])).toEqual({ app_name: 'plex' });
  });

  it('reads only a libvirt VM, by its numeric id', () => {
    const vms = [
      { source: 'virt_instance', id: 'win', name: 'win' },
      { source: 'vm', id: 3, name: 'debian' },
    ];
    expect(pick('vm', { vms, failures: [] })).toEqual({ vm: 3 });
    expect(pick('vm', { vms: vms.slice(0, 1), failures: [] })).toBeNull();
  });

  it('reads an SMB share by name and an NFS share by path, with the protocol', () => {
    const smb = { protocol: 'SMB', id: 1, name: 'media', path: '/mnt/tank/media' };
    const nfs = { protocol: 'NFS', id: 1, name: null, path: '/mnt/tank/backups' };
    expect(pick('share', { shares: [smb], failures: [] })).toEqual({
      share: 'media',
      protocol: 'SMB',
    });
    expect(pick('share', { shares: [nfs], failures: [] })).toEqual({
      share: '/mnt/tank/backups',
      protocol: 'NFS',
    });
    expect(pick('share', { shares: [], failures: [] })).toBeNull();
  });
});

describe('checkResult', () => {
  it('passes a SUCCESS for the system, whatever its value holds', () => {
    const result = answer([{ system: 'tier4', status: 'SUCCESS', value: [] }]);
    expect(checkResult(result, 'tier4', false)).toEqual({ value: [] });
  });

  it('fails an elicitation even when the answer looks fine', () => {
    const result = answer([{ system: 'tier4', status: 'SUCCESS', value: {} }]);
    expect(checkResult(result, 'tier4', true)).toEqual({
      failure: 'asked for confirmation; a read-only tool must never plan',
    });
  });

  it('fails an ERROR entry with its message', () => {
    const result = answer(
      [{ system: 'tier4', status: 'ERROR', error: { message: 'boom', errname: null } }],
      true,
    );
    expect(checkResult(result, 'tier4', false)).toEqual({ failure: 'ERROR: boom' });
  });

  it('fails a call the server refused outright', () => {
    const refused: CallToolResult = {
      content: [{ type: 'text', text: 'Unknown tool "x"' }],
      isError: true,
    };
    expect(checkResult(refused, 'tier4', false)).toEqual({
      failure: 'the call failed: Unknown tool "x"',
    });
  });

  it('fails a SUCCESS whose job failed', () => {
    const result = answer([
      { system: 'tier4', status: 'SUCCESS', value: {}, jobFailures: ['job 4 FAILED'] },
    ]);
    expect(checkResult(result, 'tier4', false)).toMatchObject({
      failure: expect.stringContaining('job 4 FAILED') as unknown,
    });
  });

  it('fails an answer with no results block, or one for another system', () => {
    const plan: CallToolResult = { content: [{ type: 'text', text: 'Plan: do things' }] };
    expect(checkResult(plan, 'tier4', false)).toMatchObject({
      failure: expect.stringContaining('no per-system results') as unknown,
    });
    const other = answer([{ system: 'nas-b', status: 'SUCCESS', value: {} }]);
    expect(checkResult(other, 'tier4', false)).toMatchObject({
      failure: expect.stringContaining('not for tier4') as unknown,
    });
  });
});

describe('checkValue', () => {
  const finished = { pool: 'tank', started_at: '2026-11-29T10:00:00.000Z', finished_at: '2026-11-29T20:08:37.000Z' };

  it.each(['storage_scrub_history', 'pool_resilver_status'])(
    '%s passes a scan time that is a timestamp or null, and fails one that is not',
    (tool) => {
      expect(checkValue(tool, [finished, { pool: 'new', started_at: null, finished_at: null }])).toBeNull();
      expect(checkValue(tool, [{ ...finished, started_at: { $date: 1795932003000 } }])).toBe(
        'pool tank\'s started_at is {"$date":1795932003000}, not a timestamp or null',
      );
      expect(checkValue(tool, [{ ...finished, finished_at: 'soon' }])).toContain("finished_at is \"soon\"");
      expect(checkValue(tool, [{ pool: 'tank', finished_at: null }])).toContain('started_at is undefined');
      expect(checkValue(tool, {})).toBe('not a list: {}');
    },
  );

  it('reporting_utilisation measured CPU and memory, not just the range', () => {
    const tool = 'reporting_utilisation';
    const measured = (metric: string): Record<string, unknown> => ({ metric, mean: 12.5, unavailable: null });
    const both = { metrics: [measured('cpu_percent'), measured('memory_available'), measured('network_sent')] };
    expect(checkValue(tool, both)).toBeNull();
    const underived = {
      metric: 'cpu_percent',
      mean: null,
      unavailable: 'the system reported no series this metric can be derived from',
    };
    expect(checkValue(tool, { metrics: [underived, measured('memory_available')] })).toContain(
      'cpu_percent was not measured',
    );
    expect(checkValue(tool, { metrics: [measured('cpu_percent')] })).toContain('no memory_available metric');
  });

  it('judges no value of a tool it has no check for', () => {
    expect(checkValue('system_info', { started_at: { $date: 1 } })).toBeNull();
  });
});

describe('FILTER_CASES', () => {
  const NOW = Date.parse('2026-11-25T12:00:00.000Z');

  function filterCase(name: string): FilterCase {
    const found = FILTER_CASES.find((entry) => filterCaseName(entry) === name);
    if (found === undefined) throw new Error(`no filter case ${name}`);
    return found;
  }

  /** The case's arguments from the sweep's values, and its verdict on `value`. */
  function judge(name: string, swept: Record<string, unknown>, value: unknown): { args: unknown; failure: string | null } {
    const passed = new Map(Object.entries(swept));
    const planned = filterArguments(filterCase(name), passed, NOW);
    if ('skip' in planned) throw new Error(planned.skip);
    return { args: planned.args, failure: filterCase(name).check(value, planned.args, passed) };
  }

  it('sends every optional filter the ticket names that has no journey', () => {
    expect(FILTER_CASES.map(filterCaseName)).toEqual([
      'audit_log_query with since',
      'audit_log_query with user, service',
      'tasks_recent_runs with failed_only',
      'tasks_recent_runs with running_only',
      'tasks_recent_runs with since',
      'certificates_list with expiring_within_days',
      'reporting_utilisation with start, end',
      'reporting_disk_io with start, end',
      'reporting_space_trends with start, end',
      'disks_temperature with disks, history_days',
      'snapshots_list with limit',
      'app_catalog_details with apps, train',
      'datasets_quota_report with threshold_percent',
      'dataset_permissions with include_children',
    ]);
  });

  it('names the two filters the journeys send, in the journeys', () => {
    const apps = readFileSync(new URL('apps.spec.ts', import.meta.url), 'utf8');
    expect(apps).toMatch(/'app_logs', \{ app_name: name, container: service/);
    const task = readFileSync(new URL('snapshot-task.spec.ts', import.meta.url), 'utf8');
    expect(task).toContain("'snapshots_list', { dataset, report_scheduled_removal: true }");
  });

  it('skips a case whose tool did not pass the sweep', () => {
    expect(filterArguments(filterCase('snapshots_list with limit'), new Map(), NOW)).toEqual({
      skip: "it reads the sweep's snapshots_list, which did not pass",
    });
  });

  describe('audit_log_query', () => {
    const swept = {
      audit_log_query: {
        entries: [
          { timestamp: '2026-11-25T11:00:00.000Z', user: 'root', service: 'MIDDLEWARE' },
          { timestamp: '2026-11-25T10:00:00.000Z', user: 'admin', service: 'SMB' },
        ],
      },
    };

    it('bounds since just after the oldest entry, which it must leave out', () => {
      const since = '2026-11-25T10:00:00.001Z';
      const kept = { since, entries: [swept.audit_log_query.entries[0]] };
      expect(judge('audit_log_query with since', swept, kept)).toEqual({ args: { since }, failure: null });
      const leaked = { since, entries: swept.audit_log_query.entries };
      expect(judge('audit_log_query with since', swept, leaked).failure).toContain('an entry from before');
      expect(judge('audit_log_query with since', swept, { since: 'x', entries: [] }).failure).toContain('reports the bound');
    });

    it('bounds since an hour ago when the bare call listed nothing', () => {
      expect(judge('audit_log_query with since', { audit_log_query: { entries: [] } }, {}).args).toEqual({
        since: '2026-11-25T11:00:00.000Z',
      });
    });

    it('filters by a user and service the bare call listed, keeping only theirs', () => {
      const name = 'audit_log_query with user, service';
      const own = { entries: [swept.audit_log_query.entries[0]] };
      expect(judge(name, swept, own)).toEqual({ args: { user: 'root', service: 'MIDDLEWARE' }, failure: null });
      expect(judge(name, swept, swept.audit_log_query).failure).toContain('another user or service');
      expect(judge(name, swept, { entries: [] }).failure).toContain('though the bare call listed one');
      expect(judge(name, { audit_log_query: { entries: [] } }, { entries: [] })).toEqual({
        args: { user: 'root', service: 'MIDDLEWARE' },
        failure: null,
      });
    });

    it('keeps the user and service filter on the window the bare call reported', () => {
      const since = '2026-11-24T12:00:00.000Z';
      const bounded = { audit_log_query: { ...swept.audit_log_query, since } };
      expect(judge('audit_log_query with user, service', bounded, { entries: [] }).args).toEqual({
        user: 'root',
        service: 'MIDDLEWARE',
        since,
      });
    });
  });

  describe('tasks_recent_runs', () => {
    const runs = [
      { id: 1, state: 'SUCCESS', started_at: '2026-11-25T09:00:00.000Z' },
      { id: 2, state: 'FAILED', started_at: '2026-11-25T10:00:00.000Z' },
      { id: 3, state: 'RUNNING', started_at: '2026-11-25T11:00:00.000Z' },
    ];
    const swept = { tasks_recent_runs: runs };

    it('failed_only lists no run that succeeded, and every failed one', () => {
      const name = 'tasks_recent_runs with failed_only';
      expect(judge(name, swept, [runs[1]])).toEqual({
        args: { failed_only: true, since: '2026-11-25T09:00:00.000Z' },
        failure: null,
      });
      expect(judge(name, swept, runs.slice(0, 2)).failure).toContain('did not fail');
      expect(judge(name, swept, []).failure).toContain('failed run the bare call listed is missing');
      expect(judge(name, { tasks_recent_runs: [] }, []).args).toEqual({ failed_only: true });
    });

    it('running_only lists no run that has ended', () => {
      const name = 'tasks_recent_runs with running_only';
      expect(judge(name, swept, [runs[2]])).toEqual({ args: { running_only: true }, failure: null });
      expect(judge(name, swept, runs).failure).toContain('has ended');
    });

    it('since just after the earliest start leaves that run out', () => {
      const name = 'tasks_recent_runs with since';
      expect(judge(name, swept, runs.slice(1))).toEqual({ args: { since: '2026-11-25T09:00:00.001Z' }, failure: null });
      expect(judge(name, swept, runs).failure).toContain('started before');
      expect(judge(name, swept, [{ ...runs[0], started_at: null }]).failure).toContain('leaves out is listed');
    });
  });

  it('expiring_within_days keeps the soonest certificate and leaves later ones out', () => {
    const name = 'certificates_list with expiring_within_days';
    const soon = { name: 'a', days_until_expiry: 20 };
    const later = { name: 'b', days_until_expiry: 300 };
    const swept = { certificates_list: [later, soon] };
    expect(judge(name, swept, [soon])).toEqual({ args: { expiring_within_days: 20 }, failure: null });
    expect(judge(name, swept, [soon, later]).failure).toContain('expiring after 20 days');
    expect(judge(name, swept, []).failure).toContain('within 20 days is missing');
    expect(judge(name, { certificates_list: [] }, []).args).toEqual({ expiring_within_days: 30 });
  });

  it('a reporting range is echoed as sent, in ten-minute buckets where it buckets', () => {
    const start = '2026-11-25T09:00:00.000Z';
    const end = '2026-11-25T11:00:00.000Z';
    const name = 'reporting_utilisation with start, end';
    expect(judge(name, { reporting_utilisation: {} }, { start, end, bucket_seconds: 600 })).toEqual({
      args: { start, end },
      failure: null,
    });
    expect(judge(name, { reporting_utilisation: {} }, { start, end, bucket_seconds: 300 }).failure).toContain('it reports');
    const trends = 'reporting_space_trends with start, end';
    expect(judge(trends, { reporting_space_trends: {} }, { start, end, as_of: end }).failure).toBeNull();
    expect(judge(trends, { reporting_space_trends: {} }, { start: end, end }).failure).toContain('it reports');
  });

  it('disks_temperature reports just the disk asked for, with the history days asked for', () => {
    const name = 'disks_temperature with disks, history_days';
    const swept = { disks_temperature: { disks: [{ name: 'sda' }, { name: 'sdb' }] } };
    expect(judge(name, swept, { disks: [{ name: 'sda' }], history: { days: 2 } })).toEqual({
      args: { disks: ['sda'], history_days: 2 },
      failure: null,
    });
    expect(judge(name, swept, swept.disks_temperature).failure).toContain('it reports disks');
    expect(judge(name, swept, { disks: [{ name: 'sda' }], history: null }).failure).toContain('not 2 days');
    expect(judge(name, swept, { disks: null, unavailable: 'boom' }).failure).toContain('no disks');
    expect(filterArguments(filterCase(name), new Map([['disks_temperature', { disks: null }]]), NOW)).toMatchObject({
      skip: expect.stringContaining('no disk') as unknown,
    });
  });

  it('limit 1 lists the newest snapshot, and the total, where the bare call listed more', () => {
    const name = 'snapshots_list with limit';
    const newest = { name: 'a', created: '2026-12-11T00:00:00.000Z' };
    const older = { name: 'b', created: '2026-12-10T00:00:00.000Z' };
    const swept = { snapshots_list: { snapshots: [newest, older] } };
    expect(judge(name, swept, { limit: 1, total: 2, snapshots: [newest] })).toEqual({
      args: { limit: 1 },
      failure: null,
    });
    expect(judge(name, swept, { limit: 1, total: 2, snapshots: [newest, older] }).failure).toContain(
      'past the limit',
    );
    expect(judge(name, swept, { limit: 1, total: 2, snapshots: [older] }).failure).toContain('before the newest');
    // Taken between the two calls.
    const since = { name: 'c', created: '2026-12-12T00:00:00.000Z' };
    expect(judge(name, swept, { limit: 1, total: 3, snapshots: [since] }).failure).toBeNull();
    // Past the read ceiling, where the tool cannot count them.
    expect(judge(name, swept, { limit: 1, total: null, truncated: true, snapshots: [newest] }).failure).toBeNull();
    expect(judge(name, swept, { limit: 1, total: null, snapshots: [newest] }).failure).toContain('total');
    expect(judge(name, swept, { limit: 1, total: 1, snapshots: [newest] }).failure).toContain('total');
    expect(judge(name, swept, { limit: 100, snapshots: [] }).failure).toContain('not 1');
    expect(judge(name, { snapshots_list: { snapshots: [] } }, { limit: 1, total: 0, snapshots: [] }).failure).toBeNull();
  });

  it('apps and train list that app in that train only', () => {
    const name = 'app_catalog_details with apps, train';
    const swept = { app_catalog_details: { matches: [{ app: 'jellyfin', train: 'community' }] } };
    const entry = { app: 'jellyfin', train: 'community' };
    expect(judge(name, swept, { entries: [entry] })).toEqual({
      args: { apps: ['jellyfin'], train: 'community' },
      failure: null,
    });
    expect(judge(name, swept, { entries: [entry, { ...entry, train: 'stable' }] }).failure).toContain('another app or train');
    expect(judge(name, swept, { entries: [] }).failure).toContain('no entry');
    expect(
      filterArguments(filterCase(name), new Map([['app_catalog_details', { matches: [] }]]), NOW),
    ).toMatchObject({ skip: expect.stringContaining('matched no app') as unknown });
  });

  it('threshold_percent 0 keeps every dataset with a quota in use and none without', () => {
    const name = 'datasets_quota_report with threshold_percent';
    const quota = { id: 'tank/a', quota_used_percent: 12.5, refquota_used_percent: null };
    const none = { id: 'tank/b', quota_used_percent: null, refquota_used_percent: null };
    const swept = { datasets_quota_report: [quota, none] };
    expect(judge(name, swept, [quota])).toEqual({ args: { threshold_percent: 0 }, failure: null });
    expect(judge(name, swept, [quota, none]).failure).toContain('no quota in use');
    expect(judge(name, swept, []).failure).toContain('with a quota is missing');
  });

  it('include_children lists a parent dataset\'s children, under it only', () => {
    const name = 'dataset_permissions with include_children';
    const swept = {
      dataset_permissions: {},
      storage_list_datasets: [{ id: 'boot' }, { id: 'tank' }, { id: 'tank/b' }, { id: 'tank/a' }],
    };
    const value = { dataset: { id: 'tank' }, children: [{ id: 'tank/a' }, { id: 'tank/b' }] };
    expect(judge(name, swept, value)).toEqual({ args: { dataset: 'tank', include_children: true }, failure: null });
    expect(judge(name, swept, { ...value, children: null }).failure).toContain('no children list');
    expect(judge(name, swept, { ...value, children: [{ id: 'tankx/a' }] }).failure).toContain('not under tank');
    expect(judge(name, swept, { ...value, children: [{ id: 'tank/b' }] }).failure).toContain('tank/a is missing');
    const flat = { dataset_permissions: {}, storage_list_datasets: [{ id: 'boot' }] };
    expect(judge(name, flat, { children: [] })).toEqual({ args: { dataset: 'boot', include_children: true }, failure: null });
  });
});

describe('formatSummary', () => {
  it('counts each outcome and lists every tool with its reason', () => {
    expect(
      formatSummary([
        { tool: 'system_info', status: 'PASS' },
        { tool: 'alerts_list', status: 'FAIL', reason: 'ERROR: boom' },
        { tool: 'app_logs', status: 'SKIP', reason: 'no app' },
      ]),
    ).toBe(
      'read-only sweep: 1 passed, 1 failed, 1 skipped\n' +
        'PASS  system_info\n' +
        'FAIL  alerts_list — ERROR: boom\n' +
        'SKIP  app_logs — no app',
    );
  });
});
