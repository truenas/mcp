import type { CallParams, JobParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, MutatingTool, PlanStep, ReadOnlyTool, ToolContext } from '@/catalog/tool';
import {
  booleanOrNull,
  errorText,
  optionalCaution,
  textOrNull,
  WATCH_ERROR_GUIDANCE,
  watchJob,
  WatchedJob,
} from '@/tools/common';

/**
 * Services family: whether each service runs now and whether it starts at
 * boot. Those are independent facts, reported apart and each moved by its own
 * tool. Service names are the middleware's own (`cifs`, `iscsitarget`) and are
 * never translated: a mapping would be a second vocabulary to keep in step.
 */

interface ServiceStatus {
  service: string | null;
  start_on_boot: boolean | null;
  state: string | null;
}

type ServiceEntry = ApiSurface['call']['service.query']['entity'];

/** The one reading of a service row, shared by every tool here so their state words agree. */
function serviceStatusOf(entry: ServiceEntry): ServiceStatus {
  return {
    service: textOrNull(entry.service),
    start_on_boot: booleanOrNull(entry.enable),
    state: textOrNull(entry.state),
  };
}

export const servicesStatus: ReadOnlyTool = {
  name: 'services_status',
  description:
    'Every service on a TrueNAS system, whether it is set to start at boot, ' +
    'and what state it is in right now. This is what says whether the daemon ' +
    'behind a configured share, export or target is actually up: `shares_list` ' +
    'and `iscsi_list` report what is configured, and neither reports whether ' +
    'anything is serving it. `service` IS THE MIDDLEWARE\'S OWN INTERNAL NAME ' +
    'FOR THE SERVICE, NOT THE NAME THE WEB UI SHOWS — SMB is `cifs` and iSCSI ' +
    'is `iscsitarget`, and NFS, SSH and the rest read `nfs`, `ssh` and so on. ' +
    'The names are reported exactly as the system spells them and are not ' +
    'translated, so match on the internal name rather than on the protocol as ' +
    'a person would say it. `service` is null where the system reported no ' +
    'name this tool could read, and such a row cannot be matched to a protocol ' +
    'from here. `start_on_boot` is the service\'s `enable` setting: true means ' +
    'the system is configured to start it at boot, false means it is not. IT ' +
    'IS NOT WHETHER THE SERVICE IS RUNNING. `state` is that — the run state ' +
    'the system reported, as the word the system itself used. `RUNNING` and ' +
    '`STOPPED` are the two words seen in practice, but THE SET IS NOT CLOSED: ' +
    'any other value is reported verbatim rather than coerced into one of ' +
    'those two, and a word not listed here means the system said something ' +
    'this tool has no reading of, not that the service is stopped. THE TWO ' +
    'FIELDS ARE INDEPENDENT AND THE MISMATCH IS THE POINT. `start_on_boot` ' +
    'true with a `state` that is not `RUNNING` is a service that is supposed ' +
    'to be up and is not, which is the finding worth acting on; ' +
    '`start_on_boot` false with `STOPPED` is just a service nobody turned on. ' +
    'Both fields are null where the system reported no value this tool could ' +
    'read, which is never the same as a service configured not to start or ' +
    'one that is not running — a null is a row to look at directly, not an ' +
    'answer about the service. AN EMPTY LIST IS A SYSTEM THAT REPORTED NO ' +
    'SERVICES AT ALL, not a failure to read them: a read that fails raises ' +
    'rather than returning nothing. This tool does not say WHY a service is ' +
    'not running, does not report its process ids, and does not report its ' +
    'configuration — `smb.config`, `nfs.config` and the like are a different ' +
    'question and are not read here. THIS TOOL CHANGES NOTHING: ' +
    '`service_control` is what starts, stops or restarts a service, and it ' +
    'takes the `service` name exactly as reported here, and it does not move ' +
    '`start_on_boot`. `service_set_start_on_boot` is what changes whether a ' +
    'service starts at boot, takes the same name, and does not start or stop ' +
    'it. NO field ' +
    'beyond the three named here is returned, whatever a later TrueNAS ' +
    'release adds to a service record.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const services = await firstValueFrom(system.client.api.query('service.query'));
    return services.map(serviceStatusOf);
  },
};

/*
 * `service_control`: one tool over `service.control(verb, service)`, a JOB
 * method (`service.start`/`stop`/`restart` do not exist on this surface). The
 * verbs differ only in one enum value, so they are not three tools. `RELOAD` is
 * not offered: it leaves the service running and its effect per service is not
 * stated on the surface.
 *
 * The state is read before the call and when the watch ends; nothing branches
 * on either read, because the confirmation token binds the arguments, not what
 * was read. The only refusal is plan-time: the service must exist.
 */

const SERVICE_NAMES_FROM =
  "the names are the middleware's own internal ones, as `services_status` reports them in its " +
  '`service` field — SMB is `cifs` and iSCSI is `iscsitarget`, and nothing here translates them';

