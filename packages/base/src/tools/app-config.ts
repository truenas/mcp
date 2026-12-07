import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import type { ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import { questionOf, questionsIn, questionsUnder, type Question } from '@/tools/app-form';
import { parseAppName } from '@/tools/apps';
import { booleanOrNull, notAList, numberOrNull, recordOrNull, textOrNull } from '@/tools/common';

/**
 * `app_config`: an installed app's stored settings, labelled by its installed
 * form. A family of its own: a settings leaf shares no field with an app row.
 *
 * `app.config` answers the stored `user_config` as it is on disk, redacting
 * nothing: it holds `ix_certificates` with private keys, `ix_context` and
 * `ix_volumes` beside the form's values (truenas/middleware 247eca4,
 * `ix_apps/lifecycle.py`, `schema_normalization.py`). So the form is an
 * allow-list and the walk fails closed: a value is shown only where a question
 * of the installed form covers it, nothing above it is `private: true`, and it
 * is a single value. Everything else is a leaf saying it is withheld and
 * whether it is set. `private` is the only rule by kind of field: a secret an
 * app forgot to mark is already plain text in the web UI's form (#20).
 *
 * The form is `version_details` on `app.query` with `include_app_schema`, read
 * from the installed version's own directory, so form and values belong to
 * the same version. Neither call's error text is quoted: it can repeat values.
 */

const MAX_LEAVES = 200;
const MAX_TEXT = 500;
const MAX_SERVICES = 50;
const MAX_ENV_NAMES = 100;

const PRIVATE = 'private';
const NOT_IN_FORM = 'not in the installed form';
const FORM_UNREADABLE = 'form unreadable';
const ENV_VALUE = 'environment value';
const NOT_SINGLE = 'not a single value';
const CUSTOM_APP = 'custom app';
const AMBIGUOUS = 'ambiguous in the form';

type Shown = string | number | boolean | null;

interface Leaf {
  path: string;
  variable: string;
  value: Shown;
  withheld: string | null;
  set: boolean;
  cut: boolean;
}

interface Place {
  labels: string[];
  variable: string;
  private: boolean;
}

interface Walk {
  leaves: Leaf[];
  inapplicable: number;
}

function isSet(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  const record = recordOrNull(value);
  return record === null || Object.keys(record).length > 0;
}

function leaf(at: Place, stored: unknown, reading: Pick<Leaf, 'value' | 'withheld' | 'cut'>): Leaf {
  return { path: at.labels.join(' > '), variable: at.variable, ...reading, set: isSet(stored) };
}

function withheld(at: Place, stored: unknown, reason: string): Leaf {
  return leaf(at, stored, { value: null, withheld: reason, cut: false });
}

function shown(at: Place, stored: unknown): Leaf {
  if (typeof stored === 'string') {
    const cut = stored.length > MAX_TEXT;
    return leaf(at, stored, { value: cut ? stored.slice(0, MAX_TEXT) : stored, withheld: null, cut });
  }
  if (stored === null || typeof stored === 'boolean' || numberOrNull(stored) !== null) {
    return leaf(at, stored, { value: stored as Shown, withheld: null, cut: false });
  }
  return withheld(at, stored, NOT_SINGLE);
}

function under(at: Place, label: string, variable: string, isPrivate = false): Place {
  return {
    labels: [...at.labels, label],
    variable: at.variable === '' ? variable : `${at.variable}.${variable}`,
    private: at.private || isPrivate,
  };
}

function entryOf(at: Place, index: number, isPrivate: boolean): Place {
  return {
    labels: [...at.labels, `entry ${index + 1}`],
    variable: `${at.variable}[${index}]`,
    private: at.private || isPrivate,
  };
}

/** A list item of `name` and `value`, such as `additional_envs`: anyone can type a secret into its value. */
function isFreeForm(item: Question): boolean {
  const fields = questionsIn(item.schema['attrs']).map((q) => q.variable);
  return fields.includes('name') && fields.includes('value');
}

/** An entry is read by the list's one item question; with several, none is known to be the one that covers it. */
function walkList(q: Question, entries: unknown[], at: Place, out: Walk): void {
  const items = questionsIn(q.schema['items']);
  const item = items.length === 1 ? items[0] : undefined;
  const isPrivate = items.some((candidate) => candidate.schema['private'] === true);
  entries.forEach((entry, index) => {
    const here = entryOf(at, index, isPrivate);
    if (here.private) out.leaves.push(withheld(here, entry, PRIVATE));
    else if (item === undefined) out.leaves.push(withheld(here, entry, items.length === 0 ? NOT_IN_FORM : AMBIGUOUS));
    else walkValue(item, entry, here, out, isFreeForm(item));
  });
}

/**
 * A group's question covers only a group: a single value stored where the
 * form has a dict or list is not what it describes, and its private children
 * may be what was stored there.
 */
function walkValue(q: Question, value: unknown, at: Place, out: Walk, freeForm = false): void {
  const type = q.schema['type'];
  const record = recordOrNull(value);
  if (at.private) out.leaves.push(withheld(at, value, PRIVATE));
  else if (type === 'dict' && record !== null) walkFields(q.schema['attrs'], record, at, out, { freeForm, only: null });
  else if (type === 'list' && Array.isArray(value)) walkList(q, value, at, out);
  else if (type === 'dict' || type === 'list') out.leaves.push(withheld(at, value, NOT_IN_FORM));
  else out.leaves.push(shown(at, value));
}

type Field = ReturnType<typeof questionsUnder>[number];

/**
 * A stored key several sibling questions name is one leaf, withheld: private
 * where any of them is, applying or not, and otherwise ambiguous, since a
 * group's children differ between them.
 */
function walkNamedTwice(first: Question, named: Field[], value: unknown, at: Place, out: Walk): void {
  const isPrivate = named.some(({ q }) => q.schema['private'] === true);
  if (!isPrivate && !named.some(({ applies }) => applies)) {
    out.inapplicable += 1;
    return;
  }
  const here = under(at, first.label, first.variable, isPrivate);
  out.leaves.push(withheld(here, value, here.private ? PRIVATE : AMBIGUOUS));
}

function walkField({ q, applies }: Field, value: unknown, at: Place, out: Walk, freeForm: boolean): void {
  if (!applies) {
    out.inapplicable += 1;
    return;
  }
  const here = under(at, q.label, q.variable, q.schema['private'] === true);
  if (freeForm && q.variable === 'value' && !here.private) out.leaves.push(withheld(here, value, ENV_VALUE));
  else walkValue(q, value, here, out);
}

/**
 * One dict of stored values against its questions. A field with nothing
 * stored is not listed; a stored key no question names is withheld.
 */
function walkFields(
  questions: unknown,
  values: Record<string, unknown>,
  at: Place,
  out: Walk,
  options: { freeForm: boolean; only: string | null },
): void {
  const byVariable = new Map<string, Field[]>();
  for (const field of questionsUnder(questions, values)) {
    byVariable.set(field.q.variable, [...(byVariable.get(field.q.variable) ?? []), field]);
  }
  for (const [variable, named] of byVariable) {
    if (!Object.hasOwn(values, variable) || (options.only !== null && variable !== options.only)) continue;
    const [first, ...others] = named;
    if (first === undefined) continue;
    if (others.length > 0) walkNamedTwice(first.q, named, values[variable], at, out);
    else walkField(first, values[variable], at, out, options.freeForm);
  }
  for (const key of Object.keys(values)) {
    if (byVariable.has(key) || (options.only !== null && key !== options.only)) continue;
    out.leaves.push(withheld(under(at, key, key), values[key], NOT_IN_FORM));
  }
}

const TOP: Place = { labels: [], variable: '', private: false };

interface AppRow {
  version: string | null;
  human_version: string | null;
  custom_app: boolean | null;
  /** The form's questions, or why they could not be read. */
  form: { questions: unknown[] } | { unavailable: string };
}

/** The form whole or not at all: a top-level entry that is no question would leave its values unlabelled. */
function formOf(row: Record<string, unknown>): AppRow['form'] {
  const details = recordOrNull(row['version_details']);
  if (details === null) return { unavailable: 'the system sent no install form for the installed version' };
  const questions = recordOrNull(details['schema'])?.['questions'];
  if (!Array.isArray(questions) || !questions.every((raw) => questionOf(raw) !== null)) {
    return { unavailable: 'the installed install form could not be read' };
  }
  return { questions };
}

/** The error's name and number, never its text, which can repeat the values the call read. */
function failureCode(reason: unknown): string {
  const carrier = recordOrNull(reason);
  const errname = textOrNull(carrier?.['errname']);
  const errno = numberOrNull(carrier?.['errno']);
  if (errname !== null) return errname;
  return errno === null ? 'no error code' : `errno ${errno}`;
}

function failure(method: string, reason: unknown): string {
  return `${method} failed (${failureCode(reason)}); what the system said is not quoted, since it can repeat settings`;
}

/** Null where the app is not listed; a failed read is a row whose form is unavailable. */
async function readApp(system: SystemHandle, name: string): Promise<AppRow | null> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(
      system.client.api.query('app.query', [['id', '=', name]], {
        select: ['name', 'id', 'version', 'human_version', 'custom_app', 'version_details'],
        extra: { include_app_schema: true },
      }),
    );
  } catch (reason) {
    return { version: null, human_version: null, custom_app: null, form: { unavailable: failure('app.query', reason) } };
  }
  if (!Array.isArray(rows)) throw new Error(`The application "${name}" could not be read: ${notAList('applications')}`);
  const row = rows.map(recordOrNull).find((candidate) => candidate?.['id'] === name || candidate?.['name'] === name);
  if (row === undefined || row === null) return null;
  return {
    version: textOrNull(row['version']),
    human_version: textOrNull(row['human_version']),
    custom_app: booleanOrNull(row['custom_app']),
    form: formOf(row),
  };
}

