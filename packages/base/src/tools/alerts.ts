import type { CallParams, CallResponse } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, MutatingTool, PlanStep, ReadOnlyTool, ToolContext } from '@/catalog/tool';
import {
  agreement,
  booleanOrNull,
  envelopeMillis,
  errorText,
  isoOrNull,
  recordOrNull,
  textOrNull,
} from '@/tools/common';

export const alertsList: ReadOnlyTool = {
  name: 'alerts_list',
  description:
    'Active alerts a TrueNAS system has raised: severity level, alert class, ' +
    'the message, when it fired, and whether it has been dismissed. Dismissed ' +
    'alerts are still active conditions and are included. `uuid` is the ' +
    'identifier `alerts_dismiss` and `alerts_restore` take, and IT IS ' +
    'PER-SYSTEM: it names one alert on the one system it was read from, so a ' +
    'uuid read from one system must not be passed to a tool call targeting ' +
    'another. `id` is a second identifier the middleware reports on the same ' +
    'alert, and IS NOT THAT ARGUMENT: nothing states that it ' +
    "names one system's alert instance, so acting on it would be ambiguous " +
    'wherever the same condition is raised on more than one system.',
  resultGuidance:
    '`datetime` is when the alert fired, as an ISO 8601 UTC time, and null ' +
    'where the system sent no time this tool could read.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const alerts = await firstValueFrom(system.client.api.call('alert.list'));
    return alerts.map((alert) => ({
      // What `alert.dismiss`/`alert.restore` take; `id` is a separate field
      // that does not name one system's alert.
      uuid: alert.uuid,
      id: alert.id,
      klass: alert.klass,
      level: alert.level,
      // Null when the middleware could not format it. The raw `text` template
      // carries unsubstituted placeholders, so it is not surfaced instead.
      formatted: alert.formatted,
      datetime: isoOrNull(envelopeMillis(alert.datetime)),
      dismissed: alert.dismissed,
    }));
  },
};

/*
 * `alert_settings`: `alertservice.query` is the answer; `alertclasses.config`
 * is supplementary and may fail into `failures` without failing the tool.
 * (`alert.list_policies` only lists the policy vocabulary, not per-class state.)
 *
 * A destination's `attributes` is almost entirely secret material (webhook URLs,
 * API keys, passwords, bot tokens). It is read for its `type` alone, by an
 * allowlist, so a destination type TrueNAS adds later cannot leak its secret.
 */

interface SettingsFailure {
  source: 'class_overrides';
  error: string;
}

interface Attempt<T> {
  value: T | null;
  failure: SettingsFailure | null;
}

/**
 * The supplementary read, its failure caught and named. A thunk, so a read that
 * throws before returning a promise is caught too.
 */
async function attempt<T>(
  source: SettingsFailure['source'],
  read: () => Promise<T>,
): Promise<Attempt<T>> {
  try {
    return { value: await read(), failure: null };
  } catch (reason) {
    return { value: null, failure: { source, error: errorText(reason) } };
  }
}

/**
 * The destination's type, or null where none could be read. Its place moved
 * across releases (inside `attributes` on the pinned surface, top-level `type`
 * before it), so both are read. `type__title` is a display title in a different
 * vocabulary and is deliberately not a fallback.
 */
function destinationType(row: object): string | null {
  const record = row as Record<string, unknown>;
  return (
    textOrNull(recordOrNull(record['attributes'])?.['type']) ?? textOrNull(record['type'])
  );
}

interface ClassOverrideRow {
  class: string;
  policy: string | null;
  level: string | null;
  proactive_support: boolean | null;
}

/**
 * Every class with a stored setting, sorted by name for a stable order; null
 * where no settings map could be read, which is not the empty list. A stored
 * entry may set `level` without `policy`, so each field is read separately and
 * a missing policy stays null rather than implying suppression.
 */
function classOverrides(config: unknown): ClassOverrideRow[] | null {
  const classes = recordOrNull(recordOrNull(config)?.['classes']);
  if (classes === null) return null;
  return Object.keys(classes)
    .sort()
    .map((name) => {
      const setting = recordOrNull(classes[name]);
      return {
        class: name,
        policy: textOrNull(setting?.['policy']),
        level: textOrNull(setting?.['level']),
        proactive_support: booleanOrNull(setting?.['proactive_support']),
      };
    });
}

