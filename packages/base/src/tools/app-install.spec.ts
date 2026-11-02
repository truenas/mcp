import { afterEach, describe, expect, it, vi } from 'vitest';
import { concat, NEVER, Observable, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { SystemHandle, ToolContext } from '@/catalog/tool';
import { appInstall } from '@/tools/apps';
import { WEB_UI_SOURCE } from '@/tools/web-ui';
import { additionalStorage, group, jellyfinForm, runAsQuestion, storageQuestion } from '@/testing/app-forms';

/*
 * `app_install` has its own spec because `apps.spec.ts` is within a block of
 * the 1,500-line trigger. The fake system is local, as the other job-backed
 * specs' are.
 */

type Answer = { value: unknown } | { fails: unknown };

const answer = (a: Answer): Observable<unknown> => ('fails' in a ? throwError(() => a.fails) : of(a.value));

/** A catalog entry as `catalog.get_app_details` answers it, with one version. */
const details = (
  questions: unknown = jellyfinForm(),
  version: Record<string, unknown> = {},
): Record<string, unknown> => ({
  name: 'jellyfin',
  title: 'Jellyfin',
  latest_version: '1.2.3',
  versions: {
    '1.2.3': { healthy: true, supported: true, human_version: '10.10.7_1.2.3', schema: { groups: [], questions }, ...version },
  },
});

const installed = (state: string): Record<string, unknown> => ({
  name: 'jellyfin',
  version: '1.2.3',
  human_version: '10.10.7_1.2.3',
  state,
  upgrade_available: false,
  config: { secret: 'hunter2' },
});

const job = (state: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 77,
  state,
  result: state === 'SUCCESS' ? installed('DEPLOYING') : null,
  error: null,
  time_finished: { $date: 1_756_000_000_000 },
  ...extra,
});

function system(
  options: {
    engine?: Answer;
    catalog?: Answer;
    details?: Answer | Answer[];
    apps?: Answer[];
    stat?: Answer;
    started?: Observable<number>;
    tracked?: Observable<unknown>;
  } = {},
): {
  ctx: ToolContext;
  query: ReturnType<typeof vi.fn>;
  call: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
} {
  // One answer per read, in order; the last repeats.
  const apps = options.apps ?? [{ value: [] }, { value: [installed('RUNNING')] }];
  const detailAnswers = Array.isArray(options.details) ? options.details : [options.details ?? { value: details() }];
  let appRead = 0;
  let detailRead = 0;
  const query = vi.fn(() => answer(apps[Math.min(appRead++, apps.length - 1)] as Answer));
  const call = vi.fn((method: string) => {
    switch (method) {
      case 'docker.status':
        return answer(options.engine ?? { value: { status: 'RUNNING', description: 'Docker is running' } });
      case 'catalog.apps':
        return answer(options.catalog ?? { value: { stable: { plex: {} }, community: { jellyfin: {} } } });
      case 'catalog.get_app_details':
        return answer(detailAnswers[Math.min(detailRead++, detailAnswers.length - 1)] as Answer);
      case 'filesystem.stat':
        return answer(options.stat ?? { value: { type: 'DIRECTORY', uid: 0 } });
      default:
        return throwError(() => new Error(`unexpected ${method}`));
    }
  });
  const start = vi.fn(() => options.started ?? of(77));
  const track = vi.fn(() => options.tracked ?? of(job('SUCCESS')));
  const handle = {
    name: 'nas',
    client: { api: { query, call, callAndGetJobId: start, trackJob: track } },
  } as unknown as SystemHandle;
  return { ctx: { system: handle }, query, call, start };
}

const ARGS = { catalog_app: 'jellyfin' };
const MEDIA = { catalog_app: 'jellyfin', folders: [{ path: '/mnt/tank/media', mount_path: '/media' }] };

