import { numberOrNull, recordOrNull, textOrNull } from '@/tools/common';

/**
 * Reading a catalog app's install form. Internal; `app_install`,
 * `app_catalog_details` and `app_config` all read through it so they cannot
 * disagree.
 *
 * The form (`versions[<v>].schema.questions` on `catalog.get_app_details`) is
 * an open record on the surface; its shape was read from `truenas/apps` and
 * `truenas/apps_validation`. How the middleware fills values was read from
 * `plugins/apps/schema_construction_utils.py` on `master`: an unsent field
 * takes its `default`, and a field whose `show_if` does not hold is left out.
 */

export interface Question {
  variable: string;
  label: string;
  schema: Record<string, unknown>;
}

export function questionOf(raw: unknown): Question | null {
  const row = recordOrNull(raw);
  const variable = textOrNull(row?.['variable']);
  const schema = recordOrNull(row?.['schema']);
  if (row === null || variable === null || schema === null) return null;
  // A group's dict is often labelled "", and is then named by its variable.
  const label = textOrNull(row['label']);
  return { variable, label: label === null || label === '' ? variable : label, schema };
}

export function questionsIn(raw: unknown): Question[] {
  return (Array.isArray(raw) ? raw : []).map(questionOf).filter((q): q is Question => q !== null);
}

function effective(q: Question, sent: Record<string, unknown> | null): unknown {
  if (sent !== null && Object.hasOwn(sent, q.variable)) return sent[q.variable];
  return q.schema['default'];
}

/**
 * A condition this cannot read counts as holding, so the field is checked
 * rather than skipped: that can only find more for the form to ask for.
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

/** Each question with its value and whether it applies: a `hidden` one or an unmet `show_if` does not. */
export function questionsUnder(
  raw: unknown,
  sent: Record<string, unknown> | null,
): { q: Question; value: unknown; applies: boolean }[] {
  const questions = questionsIn(raw);
  const siblings: Record<string, unknown> = {};
  for (const q of questions) siblings[q.variable] = effective(q, sent);
  return questions.map((q) => ({
    q,
    value: siblings[q.variable],
    applies: q.schema['hidden'] !== true && shown(q, siblings),
  }));
}

function applying(raw: unknown, sent: Record<string, unknown> | null): { q: Question; value: unknown }[] {
  return questionsUnder(raw, sent)
    .filter((entry) => entry.applies)
    .map(({ q, value }) => ({ q, value }));
}

/** The fields an install would leave without a value. Each is named by its labels, outermost first. */
export interface FormGaps {
  secrets: string[];
  required: string[];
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

/** An empty secret counts as missing: an empty password is not one the person chose. */
export function formGaps(questions: unknown, values: Record<string, unknown>): FormGaps {
  const gaps: FormGaps = { secrets: [], required: [], optionalSecrets: [] };
  walk(questions, values, [], gaps);
  return gaps;
}

function topLevel(questions: unknown, variable: string): Question | undefined {
  return questionsIn(questions).find((q) => q.variable === variable);
}

/** As the dict's fields apply with nothing sent. */
function field(parent: Question | undefined, variable: string): { q: Question; value: unknown } | undefined {
  if (parent === undefined) return undefined;
  return applying(parent.schema['attrs'], null).find((entry) => entry.q.variable === variable);
}

/**
 * The catalog spells `network.web_port` two ways: a number, or a dict with a
 * `port_number`. A `web_port` hidden by `host_network` is no port here.
 */
export function defaultWebPort(questions: unknown): number | null {
  const port = field(topLevel(questions, 'network'), 'web_port');
  if (port === undefined) return null;
  if (port.q.schema['type'] !== 'dict') return numberOrNull(port.value);
  return numberOrNull(field(port.q, 'port_number')?.value);
}

export function defaultRunAs(questions: unknown): { user: number | null; group: number | null } | null {
  const runAs = topLevel(questions, 'run_as');
  if (runAs === undefined) return null;
  return { user: numberOrNull(field(runAs, 'user')?.value), group: numberOrNull(field(runAs, 'group')?.value) };
}

function enumValues(schema: Record<string, unknown>): unknown[] {
  const choices = schema['enum'];
  return (Array.isArray(choices) ? choices : []).map((choice) => recordOrNull(choice)?.['value']);
}

/** Null where the field has no `enum`: it states no choices, which is not offering none. */
function storageKinds(type: Question | undefined): string[] | null {
  if (type === undefined || !Array.isArray(type.schema['enum'])) return null;
  return enumValues(type.schema).filter((value): value is string => typeof value === 'string');
}

export interface OwnStorage {
  label: string;
  type: string | null;
  kinds: string[] | null;
}

/** Every dict under `storage`, so not the `additional_storage` list. */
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

function additionalEntry(questions: unknown): Question | undefined {
  const list = questionsIn(topLevel(questions, 'storage')?.schema['attrs']).find(
    (q) => q.variable === 'additional_storage' && q.schema['type'] === 'list',
  );
  return questionsIn(list?.schema['items'])[0];
}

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
   * The `acl` dict declares no fields; the middleware hands it as is to
   * `filesystem.add_to_acl`.
   */
  acl: boolean;
}

function isAclGrant(q: Question): boolean {
  const ref = q.schema['$ref'];
  return q.variable === 'acl' && q.schema['type'] === 'dict' && Array.isArray(ref) && ref.includes('normalize/acl');
}

/** Null where `storage.additional_storage` cannot take an existing host path. */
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

