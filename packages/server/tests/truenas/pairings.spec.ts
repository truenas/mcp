import { readdirSync, readFileSync } from 'node:fs';
import { createDefaultCatalog, Role } from '@truenas/mcp-base';
import { describe, expect, it } from 'vitest';
import unitConfig from '../../vitest.config';
import truenasConfig from '../../vitest.truenas.config';
import { PAIRINGS, UNTESTED, readPairing, rowShowing, splitField } from './pairings';
import { callsTool, withoutComments } from './tool-coverage';

const tools = createDefaultCatalog().list(Role.Full);
const mutating = tools.filter((tool) => tool.mutating).map((tool) => tool.name);
const readOnly = new Set(tools.filter((tool) => !tool.mutating).map((tool) => tool.name));

// The tier-4 specs are those `yarn test` does not also run; journey.ts is
// read with them because its ensureTestPool is what calls pool_create. A tool
// counts as called where callsTool (tool-coverage.ts) finds it outside a
// comment line. Whether a run reached it is the run's own last lines.
const here = new URL('.', import.meta.url);
const unitSpecs = new Set(unitConfig.test?.include ?? []);
const callers = readdirSync(here).filter(
  (name) => (name.endsWith('.spec.ts') && !unitSpecs.has(`tests/truenas/${name}`)) || name === 'journey.ts',
);
const tier4Source = withoutComments(callers.map((name) => readFileSync(new URL(name, here), 'utf8')).join('\n'));
const calledInTier4 = (tool: string): boolean => callsTool(tier4Source, tool);

describe('PAIRINGS', () => {
  it('has an entry for every mutating tool in the catalog, and for nothing else', () => {
    const missing = mutating.filter((name) => !Object.hasOwn(PAIRINGS, name));
    expect(missing, 'add each to tests/truenas/pairings.ts: its read tool and field, or why it is unreadable').toEqual([]);
    expect(Object.keys(PAIRINGS).filter((name) => !mutating.includes(name))).toEqual([]);
  });

  it('confirms each change through a read-only tool in the catalog', () => {
    for (const [name, pairing] of Object.entries(PAIRINGS)) {
      if ('read' in pairing) {
        expect(readOnly.has(pairing.read), `${name} reads through ${pairing.read}`).toBe(true);
      }
    }
  });

  it('gives each read a field, and a key only where the field has a list', () => {
    for (const [name, pairing] of Object.entries(PAIRINGS)) {
      if ('read' in pairing) {
        const split = splitField(pairing.field);
        expect(split === null ? pairing.field : split.field, name).toMatch(/^\w+$/);
        expect(split === null && pairing.key !== undefined, name).toBe(false);
      } else {
        expect(pairing.unreadable, name).not.toBe('');
      }
    }
  });
});

describe('tier-4 coverage', () => {
  it('reads the tier-4 specs and none of the specs yarn test runs', () => {
    expect(callers).toContain('dataset-create.spec.ts');
    expect(callers).not.toContain('pairings.spec.ts');
  });

  it('leaves every tests/truenas spec yarn test runs out of yarn test:truenas', () => {
    const unitTier4 = [...unitSpecs].filter((path) => path.startsWith('tests/truenas/'));
    const specs = new Set(readdirSync(here).map((name) => `tests/truenas/${name}`));
    expect(unitTier4).toContain('tests/truenas/pairings.spec.ts');
    expect(unitTier4.filter((path) => !specs.has(path)), 'a listed spec that is not there').toEqual([]);
    expect(unitTier4.filter((path) => !(truenasConfig.test?.exclude ?? []).includes(path))).toEqual([]);
  });

  it('has a tier-4 spec calling every mutating tool, or a reason in UNTESTED', () => {
    const untested = mutating.filter((name) => !calledInTier4(name) && !Object.hasOwn(UNTESTED, name));
    expect(
      untested,
      'call each from a tests/truenas/*.spec.ts, or add it to UNTESTED in tests/truenas/pairings.ts with why',
    ).toEqual([]);
  });

  it('exempts only mutating tools that no tier-4 spec calls, each with a reason', () => {
    for (const [name, reason] of Object.entries(UNTESTED)) {
      expect(mutating, `${name} in UNTESTED`).toContain(name);
      expect(calledInTier4(name), `${name} is called by a tier-4 spec; remove it from UNTESTED`).toBe(false);
      expect(reason, name).not.toBe('');
    }
  });
});

describe('readPairing', () => {
  it('returns a readable pairing, and throws for an unreadable or missing one', () => {
    expect(readPairing('dataset_create')).toMatchObject({ read: 'storage_list_datasets', field: '[].id' });
    expect(() => readPairing('no_such_tool')).toThrow('no_such_tool has no entry in tests/truenas/pairings.ts');
    // No tool in the catalog is unreadable today, so the spec names one for the length of the check.
    PAIRINGS['unread_tool'] = { unreadable: 'no read tool shows it', needs: [] };
    try {
      expect(() => readPairing('unread_tool')).toThrow('unread_tool is unreadable: no read tool shows it');
    } finally {
      delete PAIRINGS['unread_tool'];
    }
  });
});

describe('rowShowing', () => {
  it('finds the row by the field in a list the value is', () => {
    const value = [{ id: 'tank' }, { id: 'tank/a', type: 'FILESYSTEM' }];
    expect(rowShowing(value, { field: '[].id' }, { id: 'tank/a' })).toEqual(value[1]);
    expect(rowShowing(value, { field: '[].id' }, { id: 'tank/b' })).toBeUndefined();
  });

  it('finds the row by its key in a nested list', () => {
    const value = { environments: { entries: [{ name: 'a', active_on_reboot: true }] } };
    const pairing = { field: 'environments.entries[].active_on_reboot', key: 'name' };
    expect(rowShowing(value, pairing, { name: 'a', active_on_reboot: true })).toEqual(
      value.environments.entries[0],
    );
    expect(rowShowing({ environments: null }, pairing, { name: 'a' })).toBeUndefined();
  });

  it('takes the value itself as the row where the field has no list', () => {
    expect(rowShowing({ boot_id: 'x' }, { field: 'boot_id' }, {})).toEqual({ boot_id: 'x' });
    expect(rowShowing([], { field: 'boot_id' }, {})).toBeUndefined();
  });

  it('throws where what the read must show lacks the field that finds the row', () => {
    expect(() => rowShowing([], { field: 'shares[].enabled', key: 'id' }, { enabled: true })).toThrow(
      'names no "id"',
    );
  });
});
