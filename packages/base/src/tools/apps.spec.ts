import { afterEach, describe, expect, it, vi } from 'vitest';
import { concat, EMPTY, interval, map, NEVER, Observable, from, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { SystemHandle, ToolContext } from '@/catalog/tool';
import { failingSystem, fakeSystem } from '@/testing/fake-systems';
import {
  appEngineStatus,
  appLogs,
  appRollback,
  appsList,
  appStart,
  appStop,
  appsUpdateSummary,
  appUpgrade,
} from '@/tools/index';

describe('apps_list', () => {
  // Every property the middleware's app row carries, so the assertions below
  // show what the tool drops as well as what it keeps. `portals`, `metadata`
  // and `active_workloads` are the bulky ones; `config` is the install-time
  // form the user filled in, and its `plex_claim_token` is a credential. All
  // four are here to be dropped.
  const app = (over: Record<string, unknown>) => ({
    name: 'plex',
    id: 'plex',
    state: 'RUNNING',
    upgrade_available: false,
    latest_version: '1.2.3',
    latest_app_version: '1.41.0.8994',
    image_updates_available: false,
    custom_app: false,
    migrated: false,
    human_version: '1.41.0.8994_1.2.3',
    version: '1.2.3',
    metadata: { app_version: '1.41.0.8994', capabilities: [], run_as_context: [] },
    active_workloads: {
      containers: 1,
      used_ports: [{ container_port: 32400, protocol: 'tcp' }],
      container_details: [{ id: 'abc', service_name: 'plex', image: 'plexinc/pms-docker' }],
      volumes: [{ source: '/mnt/tank/plex', destination: '/config' }],
    },
    notes: null,
    action_required: false,
    portals: { 'Web UI': 'http://nas:32400' },
    version_details: null,
    config: { plex_claim_token: 'claim-abc123' },
    ...over,
  });

  it('trims app.query to the named fields', async () => {
    const { ctx, query } = fakeSystem({ ['app.query']: [app({})] });
    expect(await appsList.handler(ctx, {})).toEqual([
      {
        name: 'plex',
        version: '1.2.3',
        latest_version: '1.2.3',
        state: 'RUNNING',
        upgrade_available: false,
        image_updates_available: false,
        web_interfaces: [{ name: 'Web UI', url: 'http://nas:32400', address: 'http://nas:32400' }],
      },
    ]);
    // The tool reads the app list and nothing else. No filters — every
    // installed app is the subject — and the only option is the projection
    // below, which names exactly the seven fields the mapping above reads.
    expect(query.mock.calls).toEqual([
      [
        'app.query',
        [],
        {
          select: [
            'name',
            'version',
            'latest_version',
            'state',
            'upgrade_available',
            'image_updates_available',
            'portals',
          ],
        },
      ],
    ]);
  });

  it('asks for no field it does not report, and reports every field it asks for', async () => {
    // The two halves of "names the fields its mapping reads", checked against
    // each other rather than against a list restated in this test: a `select`
    // that grew a field the mapping drops is bytes bought for nothing, and one
    // that lost a field the mapping reads is a null the caller cannot explain.
    // `portals` is the one field reported under another name.
    const { ctx, query } = fakeSystem({ ['app.query']: [app({})] });
    const [result] = (await appsList.handler(ctx, {})) as Record<string, unknown>[];
    const [, , options] = query.mock.calls[0] as [string, unknown[], { select: string[] }];
    const reported = options.select.map((field) => (field === 'portals' ? 'web_interfaces' : field));
    expect(reported.sort()).toEqual(Object.keys(result).sort());
  });

  it('reads a field the projection asked for and the row does not carry as null', async () => {
    // The failure mode `select` introduces: middleware that honours it returns
    // the named fields and no others, so a name the release answering does not
    // carry comes back ABSENT from the row rather than null on it. `undefined`
    // serializes to no key, so without the fallback the caller would get an
    // object missing fields the description promises — which reads as a
    // different shape rather than as a null.
    const { ctx } = fakeSystem({ ['app.query']: [{}] });
    expect(await appsList.handler(ctx, {})).toEqual([
      {
        name: null,
        version: null,
        latest_version: null,
        state: null,
        upgrade_available: null,
        image_updates_available: null,
        web_interfaces: null,
      },
    ]);
  });

  it('surfaces neither the install-time config nor a field a later release adds', async () => {
    const { ctx } = fakeSystem({
      ['app.query']: [app({ future_field: 'added by a later TrueNAS release' })],
    });
    const [result] = (await appsList.handler(ctx, {})) as Record<string, unknown>[];
    expect(Object.keys(result)).toEqual([
      'name',
      'version',
      'latest_version',
      'state',
      'upgrade_available',
      'image_updates_available',
      'web_interfaces',
    ]);
  });

  it('includes apps that are not running, keeping stopped and crashed apart', async () => {
    const { ctx } = fakeSystem({
      ['app.query']: [
        app({ name: 'plex', state: 'RUNNING' }),
        app({ name: 'nextcloud', state: 'STOPPED' }),
        app({ name: 'jellyfin', state: 'CRASHED' }),
        app({ name: 'immich', state: 'DEPLOYING' }),
      ],
    });
    const result = (await appsList.handler(ctx, {})) as { name: string; state: string }[];
    expect(result.map((a) => [a.name, a.state])).toEqual([
      ['plex', 'RUNNING'],
      ['nextcloud', 'STOPPED'],
      ['jellyfin', 'CRASHED'],
      ['immich', 'DEPLOYING'],
    ]);
  });

  it('reports a waiting catalog upgrade and a waiting image update separately', async () => {
    // A custom app has no catalog version to move to, so `upgrade_available`
    // is permanently false and `image_updates_available` is the only signal
    // that it is out of date. Collapsing the two would report it up to date.
    const { ctx } = fakeSystem({
      ['app.query']: [
        app({
          name: 'sonarr',
          upgrade_available: true,
          latest_version: '2.0.0',
          version: '1.9.0',
          image_updates_available: false,
        }),
        app({
          name: 'my-own-thing',
          upgrade_available: false,
          latest_version: null,
          image_updates_available: true,
        }),
      ],
    });
    expect(await appsList.handler(ctx, {})).toEqual([
      {
        name: 'sonarr',
        version: '1.9.0',
        latest_version: '2.0.0',
        state: 'RUNNING',
        upgrade_available: true,
        image_updates_available: false,
        web_interfaces: [{ name: 'Web UI', url: 'http://nas:32400', address: 'http://nas:32400' }],
      },
      {
        name: 'my-own-thing',
        version: '1.2.3',
        latest_version: null,
        state: 'RUNNING',
        upgrade_available: false,
        image_updates_available: true,
        web_interfaces: [{ name: 'Web UI', url: 'http://nas:32400', address: 'http://nas:32400' }],
      },
    ]);
  });

  it('returns [] for a system with no apps installed', async () => {
    const { ctx } = fakeSystem({ ['app.query']: [] });
    expect(await appsList.handler(ctx, {})).toEqual([]);
  });

  describe('web_interfaces', () => {
    // The fakes carry no `connection`, so these add one: the host the client
    // is connected over, as the client's `hostname$` reports it.
    const connected = (portals: unknown, hostname$: Observable<string | null>) => {
      const { ctx } = fakeSystem({ ['app.query']: [app({ portals })] });
      const client = ctx.system.client as unknown as Record<string, unknown>;
      client['connection'] = { hostname$ };
      return ctx;
    };
    const webOf = async (ctx: ToolContext) =>
      ((await appsList.handler(ctx, {})) as { web_interfaces: unknown }[])[0].web_interfaces;

    it('opens a 0.0.0.0 portal on the connected host, dropping its port, as the web UI does', async () => {
      const ctx = connected({ 'Web UI': 'http://0.0.0.0:30013/web' }, of('nas.local:8443'));
      expect(await webOf(ctx)).toEqual([
        { name: 'Web UI', url: 'http://0.0.0.0:30013/web', address: 'http://nas.local:30013/web' },
      ]);
    });

    it('brackets an IPv6 connected host in the address', async () => {
      const ctx = connected({ 'Web UI': 'https://0.0.0.0:30001' }, of('[fd00::5]'));
      expect(await webOf(ctx)).toEqual([
        { name: 'Web UI', url: 'https://0.0.0.0:30001', address: 'https://[fd00::5]:30001/' },
      ]);
    });

    it('keeps any other host as the system spelled it, and reports every portal', async () => {
      const ctx = connected(
        { 'Web UI': 'http://10.0.0.9:8096', Admin: 'https://media.example.com/admin' },
        of('nas.local'),
      );
      expect(await webOf(ctx)).toEqual([
        { name: 'Web UI', url: 'http://10.0.0.9:8096', address: 'http://10.0.0.9:8096' },
        { name: 'Admin', url: 'https://media.example.com/admin', address: 'https://media.example.com/admin' },
      ]);
    });

    it.each([
      ['answers no host because it is not connected', of(null)],
      ['completes without a host because it was closed', EMPTY],
    ])('leaves a 0.0.0.0 address null where the client %s', async (_, hostname$) => {
      const ctx = connected({ 'Web UI': 'http://0.0.0.0:30013' }, hostname$);
      expect(await webOf(ctx)).toEqual([{ name: 'Web UI', url: 'http://0.0.0.0:30013', address: null }]);
    });

    it('leaves the address null for a URL it cannot parse, and keeps a portal with no URL', async () => {
      // A portal dropped for carrying no URL would move the list towards
      // empty, which reads as "no web interface".
      const ctx = connected({ 'Web UI': 'not a url', Other: 42 }, of('nas.local'));
      expect(await webOf(ctx)).toEqual([
        { name: 'Web UI', url: 'not a url', address: null },
        { name: 'Other', url: null, address: null },
      ]);
    });

    it('reports [] where the system lists no portal, and null where portals is not a record', async () => {
      expect(await webOf(connected({}, of('nas.local')))).toEqual([]);
      expect(await webOf(connected(['http://nas:1'], of('nas.local')))).toBeNull();
      expect(await webOf(connected(null, of('nas.local')))).toBeNull();
    });
  });
});

describe('app_engine_status', () => {
  const status = (over: Record<string, unknown>) => ({
    status: 'RUNNING',
    description: 'Docker service is running',
    ...over,
  });

  // The pool is a second read; these engine specs answer it with no pool chosen.
  const NO_POOL = { apps_pool: null, apps_pool_unavailable: null };
  const config = (pool: unknown) => ({ id: 1, pool, dataset: null, enable_image_updates: true });
  const unset = config(null);

  it('reports the engine as running, with the system\'s own words, and the pool apps use', async () => {
    const { ctx, call } = fakeSystem({ ['docker.status']: status({}), ['docker.config']: config('tank') });
    expect(await appEngineStatus.handler(ctx, {})).toEqual({
      unavailable: null,
      running: true,
      status: 'RUNNING',
      description: 'Docker service is running',
      apps_pool: 'tank',
      apps_pool_unavailable: null,
    });
    // No arguments: the engine's status and settings are facts about the host.
    expect(call.mock.calls).toEqual([['docker.status'], ['docker.config']]);
  });

  it('reports no pool chosen only where the system says so explicitly', async () => {
    const { ctx } = fakeSystem({ ['docker.status']: status({ status: 'UNCONFIGURED' }), ['docker.config']: config(null) });
    expect(await appEngineStatus.handler(ctx, {})).toMatchObject(NO_POOL);
  });

  it.each([
    ['an absent pool', { id: 1 }],
    ['an empty name', config('')],
    ['a pool that is not a name', config(7)],
    ['an answer that is not a record', 'tank'],
  ])('reads %s as unreadable rather than as no pool chosen', async (_, answer) => {
    const { ctx } = fakeSystem({ ['docker.status']: status({}), ['docker.config']: answer });
    expect(await appEngineStatus.handler(ctx, {})).toMatchObject({
      apps_pool: null,
      apps_pool_unavailable: 'the system did not report which pool applications use',
    });
  });

  it('reads the pool and the engine independently, each with its own failure', async () => {
    const poolFails = failingSystem({ ['docker.status']: status({}) }, { ['docker.config']: new Error('denied') });
    expect(await appEngineStatus.handler(poolFails.ctx, {})).toEqual({
      unavailable: null,
      running: true,
      status: 'RUNNING',
      description: 'Docker service is running',
      apps_pool: null,
      apps_pool_unavailable: 'denied',
    });
    const engineFails = failingSystem({ ['docker.config']: config('tank') }, { ['docker.status']: new Error('down') });
    expect(await appEngineStatus.handler(engineFails.ctx, {})).toMatchObject({
      unavailable: 'down',
      running: null,
      apps_pool: 'tank',
      apps_pool_unavailable: null,
    });
  });

  it.each([
    ['STOPPED', 'the engine is down'],
    ['FAILED', 'the engine failed to come up'],
    ['UNCONFIGURED', 'apps have never been set up'],
    ['INITIALIZING', 'the engine is on its way up and not there yet'],
    ['PENDING', 'the engine has been asked for and is not there yet'],
    ['STOPPING', 'the engine is on its way down'],
  ])('reports %s as not running — %s', async (word) => {
    const { ctx } = fakeSystem({ ['docker.status']: status({ status: word }), ['docker.config']: unset });
    const result = (await appEngineStatus.handler(ctx, {})) as Record<string, unknown>;
    expect(result['running']).toBe(false);
    expect(result['status']).toBe(word);
  });

  it('reports a status word it has not read as UNKNOWN rather than as not running', async () => {
    // A later TrueNAS release adding a word must not be answered `false`, which
    // is the positive claim that nothing on the system can run. The word itself
    // is still passed through, so the caller sees what the system said.
    const { ctx } = fakeSystem({ ['docker.status']: status({ status: 'QUIESCED' }), ['docker.config']: unset });
    expect(await appEngineStatus.handler(ctx, {})).toEqual({
      unavailable: null,
      running: null,
      status: 'QUIESCED',
      description: 'Docker service is running',
      ...NO_POOL,
    });
  });

  it('answers UNKNOWN for a status inherited from the prototype rather than reported', async () => {
    // `'constructor' in ENGINE_RUNNING` is true for any object literal, so a
    // membership test that walked the prototype would answer this one with
    // `undefined` — read back as a boolean the field cannot hold.
    const { ctx } = fakeSystem({ ['docker.status']: status({ status: 'constructor' }), ['docker.config']: unset });
    const result = (await appEngineStatus.handler(ctx, {})) as Record<string, unknown>;
    expect(result['running']).toBeNull();
  });

  it('reports the reason it could not read the engine, with every engine field null', async () => {
    // A system with no apps support rejects here; that is an answer about the
    // system rather than a fault, so the tool does not throw.
    const { ctx } = failingSystem({ ['docker.config']: unset }, { ['docker.status']: new Error('Method not found') });
    expect(await appEngineStatus.handler(ctx, {})).toEqual({
      unavailable: 'Method not found',
      running: null,
      status: null,
      description: null,
      ...NO_POOL,
    });
  });

  it('reads an answer that is not a status as unreadable rather than as stopped', async () => {
    const { ctx } = fakeSystem({ ['docker.status']: 'RUNNING', ['docker.config']: unset });
    expect(await appEngineStatus.handler(ctx, {})).toEqual({
      unavailable: 'the system did not answer with an app engine status',
      running: null,
      status: null,
      description: null,
      ...NO_POOL,
    });
  });

  it('nulls a status and a description the system reported as something else', async () => {
    const { ctx } = fakeSystem({ ['docker.status']: status({ status: 7, description: '' }), ['docker.config']: unset });
    expect(await appEngineStatus.handler(ctx, {})).toEqual({
      unavailable: null,
      running: null,
      status: null,
      description: null,
      ...NO_POOL,
    });
  });

  it('returns no field a later release adds to the status or the settings record', async () => {
    const { ctx } = fakeSystem({
      ['docker.status']: status({ container_count: 12, dataset: 'tank/ix-apps' }),
      ['docker.config']: { ...config('tank'), address_pools: [{ base: '172.17.0.0/12', size: 24 }] },
    });
    const result = (await appEngineStatus.handler(ctx, {})) as Record<string, unknown>;
    expect(Object.keys(result)).toEqual(['unavailable', 'running', 'status', 'description', 'apps_pool', 'apps_pool_unavailable']);
  });
});

describe('apps_update_summary', () => {
  const app = (over: Record<string, unknown>) => ({
    name: 'plex',
    version: '1.2.3',
    human_version: '1.41.0.8994_1.2.3',
    upgrade_available: true,
    latest_version: '1.3.0',
    image_updates_available: false,
    config: { plex_claim_token: 'claim-abc123' },
    ...over,
  });

  const summary = (over: Record<string, unknown>) => ({
    latest_version: '1.3.0',
    latest_human_version: '1.42.0.9000_1.3.0',
    upgrade_version: '1.3.0',
    upgrade_human_version: '1.42.0.9000_1.3.0',
    available_versions_for_upgrade: [{ version: '1.3.0', human_version: '1.42.0.9000_1.3.0' }],
    changelog: '# 1.3.0\n\nBREAKING: the config format changed.',
    ...over,
  });

  /**
   * A system whose `app.upgrade_summary` answers per application name, which
   * neither shared fixture can do — both answer one canned value per METHOD,
   * and every test below that matters is about one application's summary
   * differing from another's.
   */
  const perApp = (
    rows: unknown,
    summaries: Record<string, unknown>,
    failures: Record<string, unknown> = {},
    respond: (value: unknown) => Observable<unknown> = of,
  ) => {
    const query = vi.fn(() => of(rows));
    const call = vi.fn((_method: string, args: unknown[]) => {
      const name = String(args[0]);
      return name in failures ? throwError(() => failures[name]) : respond(summaries[name]);
    });
    const system = { name: 'nas', client: { api: { query, call } } } as unknown as SystemHandle;
    return { ctx: { system } as ToolContext, query, call };
  };

  it('reports the version an update would move to, beside the installed one', async () => {
    const { ctx, call } = fakeSystem({
      ['app.query']: [app({})],
      ['app.upgrade_summary']: summary({}),
    });
    expect(await appsUpdateSummary.handler(ctx, {})).toEqual({
      unavailable: null,
      entries: [
        {
          app: 'plex',
          unavailable: null,
          installed_version: '1.2.3',
          installed_human_version: '1.41.0.8994_1.2.3',
          upgrade_version: '1.3.0',
          upgrade_human_version: '1.42.0.9000_1.3.0',
          latest_version: '1.3.0',
          latest_human_version: '1.42.0.9000_1.3.0',
        },
      ],
    });
    expect(call.mock.calls).toEqual([['app.upgrade_summary', ['plex']]]);
  });

  it('asks the listing for four fields, which is fewer than apps_list reads', async () => {
    // Not the same projection as `apps_list`, and deliberately so: this tool
    // reports neither `latest_version` from the listing nor
    // `image_updates_available` at all, and it needs `human_version`, which
    // `apps_list` drops. A `select` shared between the two would ask each path
    // for fields it has no mapping for.
    const { ctx, query } = fakeSystem({
      ['app.query']: [app({})],
      ['app.upgrade_summary']: summary({}),
    });
    await appsUpdateSummary.handler(ctx, {});
    expect(query.mock.calls).toEqual([
      ['app.query', [], { select: ['name', 'version', 'human_version', 'upgrade_available'] }],
    ]);
  });

  it('reads a row carrying none of the projected fields as unknown, not as up to date', async () => {
    // Same failure mode as `apps_list`'s, landing somewhere it matters more: a
    // row whose `upgrade_available` is ABSENT rather than false must stay in
    // the list saying so. Dropping it would report one fewer application as
    // having an update waiting than the read established.
    const { ctx, call } = perApp([{}], {});
    expect(await appsUpdateSummary.handler(ctx, {})).toEqual({
      unavailable: null,
      entries: [
        {
          app: null,
          unavailable:
            'the system did not report whether an update is waiting for this application, so no ' +
            'update summary was read',
          installed_version: null,
          installed_human_version: null,
          upgrade_version: null,
          upgrade_human_version: null,
          latest_version: null,
          latest_human_version: null,
        },
      ],
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('reports neither the changelog nor the other versions available', async () => {
    // Both are dropped deliberately — see the tool's description. A trim would
    // have carried the changelog, which is unbounded upstream prose, and
    // `config`, which holds the install-time claim token.
    const { ctx } = fakeSystem({
      ['app.query']: [app({})],
      ['app.upgrade_summary']: summary({ future_field: 'added by a later release' }),
    });
    const { entries } = (await appsUpdateSummary.handler(ctx, {})) as {
      entries: Record<string, unknown>[];
    };
    expect(Object.keys(entries[0])).toEqual([
      'app',
      'unavailable',
      'installed_version',
      'installed_human_version',
      'upgrade_version',
      'upgrade_human_version',
      'latest_version',
      'latest_human_version',
    ]);
  });

  it('keeps upgrade_version and latest_version apart where the upgrade stops short', async () => {
    const { ctx } = fakeSystem({
      ['app.query']: [app({})],
      ['app.upgrade_summary']: summary({
        upgrade_version: '1.2.9',
        upgrade_human_version: '1.41.9.8999_1.2.9',
        latest_version: '2.0.0',
        latest_human_version: '2.0.0.1_2.0.0',
      }),
    });
    const { entries } = (await appsUpdateSummary.handler(ctx, {})) as {
      entries: Record<string, unknown>[];
    };
    expect([entries[0]['upgrade_version'], entries[0]['latest_version']]).toEqual([
      '1.2.9',
      '2.0.0',
    ]);
  });

  it('does not read a summary for an app with no update waiting, and leaves it out', async () => {
    const { ctx, call } = perApp(
      [app({ name: 'plex' }), app({ name: 'nextcloud', upgrade_available: false })],
      { plex: summary({}) },
    );
    const { entries } = (await appsUpdateSummary.handler(ctx, {})) as {
      entries: { app: string }[];
    };
    expect(entries.map((entry) => entry.app)).toEqual(['plex']);
    expect(call.mock.calls).toEqual([['app.upgrade_summary', ['plex']]]);
  });

  it('returns [] where every app is up to date, reading no summary at all', async () => {
    const { ctx, call } = perApp([app({ upgrade_available: false })], {});
    expect(await appsUpdateSummary.handler(ctx, {})).toEqual({ unavailable: null, entries: [] });
    expect(call).not.toHaveBeenCalled();
  });

  it('issues every per-app read together rather than one after another', async () => {
    // Nothing resolves until the gate opens, so a handler reading these in
    // sequence would never get past the first: the wait below is what
    // distinguishes issued-together from issued-one-at-a-time, and a `toEqual`
    // on the call count after the fact would pass either way.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { ctx, call } = perApp(
      [app({ name: 'plex' }), app({ name: 'sonarr' }), app({ name: 'immich' })],
      { plex: summary({}), sonarr: summary({}), immich: summary({}) },
      {},
      (value) => from(gate.then(() => value)),
    );
    const pending = appsUpdateSummary.handler(ctx, {});
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
    open();
    const { entries } = (await pending) as { entries: { app: string }[] };
    expect(entries.map((entry) => entry.app)).toEqual(['plex', 'sonarr', 'immich']);
  });

  it('reports an app whose summary failed as unread, without losing the others', async () => {
    const { ctx } = perApp(
      [app({ name: 'plex' }), app({ name: 'sonarr' }), app({ name: 'immich' })],
      { plex: summary({}), immich: summary({ upgrade_version: '9.9.9' }) },
      { sonarr: { reason: 'catalog is unreachable' } },
    );
    const { entries } = (await appsUpdateSummary.handler(ctx, {})) as {
      entries: Record<string, unknown>[];
    };
    expect(
      entries.map((entry) => [entry['app'], entry['unavailable'], entry['upgrade_version']]),
    ).toEqual([
      ['plex', null, '1.3.0'],
      ['sonarr', 'catalog is unreachable', null],
      ['immich', null, '9.9.9'],
    ]);
  });

  it('keeps the installed version on an entry whose summary failed', async () => {
    // It came from the listing, which did not fail. Dropping it with the
    // summary would lose a fact the read established.
    const { ctx } = perApp([app({ version: '1.2.3' })], {}, { plex: new Error('timed out') });
    const { entries } = (await appsUpdateSummary.handler(ctx, {})) as {
      entries: Record<string, unknown>[];
    };
    expect(entries).toEqual([
      {
        app: 'plex',
        unavailable: 'timed out',
        installed_version: '1.2.3',
        installed_human_version: '1.41.0.8994_1.2.3',
        upgrade_version: null,
        upgrade_human_version: null,
        latest_version: null,
        latest_human_version: null,
      },
    ]);
  });

  it('reads a summary that is not a record as unreadable rather than as no update', async () => {
    const { ctx } = fakeSystem({
      ['app.query']: [app({})],
      ['app.upgrade_summary']: 'no upgrade available',
    });
    const { entries } = (await appsUpdateSummary.handler(ctx, {})) as {
      entries: Record<string, unknown>[];
    };
    expect(entries[0]['unavailable']).toBe('the system did not answer with an upgrade summary');
  });

  it('keeps an app whose update state could not be read, and does not ask about it', async () => {
    // Dropping it would say the system reported no update waiting, which is
    // more than the read established.
    const { ctx, call } = perApp([app({ upgrade_available: 'maybe' })], {});
    const { entries } = (await appsUpdateSummary.handler(ctx, {})) as {
      entries: Record<string, unknown>[];
    };
    expect([entries[0]['app'], entries[0]['unavailable']]).toEqual([
      'plex',
      'the system did not report whether an update is waiting for this application, so no ' +
        'update summary was read',
    ]);
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps an app the system named nothing, and does not ask about it', async () => {
    const { ctx, call } = perApp([app({ name: '' })], {});
    const { entries } = (await appsUpdateSummary.handler(ctx, {})) as {
      entries: Record<string, unknown>[];
    };
    expect([entries[0]['app'], entries[0]['unavailable']]).toEqual([
      null,
      'the system reported no name for this application, so no update summary was read',
    ]);
    expect(call).not.toHaveBeenCalled();
  });

  it('reports the reason the app listing could not be read, with entries null', async () => {
    const { ctx } = failingSystem({}, { ['app.query']: { reason: 'connection reset' } });
    expect(await appsUpdateSummary.handler(ctx, {})).toEqual({
      unavailable: 'connection reset',
      entries: null,
    });
  });

  it('reads an answer that is not a list as unreadable rather than as no apps', async () => {
    const { ctx } = fakeSystem({ ['app.query']: { plex: {} } });
    expect(await appsUpdateSummary.handler(ctx, {})).toEqual({
      unavailable: 'the system answered with something other than a list of applications',
      entries: null,
    });
  });

  it('reports a row it cannot walk as the listing being unreadable, rather than throwing', async () => {
    const { ctx } = perApp([null], {});
    const { unavailable, entries } = (await appsUpdateSummary.handler(ctx, {})) as {
      unavailable: string | null;
      entries: unknown;
    };
    expect(unavailable).not.toBeNull();
    expect(entries).toBeNull();
  });
});

/*
 * `app_upgrade` and `app_rollback`. The fake system is local, as the job-backed
 * specs' are: a job is a stream rather than a response, and these tools also
 * make three different calls a method→response map has to answer separately.
 */

const SECRET = 'SEEDED-CLAIM-TOKEN';

/** An application row as `app.query` or the job answers with one, secret-carrying `config` and all. */
const appRow = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'plex',
  id: 'plex',
  version: '1.2.3',
  human_version: '1.41.0_1.2.3',
  state: 'RUNNING',
  upgrade_available: true,
  config: { plex_claim_token: SECRET },
  metadata: { app_version: '1.41.0' },
  ...extra,
});

/** A job as the client's tracking emits one. */
const appJob = (state: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 77,
  state,
  result: state === 'SUCCESS' ? appRow({ version: '1.3.0', human_version: '1.42.0_1.3.0' }) : null,
  error: null,
  time_finished: { $date: 1_756_000_000_000 },
  ...extra,
});

type Answer = { value: unknown } | { fails: unknown };

const answer = (a: Answer): Observable<unknown> => ('fails' in a ? throwError(() => a.fails) : of(a.value));

function appJobSystem(
  options: {
    rows?: Answer | Answer[];
    engine?: Answer;
    summary?: Answer;
    versions?: Answer;
    started?: Observable<number>;
    job?: Observable<unknown>;
  } = {},
): {
  ctx: ToolContext;
  query: ReturnType<typeof vi.fn>;
  call: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  track: ReturnType<typeof vi.fn>;
} {
  // One answer per `app.query` read, in order; the last repeats.
  const reads = Array.isArray(options.rows) ? options.rows : [options.rows ?? { value: [appRow()] }];
  let read = 0;
  const query = vi.fn(() => answer(reads[Math.min(read++, reads.length - 1)]));
  const call = vi.fn((method: string) => {
    if (method === 'docker.status') return answer(options.engine ?? { value: { status: 'RUNNING' } });
    if (method === 'app.upgrade_summary') {
      return answer(options.summary ?? { value: { upgrade_version: '1.3.0', upgrade_human_version: '1.42.0_1.3.0' } });
    }
    if (method === 'app.rollback_versions') return answer(options.versions ?? { value: ['1.2.0', '1.1.0'] });
    return throwError(() => new Error(`unexpected ${method}`));
  });
  const start = vi.fn(() => options.started ?? of(77));
  const track = vi.fn(() => options.job ?? of(appJob('SUCCESS')));
  const system = {
    name: 'nas',
    client: { api: { query, call, callAndGetJobId: start, trackJob: track } },
  } as unknown as SystemHandle;
  return { ctx: { system }, query, call, start, track };
}

const SELECT = { select: ['name', 'version', 'human_version', 'state', 'upgrade_available'] };

describe.each([
  ['app_upgrade', appUpgrade, { app_name: 'plex' }],
  ['app_rollback', appRollback, { app_name: 'plex', app_version: '1.2.0' }],
] as const)('%s, what both tools share', (name, tool, args) => {
  it('is a reversible mutating tool needing the full role', () => {
    expect(tool).toMatchObject({ name, mutating: true, destructiveness: 'reversible', requiredRole: Role.Full });
  });

  it('says in its description that a rollback restores the version and not the data', () => {
    expect(tool.description).toContain('A ROLLBACK RESTORES THE VERSION AND NOT THE DATA');
  });

  it('requires an application name', () => {
    expect(() => tool.normalizeArgs?.({ ...args, app_name: '' })).toThrow('"app_name" is required');
  });

  it('fails the plan on an application the system does not list, naming it', async () => {
    const { ctx } = appJobSystem({ rows: { value: [appRow({ name: 'other' })] } });
    await expect(tool.plan(ctx, args)).rejects.toThrow('No application named "plex" is installed');
  });

  it('fails the plan where the listing could not be read', async () => {
    const { ctx } = appJobSystem({ rows: { fails: new Error('socket closed') } });
    await expect(tool.plan(ctx, args)).rejects.toThrow('app.query failed: socket closed');
    await expect(tool.plan(appJobSystem({ rows: { value: null } }).ctx, args)).rejects.toThrow(
      'the system answered with something other than a list of applications',
    );
  });

  it('fails the plan where the app engine is not running, naming app_engine_status', async () => {
    const { ctx } = appJobSystem({ engine: { value: { status: 'STOPPED' } } });
    await expect(tool.plan(ctx, args)).rejects.toThrow(/reports STOPPED, not RUNNING.*`app_engine_status`/);
  });

  it('names the stopped engine, not a missing app, where a stopped engine lists no applications', async () => {
    const { ctx, query } = appJobSystem({ engine: { value: { status: 'STOPPED' } }, rows: { value: [] } });
    await expect(tool.plan(ctx, args)).rejects.toThrow(/reports STOPPED, not RUNNING.*`app_engine_status`/);
    expect(query).not.toHaveBeenCalled();
  });

  it('does not refuse an engine it could not read, and says the call may be rejected', async () => {
    const failed = await tool.plan(appJobSystem({ engine: { fails: new Error('no docker') } }).ctx, args);
    expect(failed[0].description).toContain('could not be read (no docker), so the call may be rejected');
    const unknown = await tool.plan(appJobSystem({ engine: { value: { status: 'MIGRATING' } } }).ctx, args);
    expect(unknown[0].description).toContain('the status MIGRATING, which this catalog does not know');
    const none = await tool.plan(appJobSystem({ engine: { value: {} } }).ctx, args);
    expect(none[0].description).toContain('no status this tool could read');
  });

  it('names the read after the watch as a step, with the params the read is made with', async () => {
    const { ctx, query } = appJobSystem();
    const steps = await tool.plan(ctx, args);
    expect(steps[1]).toMatchObject({ method: 'app.query', params: [[['name', '=', 'plex']], SELECT] });
    expect(steps[1].description).toContain('WHEN THE WATCH ENDS');
    expect(query).toHaveBeenCalledWith('app.query', [['name', '=', 'plex']], SELECT);
  });

  it('keeps config out of the result where the job answers with it and the read is padded', async () => {
    const result = await tool.execute(appJobSystem().ctx, args);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain('config');
    const failed = await tool.execute(
      appJobSystem({ job: of(appJob('FAILED', { result: appRow(), error: 'pull failed' })) }).ctx,
      args,
    );
    expect(JSON.stringify(failed)).not.toContain(SECRET);
  });

  it('reports the job, its allowlisted answer and the state read after the watch', async () => {
    const { ctx, track } = appJobSystem({ rows: [{ value: [appRow()] }, { value: [appRow({ state: 'DEPLOYING' })] }] });
    await tool.plan(ctx, args);
    const result = (await tool.execute(ctx, args)) as Record<string, unknown>;
    expect(track).toHaveBeenCalledWith(77);
    expect(result).toMatchObject({
      app_name: 'plex',
      watched_seconds: 30,
      job_id: 77,
      ended: true,
      succeeded: true,
      job_state: 'SUCCESS',
      finished_at: new Date(1_756_000_000_000).toISOString(),
      watch_error: null,
      answered: {
        name: 'plex',
        version: '1.3.0',
        human_version: '1.42.0_1.3.0',
        state: 'RUNNING',
        upgrade_available: true,
      },
      resulting_lookup: 'FOUND',
      resulting_read_error: null,
      resulting_state: 'DEPLOYING',
      resulting_version: '1.2.3',
    });
  });

  it('reports ended false, the job id and no answer where the watch ends first', async () => {
    vi.useFakeTimers();
    try {
      const job = concat(of(appJob('RUNNING', { result: appRow() })), NEVER);
      const pending = tool.execute(appJobSystem({ job }).ctx, args);
      await vi.advanceTimersByTimeAsync(30_000);
      const result = (await pending) as Record<string, unknown>;
      expect(result).toMatchObject({ ended: false, succeeded: null, job_id: 77, answered: null, finished_at: null });
      expect(JSON.stringify(result)).not.toContain(SECRET);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a null answer where the job ended without answering with an application', async () => {
    const result = (await tool.execute(appJobSystem({ job: of(appJob('SUCCESS', { result: 'done' })) }).ctx, args)) as Record<
      string,
      unknown
    >;
    expect(result).toMatchObject({ ended: true, answered: null });
  });

  it('does not fail a call that landed where the read after it fails, or lists no such app', async () => {
    const failed = (await tool.execute(
      appJobSystem({ rows: { fails: new Error('socket closed') } }).ctx,
      args,
    )) as Record<string, unknown>;
    expect(failed).toMatchObject({
      ended: true,
      resulting_lookup: 'UNREADABLE',
      resulting_read_error: 'socket closed',
      resulting_state: null,
      resulting_version: null,
    });
    const gone = (await tool.execute(appJobSystem({ rows: { value: [] } }).ctx, args)) as Record<string, unknown>;
    expect(gone).toMatchObject({ resulting_lookup: 'NOT_FOUND', resulting_read_error: null, resulting_state: null });
  });

  it('fails where the call fails before any job was named', async () => {
    const started = throwError(() => new Error('[EINVAL] app_name: not found'));
    await expect(tool.execute(appJobSystem({ started }).ctx, args)).rejects.toThrow('EINVAL');
  });
});

describe('app_upgrade', () => {
  it('has no field for values', () => {
    const schema = appUpgrade.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).not.toContain('values');
    expect(schema.required).toEqual(['app_name']);
  });

  it('refuses values by name, without quoting them back', () => {
    expect(() => appUpgrade.normalizeArgs?.({ app_name: 'plex', values: { token: SECRET } })).toThrow(
      expect.objectContaining({ message: expect.stringContaining('"values" is not accepted') }),
    );
    expect(() => appUpgrade.normalizeArgs?.({ app_name: 'plex', values: { token: SECRET } })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(SECRET) }),
    );
  });

  it('defaults snapshot_hostpaths to true and drops executor arguments', () => {
    expect(appUpgrade.normalizeArgs?.({ app_name: 'plex', systems: 'all' })).toEqual({
      app_name: 'plex',
      app_version: null,
      snapshot_hostpaths: true,
    });
    expect(appUpgrade.normalizeArgs?.({ app_name: 'plex', app_version: '1.3.0', snapshot_hostpaths: false })).toEqual({
      app_name: 'plex',
      app_version: '1.3.0',
      snapshot_hostpaths: false,
    });
  });

  it('refuses a malformed version or snapshot flag', () => {
    expect(() => appUpgrade.normalizeArgs?.({ app_name: 'plex', app_version: '' })).toThrow('"app_version" must be');
    expect(() => appUpgrade.normalizeArgs?.({ app_name: 'plex', snapshot_hostpaths: 'yes' })).toThrow(
      '"snapshot_hostpaths" must be a boolean',
    );
  });

  it('states the current and target versions and that host paths are snapshotted', async () => {
    const { ctx, call } = appJobSystem();
    const steps = await appUpgrade.plan(ctx, { app_name: 'plex' });
    expect(steps[0]).toMatchObject({ method: 'app.upgrade', params: ['plex', { snapshot_hostpaths: true }] });
    expect(steps[0].description).toContain('now at version 1.2.3 (1.41.0_1.2.3)');
    expect(steps[0].description).toContain('It moves to version 1.3.0 (1.42.0_1.3.0)');
    expect(steps[0].description).toContain("A snapshot of the application's host-path volumes is taken");
    expect(steps[0].description).toContain('A ROLLBACK RESTORES THE VERSION AND NOT THE DATA');
    expect(call).toHaveBeenCalledWith('app.upgrade_summary', ['plex']);
  });

  it('sends a named version, asks the summary about it, and says where no snapshot is taken', async () => {
    const { ctx, call } = appJobSystem();
    const steps = await appUpgrade.plan(ctx, { app_name: 'plex', app_version: '1.3.0', snapshot_hostpaths: false });
    expect(steps[0].params).toEqual(['plex', { app_version: '1.3.0', snapshot_hostpaths: false }]);
    expect(steps[0].description).toContain('NO SNAPSHOT OF HOST-PATH VOLUMES IS TAKEN');
    expect(call).toHaveBeenCalledWith('app.upgrade_summary', ['plex', { app_version: '1.3.0' }]);
  });

  it('states a summary it could not read rather than failing the plan', async () => {
    const failed = await appUpgrade.plan(appJobSystem({ summary: { fails: new Error('no upgrade') } }).ctx, {
      app_name: 'plex',
    });
    expect(failed[0].description).toContain('the upgrade summary could not be read (no upgrade)');
    const empty = await appUpgrade.plan(appJobSystem({ summary: { value: {} } }).ctx, { app_name: 'plex' });
    expect(empty[0].description).toContain('named no target version this tool could read');
  });

  it('says where the system reports no upgrade waiting, and states an unreported version as that', async () => {
    const { ctx } = appJobSystem({ rows: { value: [appRow({ upgrade_available: false, version: null })] } });
    const [step] = await appUpgrade.plan(ctx, { app_name: 'plex' });
    expect(step.description).toContain('THE SYSTEM REPORTS NO UPGRADE WAITING');
    expect(step.description).toContain('now at a version the system reported no value for');
  });

  it('passes over a row it cannot read, and names a version reported without a human version', async () => {
    const { ctx } = appJobSystem({ rows: { value: [null, appRow({ human_version: null })] } });
    const [step] = await appUpgrade.plan(ctx, { app_name: 'plex' });
    expect(step.description).toContain('now at version 1.2.3.');
  });

  it('starts the job with the planned params and reports what was requested', async () => {
    const { ctx, start } = appJobSystem();
    const result = (await appUpgrade.execute(ctx, { app_name: 'plex' })) as Record<string, unknown>;
    expect(start).toHaveBeenCalledWith('app.upgrade', ['plex', { snapshot_hostpaths: true }]);
    expect(result).toMatchObject({ requested_version: null, requested_snapshot_hostpaths: true });
  });
});

