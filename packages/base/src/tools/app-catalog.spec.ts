import { describe, expect, it, vi } from 'vitest';
import { Observable, of, throwError } from 'rxjs';
import { Role } from '@/interfaces';
import { SystemHandle, ToolContext } from '@/catalog/tool';
import { appCatalogDetails } from '@/tools/app-catalog';
import { group, jellyfinForm, networkQuestion, runAsQuestion, storageQuestion } from '@/testing/app-forms';

type Answer = { value: unknown } | { fails: unknown };

const answer = (a: Answer): Observable<unknown> => ('fails' in a ? throwError(() => a.fails) : of(a.value));

const listing = (): Record<string, unknown> => ({
  stable: {
    plex: { title: 'Plex', description: 'Media server', categories: ['media'], latest_version: '1.0.0' },
    nextcloud: { title: 'Nextcloud', description: 'Files and sync', categories: ['productivity'], tags: ['cloud'] },
  },
  community: {
    jellyfin: {
      title: 'Jellyfin',
      description: 'Free software media system',
      categories: ['media'],
      latest_version: '1.2.10',
      latest_human_version: '10.10.7_1.2.10',
      app_readme: '<p>long</p>',
    },
  },
});

const version = (questions: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  healthy: true,
  supported: true,
  human_version: 'h',
  schema: { groups: [], questions },
  ...extra,
});

const details = (versions: Record<string, unknown>): Record<string, unknown> => ({ name: 'jellyfin', versions });

function system(options: { catalog?: Answer; details?: Record<string, Answer> } = {}): {
  ctx: ToolContext;
  call: ReturnType<typeof vi.fn>;
} {
  const call = vi.fn((method: string, params: unknown[]) => {
    if (method === 'catalog.apps') return answer(options.catalog ?? { value: listing() });
    if (method === 'catalog.get_app_details') {
      const name = params[0] as string;
      return answer(
        options.details?.[name] ?? {
          value: details({ '1.2.9': version([]), '1.2.10': version(jellyfinForm(), { human_version: '10.10.7_1.2.10' }) }),
        },
      );
    }
    return throwError(() => new Error(`unexpected ${method}`));
  });
  const handle = { name: 'nas', client: { api: { call } } } as unknown as SystemHandle;
  return { ctx: { system: handle }, call };
}

const run = (ctx: ToolContext, args: Record<string, unknown>): Promise<Record<string, unknown>> =>
  appCatalogDetails.handler(ctx, args) as Promise<Record<string, unknown>>;