export const alertSettings: ReadOnlyTool = {
  name: 'alert_settings',
  description:
    'Where this TrueNAS system sends its alerts, and which alert classes have ' +
    'been configured away from their defaults. This is the settings behind ' +
    '`alerts_list`, which is what reports the alerts themselves; neither tool ' +
    'reports the other. `destinations` is every alert service configured on ' +
    'this system. Each has the `name` a person gave it, null where the system ' +
    'reported none; its `type` as the system spells it in the destination ' +
    'record — `Mail`, `Slack`, `Mattermost`, `PagerDuty`, `OpsGenie`, ' +
    '`VictorOps`, `AWSSNS`, `InfluxDB`, `SNMPTrap`, `Telegram` — and null ' +
    'where the system named no type this tool could read, WHICH IS NOT A ' +
    'DESTINATION WITHOUT ONE; `enabled`, true where the destination is ' +
    'switched on and false where it is switched off, and NULL WHERE THE ' +
    'SYSTEM REPORTED NO ENABLED STATE, WHICH IS NOT THE SAME AS DISABLED; and ' +
    '`minimum_level`, the lowest severity an alert must reach before it is ' +
    'sent there, one of `INFO`, `NOTICE`, `WARNING`, `ERROR`, `CRITICAL`, ' +
    '`ALERT`, `EMERGENCY` — least severe first — and null where the system ' +
    'reported none. AN EMPTY `destinations` LIST IS A SYSTEM THAT SENDS ITS ' +
    'ALERTS NOWHERE, and that is the finding rather than a missing answer: ' +
    'alerts are still raised and `alerts_list` still reports them, but nothing ' +
    'leaves the machine. THIS TOOL RETURNS NO PART OF A DESTINATION\'S ' +
    'CONFIGURATION BEYOND ITS TYPE. The stored record holds the webhook URL, ' +
    'API key, service key, OAuth or bot token, SNS access key and secret key, ' +
    'mailbox address, host, username or password the destination authenticates ' +
    'with; NONE of that appears here, and no field a later TrueNAS release ' +
    'adds to a destination — including a whole new destination type spelling ' +
    'its secret some new way — can appear without a code change, because the ' +
    'four fields above are named explicitly rather than copied with the known ' +
    'secrets removed. It follows that this tool cannot say WHICH mailbox, ' +
    'channel, room or account a destination actually reaches, only that one of ' +
    'that type is configured: the NAME is the only account of that, and a name ' +
    'is whatever a person typed. It also does not say whether a destination ' +
    'still works — nothing here sends a test message — and it does not create, ' +
    'change, delete or test one. `class_overrides` is every alert class this ' +
    'system holds a per-class setting for, sorted by `class`. A CLASS THAT IS ' +
    'NOT LISTED IS AT ITS DEFAULTS, which is the ordinary case and is why this ' +
    'list is short: only classes someone has changed appear at all. `class` is ' +
    "the middleware's own class identifier — `ZpoolCapacityWarning`, " +
    '`SMARTError` — and is the same vocabulary as `klass` on an alert from ' +
    '`alerts_list`, so the two join. `policy` is how often that class is sent: ' +
    '`IMMEDIATELY`, `HOURLY`, `DAILY` or `NEVER`, AND `NEVER` IS THE ' +
    'SUPPRESSED CASE — a class whose alerts are still raised and still ' +
    'reported by `alerts_list`, and are sent to no destination at all. `policy` ' +
    'is null where the stored setting named no policy this tool could read — ' +
    'either the class is at the DEFAULT policy and was changed some other way, ' +
    'or its setting named one in a shape this tool does not read. A NULL ' +
    'POLICY IS NEVER SUPPRESSION. `level` is the severity that class is raised ' +
    'at where it has ' +
    'been changed from that class\'s own default, in the same vocabulary as ' +
    '`minimum_level` above, and null where the stored setting names none. ' +
    '`proactive_support` is whether that class is included in proactive ' +
    'support reporting, null where the stored setting names none. An entry ' +
    'whose `policy`, `level` and `proactive_support` are ALL null is a class ' +
    'the system holds a setting for that names none of these three. ' +
    '`class_overrides` IS NULL WHERE THE PER-CLASS SETTINGS COULD NOT BE READ ' +
    'AT ALL, WHICH IS NOT THE EMPTY LIST OF A SYSTEM THAT HAS OVERRIDDEN ' +
    'NOTHING. `failures` names each read that did not complete, with the ' +
    'reason the system gave, and is empty where every read completed — SO IT ' +
    'DOES NOT NAME A READ THAT COMPLETED AND ANSWERED A SHAPE THIS TOOL COULD ' +
    'NOT READ, which shows as a null instead. Whether an alert is actually ' +
    'delivered depends on both halves: a class set to `NEVER` reaches no ' +
    'destination however many are configured, and a class at its default ' +
    'reaches none when `destinations` is empty. This tool reports the settings ' +
    'as they are and changes none of them; `alert_class_set` changes one ' +
    "class's level or policy. NO field beyond those named here is " +
    'returned, whatever else a later TrueNAS release adds to a destination or ' +
    'to a class setting.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const [services, classes] = await Promise.all([
      firstValueFrom(system.client.api.query('alertservice.query')),
      attempt('class_overrides', () =>
        firstValueFrom(system.client.api.call('alertclasses.config')),
      ),
    ]);

    return {
      destinations: services.map((service) => ({
        name: textOrNull(service.name),
        type: destinationType(service),
        enabled: booleanOrNull(service.enabled),
        // Renamed from `level` so it is not confused with a class override's
        // `level`, which is the severity an alert is raised at.
        minimum_level: textOrNull(service.level),
      })),
      class_overrides: classOverrides(classes.value),
      failures: classes.failure === null ? [] : [classes.failure],
    };
  },
};