describe('app_rollback', () => {
  it('has no field for rollback_snapshot, and requires a version', () => {
    const schema = appRollback.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).not.toContain('rollback_snapshot');
    expect(schema.required).toEqual(['app_name', 'app_version']);
    expect(() => appRollback.normalizeArgs?.({ app_name: 'plex' })).toThrow('"app_version" is required');
  });

  it.each([true, false])('refuses rollback_snapshot %s by name', (value) => {
    expect(() => appRollback.normalizeArgs?.({ app_name: 'plex', app_version: '1.2.0', rollback_snapshot: value })).toThrow(
      '"rollback_snapshot" is not accepted',
    );
  });

  it('sends rollback_snapshot false, in the plan and in the call', async () => {
    const { ctx, start } = appJobSystem();
    const steps = await appRollback.plan(ctx, { app_name: 'plex', app_version: '1.2.0' });
    expect(steps[0]).toMatchObject({
      method: 'app.rollback',
      params: ['plex', { app_version: '1.2.0', rollback_snapshot: false }],
    });
    expect(steps[0].description).toContain('from version 1.2.3 (1.41.0_1.2.3) to version 1.2.0');
    expect(steps[0].description).toContain("ix-volume snapshot is NOT restored");
    await appRollback.execute(ctx, { app_name: 'plex', app_version: '1.2.0' });
    expect(start).toHaveBeenCalledWith('app.rollback', ['plex', { app_version: '1.2.0', rollback_snapshot: false }]);
  });

  it('fails the plan on a version the system cannot roll back to, naming the ones it can', async () => {
    const { ctx, call } = appJobSystem();
    await expect(appRollback.plan(ctx, { app_name: 'plex', app_version: '0.9.0' })).rejects.toThrow(
      '"plex" cannot roll back to version 0.9.0; the system lists 1.2.0, 1.1.0',
    );
    expect(call).toHaveBeenCalledWith('app.rollback_versions', ['plex']);
    await expect(
      appRollback.plan(appJobSystem({ versions: { value: [] } }).ctx, { app_name: 'plex', app_version: '1.2.0' }),
    ).rejects.toThrow('the system lists no version it can roll back to');
  });

  it('fails the plan where the versions could not be read, or were not a list of names', async () => {
    await expect(
      appRollback.plan(appJobSystem({ versions: { fails: new Error('boom') } }).ctx, {
        app_name: 'plex',
        app_version: '1.2.0',
      }),
    ).rejects.toThrow('app.rollback_versions failed: boom');
    await expect(
      appRollback.plan(appJobSystem({ versions: { value: ['1.2.0', 3] } }).ctx, {
        app_name: 'plex',
        app_version: '1.2.0',
      }),
    ).rejects.toThrow('did not answer with a list of versions');
  });
});

