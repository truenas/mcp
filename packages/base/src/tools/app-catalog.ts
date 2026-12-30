import type { CallParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import {
  additionalStorageKinds,
  folderEntryShape,
  formGaps,
  hostNetwork,
  MAX_CHOICES,
  networkPorts,
  ownStorage,
  type PortSlot,
  type RequiredField,
  requiredFields,
  type ResourceLimit,
  resourceLimits,
} from '@/tools/app-form';
import { booleanOrNull, errorText, recordOrNull, textList, textOrNull } from '@/tools/common';

/**
 * A family of its own, not in `apps.ts`: a catalog entry shares no field with
 * an installed application, and the row shape decides the file.
 *
 * The form is read through `app-form.ts` with nothing sent, as `app_install`
 * sends nothing but folders, so the two cannot disagree about what it needs.
 * The readme and changelog are unbounded upstream prose and are not reported.
 */

/** Each app named costs a read of every version's form. */
const MAX_APPS = 10;
const MAX_MATCHES = 25;
const MAX_VERSIONS = 20;

/** Every train, not only the preferred ones, as `app_install` reads it. */
const CATALOG_APPS_PARAMS: CallParams<ApiSurface, 'catalog.apps'> = [{ retrieve_all_trains: true }];

const NOT_DETAILS = 'the system did not answer with a catalog entry';

type CatalogArgs = { train: string | null } & ({ apps: string[]; search: null } | { apps: null; search: string });

function parseApps(raw: unknown): string[] | null {
  if (raw == null) return null;
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_APPS ||
    !raw.every((name) => typeof name === 'string' && name !== '')
  ) {
    throw new Error(`"apps" must be a list of 1 to ${MAX_APPS} app names as the catalog names them, such as "jellyfin"`);
  }
  return [...new Set(raw as string[])];
}

function parseCatalogArgs(args: Record<string, unknown>): CatalogArgs {
  const apps = parseApps(args['apps']);
  const rawSearch = args['search'];
  if (rawSearch != null && (typeof rawSearch !== 'string' || rawSearch.trim() === '')) {
    throw new Error('"search" must be the text to look for, such as "media"');
  }
  const search = rawSearch == null ? null : rawSearch.trim();
  const train = args['train'];
  if (train != null && (typeof train !== 'string' || train === '')) {
    throw new Error('"train" must be a catalog train, such as "stable"');
  }
  const narrowed = typeof train === 'string' ? train : null;
  if (apps !== null && search === null) return { apps, search, train: narrowed };
  if (apps === null && search !== null) return { apps, search, train: narrowed };
  throw new Error('Pass either "apps", the catalog names to read, or "search", the text to look for; exactly one');
}

interface ListingRow {
  name: string;
  train: string;
  row: Record<string, unknown> | null;
}

/** Throws where the listing could not be read: no answer here is worth anything without it. */
async function readListing(system: SystemHandle, train: string | null): Promise<ListingRow[]> {
  let answer: Record<string, unknown> | null;
  try {
    answer = recordOrNull(await firstValueFrom(system.client.api.call('catalog.apps', CATALOG_APPS_PARAMS)));
  } catch (reason) {
    throw new Error(`The app catalog could not be read (catalog.apps failed: ${errorText(reason)})`, { cause: reason });
  }
  if (answer === null) throw new Error('The system did not answer with the app catalog');
  const trains = Object.keys(answer);
  if (train !== null && !trains.includes(train)) {
    throw new Error(`The catalog lists no train named "${train}"; it lists ${trains.join(', ') || 'none'}`);
  }
  return (train === null ? trains : [train]).flatMap((name) =>
    Object.entries(recordOrNull(answer[name]) ?? {}).map(([app, row]) => ({ name: app, train: name, row: recordOrNull(row) })),
  );
}

interface Listed {
  app: string;
  train: string;
  title: string | null;
  description: string | null;
  categories: string[] | null;
  latest_version: string | null;
  latest_human_version: string | null;
}

function listedOf({ name, train, row }: ListingRow): Listed {
  return {
    app: name,
    train,
    title: textOrNull(row?.['title']),
    description: textOrNull(row?.['description']),
    categories: textList(row?.['categories']),
    latest_version: textOrNull(row?.['latest_version']),
    latest_human_version: textOrNull(row?.['latest_human_version']),
  };
}

function matches({ name, row }: ListingRow, needle: string): boolean {
  const texts = [
    name,
    textOrNull(row?.['title']),
    textOrNull(row?.['description']),
    ...(textList(row?.['categories']) ?? []),
    ...(textList(row?.['tags']) ?? []),
  ];
  return texts.some((text) => text !== null && text.toLowerCase().includes(needle));
}

interface VersionRow {
  version: string;
  human_version: string | null;
  healthy: boolean | null;
  supported: boolean | null;
}