describe('app_catalog_details', () => {
  it('is a read-only tool any credential can call', () => {
    expect(appCatalogDetails).toMatchObject({ name: 'app_catalog_details', mutating: false, requiredRole: Role.ReadOnly });
    expect(appCatalogDetails.resultGuidance).toBeDefined();
  });

  it('refuses anything but exactly one of apps and search, and an unreadable train', async () => {
    const { ctx, call } = system();
    await expect(run(ctx, {})).rejects.toThrow('exactly one');
    await expect(run(ctx, { apps: ['plex'], search: 'x' })).rejects.toThrow('exactly one');
    await expect(run(ctx, { apps: [] })).rejects.toThrow('"apps" must be a list of 1 to 10');
    await expect(run(ctx, { apps: Array.from({ length: 11 }, (_, i) => `a${i}`) })).rejects.toThrow('"apps"');
    await expect(run(ctx, { apps: ['plex', ''] })).rejects.toThrow('"apps"');
    await expect(run(ctx, { apps: 'plex' })).rejects.toThrow('"apps"');
    await expect(run(ctx, { search: '  ' })).rejects.toThrow('"search" must be');
    await expect(run(ctx, { search: 3 })).rejects.toThrow('"search" must be');
    await expect(run(ctx, { search: 'x', train: '' })).rejects.toThrow('"train" must be');
    expect(call).not.toHaveBeenCalled();
  });

  it('reads every train, and fails where the catalog could not be read', async () => {
    const { ctx, call } = system();
    await run(ctx, { search: 'x' });
    expect(call).toHaveBeenCalledWith('catalog.apps', [{ retrieve_all_trains: true }]);
    await expect(run(system({ catalog: { fails: new Error('down') } }).ctx, { search: 'x' })).rejects.toThrow(
      'The app catalog could not be read (catalog.apps failed: down)',
    );
    await expect(run(system({ catalog: { value: [] } }).ctx, { search: 'x' })).rejects.toThrow(
      'did not answer with the app catalog',
    );
  });

  it('fails on a train the catalog does not list, naming the ones it does', async () => {
    await expect(run(system().ctx, { search: 'x', train: 'enterprise' })).rejects.toThrow(
      'The catalog lists no train named "enterprise"; it lists stable, community',
    );
    await expect(run(system({ catalog: { value: {} } }).ctx, { search: 'x', train: 'stable' })).rejects.toThrow(
      'it lists none',
    );
  });

  describe('search', () => {
    it('matches name, title, description, categories and tags, ignoring case, and reports the listing', async () => {
      const { ctx, call } = system();
      const result = await run(ctx, { search: ' MEDIA ' });
      expect(result).toEqual({
        search: 'MEDIA',
        train: null,
        matches_total: 2,
        matches: [
          {
            app: 'plex',
            train: 'stable',
            title: 'Plex',
            description: 'Media server',
            categories: ['media'],
            latest_version: '1.0.0',
            latest_human_version: null,
          },
          {
            app: 'jellyfin',
            train: 'community',
            title: 'Jellyfin',
            description: 'Free software media system',
            categories: ['media'],
            latest_version: '1.2.10',
            latest_human_version: '10.10.7_1.2.10',
          },
        ],
      });
      expect(call).toHaveBeenCalledTimes(1);
      expect((await run(ctx, { search: 'cloud' }))['matches_total']).toBe(1);
      expect((await run(ctx, { search: 'nextc' }))['matches_total']).toBe(1);
      expect((await run(ctx, { search: 'nothing like it' }))['matches']).toEqual([]);
    });

    it('narrows to a train, and caps the matches while counting them all', async () => {
      expect((await run(system().ctx, { search: 'media', train: 'community' }))['matches_total']).toBe(1);
      const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`app${i}`, { title: `App ${i}` }]));
      const result = await run(system({ catalog: { value: { stable: many, broken: 'x' } } }).ctx, { search: 'app' });
      expect(result['matches_total']).toBe(30);
      expect(result['matches']).toHaveLength(25);
    });

    it('reads a listed app whose row is not a record as fields it could not read', async () => {
      const result = await run(system({ catalog: { value: { stable: { odd: 7 } } } }).ctx, { search: 'odd' });
      expect(result['matches']).toEqual([
        {
          app: 'odd',
          train: 'stable',
          title: null,
          description: null,
          categories: null,
          latest_version: null,
          latest_human_version: null,
        },
      ]);
    });
  });

  describe('apps', () => {
    it("reports the listing, the versions and what the latest version's install form asks for", async () => {
      const { ctx, call } = system();
      const result = await run(ctx, { apps: ['jellyfin', 'jellyfin', 'emby'] });
      expect(call).toHaveBeenCalledWith('catalog.get_app_details', ['jellyfin', { train: 'community' }]);
      const kinds = ['host_path', 'ix_volume', 'temporary'];
      expect(result).toEqual({
        apps: ['jellyfin', 'emby'],
        train: null,
        not_listed: ['emby'],
        entries: [
          {
            app: 'jellyfin',
            train: 'community',
            title: 'Jellyfin',
            description: 'Free software media system',
            categories: ['media'],
            latest_version: '1.2.10',
            latest_human_version: '10.10.7_1.2.10',
            unavailable: null,
            versions: [
              { version: '1.2.10', human_version: '10.10.7_1.2.10', healthy: true, supported: true },
              { version: '1.2.9', human_version: 'h', healthy: true, supported: true },
            ],
            versions_total: 2,
            form_unavailable: null,
            form: {
              storage: [
                { slot: 'config', label: 'Jellyfin Config Storage', default_kind: 'ix_volume', kinds },
                { slot: 'cache', label: 'Jellyfin Cache Storage', default_kind: 'ix_volume', kinds },
                { slot: 'transcodes', label: 'Jellyfin Transcode Storage', default_kind: 'temporary', kinds },
              ],
              additional_storage_kinds: ['host_path', 'ix_volume', 'cifs'],
              app_install_folders: true,
              ports: [
                { slot: 'web_port', label: 'WebUI Port', default_port: 30013, published_by_default: true, protocol: null },
              ],
              host_network: { offered: true, default: false },
              resource_limits: {
                cpus: { label: 'CPUs', description: 'CPUs limit.', default: 2 },
                memory: { label: 'Memory (in MB)', description: 'Memory limit.', default: 4096 },
              },
              secrets_required: [],
              secrets_optional: [],
              required_without_default: [],
            },
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain('long');
    });

    it('names the secrets and required fields app_install would refuse on', async () => {
      const form = [
        runAsQuestion,
        networkQuestion,
        storageQuestion([]),
        group('db', 'Database', [
          { variable: 'password', label: 'Password', schema: { type: 'string', required: true, private: true } },
          { variable: 'token', label: 'Token', schema: { type: 'string', private: true } },
          { variable: 'host', label: 'Host', schema: { type: 'string', required: true } },
        ]),
      ];
      const { ctx } = system({ details: { plex: { value: details({ '1.0.0': version(form) }) } } });
      const [entry] = (await run(ctx, { apps: ['plex'] }))['entries'] as Record<string, unknown>[];
      expect(entry?.['form']).toMatchObject({
        additional_storage_kinds: null,
        app_install_folders: false,
        secrets_required: ['Database > Password'],
        secrets_optional: ['Database > Token'],
        required_without_default: [expect.objectContaining({ field: 'Database > Host', slot: 'db.host', type: 'string' })],
      });
    });

    it('tells the caller to confirm the storage, port and host networking defaults before installing', () => {
      const guidance = appCatalogDetails.resultGuidance ?? '';
      const asked = guidance.slice(guidance.indexOf('BEFORE CALLING `app_install`'));
      for (const word of ['`storage`', 'port', 'host networking']) expect(asked).toContain(word);
    });

    it('reads an app listed in two trains once per train, and only the train named where one is', async () => {
      const both = { value: { stable: { jellyfin: {} }, community: { jellyfin: {} } } };
      const { ctx, call } = system({ catalog: both });
      const entries = (await run(ctx, { apps: ['jellyfin'] }))['entries'] as Record<string, unknown>[];
      expect(entries.map((e) => e['train'])).toEqual(['stable', 'community']);
      expect(entries[0]).toMatchObject({ form: null, form_unavailable: 'the catalog listing states no latest version' });
      call.mockClear();
      const one = await run(ctx, { apps: ['jellyfin', 'plex'], train: 'community' });
      expect((one['entries'] as Record<string, unknown>[]).map((e) => e['train'])).toEqual(['community']);
      expect(one['not_listed']).toEqual(['plex']);
      expect(call).toHaveBeenCalledTimes(2);
    });

    it('keeps one app whose details failed from failing the others, with every details field null', async () => {
      const { ctx } = system({ details: { plex: { fails: new Error('no such app') }, nextcloud: { value: 'odd' } } });
      const entries = (await run(ctx, { apps: ['plex', 'nextcloud', 'jellyfin'] }))['entries'] as Record<
        string,
        unknown
      >[];
      const nulls = { versions: null, versions_total: null, form_unavailable: null, form: null };
      expect(entries[0]).toMatchObject({ app: 'plex', title: 'Plex', unavailable: 'no such app', ...nulls });
      expect(entries[1]).toMatchObject({
        app: 'nextcloud',
        unavailable: 'the system did not answer with a catalog entry',
        ...nulls,
      });
      expect(entries[2]).toMatchObject({ app: 'jellyfin', unavailable: null });
    });

    it('says why the form could not be read, and still reports the versions', async () => {
      const cases: [Record<string, unknown>, string][] = [
        [{ '1.0.1': version([]) }, 'the catalog entry has no version 1.0.0'],
        [{ '1.0.0': 'x' }, 'the catalog entry has no version 1.0.0'],
        [{ '1.0.0': { schema: {} } }, 'the install form could not be read'],
      ];
      for (const [versions, why] of cases) {
        const { ctx } = system({ details: { plex: { value: details(versions) } } });
        const [entry] = (await run(ctx, { apps: ['plex'] }))['entries'] as Record<string, unknown>[];
        expect(entry).toMatchObject({ unavailable: null, versions_total: 1, form: null, form_unavailable: why });
      }
      const { ctx } = system({ details: { plex: { value: details({ '1.0.0': 'x' }) } } });
      const [entry] = (await run(ctx, { apps: ['plex'] }))['entries'] as Record<string, unknown>[];
      expect(entry?.['versions']).toEqual([{ version: '1.0.0', human_version: null, healthy: null, supported: null }]);
    });

    it('reports the newest versions first, numerically, and counts the ones past the cap', async () => {
      const versions = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`1.${i}.0`, { supported: false }]));
      const { ctx } = system({ details: { plex: { value: details(versions) } } });
      const [entry] = (await run(ctx, { apps: ['plex'] }))['entries'] as Record<string, unknown>[];
      const listed = entry?.['versions'] as { version: string; supported: boolean }[];
      expect(entry?.['versions_total']).toBe(25);
      expect(listed).toHaveLength(20);
      expect(listed[0]).toEqual({ version: '1.24.0', human_version: null, healthy: null, supported: false });
      expect(listed[19]?.version).toBe('1.5.0');
    });
  });
});