/*
 * `alerts_dismiss` and `alerts_restore` take `uuid`, the parameter the methods
 * declare. `id` is refused: the same `id` was reportedly seen on two systems for
 * one condition (unconfirmed), which would be ambiguous under fan-out.
 *
 * `execute` reads `alert.list` before the mutation so the result can say whether
 * the alert was already in the target state, so the plan names that read as a
 * step. Nothing branches on the read, keeping `execute` a function of
 * (args, system) as the confirmation token requires.
 */

interface AlertTarget {
  uuid: string;
}
function parseTarget(args: Record<string, unknown>): AlertTarget {
  const uuid = args['uuid'];
  if (typeof uuid !== 'string' || uuid.length === 0) {
    throw new Error('"uuid" is required');
  }
  return { uuid };
}

/** Typed off the call, not the generated entity name, which changes between releases. */
type AlertRow = CallResponse<ApiSurface, 'alert.list'>[number];

type AlertStateMethod = 'alert.dismiss' | 'alert.restore';

async function findAlert(ctx: ToolContext, uuid: string): Promise<AlertRow | null> {
  const alerts = await firstValueFrom(ctx.system.client.api.call('alert.list'));
  return alerts.find((alert) => alert.uuid === uuid) ?? null;
}

/** The alert in recognisable terms for the approver; a missing part is stated, not dropped. */
function describeAlert(alert: AlertRow): string {
  const level = textOrNull(alert.level);
  const klass = textOrNull(alert.klass);
  const formatted = textOrNull(alert.formatted);
  const none = '(the system reported none)';
  return (
    `level ${level ?? none}, class ${klass ?? none}, ` +
    `message ${formatted === null ? none : `"${formatted}"`}`
  );
}

interface AlertStateAction {
  name: string;
  description: string;
  method: AlertStateMethod;
  /** The `dismissed` state this tool moves an alert to. */
  target: boolean;
  verb: string;
}

/** Three cases: an unreadable `dismissed` is claimed neither way. */
function effectSentence(action: AlertStateAction, current: boolean | null): string {
  if (current === null) {
    return 'Whether it is dismissed could not be read, so this may change nothing.';
  }
  if (current === action.target) {
    return `It is ${current ? 'already dismissed' : 'not dismissed'}, so this changes ` +
      'nothing and is not an error.';
  }
  return `It is ${current ? 'dismissed' : 'not dismissed'}, so this will ` +
    `${action.verb.toLowerCase()} it.`;
}