/** Typed off the JOB directory, which `CallParams` cannot name. */
type ServiceControlParams = JobParams<ApiSurface, 'service.control'>;

type ServiceControlVerb = ServiceControlParams[0];

/** `satisfies`, so a client release dropping one of these fails to compile. */
const CONTROL_VERBS = ['START', 'STOP', 'RESTART'] as const satisfies readonly ServiceControlVerb[];

type ControlVerb = (typeof CONTROL_VERBS)[number];

/** What each verb aims at; the state set is not closed, so any other word has not reached it. */
const EXPECTED_STATE: Record<ControlVerb, string> = {
  START: 'RUNNING',
  STOP: 'STOPPED',
  RESTART: 'RUNNING',
};

const CONTROL_SUMMARY_VERBS: Record<ControlVerb, string> = {
  START: 'Start',
  STOP: 'Stop',
  RESTART: 'Restart',
};

/**
 * The third `ServiceOptions` param is not sent, so the middleware's defaults
 * apply; its `timeout` has no stated unit.
 */
function serviceControlParams(args: ServiceControlArgs): ServiceControlParams {
  return [args.verb, args.service];
}

const SERVICE_CONTROL_WATCH_MS = 30_000;

const SERVICE_CONTROL_WATCH_SECONDS = SERVICE_CONTROL_WATCH_MS / 1000;

interface ServiceControlArgs {
  service: string;
  verb: ControlVerb;
}

function isControlVerb(value: string): value is ControlVerb {
  return (CONTROL_VERBS as readonly string[]).includes(value);
}

/** The verb is matched exactly, not case-folded. */
function parseServiceControlArgs(args: Record<string, unknown>): ServiceControlArgs {
  const service = args['service'];
  if (typeof service !== 'string' || service.length === 0) {
    throw new Error(`"service" is required and must be the name of a service — ${SERVICE_NAMES_FROM}`);
  }
  const verb = args['verb'];
  if (typeof verb !== 'string' || !isControlVerb(verb)) {
    throw new Error(
      `"verb" is required and must be one of ${CONTROL_VERBS.join(', ')}. The middleware also ` +
        'defines RELOAD and this tool does not offer it: a reload leaves the service running and ' +
        'is not a start, a stop or a restart.',
    );
  }
  return { service, verb };
}

interface ServiceReading {
  listed: boolean;
  state: string | null;
  start_on_boot: boolean | null;
  /** Every name listed, to refuse an unmatched name with the ones that would work. */
  names: string[];
}

/**
 * The params the read actually sends: `api.query` dispatches
 * `[filters ?? [], options ?? {}]`, so the plan step shows both.
 */
export function serviceReadParams(): unknown {
  return [[], {}];
}

/**
 * Unfiltered (a few dozen rows), so no dropped filter can mislead. The match
 * is exact: a fuzzy match could stop the wrong daemon.
 */
async function readService(ctx: ToolContext, name: string): Promise<ServiceReading> {
  const rows = await firstValueFrom(ctx.system.client.api.query('service.query'));
  const statuses = rows.map(serviceStatusOf);
  const match = statuses.find((row) => row.service === name);
  return {
    listed: match !== undefined,
    state: match?.state ?? null,
    start_on_boot: match?.start_on_boot ?? null,
    names: statuses
      .map((row) => row.service)
      .filter((service): service is string => service !== null),
  };
}

export interface ServiceAttempt {
  reading: ServiceReading | null;
  error: string | null;
}

/**
 * A read made in `execute`, its failure caught: failing before the call would
 * waste an approval, and failing after it would report a landed mutation as
 * failed.
 */
export async function attemptService(ctx: ToolContext, name: string): Promise<ServiceAttempt> {
  try {
    return { reading: await readService(ctx, name), error: null };
  } catch (reason) {
    return { reading: null, error: errorText(reason) };
  }
}

export type ServiceLookup = 'FOUND' | 'NOT_FOUND' | 'UNREADABLE';

export function serviceLookupOf(attempt: ServiceAttempt): ServiceLookup {
  if (attempt.error !== null) return 'UNREADABLE';
  return attempt.reading !== null && attempt.reading.listed ? 'FOUND' : 'NOT_FOUND';
}

function missingServiceError(name: string, names: string[]): string {
  return (
    `No service named "${name}" on this system. ` +
    (names.length === 0
      ? 'This system listed no services at all, so there is nothing here to name — read ' +
        '`services_status` to see what it reports.'
      : `The names that would have worked are: ${names.join(', ')}. ${SERVICE_NAMES_FROM}.`)
  );
}

function serviceStateSentence(reading: ServiceReading): string {
  if (reading.state === null) {
    return (
      'The state it is in could not be read when this plan was made, so what this call changes ' +
      'is NOT established here.'
    );
  }
  return (
    `Its state read as \`${reading.state}\` when this plan was made. THAT READING IS FROM PLAN ` +
    'TIME AND IS NOT RE-CHECKED when the call runs.'
  );
}

