import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it, type TestContext } from 'vitest';
import { e2eName, useJourney } from './journey';
import { isRow, rows, type Row } from './sweep';
import { missing, needs } from './needs';
import { addOlderVersion } from './older-app-version';
import { SYSTEM } from './session';

/**
 * Tier 4, the app journeys (journey.ts), in order on one application, each
 * planned, confirmed and read back off a real TrueNAS through its paired read
 * tool and the suite's client: apps_pool_set chooses the test pool for
 * applications; app_install installs the catalog's second-newest version of
 * a small app, which with `older-app-version` it first adds to the catalog
 * where the catalog lists one (older-app-version.ts), or else its only one,
 * approved by elicitation in the call that installs it;
 * app_stop and app_start stop and start it, and app_logs reads its
 * containers' output, all of them and one service's by `container`; app_config
 * reads its settings once the suite has planted an environment value through
 * `app.update`, which it must withhold; app_upgrade moves it to the newest version and
 * app_rollback back again, and both need `older-app-version`. Each test
 * starts where the last left the app.
 * apps_pool_set only chooses a pool where none is, so on a system whose
 * applications already use one it skips, saying so, and the rest run only
 * where that pool is the test pool. Teardown deletes the app with its images
 * and volumes, then clears the pool where the spec chose it.
 */

/** IT Tools: one small nginx image and no secret in its form. */
const CATALOG_APP = 'it-tools';

/** The environment variable app_config's journey plants a value under. */
const PLANTED = 'TRUENAS_MCP_E2E';

interface AppConfigLeaf {
  path: string;
  variable: string;
  value: unknown;
  withheld: string | null;
  set: boolean;
}

type AppConfig = Record<string, unknown> & { leaves: AppConfigLeaf[] };

/**
 * The first top-level group holding a list whose items are `name`/`value`
 * pairs, such as `<app>.additional_envs`, as app_config recognises one.
 */
function freeFormList(questions: unknown[]): { top: string; list: string } | null {
  const fieldsOf = (schema: unknown): Row[] => (isRow(schema) ? rows(schema['attrs']) : []);
  for (const group of rows(questions)) {
    for (const field of fieldsOf(group['schema'])) {
      const schema = isRow(field['schema']) ? field['schema'] : {};
      const item = rows(schema['items'])[0];
      const names = fieldsOf(item?.['schema']).map((attr) => attr['variable']);
      if (schema['type'] === 'list' && names.includes('name') && names.includes('value')) {
        return { top: String(group['variable']), list: String(field['variable']) };
      }
    }
  }
  return null;
}

/** An install or upgrade pulls an image and waits for it to come up. */
const APP_WAIT_MS = 300_000;

const SLOW_MS = 600_000;