function alertStateTool(action: AlertStateAction): MutatingTool {
  return {
    name: action.name,
    description: action.description,
    inputSchema: {
      type: 'object',
      properties: {
        uuid: {
          type: 'string',
          minLength: 1,
          description:
            "The alert's `uuid` as `alerts_list` reports it, on the system " +
            'being targeted. Not its `id`, which does not name one system\'s alert.',
        },
      },
      required: ['uuid'],
    },
    requiredRole: Role.Full,
    mutating: true,
    destructiveness: 'reversible',
    normalizeArgs(rawArgs) {
      return { uuid: parseTarget(rawArgs).uuid };
    },
    async plan(ctx, rawArgs) {
      const { uuid } = parseTarget(rawArgs);
      const alert = await findAlert(ctx, uuid);
      if (alert === null) {
        throw new Error(`No alert with uuid "${uuid}" on this system`);
      }
      return [
        {
          method: 'alert.list',
          params: [],
          description:
            'Read this system\'s alerts, to report whether the alert was already ' +
            'in the state this call moves it to. Changes nothing.',
        },
        {
          method: action.method,
          params: [uuid],
          description:
            `${action.verb} the alert with ${describeAlert(alert)} (uuid ${uuid}). ` +
            effectSentence(action, booleanOrNull(alert.dismissed)),
        },
      ];
    },
    async execute(ctx, rawArgs) {
      const { uuid } = parseTarget(rawArgs);
      // Caught: this read only describes the outcome, and failing on it would
      // throw away an approval for a mutation that is still safe to make.
      let alert: AlertRow | null = null;
      let lookupError: string | null = null;
      try {
        alert = await findAlert(ctx, uuid);
      } catch (reason) {
        lookupError = errorText(reason);
      }
      // Unconditional: branching on the read would be acting on state the
      // confirmation token cannot bind.
      await firstValueFrom(ctx.system.client.api.call(action.method, [uuid]));
      const previous = alert === null ? null : booleanOrNull(alert.dismissed);
      return {
        uuid,
        lookup: lookupError !== null ? 'UNREADABLE' : alert === null ? 'NOT_FOUND' : 'FOUND',
        lookup_error: lookupError,
        previously_dismissed: previous,
        changed: previous === null ? null : previous !== action.target,
      };
    },
  };
}

export const alertsDismiss: MutatingTool = alertStateTool({
  name: 'alerts_dismiss',
  method: 'alert.dismiss',
  target: true,
  verb: 'Dismiss',
  description:
    'Dismisses one active alert on one TrueNAS system: the acknowledgement an ' +
    'operator makes in the UI, and nothing more. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it ' +
    'dismisses the alert. DISMISSING AN ALERT DOES NOT FIX WHAT RAISED IT — the ' +
    'condition is still active, `alerts_list` still reports the alert with ' +
    '`dismissed: true`, and the middleware may raise it again. `uuid` is the ' +
    'alert\'s `uuid` as `alerts_list` reports it, ON THE SYSTEM BEING TARGETED: ' +
    'it names one alert on one system, so read it from that system rather than ' +
    'reusing one read elsewhere. The `id` `alerts_list` also reports is NOT this ' +
    'argument and must not be passed as it. Planning against a uuid no alert on ' +
    'that system matches FAILS, naming the uuid supplied, so an approved plan is ' +
    'always a plan about an alert that existed when it was made. DISMISSING AN ' +
    'ALREADY-DISMISSED ALERT IS NOT AN ERROR, and is the ordinary case — most ' +
    'alerts on a running system are already dismissed. The plan says which of ' +
    'the two it is about to do, and the result reports it: `previously_dismissed` ' +
    'is the alert\'s state as read immediately before the call, `changed` is ' +
    'true where that state was the other one and the call did not reject, and ' +
    'false where the alert was already dismissed and this call therefore moved ' +
    'nothing. BOTH ARE NULL WHERE THE PRIOR STATE COULD NOT BE ESTABLISHED, ' +
    'WHICH IS NOT "NOTHING CHANGED". `lookup` says what the read did: `FOUND` ' +
    'is a read that named this alert, `NOT_FOUND` a read that completed and ' +
    'listed no alert with this uuid (it cleared between the plan and the ' +
    'confirmation), and `UNREADABLE` a read that failed, with `lookup_error` ' +
    'naming why. IT HAS THREE VALUES AND THE NULL PAIR HAS FOUR CAUSES: the two ' +
    'above, and ALSO `FOUND` where the alert reported no `dismissed` this tool ' +
    'could read as a boolean — an alert that was there and did not state ' +
    'whether it had been dismissed. So `lookup` alone does not tell them apart, ' +
    'and `FOUND` beside a null `previously_dismissed` is that fourth case. THE ' +
    'DISMISSAL IS ATTEMPTED IN ALL THREE CASES, because what runs must be what ' +
    'was approved; wherever `previously_dismissed` is null this tool cannot say ' +
    'whether anything was dismissed, only that the call did not reject. ' +
    '`alerts_restore` is the exact inverse and un-dismisses an alert this tool ' +
    'dismissed. It changes no data, no configuration and no storage, it starts ' +
    'no job, and it silences nothing for the future — `alert_settings` reports ' +
    'the per-class policies that do that, and `alert_class_set` changes them.',
});