/**
 * Already in the target state is not refused. The sentence must not predict
 * `previously_state` or `changed`: both are read at execute time. Whether the
 * middleware no-ops or rejects such a call is unknown, so it is stated
 * `(unconfirmed)` rather than refused or promised.
 */
function alreadyInStateSentence(args: ServiceControlArgs, reading: ServiceReading): string {
  if (args.verb === 'RESTART' || reading.state !== EXPECTED_STATE[args.verb]) return '';
  return (
    ` IT ALREADY READ AS \`${reading.state}\` WHEN THIS PLAN WAS MADE, which is the state this ` +
    'verb aims at. THIS PLAN DOES NOT REFUSE THAT: a service already in the state asked for is ' +
    'not an error here. WHAT THE RESULT WILL SAY IS NOT PREDICTED FROM THE READING ABOVE: ' +
    '`previously_state` is a FRESH read made immediately before the call rather than this ' +
    'plan-time one, and `changed` compares it with the state read when the watch ends — so ' +
    'neither is settled here, and a service someone moves between this plan and its confirmation ' +
    'is reported as it is then. Whether the middleware treats a call against a service already ' +
    'in the requested state as a no-op or rejects it is (unconfirmed) here: it was not read off ' +
    'a live system and this API surface does not say.'
  );
}

/** Says the boot setting is untouched, since silence would read as "both were dealt with". */
function bootSettingSentence(reading: ServiceReading): string {
  if (reading.start_on_boot === null) {
    return (
      'Whether this service is set to start at boot could not be read, and THIS CALL DOES NOT ' +
      'CHANGE IT EITHER WAY — `service_set_start_on_boot` is what does.'
    );
  }
  return reading.start_on_boot
    ? 'This service IS set to start at boot, and THIS CALL DOES NOT CHANGE THAT: stopping it now ' +
        'leaves it configured to come back at the next boot. `service_set_start_on_boot` is what ' +
        'changes that setting.'
    : 'This service is NOT set to start at boot, and THIS CALL DOES NOT CHANGE THAT: starting it ' +
        'now does not make it survive a reboot. `service_set_start_on_boot` is what sets that.';
}

function controlEffectSentence(verb: ControlVerb): string {
  if (verb === 'START') {
    return (
      'Starting a service interrupts nothing that is already running; what it can do is expose a ' +
      'share, export or target to the network that was not reachable a moment ago.'
    );
  }
  const interrupted =
    'EVERY CLIENT CONNECTED THROUGH THIS SERVICE IS DISCONNECTED — an SMB or NFS session, an ' +
    'iSCSI or NVMe-oF initiator, an SSH login, a transfer in flight. What that costs is the ' +
    "client's to say and not this system's: an interrupted write can leave a file half written " +
    'on the far side, and NOTHING HERE RECOVERS THAT.';
  return verb === 'STOP'
    ? `STOPPING THIS SERVICE TAKES IT OFF THE NETWORK. ${interrupted}`
    : `A RESTART STOPS THE SERVICE AND STARTS IT AGAIN, so it is not a reload and not a pause. ` +
        `${interrupted} The service is expected back up afterwards, which is what makes this a ` +
        'restart rather than a stop — but the stop half happens first and happens whatever the ' +
        'start half then does.';
}

/**
 * One step for the read made on both sides of the call, saying so. The second
 * read is when the watch ends, not when the operation does.
 */
function serviceReadStep(name: string, seconds: number): PlanStep {
  return {
    method: 'service.query',
    params: serviceReadParams(),
    description:
      `Read the services this system reports, to report the state "${name}" was in before this ` +
      'call. Changes nothing, and reads every service rather than filtering for one. THIS SAME ' +
      `READ IS MADE AGAIN WHEN THE WATCH BELOW ENDS — UP TO ${seconds} SECONDS AFTER THIS CALL ` +
      'IS MADE, AND NOT WHEN THE OPERATION FINISHES — to report the state reached by then. It is ' +
      'listed once because it is one call made twice.',
    summary: `Check the ${serviceLabel(name)} service's state before and after`,
    kind: 'check',
  };
}

/** Web UI names for a plan `summary`; any other service keeps the middleware's name. */
const SERVICE_LABELS: Record<string, string> = {
  cifs: 'SMB',
  nfs: 'NFS',
  iscsitarget: 'iSCSI',
  nvmet: 'NVMe-oF',
  ssh: 'SSH',
  ftp: 'FTP',
  ups: 'UPS',
  snmp: 'SNMP',
};

function serviceLabel(name: string): string {
  return Object.hasOwn(SERVICE_LABELS, name) ? SERVICE_LABELS[name] : name;
}