function versionRows(versions: Record<string, unknown>): VersionRow[] {
  return Object.keys(versions)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    .slice(0, MAX_VERSIONS)
    .map((version) => {
      const entry = recordOrNull(versions[version]);
      return {
        version,
        human_version: textOrNull(entry?.['human_version']),
        healthy: booleanOrNull(entry?.['healthy']),
        supported: booleanOrNull(entry?.['supported']),
      };
    });
}

interface FormReading {
  storage: { slot: string; label: string; default_kind: string | null; kinds: string[] | null }[];
  additional_storage_kinds: string[] | null;
  app_install_folders: boolean;
  ports: PortSlot[];
  host_network: { offered: boolean; default: boolean | null };
  resource_limits: { cpus: ResourceLimit | null; memory: ResourceLimit | null };
  secrets_required: string[];
  secrets_optional: string[];
  required_without_default: RequiredField[];
}

function formReading(questions: unknown[]): FormReading {
  const gaps = formGaps(questions, {});
  return {
    storage: ownStorage(questions).map((s) => ({ slot: s.slot, label: s.label, default_kind: s.type, kinds: s.kinds })),
    additional_storage_kinds: additionalStorageKinds(questions),
    app_install_folders: folderEntryShape(questions) !== null,
    ports: networkPorts(questions),
    host_network: hostNetwork(questions),
    resource_limits: resourceLimits(questions),
    secrets_required: gaps.secrets,
    secrets_optional: gaps.optionalSecrets,
    required_without_default: requiredFields(questions),
  };
}

function latestForm(
  versions: Record<string, unknown>,
  latest: string | null,
): { form_unavailable: string | null; form: FormReading | null } {
  if (latest === null) return { form_unavailable: 'the catalog listing states no latest version', form: null };
  const entry = Object.hasOwn(versions, latest) ? recordOrNull(versions[latest]) : null;
  if (entry === null) return { form_unavailable: `the catalog entry has no version ${latest}`, form: null };
  const questions = recordOrNull(entry['schema'])?.['questions'];
  if (!Array.isArray(questions)) return { form_unavailable: 'the install form could not be read', form: null };
  return { form_unavailable: null, form: formReading(questions) };
}

interface DetailsReading {
  unavailable: string | null;
  versions: VersionRow[] | null;
  versions_total: number | null;
  form_unavailable: string | null;
  form: FormReading | null;
}

function unreadDetails(reason: string): DetailsReading {
  return { unavailable: reason, versions: null, versions_total: null, form_unavailable: null, form: null };
}

/** A details read never fails the tool: one unreadable entry leaves the others. */
async function readEntry(system: SystemHandle, item: ListingRow): Promise<Listed & DetailsReading> {
  const listed = listedOf(item);
  let details: Record<string, unknown> | null;
  try {
    details = recordOrNull(
      await firstValueFrom(system.client.api.call('catalog.get_app_details', [item.name, { train: item.train }])),
    );
  } catch (reason) {
    return { ...listed, ...unreadDetails(errorText(reason)) };
  }
  const versions = recordOrNull(details?.['versions']);
  if (versions === null) return { ...listed, ...unreadDetails(NOT_DETAILS) };
  return {
    ...listed,
    unavailable: null,
    versions: versionRows(versions),
    versions_total: Object.keys(versions).length,
    ...latestForm(versions, listed.latest_version),
  };
}

