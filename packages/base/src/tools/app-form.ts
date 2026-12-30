import { booleanOrNull, numberOrNull, recordOrNull, textOrNull } from '@/tools/common';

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
  description: string | null;
  schema: Record<string, unknown>;
}

export function questionOf(raw: unknown): Question | null {
  const row = recordOrNull(raw);
  const variable = textOrNull(row?.['variable']);
  const schema = recordOrNull(row?.['schema']);
  if (row === null || variable === null || schema === null) return null;
  // A group's dict is often labelled "", and is then named by its variable.
  const label = textOrNull(row['label']);
  return {
    variable,
    label: label === null || label === '' ? variable : label,
    description: textOrNull(row['description']),
    schema,
  };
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

/** A question with its value and whether it applies: a `hidden` one or an unmet `show_if` does not. */
interface FormEntry {
  q: Question;
  value: unknown;
  applies: boolean;
}

export function questionsUnder(raw: unknown, sent: Record<string, unknown> | null): FormEntry[] {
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

interface Trail {
  labels: string[];
  variables: string[];
  /** Whether a group above is marked `private`, which makes everything in it a secret, as in `app_config`. */
  private: boolean;
}

interface Gap {
  kind: keyof FormGaps;
  /** Its labels, outermost first. */
  name: string;
  /** Its variables, outermost first. */
  slot: string;
  q: Question;
}

function walk(raw: unknown, sent: Record<string, unknown> | null, trail: Trail, gaps: Gap[]): void {
  for (const { q, value } of applying(raw, sent)) {
    const here: Trail = {
      labels: [...trail.labels, q.label],
      variables: [...trail.variables, q.variable],
      private: trail.private || q.schema['private'] === true,
    };
    const type = q.schema['type'];
    if (type === 'dict') {
      walk(q.schema['attrs'], recordOrNull(value), here, gaps);
      continue;
    }
    if (type === 'list' && Array.isArray(value)) {
      const item = questionsIn(q.schema['items'])[0];
      value.forEach((entry, index) => {
        if (item === undefined) return;
        const inside: Trail = {
          labels: [...here.labels, `entry ${index + 1}`],
          variables: [...here.variables, String(index)],
          private: here.private || item.schema['private'] === true,
        };
        walk(item.schema['attrs'], recordOrNull(entry), inside, gaps);
      });
      continue;
    }
    const required = q.schema['required'] === true;
    const missing = value === undefined || value === null || (value === '' && q.schema['empty'] === false);
    const gap = { name: here.labels.join(' > '), slot: here.variables.join('.'), q };
    if (here.private && isEmpty(value)) {
      gaps.push({ kind: required ? 'secrets' : 'optionalSecrets', ...gap });
    } else if (required && missing) {
      gaps.push({ kind: 'required', ...gap });
    }
  }
}

/** An empty secret counts as missing: an empty password is not one the person chose. */
export function formGaps(questions: unknown, values: Record<string, unknown>): FormGaps {
  const gaps = gapsIn(questions, values);
  const names = (kind: keyof FormGaps): string[] => gaps.filter((gap) => gap.kind === kind).map((gap) => gap.name);
  return { secrets: names('secrets'), required: names('required'), optionalSecrets: names('optionalSecrets') };
}

function gapsIn(questions: unknown, values: Record<string, unknown>): Gap[] {
  const gaps: Gap[] = [];
  walk(questions, values, { labels: [], variables: [], private: false }, gaps);
  return gaps;
}

type Scalar = string | number | boolean;

function scalarOrNull(value: unknown): Scalar | null {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : null;
}

/** A choice list the system fills in, such as its time zones, can run to hundreds. */
export const MAX_CHOICES = 50;

/**
 * A field {@link formGaps} lists as `required`, with what the form says a value
 * must be. The constraint keys are the ones the middleware reads from a
 * question; each is null where the form states none.
 */
export interface RequiredField {
  field: string;
  slot: string;
  description: string | null;
  type: string | null;
  choices: { value: Scalar | null; description: string | null }[] | null;
  choices_total: number | null;
  min: number | null;
  max: number | null;
  min_length: number | null;
  max_length: number | null;
  valid_chars: string | null;
}

/** The `required` of {@link formGaps} with nothing sent, so never a secret. */
export function requiredFields(questions: unknown): RequiredField[] {
  return gapsIn(questions, {})
    .filter((gap) => gap.kind === 'required')
    .map(({ name, slot, q }) => {
      const choices = Array.isArray(q.schema['enum']) ? (q.schema['enum'] as unknown[]) : null;
      return {
        field: name,
        slot,
        description: q.description,
        type: textOrNull(q.schema['type']),
        choices:
          choices?.slice(0, MAX_CHOICES).map((choice) => {
            const row = recordOrNull(choice);
            return { value: scalarOrNull(row?.['value']), description: textOrNull(row?.['description']) };
          }) ?? null,
        choices_total: choices?.length ?? null,
        min: numberOrNull(q.schema['min']),
        max: numberOrNull(q.schema['max']),
        min_length: numberOrNull(q.schema['min_length']),
        max_length: numberOrNull(q.schema['max_length']),
        valid_chars: textOrNull(q.schema['valid_chars']),
      };
    });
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

export interface PortSlot {
  /** The port's variables under `network`, joined with "." where it is nested. */
  slot: string;
  label: string;
  default_port: number | null;
  /** Null where the form states a bind mode this could not read, or gives no number to publish. */
  published_by_default: boolean | null;
  protocol: string | null;
}

/** A default that would publish a port establishes nothing without a number to publish. */
function publishedByDefault(applies: boolean, publishes: boolean | null, port: number | null): boolean | null {
  if (!applies || publishes === false) return false;
  return port === null ? null : publishes;
}

function portSlot(q: Question, slot: string, applies: boolean): PortSlot | null {
  if (q.schema['type'] !== 'dict') {
    if (q.schema['type'] !== 'int' || !/(^|_)port$/.test(q.variable)) return null;
    const port = numberOrNull(q.schema['default']);
    return {
      slot,
      label: q.label,
      default_port: port,
      published_by_default: publishedByDefault(applies, true, port),
      protocol: null,
    };
  }
  const attrs = questionsUnder(q.schema['attrs'], null);
  const named = (variable: string): FormEntry | undefined => attrs.find((attr) => attr.q.variable === variable);
  const number = named('port_number');
  if (number === undefined) return null;
  const port = numberOrNull(number.value);
  return {
    slot,
    label: q.label,
    default_port: port,
    published_by_default: publishedByDefault(applies, dictPublishes(number, named('bind_mode')), port),
    protocol: textOrNull(named('protocol')?.value),
  };
}

/**
 * Whether a dict port's own fields publish it. A `port_number` the defaults
 * hide is left out of the install, so it publishes nothing; but where the bind
 * mode has no readable default, what that mode hides is not established.
 */
function dictPublishes(number: FormEntry, bindMode: FormEntry | undefined): boolean | null {
  if (bindMode?.applies === true) {
    // An empty bind mode is a choice, binding nothing, not one left unstated.
    if (typeof bindMode.value !== 'string') return null;
    return bindMode.value === 'published' && number.applies;
  }
  if (!number.applies) return false;
  return bindMode === undefined ? true : null;
}

function portsUnder(raw: unknown, trail: string[], above: boolean): PortSlot[] {
  return questionsUnder(raw, null).flatMap(({ q, applies }) => {
    if (q.schema['hidden'] === true) return [];
    const path = [...trail, q.variable];
    const port = portSlot(q, path.join('.'), above && applies);
    if (port !== null) return [port];
    return q.schema['type'] === 'dict' ? portsUnder(q.schema['attrs'], path, above && applies) : [];
  });
}

/**
 * Every port under `network`, spelled either way {@link defaultWebPort} reads.
 * One a default hides is kept, as not published: it is still a slot.
 */
export function networkPorts(questions: unknown): PortSlot[] {
  return portsUnder(topLevel(questions, 'network')?.schema['attrs'], [], true);
}

export function hostNetwork(questions: unknown): { offered: boolean; default: boolean | null } {
  const q = questionsIn(topLevel(questions, 'network')?.schema['attrs']).find((attr) => attr.variable === 'host_network');
  return { offered: q !== undefined && q.schema['hidden'] !== true, default: booleanOrNull(q?.schema['default']) };
}

export interface ResourceLimit {
  label: string;
  description: string | null;
  default: string | number | null;
}

/** The form's `resources.limits`, each null where the form shows no such field. */
export function resourceLimits(questions: unknown): { cpus: ResourceLimit | null; memory: ResourceLimit | null } {
  const limits = field(topLevel(questions, 'resources'), 'limits')?.q;
  const read = (variable: string): ResourceLimit | null => {
    const found = field(limits, variable);
    if (found === undefined) return null;
    const { q, value } = found;
    return {
      label: q.label,
      description: q.description,
      default: typeof value === 'number' ? value : textOrNull(value),
    };
  };
  return { cpus: read('cpus'), memory: read('memory') };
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
  /** Its variable under `storage`. */
  slot: string;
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
      return { slot: q.variable, label: q.label, type: textOrNull(type?.value), kinds: storageKinds(type?.q) };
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