export const alertsRestore: MutatingTool = alertStateTool({
  name: 'alerts_restore',
  method: 'alert.restore',
  target: false,
  verb: 'Restore',
  description:
    'Un-dismisses one active alert on one TrueNAS system, the exact inverse of ' +
    '`alerts_dismiss`: the alert goes back to reporting `dismissed: false`, as ' +
    'though it had never been acknowledged. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it ' +
    'restores the alert. RESTORING AN ALERT CHANGES NOTHING ABOUT THE CONDITION ' +
    'THAT RAISED IT — a dismissed alert was already an active condition that ' +
    '`alerts_list` reported, and this only clears the acknowledgement. `uuid` is ' +
    'the alert\'s `uuid` as `alerts_list` reports it, ON THE SYSTEM BEING ' +
    'TARGETED: it names one alert on one system, so read it from that system ' +
    'rather than reusing one read elsewhere. The `id` `alerts_list` also reports ' +
    'is NOT this argument and must not be passed as it. Planning against a uuid ' +
    'no alert on that system matches FAILS, naming the uuid supplied, so an ' +
    'approved plan is always a plan about an alert that existed when it was ' +
    'made. RESTORING AN ALERT THAT WAS NEVER DISMISSED IS NOT AN ERROR. The plan ' +
    'says which of the two it is about to do, and the result reports it: ' +
    '`previously_dismissed` is the alert\'s state as read immediately before the ' +
    'call, `changed` is true where the alert was dismissed and the call did not ' +
    'reject, and false where it was not dismissed and this call therefore moved ' +
    'nothing. BOTH ARE NULL WHERE THE PRIOR STATE COULD NOT BE ESTABLISHED, ' +
    'WHICH IS NOT "NOTHING CHANGED". `lookup` says what the read did: `FOUND` ' +
    'is a read that named this alert, `NOT_FOUND` a read that completed and ' +
    'listed no alert with this uuid (it cleared between the plan and the ' +
    'confirmation), and `UNREADABLE` a read that failed, with `lookup_error` ' +
    'naming why. IT HAS THREE VALUES AND THE NULL PAIR HAS FOUR CAUSES: the two ' +
    'above, and ALSO `FOUND` where the alert reported no `dismissed` this tool ' +
    'could read as a boolean — an alert that was there and did not state ' +
    'whether it had been dismissed. So `lookup` alone does not tell them apart, ' +
    'and `FOUND` beside a null `previously_dismissed` is that fourth case. THE ' +
    'RESTORE IS ATTEMPTED IN ALL THREE CASES, because what runs must be what was ' +
    'approved; wherever `previously_dismissed` is null this tool cannot say ' +
    'whether anything was restored, only that the call did not reject. It ' +
    'changes no ' +
    'data, no configuration and no storage, and it starts no job.',
});

/*
 * `alert_class_set`: whether `alertclasses.update` merges a one-class map or
 * replaces the stored one is (unconfirmed), so this assumes it replaces.
 * `execute` reads `alertclasses.config` (the plan's first step), changes one
 * entry and writes every entry back unguarded, so fields this file does not name
 * survive. A change another session makes in between is overwritten; refusing
 * on a difference would branch on state the token cannot bind, so the plan
 * states it. A failed or mapless read refuses before anything is sent: writing
 * one entry alone could delete every other class's setting.
 *
 * The class name is checked against `alert.list_categories` at plan time; an
 * unreadable list refuses too, since an unknown name may be stored silently
 * (unconfirmed).
 */

type ClassesUpdate = CallParams<ApiSurface, 'alertclasses.update'>[0];

type ClassSetting = NonNullable<ClassesUpdate['classes']>[string];

type ClassLevel = NonNullable<ClassSetting['level']>;
type ClassPolicy = NonNullable<ClassSetting['policy']>;

/** A `Record` over each declared union, so a value the client adds or drops fails to compile. */
const DECLARED_LEVELS: Record<ClassLevel, true> = {
  INFO: true,
  NOTICE: true,
  WARNING: true,
  ERROR: true,
  CRITICAL: true,
  ALERT: true,
  EMERGENCY: true,
};

const DECLARED_POLICIES: Record<ClassPolicy, true> = {
  IMMEDIATELY: true,
  HOURLY: true,
  DAILY: true,
  NEVER: true,
};

/** `reset` excludes both of the others. */
interface ClassSetRequest {
  className: string;
  level?: ClassLevel;
  policy?: ClassPolicy;
  reset: boolean;
}

function declaredValue<T extends string>(
  key: string,
  value: unknown,
  declared: Record<T, true>,
): T | undefined {
  if (value === undefined) return undefined;
  // `Object.hasOwn`, not `in`, which would accept `constructor`.
  if (typeof value !== 'string' || !Object.hasOwn(declared, value)) {
    throw new Error(`"${key}" must be one of ${Object.keys(declared).join(', ')}`);
  }
  return value as T;
}

