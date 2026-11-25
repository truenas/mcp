import { beforeAll, describe, it } from 'vitest';
import { needs } from '../../needs';
import type { ToolOutcome } from '../../tool-coverage';

// Run by tool-coverage.spec.ts through a nested vitest, never by a tier. Each
// object naming a `tool` stands for a journey's call, as tool-coverage.ts reads it.

const changed: ToolOutcome = 'changed';
const planned: ToolOutcome = 'planned';

describe('journeys that record what they did', () => {
  beforeAll((suite) => {
    suite.meta.tools = { pool_create: changed };
  });

  it('changes a dataset', (context) => {
    context.task.meta.tools = { dataset_create: changed };
  });

  it('starts a scrub', (context) => {
    context.task.meta.tools = { pool_scrub_run: changed };
  });

  it('pauses the scrub', (context) => {
    context.skip('the scrub had finished before it could be paused');
    void { tool: 'pool_scrub_run' };
  });

  it('plans an update and stops there', (context) => {
    void { tool: 'system_update_apply' };
    context.task.meta.tools = { system_update_apply: planned };
    context.skip('the train has no update');
  });

  it('dismisses an alert', (context) => {
    context.skip('the system has raised no alert');
    void { tool: 'alerts_dismiss' };
  });

  it('fails before it restores the alert', () => {
    void { tool: 'alerts_restore' };
    throw new Error('the alert was not restored');
  });
});

describe('a journey whose setup fails', () => {
  beforeAll(() => {
    throw new Error('the reset failed');
  });

  it('creates a user', () => {
    void { tool: 'user_create' };
  });
});

needs('nvmeof').describe('a journey without its capability', () => {
  it('creates a subsystem', () => {
    void { tool: 'nvmeof_subsystem_create' };
  });
});
