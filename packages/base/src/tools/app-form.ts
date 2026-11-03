import { recordOrNull, textOrNull } from '@/tools/common';

/**
 * Reading a catalog application's install form, the questions the web UI's
 * install page is drawn from. Internal, as `common.ts` is: not a family, not
 * registered, not exported from `src/index.ts`. `app_install` and
 * `app_catalog_details` both read through it, so the two cannot disagree about
 * what a form needs (truenas-mcp#40, #41).
 *
 * The form is `versions[<version>].schema.questions` on `catalog.get_app_details`,
 * which the client types as an open record. Its shape was read from the apps
 * catalog (`truenas/apps`, `questions.yaml`) and the catalog reader
 * (`truenas/apps_validation`), not from this surface. How the middleware fills
 * the values was read from `plugins/apps/schema_construction_utils.py` (on
 * `master`): a field the caller does not send takes the form's `default`, a
 * dict takes its own fields' defaults, and a field whose `show_if` does not
 * hold is left out. A required field with no default has to be sent.
 */

/** One question of a form, the parts of it read here and nothing else. */
interface Question {
  variable: string;
  label: string;
  schema: Record<string, unknown>;
}

function questionOf(raw: unknown): Question | null {
  const row = recordOrNull(raw);
  const variable = textOrNull(row?.['variable']);
  const schema = recordOrNull(row?.['schema']);
  if (row === null || variable === null || schema === null) return null;
  // A group's dict is often labelled "", and is then named by its variable.
  const label = textOrNull(row['label']);
  return { variable, label: label === null || label === '' ? variable : label, schema };
}

function questionsIn(raw: unknown): Question[] {
  return (Array.isArray(raw) ? raw : []).map(questionOf).filter((q): q is Question => q !== null);
}

/** The value a field takes: the one sent, or else the form's default. */
function effective(q: Question, sent: Record<string, unknown> | null): unknown {
  if (sent !== null && Object.hasOwn(sent, q.variable)) return sent[q.variable];
  return q.schema['default'];
}

/**
 * Whether a field's `show_if` holds over its siblings' values. The middleware
 * evaluates it as a filter over the siblings, every condition holding. A
 * condition this cannot read counts as holding, so a field is checked rather
 * than skipped: that can only find more for the form to ask for.
 */
function shown(q: Question, siblings: Record<string, unknown>): boolean {
  const showIf = q.schema['show_if'];
  if (!Array.isArray(showIf)) return true;
  return showIf.every((condition) => {
    if (!Array.isArray(condition) || condition.length !== 3 || typeof condition[0] !== 'string') return true;
    const [name, op, want] = condition as [string, unknown, unknown];
    const have = siblings[name];
    if (op === '=') return have === want;
    if (op === '!=') return have !== want;
    if (op === 'in' && Array.isArray(want)) return want.includes(have);
    if (op === 'nin' && Array.isArray(want)) return !want.includes(have);
    return true;
  });
}

/** The questions at one level that apply, given what is sent and the defaults. */
function applying(raw: unknown, sent: Record<string, unknown> | null): { q: Question; value: unknown }[] {
  const questions = questionsIn(raw);
  const siblings: Record<string, unknown> = {};
  for (const q of questions) siblings[q.variable] = effective(q, sent);
  return questions
    .filter((q) => q.schema['hidden'] !== true && shown(q, siblings))
    .map((q) => ({ q, value: siblings[q.variable] }));
}