function parseClassSet(args: Record<string, unknown>): ClassSetRequest {
  const className = args['class'];
  if (typeof className !== 'string' || className === '') {
    throw new Error(
      '"class" is required and must be an alert class identifier, such as "ZpoolCapacityWarning"',
    );
  }
  const level = declaredValue('level', args['level'], DECLARED_LEVELS);
  const policy = declaredValue('policy', args['policy'], DECLARED_POLICIES);
  const reset = args['reset'];
  if (reset !== undefined && reset !== true) {
    throw new Error('"reset" takes only true; omit it to set a level or policy');
  }
  if (reset === true && (level !== undefined || policy !== undefined)) {
    throw new Error(
      '"reset" removes the class\'s stored setting, so it cannot be combined with "level" or "policy"',
    );
  }
  if (reset !== true && level === undefined && policy === undefined) {
    throw new Error('Nothing to change: pass "level", "policy", or "reset": true');
  }
  return { className, level, policy, reset: reset === true };
}

function requestedChange(request: ClassSetRequest): Record<string, string | boolean> {
  return {
    ...(request.level !== undefined ? { level: request.level } : {}),
    ...(request.policy !== undefined ? { policy: request.policy } : {}),
    ...(request.reset ? { reset: true } : {}),
  };
}

/**
 * The map to write: other entries exactly as sent, this class's changed or
 * removed. Unnamed fields of this class's entry are kept; a non-record entry is
 * replaced.
 */
function nextClassMap(
  stored: Record<string, unknown>,
  request: ClassSetRequest,
): Record<string, ClassSetting> {
  const next: Record<string, unknown> = {};
  for (const [name, setting] of Object.entries(stored)) {
    if (name !== request.className) next[name] = setting;
  }
  if (!request.reset) {
    next[request.className] = {
      ...(recordOrNull(stored[request.className]) ?? {}),
      ...(request.level !== undefined ? { level: request.level } : {}),
      ...(request.policy !== undefined ? { policy: request.policy } : {}),
    };
  }
  // Not narrowed: a field this file does not name must survive the write.
  return next as Record<string, ClassSetting>;
}

/** Shared by the plan step and `execute`, so the two send the same shape. */
function classUpdateParams(classes: Record<string, ClassSetting>): CallParams<ApiSurface, 'alertclasses.update'> {
  return [{ classes }];
}

function storedClassMap(config: unknown): Record<string, unknown> | null {
  return recordOrNull(recordOrNull(config)?.['classes']);
}

interface ClassState {
  /** Null where the map was not read. */
  stored: boolean | null;
  level: string | null;
  policy: string | null;
  proactive_support: boolean | null;
}

function classState(classes: Record<string, unknown> | null, name: string): ClassState {
  const stored = classes === null ? null : Object.hasOwn(classes, name);
  const setting = stored === true ? recordOrNull(classes?.[name]) : null;
  return {
    stored,
    level: textOrNull(setting?.['level']),
    policy: textOrNull(setting?.['policy']),
    proactive_support: booleanOrNull(setting?.['proactive_support']),
  };
}

interface ListedClass {
  title: string | null;
  category: string | null;
  defaultLevel: string | null;
}

/**
 * The class from the system's list, matched on `id`, or a refusal. An unreadable
 * list refuses too, or the name would reach approval unchecked.
 */
async function findAlertClass(ctx: ToolContext, name: string): Promise<ListedClass> {
  let categories: unknown;
  try {
    categories = await firstValueFrom(ctx.system.client.api.call('alert.list_categories'));
  } catch (reason) {
    throw new Error(
      `The system's alert classes could not be listed (alert.list_categories failed: ${errorText(reason)}), ` +
        `so "${name}" cannot be checked and nothing is planned`,
    );
  }
  if (Array.isArray(categories)) {
    for (const category of categories.map(recordOrNull)) {
      const classes = category?.['classes'];
      if (!Array.isArray(classes)) continue;
      const listed = classes.map(recordOrNull).find((held) => held !== null && held['id'] === name);
      if (listed !== undefined && listed !== null) {
        return {
          title: textOrNull(listed['title']),
          category: textOrNull(category?.['title']) ?? textOrNull(category?.['id']),
          defaultLevel: textOrNull(listed['level']),
        };
      }
    }
  }
  throw new Error(
    `No alert class "${name}" is listed on this system — the identifier is the one \`alerts_list\` ` +
      'reports as `klass` and `alert_settings` as `class`',
  );
}

function stateText(state: ClassState): string {
  if (state.stored === false) return 'it holds no stored setting, so it is at its defaults';
  return (
    `it is stored with level ${state.level ?? 'unset (the default)'}, ` +
    `policy ${state.policy ?? 'unset (the default)'}`
  );
}

