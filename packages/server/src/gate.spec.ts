import { describe, expect, it } from 'vitest';
import type { Plan, PlanStep } from '@truenas/mcp-base';
import { renderPlan } from '@/gate';

describe('renderPlan', () => {
  const planOf = (...calls: PlanStep[]): Plan => ({
    tool: 'pool_create',
    args: { name: 'tank' },
    systems: ['nas'],
    steps: [{ system: 'nas', status: 'SUCCESS', value: calls }],
  });

  it('leads each call with its summary and caution, with the full description and the call below', () => {
    const text = renderPlan(
      planOf({
        method: 'pool.create',
        params: [{ name: 'tank' }],
        description: 'Create data pool "tank". THIS ERASES EVERYTHING ON 2 DISKS.',
        summary: 'Create pool tank: MIRROR across 2 disks, about 1000 GiB usable',
        caution: 'Erases everything on sdb and sdc',
        kind: 'change',
      }),
    );
    expect(text.split('\n').slice(5)).toEqual([
      '- [nas] Create pool tank: MIRROR across 2 disks, about 1000 GiB usable',
      '    Caution: Erases everything on sdb and sdc',
      '    Create data pool "tank". THIS ERASES EVERYTHING ON 2 DISKS.',
      '    pool.create [{"name":"tank"}]',
    ]);
  });

  it('leaves out the caution line where a step has none', () => {
    const text = renderPlan(
      planOf({ method: 'pool.query', params: [], description: 'Read pool "tank".', summary: 'Check pool tank', kind: 'check' }),
    );
    expect(text.split('\n').slice(5)).toEqual(['- [nas] Check pool tank', '    Read pool "tank".', '    pool.query []']);
  });

  it('leads with the description where a step has no summary yet', () => {
    const text = renderPlan(planOf({ method: 'x.update', params: [1], description: 'Update x.' }));
    expect(text.split('\n').slice(5)).toEqual(['- [nas] Update x.', '    x.update [1]']);
  });

  it('still shows the caution where a step has one but no summary yet', () => {
    const text = renderPlan(
      planOf({ method: 'disk.wipe', params: ['sdb'], description: 'Wipe sdb.', caution: 'Erases everything on sdb' }),
    );
    expect(text.split('\n').slice(5)).toEqual([
      '- [nas] Wipe sdb.',
      '    Caution: Erases everything on sdb',
      '    disk.wipe ["sdb"]',
    ]);
  });
});