async function readValues(system: SystemHandle, name: string): Promise<Record<string, unknown>> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(system.client.api.call('app.config', [name]));
  } catch (reason) {
    // No `cause`: the client's error carries the text this leaves out.
    throw new Error(`The stored settings of the application "${name}" could not be read: ${failure('app.config', reason)}`);
  }
  const values = recordOrNull(answer);
  if (values === null) throw new Error(`The system did not answer with the stored settings of "${name}"`);
  return values;
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}

/** A compose `environment` is a map or a list of `NAME=value`; only the names. */
function envNames(raw: unknown): string[] | null {
  const map = recordOrNull(raw);
  if (map !== null) return Object.keys(map);
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((entry) => (typeof entry === 'string' ? [entry.split('=')[0] ?? ''] : []));
}

interface Service {
  name: string;
  image: string | null;
  environment: string[] | null;
  environment_total: number | null;
}

function services(values: Record<string, unknown>): { total: number; entries: Service[] } | null {
  const listed = recordOrNull(values['services']);
  if (listed === null) return null;
  const entries = Object.entries(listed).map(([name, raw]) => {
    const service = recordOrNull(raw);
    const image = textOrNull(service?.['image']);
    const names = envNames(service?.['environment']);
    return {
      name: clip(name),
      image: image === null ? null : clip(image),
      environment: names === null ? null : names.slice(0, MAX_ENV_NAMES).map(clip),
      environment_total: names === null ? null : names.length,
    };
  });
  return { total: entries.length, entries: entries.slice(0, MAX_SERVICES) };
}

