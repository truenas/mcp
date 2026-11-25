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
} from './sweep';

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
    const reads: Record<string, string> = { app_name: 'app_logs', vm: 'vm_logs', share: 'share_access' };
    for (const [argument, toolName] of Object.entries(reads)) {
      const specs = ARGUMENT_SOURCES[argument]?.readBy?.split(' and ') ?? [];
      expect(specs.length, argument).toBeGreaterThan(0);
      for (const spec of specs) {
        const source = readFileSync(new URL(spec, import.meta.url), 'utf8');
        expect(source, spec).toContain(`'${toolName}'`);
      }
    }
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