function controlCaution(args: ServiceControlArgs, reading: ServiceReading): string | undefined {
  const label = serviceLabel(args.service);
  if (args.verb === 'START') {
    return reading.start_on_boot === false
      ? "It won't start again after a reboot unless start-on-boot is on"
      : undefined;
  }
  if (args.verb === 'STOP' && reading.state === 'STOPPED') return undefined;
  const disconnects = `Disconnects everyone using the ${label} service`;
  return args.verb === 'STOP' && reading.start_on_boot === true
    ? `${disconnects}, and it starts again at the next boot`
    : disconnects;
}

function serviceWatchSentence(seconds: number): string {
  return (
    'This starts a background job; the job is then followed through the ' +
    "client's own tracking, which reads `core.get_jobs` and changes nothing, " +
    `for at most ${seconds} seconds. The operation continues after that whether ` +
    'or not it has finished.'
  );
}

/**
 * This family's own success vocabulary, passed to {@link watchJob}. An
 * unrecognised terminal state is never read as success.
 */
export const SERVICE_JOB_SUCCESS_STATES = new Set(['SUCCESS', 'FINISHED']);

/**
 * `service.control` declares `response: boolean`, read through `extra` only
 * where the job ended.
 */
type WatchedServiceJob = WatchedJob & { control_result: boolean | null };

/**
 * The error thrown after the call where the job ended and the service was read
 * in a state other than the one asked for; null otherwise. Narrow on purpose:
 * a watch that ran out, a read that failed or found nothing, and an unreadable
 * state are not failures. The message keeps the job id and error, since
 * throwing discards the result. Whether `service.query` reflects the new state
 * the moment the job ends is (unconfirmed).
 */
function reachedStateFailure(
  args: ServiceControlArgs,
  job: WatchedServiceJob,
  resulting: ServiceAttempt,
): string | null {
  const state = resulting.reading?.state ?? null;
  const expected = EXPECTED_STATE[args.verb];
  if (!job.ended || serviceLookupOf(resulting) !== 'FOUND' || state === null) return null;
  if (state === expected) return null;
  return (
    `The ${args.verb} of "${args.service}" on this system finished and the service did NOT reach ` +
    `\`${expected}\`: it is in \`${state}\` instead. The call was made and the job ended in ` +
    // Never null: `ended` implies a state was read.
    `state \`${job.job_state}\`` +
    (job.job_id === null ? '' : `, job id ${job.job_id}`) +
    '. ' +
    (job.error === null ? '' : `The job recorded: ${job.error}. `) +
    (job.control_result === null
      ? ''
      : `The middleware answered \`${String(job.control_result)}\` for the control itself. `) +
    'Read `services_status` for what this system says about the service now.'
  );
}