needs('pool').describe('the app journeys on a real TrueNAS system', () => {
  const journey = useJourney();
  const name = e2eName('app');
  let found: string | null = null;
  /** Whether apps_pool_set was sent, the only pool teardown may clear; a failed read in beforeAll leaves it false. */
  let chose = false;
  let skipped: string | null = null;
  let train = '';
  let older = '';
  let newer = '';

  journey.created({
    what: 'the applications pool',
    remove: async (admin) => {
      if (chose && (await admin.appsPool()) !== null) {
        await admin.setAppsPool(null);
      }
    },
    exists: async (admin) => chose && (await admin.appsPool()) !== null,
  });
  journey.created({
    what: `application ${name}`,
    remove: (admin) => admin.deleteApp(name),
    exists: async (admin) => (await admin.app(name)) !== null,
  });

  beforeAll(async () => {
    found = await journey.admin().appsPool();
    if (found !== null && found !== journey.pool) {
      skipped = `applications on this system already use the pool "${found}", not the test pool`;
    }
  });

  /** Skips a test that needs the app where applications use another pool; a failed install still fails it. */
  function needApp(context: TestContext): void {
    if (skipped !== null) {
      context.skip(skipped);
    }
  }

  it('apps_pool_set plans without choosing, then chooses the test pool', async (context) => {
    if (found !== null) {
      context.skip(`applications already use the pool "${found}"; apps_pool_set only chooses one where none is`);
    }
    const admin = journey.admin();
    chose = true;
    const { value } = await journey.actThenRead({
      tool: 'apps_pool_set',
      args: { pool: journey.pool },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Use pool ${journey.pool} for apps`);
        expect(plan).toContain(`Choose the pool "${journey.pool}" to hold applications. The system reports no pool chosen today`);
        expect(await admin.appsPool()).toBeNull();
      },
      reads: { apps_pool: journey.pool, apps_pool_unavailable: null },
    });

    expect(value).toMatchObject({ requested_pool: journey.pool });
    expect((value as { succeeded?: unknown }).succeeded).not.toBe(false);
    expect(await admin.appsPool()).toBe(journey.pool);
  });

  needs('egress').it(
    'app_install plans without installing, then installs the app at the version before the newest, where there is one',
    async (context) => {
      needApp(context);
      const admin = journey.admin();
      await admin.waitForEngine();
      await admin.syncCatalog();
      let catalog = await admin.catalogApp(CATALOG_APP);
      if (catalog.versions[0] === undefined) {
        throw new Error(`the catalog lists no healthy, supported version of ${CATALOG_APP}`);
      }
      if (catalog.versions[1] === undefined && missing('older-app-version') === null) {
        const newest = catalog.versions[0];
        const added = await addOlderVersion(admin, { train: catalog.train, app: CATALOG_APP, newest });
        catalog = await admin.catalogApp(CATALOG_APP);
        expect(catalog.versions, `the catalog lists ${added} once the fixture adds it`).toEqual([newest, added]);
      }
      train = catalog.train;
      [newer] = catalog.versions;
      older = catalog.versions[1] ?? newer;

      const { value, row } = await journey.actThenRead({
        tool: 'app_install',
        args: { catalog_app: CATALOG_APP, app_name: name, version: older },
        // The long install runs inside the one call that asks for approval.
        approval: 'elicitation',
        planned: async (plan) => {
          expect(plan).toContain(`(${train} train), version ${older}`);
          expect(plan).toContain(`as the application "${name}"`);
          expect(plan).toContain("NO FOLDER OF THE PERSON'S IS ATTACHED.");
          expect(await admin.app(name)).toBeNull();
        },
        reads: { name },
      });

      expect(value).toMatchObject({ catalog_app: CATALOG_APP, app_name: name, train, version: older, folders: [] });
      expect(row).toMatchObject({ version: older });
      expect(await admin.waitForApp(name, 'RUNNING', APP_WAIT_MS)).toMatchObject({ version: older });
    },
    SLOW_MS,
  );

  needs('egress').it('app_stop plans without stopping, then stops the running app', async (context) => {
    needApp(context);
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'app_stop',
      args: { app_name: name },
      planned: async (plan) => {
        expect(plan).toContain(`Stop the application "${name}", at version ${older}`);
        expect(plan).toContain('It reads as RUNNING. STOPPING AN APPLICATION INTERRUPTS WHATEVER IT IS SERVING');
        expect(await admin.app(name)).toMatchObject({ state: 'RUNNING' });
      },
      reads: { name, state: 'STOPPED' },
    });

    expect(value).toMatchObject({
      app_name: name,
      requested_state: 'STOPPED',
      previously_state: 'RUNNING',
      resulting_state: 'STOPPED',
      changed: true,
      ended: true,
      succeeded: true,
    });
    expect(await admin.app(name)).toMatchObject({ state: 'STOPPED' });
  });

  needs('egress').it(
    'app_start plans without starting, then starts the stopped app, whose logs app_logs reads',
    async (context) => {
      needApp(context);
      const admin = journey.admin();
      const { value } = await journey.actThenRead({
        tool: 'app_start',
        args: { app_name: name },
        planned: async (plan) => {
          expect(plan).toContain(`Start the application "${name}", at version ${older}`);
          expect(plan).toContain('It reads as STOPPED, so it is serving nothing this start interrupts.');
          expect(await admin.app(name)).toMatchObject({ state: 'STOPPED' });
        },
        // A started app reads DEPLOYING until its health check passes.
        reads: { name, state: expect.stringMatching(/^(DEPLOYING|RUNNING)$/) },
      });

      expect(value).toMatchObject({ app_name: name, requested_state: 'RUNNING', previously_state: 'STOPPED', ended: true, succeeded: true });
      await admin.waitForApp(name, 'RUNNING', APP_WAIT_MS);
      expect(await journey.read('apps_list', {})).toContainEqual(expect.objectContaining({ name, state: 'RUNNING' }));

      type Logs = { containers: { service_name: unknown; container_id: unknown; log_status: string; lines: unknown[] }[] };
      const logs = (await journey.read('app_logs', { app_name: name, lines: 20 })) as Logs;
      expect(logs.containers.length).toBeGreaterThan(0);
      expect(logs.containers.every((entry) => typeof entry.container_id === 'string')).toBe(true);
      expect(logs.containers.some((entry) => entry.log_status === 'READ' && entry.lines.length > 0), JSON.stringify(logs)).toBe(
        true,
      );

      // `container` keeps the containers of that one service.
      const service = logs.containers.find((entry) => typeof entry.service_name === 'string')?.service_name;
      expect(service, JSON.stringify(logs)).toEqual(expect.any(String));
      const one = (await journey.read('app_logs', { app_name: name, container: service, lines: 5 })) as Logs;
      expect(one.containers.length).toBeGreaterThan(0);
      expect(one.containers.every((entry) => entry.service_name === service), JSON.stringify(one)).toBe(true);
      expect(one.containers.length).toBe(logs.containers.filter((entry) => entry.service_name === service).length);
    },
    SLOW_MS,
  );

  needs('egress').it(
    'app_config reads the installed form and stored settings, withholding what the system adds and a planted environment value',
    async (context) => {
      needApp(context);
      const admin = journey.admin();
      const form = await admin.appForm(name);
      expect(form, 'app.query sends the installed version_details').not.toBeNull();
      const env = freeFormList(form ?? []);
      expect(env, `${CATALOG_APP}'s form has a name/value environment list to plant a value in`).not.toBeNull();
      const { top, list } = env as { top: string; list: string };
      const secret = `${e2eName('secret')}-${randomUUID()}`;
      const group = (await admin.appConfig(name))[top];
      await admin.updateApp(name, { [top]: { ...(isRow(group) ? group : {}), [list]: [{ name: PLANTED, value: secret }] } });
      await admin.waitForApp(name, 'RUNNING', APP_WAIT_MS);
      const stored = await admin.appConfig(name);
      // A boolean, so a failure prints no stored setting.
      expect(JSON.stringify(stored).includes(secret), 'the planted value is stored').toBe(true);

      const value = (await journey.read('app_config', { app_name: name })) as AppConfig;
      expect(JSON.stringify(value)).not.toContain(secret);
      expect(value).toMatchObject({ app_name: name, version: older, custom_app: false, form_unavailable: null });
      const at = (variable: string): AppConfigLeaf | undefined => value.leaves.find((leaf) => leaf.variable === variable);
      expect(at(`${top}.${list}[0].name`), JSON.stringify(value)).toMatchObject({ value: PLANTED, withheld: null });
      expect(at(`${top}.${list}[0].value`)).toMatchObject({ value: null, withheld: 'environment value', set: true });
      const added = Object.keys(stored).filter((key) => key.startsWith('ix_'));
      expect(added.length, 'the system stores ix_* keys beside the form').toBeGreaterThan(0);
      for (const key of added) {
        expect(at(key), key).toMatchObject({ value: null, withheld: 'not in the installed form' });
      }
      // The positive case: something the form describes is shown, so the tool is not trivially empty.
      expect(value.leaves.filter((leaf) => leaf.withheld === null).length, JSON.stringify(value)).toBeGreaterThan(1);
    },
    SLOW_MS,
  );

  needs('egress', 'older-app-version').it(
    'app_upgrade plans without upgrading, then moves the app to the newest version',
    async (context) => {
      needApp(context);
      const admin = journey.admin();
      const { value } = await journey.actThenRead({
        tool: 'app_upgrade',
        args: { app_name: name, app_version: newer },
        planned: async (plan) => {
          expect(plan).toContain(`Upgrade the application "${name}", now at version ${older}`);
          expect(plan).toContain(`It moves to version ${newer}`);
          expect(await admin.app(name)).toMatchObject({ version: older });
        },
        reads: { name, version: newer },
      });

      expect(value).toMatchObject({ app_name: name, requested_version: newer, resulting_version: newer });
      expect((value as { succeeded?: unknown }).succeeded).not.toBe(false);
      expect(await admin.waitForApp(name, 'RUNNING', APP_WAIT_MS)).toMatchObject({ version: newer });
    },
    SLOW_MS,
  );

  needs('egress', 'older-app-version').it(
    'app_rollback plans without rolling back, then moves the app back to the version it ran',
    async (context) => {
      needApp(context);
      const admin = journey.admin();
      const { value } = await journey.actThenRead({
        tool: 'app_rollback',
        args: { app_name: name, app_version: older },
        planned: async (plan) => {
          expect(plan).toContain(`Roll the application "${name}" back from version ${newer}`);
          expect(plan).toContain(`to version ${older}, which the system lists among the versions it can roll back to.`);
          expect(await admin.app(name)).toMatchObject({ version: newer });
        },
        reads: { name, version: older },
      });

      expect(value).toMatchObject({ app_name: name, requested_version: older, resulting_version: older });
      expect((value as { succeeded?: unknown }).succeeded).not.toBe(false);
      expect(await admin.waitForApp(name, 'RUNNING', APP_WAIT_MS)).toMatchObject({ version: older });
    },
    SLOW_MS,
  );
});