const APP_CATALOG_GUIDANCE =
  'With `search`: `matches` is up to ' +
  `${MAX_MATCHES} apps whose name, title, description, categories or tags contain the text, ignoring case, in ` +
  'the order the catalog lists them, and `matches_total` counts every match; where it is larger, narrow the ' +
  'search or name a `train`. Each match is `app` (the catalog name, which `apps` and `app_install` take), ' +
  '`train`, `title`, `description`, `categories`, `latest_version` (the catalog version) and ' +
  "`latest_human_version` (the version of the software inside), from the catalog's listing. With `apps`: " +
  '`entries` is one entry per app and train the catalog lists it in, carrying those same fields and the ' +
  'details read for it, and `not_listed` names each app asked for that the catalog lists in no train (or not ' +
  "in the `train` named). An entry's `unavailable` is why its details could not be read, and then " +
  '`versions`, `versions_total`, `form_unavailable` and `form` are all null. `versions` is up to ' +
  `${MAX_VERSIONS} versions, newest first, each with \`human_version\`, \`healthy\` and \`supported\` (false ` +
  'is a version this system cannot run), and `versions_total` counts them all. `form` is the install form of ' +
  '`latest_version`, null where it could not be read, with `form_unavailable` saying why. `storage` is each ' +
  "storage entry of the app's own: `slot` its key under the form's `storage`, `label` as the form names it, " +
  '`default_kind` the kind it takes unless changed, and `kinds` every kind the form offers for it, in the form\'s ' +
  'own words (`ix_volume` is a dataset the system creates for the app, `host_path` an existing folder, ' +
  '`temporary` storage discarded with the container); null `kinds` is a field that states no choices, not one ' +
  'that offers none. `additional_storage_kinds` is the kinds an extra storage entry can be, null where the form ' +
  'offers no extra storage. `app_install_folders` is whether `app_install` can attach existing folders to this ' +
  "app. `ports` is each port in the form's `network` section: `slot` its key there, `label`, `default_port` the " +
  "port number the form suggests, and `published_by_default`, whether the form's defaults publish it on the " +
  "system's address: false is a port those defaults leave unpublished or hide, as host networking can, and null " +
  'a setting this tool could not read, or a port with no default number, which is not established as published. ' +
  '`protocol` is null where the form states none, which does not say the port is TCP. A port asked for in another ' +
  'section, in a list of extra ports, or in a field not named or shaped as a port is not in `ports`, so an empty ' +
  'list does not say the app opens none. `host_network` is whether the form offers host networking (`offered`) and ' +
  "whether it is on by default (`default`): with it on, the app shares the system's own network, and any port it " +
  'listens on is open there, listed here or not. `resource_limits` is the `cpus` and `memory` limits, each null ' +
  'where the form shows none, with the `default` it fills in; this tool adds no unit, so take it from `label` and ' +
  '`description`, and say it is not stated where they give none. `secrets_required` names each password or ' +
  'other secret the form requires that has no value until the person chooses one, and `secrets_optional` each ' +
  'secret it offers and does not require, each named by its labels, outermost first. NEVER ASK FOR A SECRET\'S ' +
  "VALUE: the person types it into the web UI's form themselves. `required_without_default` is each other " +
  'required field with no default: `field` its labels, `slot` its keys from the top of the form, `description`, ' +
  '`type`, and what a value must meet, each null where the form states none: `choices` (at most ' +
  `${MAX_CHOICES}, of \`choices_total\`), \`min\` and \`max\` (the bounds of a number, or of how many entries a ` +
  'list takes), `min_length`, `max_length` and `valid_chars` (a regular expression). The secrets and required ' +
  "fields are read with every other field at the form's default, as `app_install` sends it, so a choice that " +
  'shows more fields (an SMB share as storage, say) can ask for more. WHERE `secrets_required` OR ' +
  '`required_without_default` IS NOT EMPTY, `app_install` REFUSES THIS APP, and the person installs it from the ' +
  "web UI's install form instead. BEFORE CALLING `app_install`, TELL THE PERSON THESE DEFAULTS AND ASK WHETHER " +
  'THEY ARE RIGHT: where each `storage` entry is kept, each port published on the system, and host networking ' +
  'where it is on. `app_install` takes no `slot` and installs with the defaults, so to change one the person ' +
  "installs from the web UI's form. Every other field is null where the catalog stated no value this tool could " +
  'read.';

export const appCatalogDetails: ReadOnlyTool = {
  name: 'app_catalog_details',
  description:
    'What the TrueNAS app catalog offers, read-only: apps a system could install, not the ones it has, which ' +
    'is `apps_list`. Pass exactly one of `search`, text to look for across the catalog, or `apps`, up to ' +
    `${MAX_APPS} catalog names to read in full. A search reports what the catalog's listing says about each ` +
    'match. Naming apps also reports each one\'s versions and what its install form asks for: the kinds of ' +
    'storage it can use, the ports it publishes, host networking and CPU and memory limits it takes by default, ' +
    'whether a password or other secret has to be chosen, and any other setting with no default, read the same ' +
    'way `app_install` reads it. Before `app_install`, read the app here and confirm those defaults with the ' +
    'person. `train` narrows either to one catalog train. The ' +
    "readme and the changelog are not reported. A catalog that could not be read, or a `train` it does not " +
    'list, is an error. This tool installs and changes nothing.',
  resultGuidance: APP_CATALOG_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      apps: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MAX_APPS,
        description: 'Catalog names to read in full, such as "jellyfin". Not with `search`.',
      },
      search: {
        type: 'string',
        description: 'Text to look for in the catalog, ignoring case, such as "media". Not with `apps`.',
      },
      train: { type: 'string', description: 'Only this catalog train, such as "stable". Omitted, every train.' },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, rawArgs) {
    const args = parseCatalogArgs(rawArgs);
    const listing = await readListing(system, args.train);
    if (args.search !== null) {
      const needle = args.search.toLowerCase();
      const found = listing.filter((item) => matches(item, needle));
      return {
        search: args.search,
        train: args.train,
        matches_total: found.length,
        matches: found.slice(0, MAX_MATCHES).map(listedOf),
      };
    }
    const named = args.apps;
    const chosen = named.flatMap((name) => listing.filter((item) => item.name === name));
    return {
      apps: named,
      train: args.train,
      entries: await Promise.all(chosen.map((item) => readEntry(system, item))),
      not_listed: named.filter((name) => !chosen.some((item) => item.name === name)),
    };
  },
};