export const serviceControl: MutatingTool = {
  name: 'service_control',
  description:
    'Starts, stops or restarts one service on a TrueNAS system, and reports ' +
    'the state the service ended in. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it ' +
    'starts the operation. `service` IS THE MIDDLEWARE\'S OWN INTERNAL NAME FOR ' +
    'THE SERVICE, NOT THE NAME THE WEB UI SHOWS — SMB is `cifs` and iSCSI is ' +
    '`iscsitarget` — and is taken exactly as `services_status` reports it in ' +
    'its `service` field, with no translation and no fuzzy matching. PLANNING ' +
    'AGAINST A NAME NO SERVICE HAS FAILS, NAMING IT AND LISTING THE NAMES THAT ' +
    'WOULD HAVE WORKED, so an approved plan is always about a service that ' +
    'existed when it was made. `verb` is `START`, `STOP` or `RESTART`. THE ' +
    'MIDDLEWARE ALSO DEFINES `RELOAD` AND THIS TOOL DOES NOT OFFER IT: a reload ' +
    'leaves the service running and re-reads its configuration, which is not a ' +
    'start, a stop or a restart, and NOTHING IN THIS CATALOG RELOADS A SERVICE. ' +
    'A SERVICE ALREADY IN THE STATE THE VERB AIMS AT IS NOT AN ERROR HERE: ' +
    'starting a running service or stopping a stopped one is planned and made ' +
    'like any other call, and the result says it was already there through ' +
    '`previously_state` and a `changed` of false. Whether the MIDDLEWARE treats ' +
    'such a call as a no-op or rejects it is (unconfirmed) here — it was not ' +
    'read off a live system and this API surface does not say. STOPPING OR ' +
    'RESTARTING A SERVICE DISCONNECTS EVERY CLIENT USING IT: an SMB or NFS ' +
    'session, an iSCSI or NVMe-oF initiator, an SSH login, a transfer in ' +
    'flight. An interrupted write can leave a file half written on the far ' +
    'side and NOTHING HERE RECOVERS THAT. THIS TOOL DOES NOT CHANGE WHETHER A ' +
    'SERVICE STARTS AT BOOT: starting a service that is not set to start at ' +
    'boot does not make it survive a reboot, and stopping one that is leaves ' +
    'it configured to come back. `services_status` is where that setting is ' +
    'read and `service_set_start_on_boot` is what changes it. THE RESULT IS ABOUT THE ' +
    'JOB THIS CALL STARTED, AND "STARTED" IS NOT "DONE". Stopping a service ' +
    'waits on clients and on the daemon itself, so this tool WATCHES THE JOB ' +
    'FOR AT MOST `watched_seconds` AND THEN RETURNS WHATEVER IT HAS, leaving ' +
    'the operation going. It never waits for it to finish. THE WATCH ALSO ENDS ' +
    'IF FOLLOWING THE JOB FAILS — a dropped connection, a failed read of the ' +
    'job list — and that is reported as what was established rather than as the ' +
    'operation having failed, since it was already under way. A failure BEFORE ' +
    'anything was seen of the job fails this call instead, and even then MAY ' +
    'STILL HAVE STARTED THE OPERATION: read `services_status` rather than ' +
    'assuming nothing happened. THE STATES ARE READ BACK FROM THE SYSTEM RATHER ' +
    'THAN INFERRED FROM THE CALL BEING ACCEPTED: this tool reads `service.query` ' +
    'immediately before the call and again when the watch ends, and both ' +
    'readings are the same `state` word `services_status` reports. ' +
    '`previously_state` and `resulting_state` are those two readings. ' +
    '`resulting_state` IS READ WHEN THE WATCH ENDS AND NOT WHEN THE OPERATION ' +
    'DOES, so on a service still starting or stopping it is the state part-way ' +
    'through and not the state it settles in. `expected_state` is the word this ' +
    'verb aims at — `RUNNING` for `START` and `RESTART`, `STOPPED` for `STOP`. ' +
    'IF THE JOB ENDED AND THE SERVICE WAS READ IN SOME OTHER STATE, THIS TOOL ' +
    'FAILS WITH AN ERROR NAMING THAT STATE rather than returning a result — so ' +
    'a result in hand whose `resulting_state` is not `expected_state` means the ' +
    'watch ended before the job did, or the state could not be read. THAT ' +
    'ERROR DOES NOT MEAN NOTHING HAPPENED: the call was made and the operation ' +
    'ran. WHETHER `service.query` REPORTS THE NEW STATE THE MOMENT THE JOB ENDS ' +
    'IS (unconfirmed) HERE — it was not read off a live system and this API ' +
    'surface does not say — so a daemon still tearing down when its job reported ' +
    'success would be read as not having reached the state asked for. ' +
    '`changed` IS THE TWO `state` READINGS COMPARED AND NOTHING ELSE, and ' +
    'is NULL WHERE EITHER READING IS, WHICH IS NOT "NOTHING CHANGED". A ' +
    '`changed: false` ACROSS A RESTART IS THE ORDINARY ANSWER FOR A SUCCESSFUL ' +
    'ONE, since a service that was running and is running again read the same ' +
    'both times — it is NOT a statement about whether the service was ' +
    'restarted. `previous_lookup` and `resulting_lookup` say what each read ' +
    'did: `FOUND` is a read that named this service, `NOT_FOUND` a read that ' +
    'completed and listed no service under this name, `UNREADABLE` a read that ' +
    'failed — with `previous_read_error` and `resulting_read_error` naming why ' +
    'and null otherwise. A `FOUND` beside a null state is a fourth case those ' +
    'three words do not separate: the service was listed and reported no state ' +
    'this tool could read. THE CALL IS MADE IN ALL OF THOSE CASES AND NOTHING ' +
    'BRANCHES ON EITHER READ, because what runs must be what was approved — and ' +
    'a read that failed after the call is not a failed call. `control_result` ' +
    'is the boolean the middleware answers the control itself with, REPORTED ' +
    'ONLY WHERE `ended` IS TRUE and null everywhere else — and null too where ' +
    'the job ended and what it carried was not a boolean this tool could read, ' +
    'which is not the middleware having answered false. IT IS NOT WHERE THE ' +
    'OUTCOME COMES FROM: the state above is, and a `control_result` of false ' +
    'beside a `resulting_state` that IS `expected_state` is the two disagreeing ' +
    'rather than one of them being the answer. `ended` is whether the job was ' +
    'ESTABLISHED to have reached a state it will not move out of. TRUE MEANS ' +
    'THE JOB IS OVER. FALSE MEANS NOTHING WAS ESTABLISHED AND IS NOT ONE ' +
    'ANSWER — the operation is still going, or the watch was cut short by ' +
    'either of the failures above, or the job reached a state the system does ' +
    'not treat as ending a run, or the job reported a state this tool could not ' +
    'read, or no job was seen at all. `job_state` and `job_id` narrow that and ' +
    'DO NOT PARTITION IT. IN NONE OF THEM HAS ANYTHING FAILED. `succeeded` is ' +
    'true where the job ENDED in a state this catalog reads as success, false ' +
    'where it ENDED in any other state, and NULL WHERE NOTHING ESTABLISHED IT — ' +
    'which is every case where `ended` is false. A null `succeeded` IS NEITHER ' +
    'A FAILURE NOR A SUCCESS. NO STATE THIS CATALOG DOES NOT KNOW IS EVER READ ' +
    'AS A SUCCESS; `SUCCESS` and `FINISHED` are the two it counts. `job_state` ' +
    'is the state the system last reported, passed through as it spelled it. ' +
    '`error` is the text the job recorded and is null where it recorded none. ' +
    '`finished_at` is when the job ended, as an ISO 8601 UTC timestamp, ' +
    'REPORTED ONLY WHERE `ended` IS TRUE and null everywhere else even if the ' +
    'job record carries a time. `job_id` is the job\'s numeric identity, TAKEN ' +
    'FROM THE JOB EVENT THAT NAMED THIS REQUEST rather than from anything read ' +
    'about the job afterwards, so it is reported even where the watch ' +
    'established nothing else; it is null where no such event was seen within ' +
    'the watch, and also where one was seen and the id it carried was not a ' +
    'number this tool could read. NEITHER MEANS THE OPERATION DID NOT START. ' +
    '`watched_seconds` is the CEILING that applied, not how long the watch ' +
    'actually lasted. THIS TOOL CANNOT STOP A RUNNING JOB once it has started ' +
    'one, cannot reload a service, cannot change a service\'s configuration ' +
    '(`smb.config` and the like are in no tool here), does not change whether ' +
    'one starts at boot, and does not touch applications or containers, whose ' +
    'lifecycle is a different surface entirely.',
  resultGuidance: WATCH_ERROR_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      service: {
        type: 'string',
        description:
          "The service's name as `services_status` reports it in its `service` " +
          'field, on the system being targeted — the middleware\'s own internal ' +
          'name (`cifs` for SMB, `iscsitarget` for iSCSI), not the web UI label.',
      },
      verb: {
        type: 'string',
        enum: [...CONTROL_VERBS],
        description:
          'What to do to it: `START`, `STOP` or `RESTART`. `RELOAD` is not ' +
          'offered by this tool.',
      },
    },
    required: ['service', 'verb'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // The operation is reversible; the interrupted client sessions are not, and
  // the description and plan carry that account.
  destructiveness: 'reversible',
  // Stopping or restarting a service interrupts its clients.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const args = parseServiceControlArgs(rawArgs);
    return { service: args.service, verb: args.verb };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseServiceControlArgs(rawArgs);
    const reading = await readService(ctx, args.service);
    if (!reading.listed) throw new Error(missingServiceError(args.service, reading.names));
    return [
      serviceReadStep(args.service, SERVICE_CONTROL_WATCH_SECONDS),
      {
        method: 'service.control',
        params: serviceControlParams(args),
        description:
          `${args.verb} the service "${args.service}" on this system. ` +
          `${serviceStateSentence(reading)}${alreadyInStateSentence(args, reading)} ` +
          `${controlEffectSentence(args.verb)} ${bootSettingSentence(reading)} ` +
          serviceWatchSentence(SERVICE_CONTROL_WATCH_SECONDS),
        summary: `${CONTROL_SUMMARY_VERBS[args.verb]} the ${serviceLabel(args.service)} service`,
        ...optionalCaution(controlCaution(args, reading)),
        kind: 'change',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseServiceControlArgs(rawArgs);
    const previous = await attemptService(ctx, args.service);
    const api = ctx.system.client.api;
    const job: WatchedServiceJob = await watchJob(
      api,
      api.callAndGetJobId('service.control', serviceControlParams(args)),
      {
        watchMs: SERVICE_CONTROL_WATCH_MS,
        successStates: SERVICE_JOB_SUCCESS_STATES,
        extra: (record, ended) => ({
          control_result: ended ? booleanOrNull(record?.['result']) : null,
        }),
      },
    );
    // Read when the watch ends, which is not necessarily when the operation does.
    const resulting = await attemptService(ctx, args.service);
    const failure = reachedStateFailure(args, job, resulting);
    if (failure !== null) throw new Error(failure);
    const previouslyState = previous.reading?.state ?? null;
    const resultingState = resulting.reading?.state ?? null;
    return {
      service: args.service,
      verb: args.verb,
      expected_state: EXPECTED_STATE[args.verb],
      previous_lookup: serviceLookupOf(previous),
      previous_read_error: previous.error,
      previously_state: previouslyState,
      resulting_lookup: serviceLookupOf(resulting),
      resulting_read_error: resulting.error,
      resulting_state: resultingState,
      changed:
        previouslyState === null || resultingState === null
          ? null
          : previouslyState !== resultingState,
      watched_seconds: SERVICE_CONTROL_WATCH_SECONDS,
      ...job,
    };
  },
};

/*
 * `service_set_start_on_boot`: `service.update(name, { enable })`. The method
 * answers the row id, not the updated row, so `switchOutcome` does not fit and
 * `service.query` is read on both sides instead. The run state is reported on
 * both sides too, so a caller can see the call did not start or stop it.
 */

interface StartOnBootArgs {
  service: string;
  start_on_boot: boolean;
}

/** No toggle: its effect would depend on a reading the token does not bind. */
function parseStartOnBootArgs(args: Record<string, unknown>): StartOnBootArgs {
  const service = args['service'];
  if (typeof service !== 'string' || service.length === 0) {
    throw new Error(`"service" is required and must be the name of a service — ${SERVICE_NAMES_FROM}`);
  }
  const startOnBoot = args['start_on_boot'];
  if (typeof startOnBoot !== 'boolean') {
    throw new Error('"start_on_boot" is required and must be true or false — this is not a toggle.');
  }
  return { service, start_on_boot: startOnBoot };
}

function startOnBootParams(args: StartOnBootArgs): CallParams<ApiSurface, 'service.update'> {
  return [args.service, { enable: args.start_on_boot }];
}

function bootWords(startOnBoot: boolean): string {
  return startOnBoot ? 'set to start at boot' : 'not set to start at boot';
}

/** Says what the call does, never what the result will hold: both readings are made at execute time. */
function startOnBootSentence(current: boolean | null, wanted: boolean): string {
  if (current === null) {
    return (
      'Whether it is set to start at boot could not be read when this plan was made, so this may ' +
      'change nothing.'
    );
  }
  if (current === wanted) {
    return (
      `It already read as ${bootWords(current)} when this plan was made. That is not an error ` +
      'here and the call is still made.'
    );
  }
  return `It read as ${bootWords(current)} when this plan was made, and this call changes that.`;
}

function runNowSentence(reading: ServiceReading): string {
  const now =
    reading.state === null
      ? 'Its run state could not be read when this plan was made.'
      : `It read as \`${reading.state}\` when this plan was made.`;
  return (
    'THIS DOES NOT START OR STOP THE SERVICE NOW: the setting takes effect at the next boot, and ' +
    `\`enable\` is the only field sent. ${now} \`service_control\` is what starts or stops it now.`
  );
}

/** One step for the read made on both sides of the call, saying so. */
function startOnBootReadStep(name: string): PlanStep {
  return {
    method: 'service.query',
    params: serviceReadParams(),
    description:
      `Read the services this system reports, to report whether "${name}" was set to start at ` +
      'boot, and its run state, before this call. Changes nothing, and reads every service rather ' +
      'than filtering for one. THIS SAME READ IS MADE AGAIN IMMEDIATELY AFTER THE CALL, to report ' +
      'the setting and the run state as the system then holds them. It is listed once because it ' +
      'is one call made twice.',
    summary: `Check the ${serviceLabel(name)} service's boot setting before and after`,
    kind: 'check',
  };
}

function startOnBootCaution(args: StartOnBootArgs, reading: ServiceReading): string | undefined {
  const label = serviceLabel(args.service);
  const wanted = args.start_on_boot;
  if (wanted && reading.state !== 'RUNNING') return `Doesn't start the ${label} service now, only at the next boot`;
  if (!wanted && reading.state !== 'STOPPED') return `Doesn't stop the ${label} service now`;
  return undefined;
}

function comparedOrNull<T>(before: T | null, after: T | null): boolean | null {
  return before === null || after === null ? null : before !== after;
}

const SERVICE_SET_START_ON_BOOT_GUIDANCE =
  'THE SETTING IS READ BACK FROM THE SYSTEM RATHER THAN INFERRED FROM THE ' +
  'CALL BEING ACCEPTED: the method answers the service\'s row id and nothing ' +
  'about the setting, so this tool reads `service.query` immediately before ' +
  'the call and again immediately after it. `requested_start_on_boot` is what ' +
  'was asked for. `previously_start_on_boot` and `resulting_start_on_boot` ' +
  'are the two readings of the setting, and `previously_state` and ' +
  '`resulting_state` the two readings of the run state, as the same words ' +
  '`services_status` reports. `changed` compares the two setting readings and ' +
  '`state_changed` the two run states; each is NULL WHERE EITHER OF ITS ' +
  'READINGS IS, WHICH IS NOT "NOTHING CHANGED". `confirmed` is whether ' +
  '`resulting_start_on_boot` is what was asked for, null where it could not ' +
  'be read, and `confirmed: false` IS NOT A SUCCESS: the call did not reject ' +
  'and the setting is not what was asked. `previous_lookup` and ' +
  '`resulting_lookup` say what each read did: `FOUND` is a read that named ' +
  'this service, `NOT_FOUND` a read that completed and listed no service ' +
  'under this name, `UNREADABLE` a read that failed — with ' +
  '`previous_read_error` and `resulting_read_error` naming why and null ' +
  'otherwise. A `FOUND` beside a null setting or state is a fourth case those ' +
  'three words do not separate: the service was listed and reported no value ' +
  'this tool could read. THE CALL IS MADE IN ALL OF THOSE CASES AND NOTHING ' +
  'BRANCHES ON EITHER READ, and a read that failed after the call is not a ' +
  'failed call. NO field beyond the ones named here is returned.';

export const serviceSetStartOnBoot: MutatingTool = {
  name: 'service_set_start_on_boot',
  description:
    'Sets whether one service on a TrueNAS system starts at boot, and reports ' +
    'the setting as the system holds it afterwards. Two-phase: called without ' +
    'a confirmation_token it returns a plan for user approval; called with one ' +
    'it sends the change. `service` IS THE MIDDLEWARE\'S OWN INTERNAL NAME FOR ' +
    'THE SERVICE, NOT THE NAME THE WEB UI SHOWS — SMB is `cifs` and iSCSI is ' +
    '`iscsitarget` — and is taken exactly as `services_status` reports it in ' +
    'its `service` field, with no translation and no fuzzy matching. PLANNING ' +
    'AGAINST A NAME NO SERVICE HAS FAILS, NAMING IT AND LISTING THE NAMES THAT ' +
    'WOULD HAVE WORKED. `start_on_boot` is the setting to move it to, true or ' +
    'false, and is required: there is no toggle. It is the field ' +
    '`services_status` reports as `start_on_boot`, which the middleware calls ' +
    '`enable`, and that is the ONLY field sent. THIS DOES NOT START OR STOP THE ' +
    'SERVICE NOW: turning the setting on leaves a stopped service stopped until ' +
    'the next boot, and turning it off leaves a running one running. ' +
    '`service_control` is what starts or stops it now, and a share that has to ' +
    'be reachable both now and after a reboot needs both. A SERVICE ALREADY SET ' +
    'THE WAY ASKED IS NOT AN ERROR: the call is planned and made like any ' +
    'other, and the result says it was already there. `destructiveness` is ' +
    '`reversible`: the same call with `start_on_boot` flipped puts it back. ' +
    'This tool does not change a service\'s configuration.',
  resultGuidance: SERVICE_SET_START_ON_BOOT_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      service: {
        type: 'string',
        description:
          "The service's name as `services_status` reports it in its `service` " +
          'field, on the system being targeted — the middleware\'s own internal ' +
          'name (`cifs` for SMB, `iscsitarget` for iSCSI), not the web UI label.',
      },
      start_on_boot: {
        type: 'boolean',
        description:
          'The setting to move it to: true starts the service at boot, false does not. ' +
          'Required — this is not a toggle. Does not start or stop the service now.',
      },
    },
    required: ['service', 'start_on_boot'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const args = parseStartOnBootArgs(rawArgs);
    return { service: args.service, start_on_boot: args.start_on_boot };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseStartOnBootArgs(rawArgs);
    const reading = await readService(ctx, args.service);
    if (!reading.listed) throw new Error(missingServiceError(args.service, reading.names));
    return [
      startOnBootReadStep(args.service),
      {
        method: 'service.update',
        params: startOnBootParams(args),
        description:
          `Set the service "${args.service}" on this system to ` +
          `${args.start_on_boot ? 'start' : 'not start'} at boot. ` +
          `${startOnBootSentence(reading.start_on_boot, args.start_on_boot)} ` +
          runNowSentence(reading),
        summary: `${args.start_on_boot ? 'Start' : 'Stop starting'} the ${serviceLabel(args.service)} service at boot`,
        ...optionalCaution(startOnBootCaution(args, reading)),
        kind: 'change',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseStartOnBootArgs(rawArgs);
    const previous = await attemptService(ctx, args.service);
    // Answers the row id; the outcome is the read below.
    await firstValueFrom(ctx.system.client.api.call('service.update', startOnBootParams(args)));
    const resulting = await attemptService(ctx, args.service);
    const before = previous.reading?.start_on_boot ?? null;
    const after = resulting.reading?.start_on_boot ?? null;
    const stateBefore = previous.reading?.state ?? null;
    const stateAfter = resulting.reading?.state ?? null;
    return {
      service: args.service,
      requested_start_on_boot: args.start_on_boot,
      previous_lookup: serviceLookupOf(previous),
      previous_read_error: previous.error,
      previously_start_on_boot: before,
      previously_state: stateBefore,
      resulting_lookup: serviceLookupOf(resulting),
      resulting_read_error: resulting.error,
      resulting_start_on_boot: after,
      resulting_state: stateAfter,
      changed: comparedOrNull(before, after),
      confirmed: after === null ? null : after === args.start_on_boot,
      state_changed: comparedOrNull(stateBefore, stateAfter),
    };
  },
};