function requestText(request: ClassSetRequest, state: ClassState): string {
  if (request.reset) {
    const support =
      state.proactive_support === null
        ? ''
        : ` This also removes its stored proactive_support setting (${state.proactive_support}).`;
    const noop =
      state.stored === false ? ' It holds no stored setting already, so this changes nothing for it and is not an error.' : '';
    return (
      ' This removes its stored setting, so its level and policy return to the defaults — the level ' +
      `this system lists for it, and the policy this API surface does not state.${support}${noop}`
    );
  }
  const parts = [
    ...(request.level !== undefined ? [`level ${request.level}`] : []),
    ...(request.policy !== undefined ? [`policy ${request.policy}`] : []),
  ];
  const already =
    (request.level === undefined || request.level === state.level) &&
    (request.policy === undefined || request.policy === state.policy);
  const kept = request.level === undefined ? ' Its level is kept as stored.' : request.policy === undefined ? ' Its policy is kept as stored.' : '';
  const never =
    request.policy === 'NEVER'
      ? ' POLICY NEVER SILENCES THIS CLASS: its alerts are still raised and `alerts_list` still reports ' +
        'them, but none is sent to any destination.'
      : '';
  return (
    ` This sets ${parts.join(' and ')}.${kept}` +
    `${already ? ' It already holds that, so this changes nothing for it and is not an error.' : ''}${never}`
  );
}

/** Always in the update step, because every write is of the whole map. */
const OVERWRITE =
  ' EVERY OTHER CLASS\'S STORED SETTING IS WRITTEN BACK AS THE READ ABOVE FINDS IT, IMMEDIATELY ' +
  'BEFORE THIS CALL, SO A CHANGE ANYONE ELSE MAKES TO ANOTHER CLASS BETWEEN THAT READ AND THIS ' +
  'WRITE IS OVERWRITTEN. The params shown were computed from the settings as read when this plan ' +
  'was made; the call sends them as that read finds them.';

const ALERT_CLASS_SET_GUIDANCE =
  '`class` is the class named and `requested` exactly what was passed. `before` is the ' +
  "class's stored setting as read immediately before the update and `after` as the update's " +
  'own response states it — never copied from the request. In each, `stored` is whether the ' +
  'map holds a setting for this class at all: false is a class at its defaults, and its other ' +
  'three fields are then null. `level`, `policy` and `proactive_support` are null where the ' +
  'stored setting names none, which is that field at its default and NOT unreadable versus ' +
  'set — a field stored in a shape this tool does not read is null too, and is not told ' +
  'apart. `after.stored` and the three beside it are ALL null where the response carried no ' +
  'map this tool could read. `confirmed` is true where the response holds what was asked — ' +
  'every field sent, or, for `reset`, no setting for the class; FALSE IS NOT A SUCCESS: the ' +
  'call did not reject and the class is not in the state that was asked for; and null is a ' +
  'response from which that could not be read.';