function parseSection(args: Record<string, unknown>): string | null {
  const section = args['section'];
  if (section == null) return null;
  if (typeof section !== 'string' || section === '') {
    throw new Error('"section" must be a top-level group of the settings, such as "network"');
  }
  return section;
}

function checkSection(section: string | null, values: Record<string, unknown>, form: AppRow['form']): void {
  if (section === null || Object.hasOwn(values, section)) return;
  if ('questions' in form && questionsIn(form.questions).some((q) => q.variable === section)) return;
  const keys = Object.keys(values);
  throw new Error(
    `The settings have no top-level group "${section}"; ` +
      (keys.length === 0 ? 'nothing is stored.' : `the stored groups are ${keys.join(', ')}.`),
  );
}

/** A custom app's form is a stub the middleware makes, so it is not read. */
function leavesOf(values: Record<string, unknown>, app: AppRow, section: string | null): Walk {
  const out: Walk = { leaves: [], inapplicable: 0 };
  if (app.custom_app !== true && 'questions' in app.form) {
    walkFields(app.form.questions, values, TOP, out, { freeForm: false, only: section });
    return out;
  }
  const reason = app.custom_app === true ? CUSTOM_APP : FORM_UNREADABLE;
  for (const key of Object.keys(values)) {
    if (section === null || key === section) out.leaves.push(withheld(under(TOP, key, key), values[key], reason));
  }
  return out;
}

function formUnavailable(app: AppRow): string | null {
  return app.custom_app !== true && 'unavailable' in app.form ? app.form.unavailable : null;
}