describe('app_install', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is a reversible mutating tool needing the full role', () => {
    expect(appInstall).toMatchObject({
      name: 'app_install',
      mutating: true,
      destructiveness: 'reversible',
      requiredRole: Role.Full,
    });
    const schema = appInstall.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(['catalog_app', 'app_name', 'train', 'version', 'folders']);
    expect(schema.required).toEqual(['catalog_app']);
  });

  it('normalizes its arguments, defaulting the install name to the catalog name and read_only to false', () => {
    expect(appInstall.normalizeArgs?.({ ...MEDIA, systems: ['nas'] })).toEqual({
      catalog_app: 'jellyfin',
      app_name: 'jellyfin',
      train: null,
      version: null,
      folders: [{ path: '/mnt/tank/media', mount_path: '/media', read_only: false }],
    });
    expect(
      appInstall.normalizeArgs?.({
        catalog_app: 'jellyfin',
        app_name: 'media-server',
        train: 'community',
        version: '1.2.3',
        folders: [{ path: '/mnt/tank/media', mount_path: '/media', read_only: true }],
      }),
    ).toMatchObject({ app_name: 'media-server', train: 'community', version: '1.2.3', folders: [{ read_only: true }] });
  });

  it.each([
    [{}, '"catalog_app" is required'],
    [{ catalog_app: '' }, '"catalog_app" is required'],
    [{ catalog_app: 'jellyfin', app_name: 'Media' }, 'cannot name an installed app'],
    [{ catalog_app: 'jellyfin', app_name: 'media-' }, 'cannot name an installed app'],
    [{ catalog_app: 'jellyfin', app_name: `a${'b'.repeat(40)}` }, 'cannot name an installed app'],
    [{ catalog_app: 'jellyfin', app_name: '' }, '"app_name" must be'],
    [{ catalog_app: 'jellyfin', train: 3 }, '"train" must be'],
    [{ catalog_app: 'jellyfin', version: '' }, '"version" must be'],
    [{ catalog_app: 'jellyfin', folders: 'x' }, '"folders" must be a list'],
    [{ catalog_app: 'jellyfin', folders: [null] }, '"folders" entry 1: "path"'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/srv/media', mount_path: '/m' }] }, 'under /mnt'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/', mount_path: '/m' }] }, 'under /mnt'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt//', mount_path: '/m' }] }, 'no trailing slash'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt//tank', mount_path: '/m' }] }, 'no empty'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/tank/media/', mount_path: '/m' }] }, 'no trailing slash'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/../etc', mount_path: '/m' }] }, '"." or ".." part'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/tank/./media', mount_path: '/m' }] }, '"." or ".." part'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/a', mount_path: '/m/../etc' }] }, '"mount_path" must be'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/a', mount_path: 'media' }] }, '"mount_path" must be'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/a', mount_path: '/' }] }, '"mount_path" must be'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/a', mount_path: '//' }] }, '"mount_path" must be'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/a', mount_path: '/media/' }] }, '"mount_path" must be'],
    [{ catalog_app: 'jellyfin', folders: [{ path: '/mnt/a', mount_path: '/m', read_only: 'yes' }] }, '"read_only"'],
    [
      { catalog_app: 'jellyfin', folders: [{ path: '/mnt/a', mount_path: '/m' }, { path: '/mnt/b', mount_path: '/m' }] },
      'Two folders are attached at "/m"',
    ],
  ])('refuses %j', (args, message) => {
    expect(() => appInstall.normalizeArgs?.(args)).toThrow(message);
  });

  it.each(['values', 'custom_app', 'custom_compose_config', 'custom_compose_config_string'])(
    'refuses %s by name',
    (key) => {
      expect(() => appInstall.normalizeArgs?.({ ...ARGS, [key]: {} })).toThrow(`"${key}" is not accepted`);
    },
  );

  it('says in its description that no values are taken and a form needing a secret sends the person to the web UI', () => {
    expect(appInstall.description).toContain('NO `values` ARE TAKEN');
    expect(appInstall.description).toContain('REQUIRES A PASSWORD OR OTHER SECRET');
    expect(appInstall.description).toContain('NO TOOL IN THIS CATALOG DELETES AN APP');
  });

  it('plans the catalog reads again, the install with the folder, then the read after the watch', async () => {
    const { ctx, call } = system();
    const steps = await appInstall.plan(ctx, MEDIA);
    expect(steps.map((step) => step.method)).toEqual(['catalog.apps', 'catalog.get_app_details', 'app.create', 'app.query']);
    expect(call).toHaveBeenCalledWith('catalog.get_app_details', ['jellyfin', { train: 'community' }]);
    expect(call).toHaveBeenCalledWith('filesystem.stat', ['/mnt/tank/media']);
    expect(steps[2].params).toEqual([
      {
        app_name: 'jellyfin',
        catalog_app: 'jellyfin',
        train: 'community',
        version: '1.2.3',
        values: {
          storage: {
            additional_storage: [
              {
                type: 'host_path',
                read_only: false,
                mount_path: '/media',
                host_path_config: { acl_enable: false, path: '/mnt/tank/media' },
              },
            ],
          },
        },
      },
    ]);
    const text = steps[2].description;
    expect(text).toContain('Install "Jellyfin" from the TrueNAS app catalog (community train), version 1.2.3 (10.10.7_1.2.3)');
    expect(text).toContain('Jellyfin Config Storage, a dataset the system creates for the app');
    expect(text).toContain('Jellyfin Transcode Storage, temporary storage');
    expect(text).toContain('"/mnt/tank/media", seen inside the app at "/media", TO READ AND WRITE');
    expect(text).toContain('user ID 568 and group ID 568');
    expect(text).toContain('published on port 30013');
    expect(text).toContain('The app engine reads as RUNNING.');
    expect(text).toContain('for at most 30 seconds');
    expect(text).toContain('Where the catalog lists a newer version by the time of the call');
    expect(steps[3].description).toContain('WHEN THE WATCH ENDS');
  });

  it('plans no train read where the train is named, sends no values without folders, and says no folder is attached', async () => {
    const { ctx, call } = system();
    const steps = await appInstall.plan(ctx, { ...ARGS, train: 'community', version: '1.2.3', app_name: 'media' });
    expect(steps.map((step) => step.method)).toEqual(['catalog.get_app_details', 'app.create', 'app.query']);
    expect(call).not.toHaveBeenCalledWith('catalog.apps', expect.anything());
    expect(steps[1].params).toEqual([
      { app_name: 'media', catalog_app: 'jellyfin', train: 'community', version: '1.2.3', values: {} },
    ]);
    expect(steps[1].description).toContain("NO FOLDER OF THE PERSON'S IS ATTACHED");
    expect(steps[1].description).not.toContain('newer version');
  });

  it('says a read-only folder is read only', async () => {
    const steps = await appInstall.plan(system().ctx, {
      ...ARGS,
      folders: [{ path: '/mnt/tank/media', mount_path: '/media', read_only: true }],
    });
    expect(steps[2].description).toContain('READ ONLY');
  });

  it('describes a form with other storage kinds, other run-as ids, no storage and no web port', async () => {
    const plain = [group('app', 'App', [])];
    const steps = await appInstall.plan(system({ details: { value: details(plain) } }).ctx, ARGS);
    expect(steps[2].description).toContain("The form names no storage of the app's own.");
    expect(steps[2].description).toContain('states no default web port');
    const odd = [
      group('run_as', '', [{ variable: 'user', label: 'User ID', schema: { type: 'int', default: 1000 } }]),
      group('storage', '', [
        group('a', 'A', [{ variable: 'type', label: 'Type', schema: { type: 'string', default: 'tmpfs' } }]),
        group('b', 'B', [{ variable: 'type', label: 'Type', schema: { type: 'string', default: 'host_path', required: false } }]),
        group('c', 'C', [{ variable: 'type', label: 'Type', schema: { type: 'string', default: 'nfs' } }]),
        group('d', 'D', []),
        additionalStorage,
      ]),
    ];
    const more = await appInstall.plan(system({ details: { value: details(odd) } }).ctx, MEDIA);
    const text = more[2].description;
    expect(text).toContain('A, temporary storage in memory');
    expect(text).toContain('B, a folder on the system');
    expect(text).toContain('C, the kind "nfs"');
    expect(text).toContain('D, a kind the form states no default for');
    expect(text).toContain('user ID 1000 by the form\'s default');
    expect(text).not.toContain('`apps` user');
    const noRunAs = [storageQuestion()];
    const none = await appInstall.plan(system({ details: { value: details(noRunAs) } }).ctx, MEDIA);
    expect(none[2].description).toContain('the account the app runs as, which the form states no default for');
  });

  it('names an optional secret the form offers, left empty', async () => {
    const form = [...jellyfinForm(), group('auth', 'Auth', [{ variable: 'token', label: 'Token', schema: { type: 'string', private: true } }])];
    const steps = await appInstall.plan(system({ details: { value: details(form) } }).ctx, ARGS);
    expect(steps[2].description).toContain('The form also offers Auth > Token, a secret it does not require, which is left empty.');
  });

  it('fails the plan where the form requires a secret, naming it and the install page', async () => {
    const form = [
      ...jellyfinForm(),
      group('db', 'Database', [{ variable: 'password', label: 'Password', schema: { type: 'string', required: true, private: true } }]),
    ];
    const { ctx, start } = system({ details: { value: details(form) }, apps: [{ value: [] }] });
    const plan = appInstall.plan(ctx, MEDIA);
    await expect(plan).rejects.toThrow(
      'asks for a password or other secret the person has to choose: Database > Password. This catalog never takes a secret',
    );
    await expect(appInstall.plan(ctx, MEDIA)).rejects.toThrow(
      'so it does not install this app. In the TrueNAS web UI, open the install form under Apps > ' +
        'Discover Apps (/ui/apps/available/community/jellyfin/install) and, for the app "Jellyfin", choose ' +
        `Database > Password and add each folder as additional storage, then install it ${WEB_UI_SOURCE}.`,
    );
    await expect(appInstall.plan(ctx, ARGS)).rejects.toThrow('choose Database > Password, then install it');
    expect(start).not.toHaveBeenCalled();
  });

  it('names several secrets as them', async () => {
    const form = [
      group('db', 'Database', [
        { variable: 'a', label: 'A', schema: { type: 'string', required: true, private: true } },
        { variable: 'b', label: 'B', schema: { type: 'string', required: true, private: true } },
      ]),
    ];
    await expect(appInstall.plan(system({ details: { value: details(form) } }).ctx, ARGS)).rejects.toThrow(
      'Database > A; Database > B. This catalog never takes a secret, so it does not install this app. In the ' +
        'TrueNAS web UI, open the install form',
    );
  });

  it('fails the plan where the form requires another field with no default, naming it and the install page', async () => {
    const one = [group('app', 'App', [{ variable: 'host', label: 'Host', schema: { type: 'string', required: true } }])];
    await expect(appInstall.plan(system({ details: { value: details(one) } }).ctx, ARGS)).rejects.toThrow(
      'requires App > Host, with no default, and this tool fills in nothing but the folders. In the TrueNAS web UI, ' +
        'open the install form under Apps > Discover Apps ' +
        '(/ui/apps/available/community/jellyfin/install) and, for the app "Jellyfin", fill in App > Host, then install it',
    );
    const two = [
      group('app', 'App', [
        { variable: 'a', label: 'A', schema: { type: 'string', required: true } },
        { variable: 'b', label: 'B', schema: { type: 'string', required: true } },
      ]),
    ];
    await expect(appInstall.plan(system({ details: { value: details(two) } }).ctx, ARGS)).rejects.toThrow('fill in App > A; App > B, then install it');
  });

  it('fails the plan where a folder cannot be attached through the form', async () => {
    const noList = [runAsQuestion, storageQuestion([])];
    await expect(appInstall.plan(system({ details: { value: details(noList) } }).ctx, MEDIA)).rejects.toThrow(
      'offers no list of additional storage this tool can add a folder to. In the TrueNAS web UI, open the install ' +
        'form under Apps > Discover Apps ' +
        '(/ui/apps/available/community/jellyfin/install) and, for the app "Jellyfin", add each folder in its storage section',
    );
    const entry = additionalStorage.schema.items[0];
    const noReadOnly = [
      group('storage', '', [
        {
          ...additionalStorage,
          schema: {
            ...additionalStorage.schema,
            items: [{ ...entry, schema: { ...entry.schema, attrs: entry.schema.attrs.filter((a) => a.variable !== 'read_only') } }],
          },
        },
      ]),
    ];
    const ctx = system({ details: { value: details(noReadOnly) } }).ctx;
    const readOnly = { ...ARGS, folders: [{ path: '/mnt/tank/media', mount_path: '/media', read_only: true }] };
    await expect(appInstall.plan(ctx, readOnly)).rejects.toThrow('offers no read-only choice for additional storage');
    const steps = await appInstall.plan(system({ details: { value: details(noReadOnly) } }).ctx, MEDIA);
    expect(steps[2].params).toMatchObject([
      { values: { storage: { additional_storage: [{ type: 'host_path', mount_path: '/media' }] } } },
    ]);
    expect(JSON.stringify(steps[2].params)).not.toContain('read_only');
  });

  it('fails the plan where a folder is not a directory or could not be read', async () => {
    await expect(appInstall.plan(system({ stat: { value: { type: 'FILE' } } }).ctx, MEDIA)).rejects.toThrow(
      '"/mnt/tank/media" is not a folder: the system reports it as FILE',
    );
    await expect(appInstall.plan(system({ stat: { value: null } }).ctx, MEDIA)).rejects.toThrow(
      'as something it named no type for',
    );
    await expect(appInstall.plan(system({ stat: { fails: new Error('ENOENT') } }).ctx, MEDIA)).rejects.toThrow(
      'filesystem.stat failed: ENOENT',
    );
  });

  it('fails the plan where the name is already installed or that could not be read', async () => {
    await expect(appInstall.plan(system({ apps: [{ value: [installed('RUNNING')] }] }).ctx, ARGS)).rejects.toThrow(
      'An application named "jellyfin" is already installed',
    );
    await expect(appInstall.plan(system({ apps: [{ fails: new Error('down') }] }).ctx, ARGS)).rejects.toThrow(
      'app.query failed: down',
    );
  });

  it('fails the plan where the app engine is read as not running', async () => {
    const { ctx } = system({ engine: { value: { status: 'UNCONFIGURED' } } });
    await expect(appInstall.plan(ctx, ARGS)).rejects.toThrow('reports UNCONFIGURED, not RUNNING, so no application can be installed');
  });

  it('fails the plan where the catalog does not list the app, lists it twice, or could not be read', async () => {
    await expect(appInstall.plan(system().ctx, { catalog_app: 'nothing' })).rejects.toThrow(
      'The TrueNAS app catalog lists no app named "nothing"',
    );
    const twice = { value: { stable: { jellyfin: {} }, community: { jellyfin: {} }, odd: 'x' } };
    await expect(appInstall.plan(system({ catalog: twice }).ctx, ARGS)).rejects.toThrow(
      'more than one train (stable, community); name one as "train"',
    );
    await expect(appInstall.plan(system({ catalog: { fails: new Error('offline') } }).ctx, ARGS)).rejects.toThrow(
      'catalog.apps failed: offline',
    );
    await expect(appInstall.plan(system({ catalog: { value: [] } }).ctx, ARGS)).rejects.toThrow(
      'did not answer with the app catalog',
    );
  });

  it('fails the plan on a catalog entry it cannot install from', async () => {
    const plan = (d: Answer, args: Record<string, unknown> = ARGS): Promise<unknown> =>
      appInstall.plan(system({ details: d }).ctx, args);
    await expect(plan({ fails: new Error('no train') })).rejects.toThrow('catalog.get_app_details failed: no train');
    await expect(plan({ value: { versions: {} } })).rejects.toThrow('did not state its versions');
    await expect(plan({ value: { latest_version: '1.2.3' } })).rejects.toThrow('did not state its versions');
    await expect(plan({ value: details() }, { ...ARGS, version: '9.9.9' })).rejects.toThrow(
      'The catalog lists no version 9.9.9 of "jellyfin"; it lists 1.2.3',
    );
    await expect(plan({ value: { latest_version: '1', versions: {} } })).rejects.toThrow('it lists none');
    await expect(plan({ value: details(undefined, { healthy: false, healthy_error: 'bad image' }) })).rejects.toThrow(
      'marked unhealthy in the catalog (bad image)',
    );
    await expect(plan({ value: details(undefined, { healthy: false }) })).rejects.toThrow('the system reported no reason');
    await expect(plan({ value: details(undefined, { supported: false }) })).rejects.toThrow('needs features this system does not support');
    await expect(plan({ value: details(undefined, { schema: null }) })).rejects.toThrow('install form of "jellyfin" version 1.2.3 could not be read');
  });

  it('names the app by its catalog name where the entry carries no title', async () => {
    const untitled = { ...details(), title: undefined };
    const steps = await appInstall.plan(system({ details: { value: untitled } }).ctx, ARGS);
    expect(steps[2].description).toContain('Install "jellyfin"');
  });

  it('starts the install with the planned params and reports the job, its answer and the state after', async () => {
    const { ctx, start } = system();
    const steps = await appInstall.plan(ctx, MEDIA);
    const result = (await appInstall.execute(ctx, MEDIA)) as Record<string, unknown>;
    expect(start).toHaveBeenCalledWith('app.create', steps[2].params);
    expect(result).toEqual({
      catalog_app: 'jellyfin',
      app_name: 'jellyfin',
      train: 'community',
      version: '1.2.3',
      folders: [{ path: '/mnt/tank/media', mount_path: '/media', read_only: false }],
      watched_seconds: 30,
      job_id: 77,
      ended: true,
      succeeded: true,
      job_state: 'SUCCESS',
      error: null,
      finished_at: new Date(1_756_000_000_000).toISOString(),
      answered: {
        name: 'jellyfin',
        version: '1.2.3',
        human_version: '10.10.7_1.2.3',
        state: 'DEPLOYING',
        upgrade_available: false,
      },
      resulting_lookup: 'FOUND',
      resulting_read_error: null,
      resulting_version: '1.2.3',
      resulting_human_version: '10.10.7_1.2.3',
      resulting_state: 'RUNNING',
      resulting_upgrade_available: false,
      running: true,
    });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('reports running false for an app still deploying, and null where the read after found none', async () => {
    const deploying = (await appInstall.execute(
      system({ apps: [{ value: [installed('DEPLOYING')] }] }).ctx,
      ARGS,
    )) as Record<string, unknown>;
    expect(deploying).toMatchObject({ resulting_state: 'DEPLOYING', running: false });
    const missing = (await appInstall.execute(system({ apps: [{ value: [] }] }).ctx, ARGS)) as Record<string, unknown>;
    expect(missing).toMatchObject({ resulting_lookup: 'NOT_FOUND', running: null });
    const unread = (await appInstall.execute(
      system({ apps: [{ fails: new Error('gone') }] }).ctx,
      ARGS,
    )) as Record<string, unknown>;
    expect(unread).toMatchObject({ resulting_lookup: 'UNREADABLE', resulting_read_error: 'gone', running: null });
  });

  it('refuses the call where the form needs a secret by the time of the call, sending nothing', async () => {
    const form = [group('db', 'Database', [{ variable: 'p', label: 'Password', schema: { type: 'string', required: true, private: true } }])];
    const { ctx, start } = system({ details: [{ value: details() }, { value: details(form) }] });
    await appInstall.plan(ctx, ARGS);
    await expect(appInstall.execute(ctx, ARGS)).rejects.toThrow('Database > Password');
    expect(start).not.toHaveBeenCalled();
  });

  it('refuses the call where the catalog could not be read again, sending nothing', async () => {
    const { ctx, start } = system({ details: [{ value: details() }, { fails: new Error('offline') }] });
    await appInstall.plan(ctx, ARGS);
    await expect(appInstall.execute(ctx, ARGS)).rejects.toThrow('catalog.get_app_details failed: offline');
    expect(start).not.toHaveBeenCalled();
  });

  it('reports ended false, the job id and no answer where the watch ends first', async () => {
    vi.useFakeTimers();
    const pending = appInstall.execute(system({ tracked: concat(of(job('RUNNING')), NEVER) }).ctx, ARGS);
    await vi.advanceTimersByTimeAsync(30_000);
    const result = (await pending) as Record<string, unknown>;
    expect(result).toMatchObject({ ended: false, succeeded: null, job_id: 77, answered: null, finished_at: null });
  });

  it('reports a failed install with no answer', async () => {
    const result = (await appInstall.execute(
      system({ tracked: of(job('FAILED', { error: 'Port 30013 is in use' })), apps: [{ value: [] }] }).ctx,
      ARGS,
    )) as Record<string, unknown>;
    expect(result).toMatchObject({ ended: true, succeeded: false, error: 'Port 30013 is in use', answered: null, running: null });
  });

  it('fails where the call fails before any job was named', async () => {
    const started = throwError(() => new Error('[EEXIST] app_create.app_name: Application already exists'));
    await expect(appInstall.execute(system({ started }).ctx, ARGS)).rejects.toThrow('EEXIST');
  });
});