describe.each([
  ['app_start', appStart, 'app.start', 'RUNNING'],
  ['app_stop', appStop, 'app.stop', 'STOPPED'],
] as const)('%s, what both power tools share', (name, tool, method, target) => {
  const args = { app_name: 'plex' };

  it('is a reversible mutating tool needing the full role, taking the name and nothing else', () => {
    expect(tool).toMatchObject({ name, mutating: true, destructiveness: 'reversible', requiredRole: Role.Full });
    expect(tool.normalizeArgs?.({ app_name: 'plex', systems: 'all' })).toEqual({ app_name: 'plex' });
    expect(() => tool.normalizeArgs?.({ app_name: '' })).toThrow('"app_name" is required');
  });

  it('fails the plan on an application the system does not list, naming it', async () => {
    const { ctx } = appJobSystem({ rows: { value: [appRow({ name: 'other' })] } });
    await expect(tool.plan(ctx, args)).rejects.toThrow('No application named "plex" is installed');
  });

  it('fails the plan where the app engine is not running, in words about starting and stopping', async () => {
    const { ctx } = appJobSystem({ engine: { value: { status: 'STOPPED' } } });
    await expect(tool.plan(ctx, args)).rejects.toThrow(
      /reports STOPPED, not RUNNING, so no application can be started or stopped.*`app_engine_status`/,
    );
  });

  it('plans the read once, then the call, naming the application, its version and its state', async () => {
    const { ctx, query } = appJobSystem({ rows: { value: [appRow({ state: 'CRASHED' })] } });
    const steps = await tool.plan(ctx, args);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({ method: 'app.query', params: [[['name', '=', 'plex']], SELECT] });
    expect(steps[0].description).toContain('immediately before the call');
    expect(steps[0].description).toContain('MADE AGAIN WHEN THE WATCH BELOW ENDS');
    expect(query).toHaveBeenCalledWith('app.query', [['name', '=', 'plex']], SELECT);
    expect(steps[1]).toMatchObject({ method, params: ['plex'] });
    expect(steps[1].description).toContain('"plex", at version 1.2.3 (1.41.0_1.2.3)');
    expect(steps[1].description).toContain('It reads as CRASHED');
    expect(steps[1].description).toContain('The app engine reads as RUNNING.');
    expect(steps[1].description).toContain('for at most 30 seconds');
  });

  it('does not refuse an engine it could not read, and says the call may be rejected', async () => {
    const steps = await tool.plan(appJobSystem({ engine: { fails: new Error('no docker') } }).ctx, args);
    expect(steps[1].description).toContain('could not be read (no docker), so the call may be rejected');
  });

  it('makes the call with the name, and reports the job and the state on both sides', async () => {
    const before = target === 'RUNNING' ? 'STOPPED' : 'RUNNING';
    const { ctx, start, track } = appJobSystem({
      rows: [{ value: [appRow({ state: before })] }, { value: [appRow({ state: target })] }],
      job: of(appJob('SUCCESS', { result: null })),
    });
    const result = (await tool.execute(ctx, args)) as Record<string, unknown>;
    expect(start).toHaveBeenCalledWith(method, ['plex']);
    expect(track).toHaveBeenCalledWith(77);
    expect(result).toEqual({
      app_name: 'plex',
      requested_state: target,
      watched_seconds: 30,
      job_id: 77,
      ended: true,
      succeeded: true,
      job_state: 'SUCCESS',
      error: null,
      finished_at: new Date(1_756_000_000_000).toISOString(),
      watch_error: null,
      previous_lookup: 'FOUND',
      previous_read_error: null,
      previously_state: before,
      already_in_requested_state: false,
      resulting_lookup: 'FOUND',
      resulting_read_error: null,
      resulting_state: target,
      changed: true,
    });
  });

  it('reports an application already in the requested state as such, not as an error', async () => {
    const { ctx, start } = appJobSystem({ rows: { value: [appRow({ state: target })] } });
    const result = (await tool.execute(ctx, args)) as Record<string, unknown>;
    expect(start).toHaveBeenCalled();
    expect(result).toMatchObject({ already_in_requested_state: true, changed: false, resulting_state: target });
  });

  it('keeps config out of the result where a read is padded with it', async () => {
    const result = await tool.execute(appJobSystem().ctx, args);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain('config');
  });

  it('still makes the call where either read fails or lists no such app, and fails neither', async () => {
    const { ctx, start } = appJobSystem({
      rows: [{ fails: new Error('socket closed') }, { value: [] }],
    });
    const result = (await tool.execute(ctx, args)) as Record<string, unknown>;
    expect(start).toHaveBeenCalledWith(method, ['plex']);
    expect(result).toMatchObject({
      previous_lookup: 'UNREADABLE',
      previous_read_error: 'socket closed',
      previously_state: null,
      already_in_requested_state: null,
      resulting_lookup: 'NOT_FOUND',
      resulting_read_error: null,
      resulting_state: null,
      changed: null,
    });
  });

  it('reports ended false and the job id where the watch ends first', async () => {
    vi.useFakeTimers();
    try {
      const job = concat(of(appJob('RUNNING')), NEVER);
      const pending = tool.execute(appJobSystem({ job }).ctx, args);
      await vi.advanceTimersByTimeAsync(30_000);
      const result = (await pending) as Record<string, unknown>;
      expect(result).toMatchObject({ ended: false, succeeded: null, job_id: 77, finished_at: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails where the call fails before any job was named', async () => {
    const started = throwError(() => new Error('[EINVAL] app_name: not found'));
    await expect(tool.execute(appJobSystem({ started }).ctx, args)).rejects.toThrow('EINVAL');
  });
});

describe('app_start', () => {
  it('says a start of a running application recreates its containers, without refusing it', async () => {
    const [, step] = await appStart.plan(appJobSystem().ctx, { app_name: 'plex' });
    expect(step.description).toContain('IT IS ALREADY RUNNING. That is not an error and the call is not refused');
    expect(step.description).toContain('RECREATING ITS CONTAINERS');
    expect(appStart.description).toContain('RECREATING ITS CONTAINERS');
    expect(appStart.resultGuidance).toContain('`changed: false` ON A START DOES NOT MEAN NOTHING HAPPENED');
  });

  it('says a stopped application is serving nothing the start interrupts', async () => {
    const { ctx } = appJobSystem({ rows: { value: [appRow({ state: 'STOPPED' })] } });
    const [, step] = await appStart.plan(ctx, { app_name: 'plex' });
    expect(step.description).toContain('It reads as STOPPED, so it is serving nothing this start interrupts.');
    expect(step.description).not.toContain('RECREATING');
  });

  it('states the recreation where the state is transitional or unreported', async () => {
    const deploying = await appStart.plan(
      appJobSystem({ rows: { value: [appRow({ state: 'DEPLOYING' })] } }).ctx,
      { app_name: 'plex' },
    );
    expect(deploying[1].description).toContain('It reads as DEPLOYING. THE MIDDLEWARE STARTS AN APPLICATION BY');
    const unreported = await appStart.plan(
      appJobSystem({ rows: { value: [appRow({ state: null })] } }).ctx,
      { app_name: 'plex' },
    );
    expect(unreported[1].description).toContain('The system reported no state for it. THE MIDDLEWARE STARTS');
  });
});

describe('app_stop', () => {
  it('says in its plan that whatever the application serves is interrupted', async () => {
    const [, step] = await appStop.plan(appJobSystem().ctx, { app_name: 'plex' });
    expect(step.description).toContain('It reads as RUNNING. STOPPING AN APPLICATION INTERRUPTS WHATEVER IT IS SERVING');
    expect(appStop.description).toContain('STOPPING AN APPLICATION INTERRUPTS WHATEVER IT IS SERVING');
  });

  it('says an already-stopped application is not refused, and is reported as already stopped', async () => {
    const { ctx } = appJobSystem({ rows: { value: [appRow({ state: 'STOPPED' })] } });
    const [, step] = await appStop.plan(ctx, { app_name: 'plex' });
    expect(step.description).toContain('IT IS ALREADY STOPPED. That is not an error and the call is not refused');
    expect(step.description).not.toContain('INTERRUPTS');
  });
});

/**
 * A system answering `app.container_ids` with `listing`, or failing it with
 * `failure`, and each container's log follow with the stream keyed by its id.
 * A container with no stream here answers with one that completes at once.
 */
function logSystem(
  listing: unknown,
  streams: Record<string, Observable<unknown>> = {},
  failure?: unknown,
): { ctx: ToolContext; call: ReturnType<typeof vi.fn>; events: ReturnType<typeof vi.fn> } {
  const call = vi.fn(() => (failure === undefined ? of(listing) : throwError(() => failure)));
  const events = vi.fn((_name: string, params: { container_id: string }) => streams[params.container_id] ?? EMPTY);
  const system = { name: 'nas', client: { api: { call, events } } } as unknown as SystemHandle;
  return { ctx: { system }, call, events };
}

/** One line of a follow, as the event source sends it. */
const added = (data: unknown, timestamp: unknown = '2026-10-28T10:00:00.000000000Z') => ({
  msg: 'added',
  collection: 'app.container_log_follow',
  fields: { data, timestamp },
});

const container = (id: string, service: string, over: Record<string, unknown> = {}) => ({
  id,
  service_name: service,
  image: `ix/${service}:1.0`,
  state: 'running',
  ...over,
});

const LISTING = {
  'c-web': container('c-web', 'web'),
  'c-db': container('c-db', 'db', { state: 'exited' }),
};

const run = async (ctx: ToolContext, args: Record<string, unknown>) =>
  (await appLogs.handler(ctx, { app_name: 'nextcloud', ...args })) as Record<string, unknown>;

describe('app_logs', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads every container the application has, each attributed, oldest line first', async () => {
    const { ctx, call, events } = logSystem(LISTING, {
      'c-web': of(added('starting\n'), added('listening on :80\r\n', null)),
      'c-db': of(added('database system is shut down\n')),
    });
    expect(await run(ctx, {})).toEqual({
      app_name: 'nextcloud',
      requested_lines: 100,
      containers: [
        {
          service_name: 'web',
          container_id: 'c-web',
          image: 'ix/web:1.0',
          state: 'running',
          log_status: 'READ',
          log_error: null,
          lines: [
            { timestamp: '2026-10-28T10:00:00.000000000Z', text: 'starting' },
            { timestamp: null, text: 'listening on :80' },
          ],
          truncated: false,
        },
        {
          service_name: 'db',
          container_id: 'c-db',
          image: 'ix/db:1.0',
          state: 'exited',
          log_status: 'READ',
          log_error: null,
          lines: [{ timestamp: '2026-10-28T10:00:00.000000000Z', text: 'database system is shut down' }],
          truncated: false,
        },
      ],
    });
    // Stopped containers are asked for, and one more line than the bound, so
    // that receiving more than the bound is how `truncated` is known.
    expect(call.mock.calls).toEqual([['app.container_ids', ['nextcloud', { alive_only: false }]]]);
    expect(events.mock.calls).toEqual([
      ['app.container_log_follow', { app_name: 'nextcloud', container_id: 'c-web', tail_lines: 101 }],
      ['app.container_log_follow', { app_name: 'nextcloud', container_id: 'c-db', tail_lines: 101 }],
    ]);
  });

  it('reads the id off the entry rather than the key it is listed under', async () => {
    const { ctx, events } = logSystem({ web: container('c-web', 'web') });
    await run(ctx, {});
    expect(events.mock.calls[0][1]).toMatchObject({ container_id: 'c-web' });
  });

  it('keeps the newest lines and reports truncated where more than the bound arrived', async () => {
    const { ctx } = logSystem(
      { a: container('c-web', 'web') },
      { 'c-web': of(added('one'), added('two'), added('three')) },
    );
    const result = await run(ctx, { lines: 2 });
    expect(result).toMatchObject({
      requested_lines: 2,
      containers: [{ log_status: 'READ', truncated: true }],
    });
    expect((result['containers'] as { lines: { text: string }[] }[])[0].lines.map((l) => l.text)).toEqual([
      'two',
      'three',
    ]);
  });

  it('ends the read when the stream goes quiet, as a delivered tail', async () => {
    vi.useFakeTimers();
    const { ctx } = logSystem({ a: container('c-web', 'web') }, { 'c-web': concat(of(added('ready')), NEVER) });
    const pending = run(ctx, {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({
      containers: [{ log_status: 'READ', lines: [{ text: 'ready' }], truncated: false }],
    });
  });

  it('reports truncated where the container was still writing at the ceiling', async () => {
    vi.useFakeTimers();
    const chatty = interval(500).pipe(map((n) => added(`tick ${n}`)));
    const { ctx } = logSystem({ a: container('c-web', 'web') }, { 'c-web': chatty });
    const pending = run(ctx, { lines: 3 });
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await pending;
    expect(result).toMatchObject({ containers: [{ log_status: 'READ', truncated: true }] });
    // The newest lines, newest last: 29 ticks at 500 ms fit before 15 s.
    expect((result['containers'] as { lines: { text: string }[] }[])[0].lines.map((l) => l.text)).toEqual([
      'tick 26',
      'tick 27',
      'tick 28',
    ]);
  });

  it('reports a container that sent nothing within the wait as NOTHING_ARRIVED, not an empty log', async () => {
    vi.useFakeTimers();
    const { ctx } = logSystem({ a: container('c-web', 'web') }, { 'c-web': NEVER });
    const pending = run(ctx, {});
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toMatchObject({
      containers: [{ log_status: 'NOTHING_ARRIVED', log_error: null, lines: [], truncated: false }],
    });
  });

  it('reports a stream that completed without a line as NOTHING_ARRIVED too', async () => {
    const { ctx } = logSystem({ a: container('c-web', 'web') }, { 'c-web': EMPTY });
    expect(await run(ctx, {})).toMatchObject({ containers: [{ log_status: 'NOTHING_ARRIVED', lines: [] }] });
  });

  it('reports a stream that failed as UNREADABLE, and still reads the other containers', async () => {
    const { ctx } = logSystem(LISTING, {
      'c-web': throwError(() => new Error('[ENOENT] container not found')),
      'c-db': of(added('ok')),
    });
    expect(await run(ctx, {})).toMatchObject({
      containers: [
        { service_name: 'web', log_status: 'UNREADABLE', log_error: '[ENOENT] container not found', lines: [] },
        { service_name: 'db', log_status: 'READ', lines: [{ text: 'ok' }] },
      ],
    });
  });

  it('reports a container listed without an id as NO_CONTAINER_ID and does not ask for its log', async () => {
    const { ctx, events } = logSystem({ a: { service_name: 'web', image: 7, state: null } });
    expect(await run(ctx, {})).toEqual({
      app_name: 'nextcloud',
      requested_lines: 100,
      containers: [
        {
          service_name: 'web',
          container_id: null,
          image: null,
          state: null,
          log_status: 'NO_CONTAINER_ID',
          log_error: null,
          lines: [],
          truncated: false,
        },
      ],
    });
    expect(events).not.toHaveBeenCalled();
  });

  it('cuts a line past the character bound and reports truncated', async () => {
    const { ctx } = logSystem({ a: container('c-web', 'web') }, { 'c-web': of(added('x'.repeat(2_500))) });
    const result = await run(ctx, {});
    const [entry] = result['containers'] as { lines: { text: string }[]; truncated: boolean }[];
    expect(entry.lines[0].text).toHaveLength(2_000);
    expect(entry.truncated).toBe(true);
  });

  it('ignores events that are not lines and keeps a line it cannot read as null text', async () => {
    const { ctx } = logSystem(
      { a: container('c-web', 'web') },
      { 'c-web': of({ msg: 'removed', collection: 'app.container_log_follow' }, added(42, 7)) },
    );
    expect(await run(ctx, {})).toMatchObject({
      containers: [{ log_status: 'READ', lines: [{ timestamp: null, text: null }] }],
    });
  });

  it('narrows to the containers whose service name or id is the one named', async () => {
    const { ctx, events } = logSystem(LISTING);
    expect(await run(ctx, { container: 'db' })).toMatchObject({ containers: [{ container_id: 'c-db' }] });
    expect(await run(ctx, { container: 'c-web' })).toMatchObject({ containers: [{ service_name: 'web' }] });
    expect(events).toHaveBeenCalledTimes(2);
  });

  it('refuses a container the application does not have, naming its services', async () => {
    const { ctx, events } = logSystem({ ...LISTING, x: { id: 'c-x' } });
    await expect(run(ctx, { container: 'redis' })).rejects.toThrow(
      'The application "nextcloud" has no container whose service name or id is "redis"; ' +
        'its services are web, db, an unnamed service.',
    );
    expect(events).not.toHaveBeenCalled();
  });

  it('says so where a container is named and the system lists none', async () => {
    const { ctx } = logSystem({});
    await expect(run(ctx, { container: 'web' })).rejects.toThrow('the system lists no containers for it.');
  });

  it('answers with no containers where the system lists none', async () => {
    const { ctx } = logSystem({});
    expect(await run(ctx, {})).toEqual({ app_name: 'nextcloud', requested_lines: 100, containers: [] });
  });

  it('fails where the containers could not be listed, carrying what the system said', async () => {
    const { ctx } = logSystem(null, {}, new Error('[ENOENT] Application "nextcloud" does not exist'));
    await expect(run(ctx, {})).rejects.toThrow(
      'The containers of the application "nextcloud" could not be listed: [ENOENT] Application "nextcloud" does not exist',
    );
  });

  it('fails where the listing is not a record', async () => {
    const { ctx } = logSystem(['c-web']);
    await expect(run(ctx, {})).rejects.toThrow('the system did not answer with a container listing');
  });

  it('refuses unreadable arguments before calling anything', async () => {
    const { ctx, call } = logSystem(LISTING);
    for (const lines of [0, 1_001, 1.5, '5']) {
      await expect(run(ctx, { lines })).rejects.toThrow('"lines" must be a whole number between 1 and 1000');
    }
    for (const selector of ['', 3]) {
      await expect(run(ctx, { container: selector })).rejects.toThrow('"container" must be');
    }
    await expect(appLogs.handler(ctx, {})).rejects.toThrow('"app_name" is required');
    expect(call).not.toHaveBeenCalled();
  });

  it('applies the bound asked for and accepts the maximum', async () => {
    const { ctx, events } = logSystem({ a: container('c-web', 'web') });
    expect(await run(ctx, { lines: 1_000 })).toMatchObject({ requested_lines: 1_000 });
    expect(events.mock.calls[0][1]).toMatchObject({ tail_lines: 1_001 });
  });

  it('delivers the account of its fields with the result, and not in the description', () => {
    expect(appLogs.resultGuidance).toContain('NOTHING_ARRIVED');
    expect(appLogs.description).not.toContain('NOTHING_ARRIVED');
    expect(appLogs.description).toContain('`app_engine_status` says whether the engine is up');
  });

  it('is read-only and requires only the application name', () => {
    expect(appLogs.mutating).toBe(false);
    expect(appLogs.requiredRole).toBe(Role.ReadOnly);
    expect(appLogs.inputSchema).toMatchObject({
      required: ['app_name'],
      properties: { lines: { minimum: 1, maximum: 1000 } },
    });
  });
});