const APP_CONFIG_GUIDANCE =
  '`version` and `human_version` are the installed version, `custom_app` whether it is a custom (compose) app, ' +
  'each null where the system reported none. `form_unavailable` is why the installed form could not be read, ' +
  'null where it was and for a custom app, which has none; WHERE IT IS SET, NO VALUE IS SHOWN and each stored top-level group is one leaf withheld ' +
  'as `form unreadable`. `leaves` is the stored settings, one entry per value: `path` is its labels from the ' +
  "form, outermost first, `entry N` for the Nth item of a list and the stored key's own name where no question " +
  'names it; `variable` is where it is stored, dotted, with `[i]` for list items. A leaf either has a `value` ' +
  '(text, number, true/false or null) and a null `withheld`, or a null `value` and `withheld` saying why: ' +
  '`private` (the form marks it, or a group above it, as a secret), `not in the installed form` (every `ix_*` ' +
  'key, which the system adds and which can hold a private key, anything left from an older version or ' +
  'unknown, and a single value stored where the form has a group or list), `environment value` (the value of a name/value environment entry; its name is shown), `not a ' +
  'single value`, `ambiguous in the form` (the form names it more than once, or its list has several item kinds), ' +
  '`form unreadable`, or `custom app`. `set` is whether something non-empty is stored there; ' +
  'it says nothing of what. A withheld group is one leaf, not one per value inside it. `cut` marks text cut at ' +
  `${MAX_TEXT} characters. A field with nothing stored is not listed, and \`inapplicable\` counts stored ` +
  "fields left out because the form hides them or turns them off (`show_if`) under the other settings. " +
  `\`leaves_total\` and \`withheld_total\` count every leaf; \`leaves\` holds the first ${MAX_LEAVES} and ` +
  '`truncated` how many more there are, which `section` narrows. `section` is the top-level group asked for ' +
  'or null. `services` is null except for a custom app: each compose service\'s `name`, `image` and the NAMES ' +
  `of its environment variables (${MAX_ENV_NAMES} at most, \`environment_total\` counting them; null where ` +
  `none could be read), ${MAX_SERVICES} services at most, \`services_total\` counting them. Nothing else of a ` +
  'custom app is shown: its compose file is one leaf per top-level key, withheld. The web UI shows a value ' +
  'this tool withholds, to a person allowed to see it.';

export const appConfig: ReadOnlyTool = {
  name: 'app_config',
  description:
    "An installed application's current settings, read-only and labelled by the form of the version it runs: " +
    'what was chosen at install or last edit, such as a hostname, ports, storage or run-as user. `app_name` is ' +
    'the `name` `apps_list` reports; `section` narrows the result to one top-level group, such as "network". ' +
    'SECRETS ARE NEVER RETURNED: a value is shown only where the installed form describes it and does not mark ' +
    'it, or a group above it, private, so passwords, keys and tokens, certificates, values the form does not ' +
    'describe (left by an older version, or added by the system) and the values of free-form environment ' +
    'entries are each listed as withheld, with whether they are set. Where the form cannot be read, no value is ' +
    "shown. A custom (compose) app shows only its services' names, images and environment variable names. An " +
    'app the system does not list is an error, as is a failed read of its settings, whose message names the ' +
    'error code but never quotes the system. The form a catalog app offers today is `app_catalog_details`. This ' +
    'tool changes nothing.',
  resultGuidance: APP_CONFIG_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      app_name: { type: 'string', description: "The application's `name` as `apps_list` reports it." },
      section: {
        type: 'string',
        description: 'Only this top-level group of the settings, such as "network". Omitted, every group.',
      },
    },
    required: ['app_name'],
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const name = parseAppName(args);
    const section = parseSection(args);
    const app = await readApp(system, name);
    if (app === null) throw new Error(`The system lists no application named "${name}"; \`apps_list\` names them`);
    const values = await readValues(system, name);
    checkSection(section, values, app.form);
    const { leaves, inapplicable } = leavesOf(values, app, section);
    const custom = app.custom_app === true ? services(values) : null;
    return {
      app_name: name,
      version: app.version,
      human_version: app.human_version,
      custom_app: app.custom_app,
      form_unavailable: formUnavailable(app),
      section,
      leaves_total: leaves.length,
      withheld_total: leaves.filter((leaf) => leaf.withheld !== null).length,
      inapplicable,
      truncated: Math.max(0, leaves.length - MAX_LEAVES),
      leaves: leaves.slice(0, MAX_LEAVES),
      services_total: custom?.total ?? null,
      services: custom?.entries ?? null,
    };
  },
};