/** The fields an install would leave without a value, by kind. Each is named by its labels, outermost first. */
export interface FormGaps {
  /** Secrets the form requires and has no value for: the person has to choose them. */
  secrets: string[];
  /** Other fields the form requires and has no value for. */
  required: string[];
  /** Secrets the form offers and does not require, left empty. */
  optionalSecrets: string[];
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function walk(raw: unknown, sent: Record<string, unknown> | null, trail: string[], gaps: FormGaps): void {
  for (const { q, value } of applying(raw, sent)) {
    const here = [...trail, q.label];
    const type = q.schema['type'];
    if (type === 'dict') {
      walk(q.schema['attrs'], recordOrNull(value), here, gaps);
      continue;
    }
    if (type === 'list' && Array.isArray(value)) {
      const item = questionsIn(q.schema['items'])[0];
      value.forEach((entry, index) => {
        if (item !== undefined) walk(item.schema['attrs'], recordOrNull(entry), [...here, `entry ${index + 1}`], gaps);
      });
      continue;
    }
    const required = q.schema['required'] === true;
    const missing = value === undefined || value === null || (value === '' && q.schema['empty'] === false);
    const name = here.join(' > ');
    if (q.schema['private'] === true && isEmpty(value)) {
      (required ? gaps.secrets : gaps.optionalSecrets).push(name);
    } else if (required && missing) {
      gaps.required.push(name);
    }
  }
}

/**
 * What an install sending `values` would leave without a value. A required
 * secret is counted as missing where it is empty, since an empty password is
 * not one the person chose.
 */
export function formGaps(questions: unknown, values: Record<string, unknown>): FormGaps {
  const gaps: FormGaps = { secrets: [], required: [], optionalSecrets: [] };
  walk(questions, values, [], gaps);
  return gaps;
}

/** The top-level question named `variable`, or undefined. */
function topLevel(questions: unknown, variable: string): Question | undefined {
  return questionsIn(questions).find((q) => q.variable === variable);
}

/** The field named `variable` among a dict question's fields, as they apply with nothing sent. */
function field(parent: Question | undefined, variable: string): { q: Question; value: unknown } | undefined {
  if (parent === undefined) return undefined;
  return applying(parent.schema['attrs'], null).find((entry) => entry.q.variable === variable);
}

function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The port the form publishes the app's web interface on by default, or null
 * where it states none this reads. The apps catalog spells it two ways:
 * `network.web_port` as a number, or as a dict whose `port_number` applies
 * where `bind_mode` is `published`. A `web_port` hidden by `host_network` is
 * no port at all here.
 */
export function defaultWebPort(questions: unknown): number | null {
  const port = field(topLevel(questions, 'network'), 'web_port');
  if (port === undefined) return null;
  if (port.q.schema['type'] !== 'dict') return numberValue(port.value);
  return numberValue(field(port.q, 'port_number')?.value);
}

/** The user and group ids the form runs the app as by default, where it states them. */
export function defaultRunAs(questions: unknown): { user: number | null; group: number | null } | null {
  const runAs = topLevel(questions, 'run_as');
  if (runAs === undefined) return null;
  return { user: numberValue(field(runAs, 'user')?.value), group: numberValue(field(runAs, 'group')?.value) };
}

function enumValues(schema: Record<string, unknown>): unknown[] {
  const choices = schema['enum'];
  return (Array.isArray(choices) ? choices : []).map((choice) => recordOrNull(choice)?.['value']);
}

/**
 * The storage kinds a `type` field offers, as the form names them, or null
 * where the field states no choices: a field with no `enum` is not one that
 * offers nothing.
 */
function storageKinds(type: Question | undefined): string[] | null {
  if (type === undefined || !Array.isArray(type.schema['enum'])) return null;
  return enumValues(type.schema).filter((value): value is string => typeof value === 'string');
}

/** One of the app's own storage entries, the kind its form defaults it to, and the kinds it offers. */
export interface OwnStorage {
  label: string;
  type: string | null;
  kinds: string[] | null;
}

/** The app's own storage entries under `storage`, every one but the additional list. */
export function ownStorage(questions: unknown): OwnStorage[] {
  const storage = topLevel(questions, 'storage');
  if (storage === undefined) return [];
  return applying(storage.schema['attrs'], null)
    .filter(({ q }) => q.schema['type'] === 'dict')
    .map(({ q }) => {
      const type = field(q, 'type');
      return { label: q.label, type: textOrNull(type?.value), kinds: storageKinds(type?.q) };
    });
}

/** The question an entry of the form's `storage.additional_storage` list is drawn from, or undefined. */
function additionalEntry(questions: unknown): Question | undefined {
  const list = questionsIn(topLevel(questions, 'storage')?.schema['attrs']).find(
    (q) => q.variable === 'additional_storage' && q.schema['type'] === 'list',
  );
  return questionsIn(list?.schema['items'])[0];
}

/**
 * The kinds an `additional_storage` entry can be, or null where the form has
 * no such list or its entry states no choices.
 */
export function additionalStorageKinds(questions: unknown): string[] | null {
  const entry = additionalEntry(questions);
  if (entry === undefined) return null;
  return storageKinds(questionsIn(entry.schema['attrs']).find((q) => q.variable === 'type'));
}

/** Which optional fields an `additional_storage` entry offers beside the ones a folder needs. */
export interface FolderEntryShape {
  readOnly: boolean;
  aclEnable: boolean;
  /**
   * Whether `host_path_config` takes an ACL grant: `acl_enable` beside an `acl`
   * dict whose `$ref` is `normalize/acl`. The dict declares no fields; the
   * middleware hands it as is to `filesystem.add_to_acl` (truenas-mcp#52).
   */
  acl: boolean;
}

/** Whether a question is the `acl` dict the middleware applies through `normalize/acl`. */
function isAclGrant(q: Question): boolean {
  const ref = q.schema['$ref'];
  return q.variable === 'acl' && q.schema['type'] === 'dict' && Array.isArray(ref) && ref.includes('normalize/acl');
}

/**
 * Whether the form's `storage.additional_storage` list takes an existing
 * folder: an entry whose `type` offers `host_path`, with a `mount_path` and a
 * `host_path_config.path`. Null where it does not, which is how an app that
 * cannot be given one of the person's folders from here is told apart.
 */
export function folderEntryShape(questions: unknown): FolderEntryShape | null {
  const entry = additionalEntry(questions);
  if (entry === undefined) return null;
  const fields = questionsIn(entry.schema['attrs']);
  const named = (variable: string): Question | undefined => fields.find((q) => q.variable === variable);
  const type = named('type');
  const config = named('host_path_config');
  const configFields = questionsIn(config?.schema['attrs']);
  if (
    type === undefined ||
    !enumValues(type.schema).includes('host_path') ||
    named('mount_path') === undefined ||
    !configFields.some((q) => q.variable === 'path')
  ) {
    return null;
  }
  const aclEnable = configFields.some((q) => q.variable === 'acl_enable');
  return {
    readOnly: named('read_only') !== undefined,
    aclEnable,
    acl: aclEnable && configFields.some(isAclGrant),
  };
}