export const alertClassSet: MutatingTool = {
  name: 'alert_class_set',
  description:
    "Changes one alert class's severity `level` and/or notification `policy` on this TrueNAS " +
    "system, or removes that class's stored setting so it returns to its defaults. Two-phase: " +
    'called without a confirmation_token it returns a plan for user approval; called with one it ' +
    'sends the change. `class` is the middleware\'s class identifier — `ZpoolCapacityWarning`, ' +
    '`SMARTError` — the same one `alerts_list` reports as `klass` and `alert_settings` as ' +
    '`class`; a class the system does not list in `alert.list_categories` FAILS THE PLAN, and so ' +
    'does a list that could not be read. `level` is one of `INFO`, `NOTICE`, `WARNING`, `ERROR`, ' +
    '`CRITICAL`, `ALERT`, `EMERGENCY`, least severe first, and is the severity the class is ' +
    'raised at. `policy` is one of `IMMEDIATELY`, `HOURLY`, `DAILY`, `NEVER`, how often the class ' +
    'is sent; NEVER SILENCES THE CLASS — its alerts are still raised and `alerts_list` still ' +
    'reports them, but none is sent to any destination. `reset: true` removes the stored ' +
    'setting, including any stored `proactive_support`, and cannot be combined with the other ' +
    'two; at least one of the three is required. A level or policy not passed is kept as ' +
    'stored. THE WHOLE PER-CLASS MAP IS WRITTEN: the call reads every class\'s stored setting ' +
    'immediately before the update and writes all of them back with this one changed, because ' +
    'whether the update merges a partial map is not established — SO A CHANGE ANYONE ELSE MAKES ' +
    'TO ANOTHER CLASS BETWEEN THAT READ AND THE WRITE IS OVERWRITTEN, and the plan says so. A ' +
    'read that fails refuses the call before anything is sent. Whether a removed setting is ' +
    'honoured is not established either, which is what `confirmed` reports. Setting what the ' +
    'class already holds is not an error. It does not change alert destinations, dismiss ' +
    'alerts (`alerts_dismiss`) or set `proactive_support`. `destructiveness` is `reversible`: ' +
    'the plan names the stored setting, and setting it back restores the level and policy — ' +
    'BUT A RESET ALSO REMOVES A STORED `proactive_support`, WHICH NO TOOL HERE SETS BACK.',
  resultGuidance: ALERT_CLASS_SET_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      class: {
        type: 'string',
        minLength: 1,
        description: 'The alert class identifier, e.g. "ZpoolCapacityWarning", as `alerts_list` reports it in `klass`.',
      },
      level: {
        type: 'string',
        enum: Object.keys(DECLARED_LEVELS),
        description: 'The severity the class is raised at.',
      },
      policy: {
        type: 'string',
        enum: Object.keys(DECLARED_POLICIES),
        description: 'How often the class is sent. NEVER sends it nowhere.',
      },
      reset: {
        type: 'boolean',
        description: "Only true: removes the class's stored setting. Not combined with level or policy.",
      },
    },
    // "At least one of level, policy or reset" is enforced by the parse: some
    // hosts refuse a root-level combinator, taking down the whole catalog.
    required: ['class'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const request = parseClassSet(rawArgs);
    return { class: request.className, ...requestedChange(request) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const request = parseClassSet(rawArgs);
    const name = request.className;
    const listed = await findAlertClass(ctx, name);
    let classes: Record<string, unknown> | null;
    try {
      classes = storedClassMap(await firstValueFrom(ctx.system.client.api.call('alertclasses.config')));
    } catch (reason) {
      throw new Error(
        `The stored alert class settings could not be read (alertclasses.config failed: ${errorText(reason)}), ` +
          'and this tool writes them back whole, so nothing is planned',
      );
    }
    if (classes === null) {
      throw new Error(
        'alertclasses.config answered no per-class map this tool could read, and this tool writes the map ' +
          'back whole, so nothing is planned',
      );
    }
    const state = classState(classes, name);
    const none = '(the system reported none)';
    return [
      {
        method: 'alertclasses.config',
        params: [],
        description:
          "Read every alert class's stored setting, immediately before the update, so that every other " +
          'class is written back as it is stored. Changes nothing. If it fails, nothing is sent.',
      },
      {
        method: 'alertclasses.update',
        params: classUpdateParams(nextClassMap(classes, request)),
        description:
          `Change alert class "${name}" (${listed.title ?? none}; category ${listed.category ?? none}; ` +
          `the system lists its default level as ${listed.defaultLevel ?? none}). Now ${stateText(state)}.` +
          `${requestText(request, state)}${OVERWRITE}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const request = parseClassSet(rawArgs);
    const name = request.className;
    let classes: Record<string, unknown> | null;
    try {
      classes = storedClassMap(await firstValueFrom(ctx.system.client.api.call('alertclasses.config')));
    } catch (reason) {
      throw new Error(
        `The stored alert class settings could not be read (alertclasses.config failed: ${errorText(reason)}), ` +
          'so nothing was sent: this tool writes every class back whole',
      );
    }
    if (classes === null) {
      throw new Error(
        'alertclasses.config answered no per-class map this tool could read, so nothing was sent: this ' +
          'tool writes every class back whole',
      );
    }
    const before = classState(classes, name);
    const updated: unknown = await firstValueFrom(
      ctx.system.client.api.call('alertclasses.update', classUpdateParams(nextClassMap(classes, request))),
    );
    // The outcome is read off the map the update answers with, never echoed
    // from the request.
    const after = classState(storedClassMap(updated), name);
    let confirmed: boolean | null;
    if (after.stored === null) {
      confirmed = null;
    } else if (request.reset) {
      confirmed = !after.stored;
    } else if (!after.stored) {
      confirmed = false;
    } else {
      confirmed = agreement(
        {
          ...(request.level !== undefined ? { level: request.level } : {}),
          ...(request.policy !== undefined ? { policy: request.policy } : {}),
        },
        { level: after.level, policy: after.policy },
      );
    }
    return { class: name, requested: requestedChange(request), before, after, confirmed };
  },
};
