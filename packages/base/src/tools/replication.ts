import type { JobParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, MutatingTool, PlanStep, ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import {
  NONE_REPORTED,
  booleanOrNull,
  endedJob,
  errorText,
  isoOrNull,
  jobArguments,
  jobMillis,
  numberOrNull,
  recordOrNull,
  rowWithId,
  strictTextList,
  textOrNull,
  WATCH_ERROR_GUIDANCE,
  watchJob,
  type WatchedJob,
  requiredId,
} from '@/tools/common';
import { replicationEffect } from '@/tools/task-effects';

/**
 * The only states under which the recorded time is a finish time. Under
 * `RUNNING` it is when the run began, and under `PENDING` or `HOLD` when the
 * task entered that state.
 */
const ENDED_STATES = new Set(['FINISHED', 'ERROR']);

/** The client declares `state` an open record, so every field arrives `unknown`. */
interface RunState {
  state?: unknown;
  datetime?: unknown;
  error?: unknown;
}

function runState(state: unknown): RunState | null {
  return typeof state === 'object' && state !== null ? (state as RunState) : null;
}

/**
 * A never-run task reports `PENDING` with no recorded time (the record is
 * created with the task), while a task pending again after a run carries one.
 * That is a reading of what the system sends, not a guarantee. Null is a state
 * that could not be read, never `NEVER_RUN`. Unknown states pass through.
 */
function lastRunState(state: RunState | null): string | null {
  if (state === null) return null;
  const reported = state.state;
  if (typeof reported !== 'string' || reported.length === 0) return null;
  return reported === 'PENDING' && state.datetime == null ? 'NEVER_RUN' : reported;
}

function finishedAt(state: RunState | null, reported: string | null): string | null {
  if (state === null || reported === null || !ENDED_STATES.has(reported)) return null;
  return isoOrNull(jobMillis(state.datetime));
}

function sourceDatasets(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
}

export const replicationStatus: ReadOnlyTool = {
  name: 'replication_status',
  description:
    'Every replication task on the system and how its last run went. `name` ' +
    "is the task's own name and `id` its numeric identity. `direction` is " +
    '`PUSH`, replicating from this system outwards, or `PULL`, replicating ' +
    'onto it; `source_datasets` are the datasets replicated from and ' +
    '`target_dataset` the one replicated to, so on a `PUSH` the sources are ' +
    'local and on a `PULL` the target is. `transport` is how the data travels ' +
    '— `SSH`, `SSH+NETCAT` or `LOCAL`. `enabled` is whether the task is ' +
    'switched on, and is null where the system reported no value; a disabled ' +
    'task is still listed, because a task nobody switched back on is exactly ' +
    'the one worth finding. `state` is one of: `FINISHED`, a run that ' +
    'completed; `ERROR`, one that failed; `RUNNING`, one going on now; ' +
    '`PENDING`, one waiting to run; `HOLD`, one the system is holding back; ' +
    '`NEVER_RUN`, a task the system holds no record of having run; and null, ' +
    'a task whose state could not be read at all. Those last two are ' +
    'different answers and neither is a failure: `NEVER_RUN` is a task that ' +
    'has not replicated anything yet, while null says only that this tool ' +
    'could not tell — a task in either state has not been shown to be ' +
    'working. A state a later TrueNAS release adds is passed through as the ' +
    'system spelled it, so `state` is not limited to that list. `finished_at` ' +
    'is when the last run ended, as an ISO 8601 UTC timestamp. It is reported ' +
    'only under `FINISHED` and `ERROR`, the two states that describe a run ' +
    'that ended, and is null under every other state including `RUNNING` — ' +
    'the system records one time per task, and under `RUNNING` that time is ' +
    'when the current run started rather than when anything finished. ' +
    '`error` is the error text recorded with the state and is null where none ' +
    'was recorded, so it carries the reason a task in `ERROR` failed. A task ' +
    'in `ERROR` with a null `error` failed for a reason the system did not ' +
    'record; it has not succeeded.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const tasks = await firstValueFrom(system.client.api.query('replication.query'));
    return tasks.map((task) => {
      const state = runState(task.state);
      const reported = lastRunState(state);
      return {
        id: task.id,
        name: task.name,
        direction: task.direction,
        transport: task.transport,
        enabled: task.enabled ?? null,
        source_datasets: sourceDatasets(task.source_datasets),
        target_dataset: task.target_dataset,
        state: reported,
        finished_at: finishedAt(state, reported),
        // Null where none was recorded, never `errorText`'s stated absence.
        error: textOrNull(state?.error),
      };
    });
  },
};

/** Matched as spelled, never defaulted to: an unread transport is not "no peer". */
const LOCAL_TRANSPORT = 'LOCAL';

const NOT_A_CREDENTIAL_LIST = 'the system did not answer with a list of credentials';

/** Separate causes because the caller acts differently on each, not one null `peer_host`. */
type PeerStatus =
  /** `transport` is `LOCAL`: the task replicates within this system. */
  | 'LOCAL'
  /** A host was read off the task's SSH credential. */
  | 'NAMED'
  /** The task is not local and named no SSH credential this tool could read. */
  | 'CREDENTIAL_NOT_REPORTED'
  /** The task named a credential by id and the system lists no credential with it. */
  | 'CREDENTIAL_MISSING'
  /** The task named a credential by id and the credential listing could not be read. */
  | 'CREDENTIAL_UNREADABLE'
  /** A credential was reached and it records no host this tool could read. */
  | 'HOST_NOT_REPORTED';

/**
 * THE CREDENTIAL BOUNDARY: a stored SSH credential reduced to the peer it
 * names. `attributes` is an untagged union whose other arm carries
 * `private_key`, so the compiler cannot tell the arms apart; reading `host`
 * and `port` by name is what keeps key material out of results whichever arm
 * arrives. Never forward or trim `attributes`.
 */
interface Peer {
  name: string | null;
  host: string | null;
  port: number | null;
}

interface PeerReading {
  peer_status: PeerStatus;
  peer_host: string | null;
  peer_port: number | null;
  credential_id: number | null;
  credential_name: string | null;
}

function peerOf(record: Record<string, unknown>): Peer {
  const attributes = recordOrNull(record['attributes']);
  return {
    name: textOrNull(record['name']),
    host: attributes === null ? null : textOrNull(attributes['host']),
    // No comparison against 22: the surface states no default port.
    port: attributes === null ? null : numberOrNull(attributes['port']),
  };
}

function unnamed(status: PeerStatus, credentialId: number | null = null): PeerReading {
  return {
    peer_status: status,
    peer_host: null,
    peer_port: null,
    credential_id: credentialId,
    credential_name: null,
  };
}

/** `NAMED` claims only that a host was read; the port is reported either way. */
function named(peer: Peer, credentialId: number | null): PeerReading {
  return {
    peer_status: peer.host === null ? 'HOST_NOT_REPORTED' : 'NAMED',
    peer_host: peer.host,
    peer_port: peer.port,
    credential_id: credentialId,
    credential_name: peer.name,
  };
}

/**
 * The client declares `ssh_credentials` as the whole credential entry, but the
 * middleware also sends a bare id, which needs a second read to resolve. Both
 * shapes are read.
 */
type PeerSource = { kind: 'read'; reading: PeerReading } | { kind: 'lookup'; id: number };

function peerSource(transport: string | null, credentials: unknown): PeerSource {
  if (transport === LOCAL_TRANSPORT) return { kind: 'read', reading: unnamed('LOCAL') };
  const embedded = recordOrNull(credentials);
  if (embedded !== null) {
    return { kind: 'read', reading: named(peerOf(embedded), numberOrNull(embedded['id'])) };
  }
  const id = numberOrNull(credentials);
  if (id === null) return { kind: 'read', reading: unnamed('CREDENTIAL_NOT_REPORTED') };
  return { kind: 'lookup', id };
}

interface CredentialLookup {
  peers: Map<number, Peer> | null;
  error: string | null;
}

/**
 * A supporting read, so a failure is returned rather than thrown and every task
 * is still reported. A row with no readable id is dropped, so no task matches a
 * credential that is not its own.
 */
async function readCredentials(system: SystemHandle): Promise<CredentialLookup> {
  try {
    const answer = await firstValueFrom(system.client.api.query('keychaincredential.query'));
    if (!Array.isArray(answer)) return { peers: null, error: NOT_A_CREDENTIAL_LIST };
    const peers = new Map<number, Peer>();
    for (const row of answer) {
      const record = recordOrNull(row);
      if (record === null) continue;
      const id = numberOrNull(record['id']);
      if (id !== null) peers.set(id, peerOf(record));
    }
    return { peers, error: null };
  } catch (reason) {
    return { peers: null, error: errorText(reason) };
  }
}

function resolvePeer(source: PeerSource, lookup: CredentialLookup): PeerReading {
  if (source.kind === 'read') return source.reading;
  if (lookup.peers === null) return unnamed('CREDENTIAL_UNREADABLE', source.id);
  const found = lookup.peers.get(source.id);
  // Absent from a listing that was read: a deleted credential.
  return found === undefined ? unnamed('CREDENTIAL_MISSING', source.id) : named(found, source.id);
}

export const replicationTopology: ReadOnlyTool = {
  name: 'replication_topology',
  description:
    'Which peer each replication task on this system replicates with — the ' +
    'remote host on the far end — beside the direction and datasets ' +
    '`replication_status` reports. THIS REPORTS ONE NODE\'S EDGES AND ONLY ' +
    'ITS OWN. It reads the replication tasks configured on the system it is ' +
    'called against; it does not connect to any peer and cannot see a task ' +
    'configured on one. A fleet-wide replication topology is assembled BY THE ' +
    'CALLER, by calling this tool on each node and joining the results — a ' +
    'peer named here is a host this system points at, not evidence that the ' +
    'host exists, is reachable, or holds what the task says it sends. ' +
    '`tasks` lists every replication task, local ones included. `id` is the ' +
    "task's numeric identity and `name` its own name. `direction` is `PUSH`, " +
    'replicating from this system outwards, or `PULL`, replicating onto it, ' +
    'and it says which end the peer is: on a `PUSH` the peer holds ' +
    '`target_dataset` and `source_datasets` are local, and on a `PULL` the ' +
    'peer holds `source_datasets` and `target_dataset` is local. `transport` ' +
    'is how the data travels — `SSH`, `SSH+NETCAT` or `LOCAL`. ' +
    '`source_datasets` is the datasets replicated from and `target_dataset` ' +
    'the one replicated to. `source_datasets` is null, rather than a shorter ' +
    'list, where any entry could not be read as a dataset name: a list one ' +
    'name short would say that dataset is not replicated to this peer, which ' +
    'is the claim this tool exists to answer and must not make by accident. ' +
    'An empty list is a different answer and is returned as itself. ' +
    '`peer_status` says whether the peer is named and, where it is not, why: ' +
    '`NAMED`, a host was read and is in `peer_host`; `LOCAL`, the task ' +
    'replicates within this system and has no remote end at all; ' +
    '`CREDENTIAL_NOT_REPORTED`, the task is not local and named no SSH ' +
    'credential this tool could read; `CREDENTIAL_MISSING`, the task names a ' +
    'credential by id and the system lists no credential with that id, which ' +
    'is what a deleted credential looks like — the task is still reported, ' +
    'with `credential_id` naming the id nothing answers to; ' +
    '`CREDENTIAL_UNREADABLE`, the task names a credential by id and the ' +
    'credential listing could not be read, so this is a limit of this call ' +
    'rather than anything about the task, and `credentials_unavailable` ' +
    'carries the reason; and `HOST_NOT_REPORTED`, a credential was reached ' +
    'and records no host this tool could read. `LOCAL` is reported only where ' +
    'the system spelled the transport `LOCAL`: a task whose transport could ' +
    'not be read is never presented as having no peer. `peer_host` is the ' +
    'host as the credential records it — a hostname or an address, whichever ' +
    'was configured — and is null under every status but `NAMED`. `peer_port` ' +
    'is the port the credential records, and is null where it records none, ' +
    "which means SSH's own default applies; this tool does not assert what " +
    'that default is and does not compare against it, so a null port is not a ' +
    'port of 22 and a reported port is not necessarily a non-default one. A ' +
    'port beside a null host is a credential that recorded one and no ' +
    'readable host. `credential_id` and `credential_name` identify the stored ' +
    'SSH credential the peer was read from. Either is null where the ' +
    'credential was not reached AND where it was reached and recorded no ' +
    'value this tool could read, so both can be null beside a `NAMED` peer ' +
    'whose host was read perfectly well; the two causes are not separable ' +
    'from these fields, and `peer_status` is what says whether a credential ' +
    'was reached at all. NO KEY MATERIAL APPEARS IN THIS ' +
    'RESULT UNDER ANY INPUT. The stored credential holds an SSH private key ' +
    'or a reference to one, and this tool reads four fields off it — id, ' +
    'name, host and port — by name; nothing else of the credential, and no ' +
    'field a later TrueNAS release adds to one, can reach a caller without a ' +
    'change to this file. The username, connect timeout and remote host key it ' +
    'also records are not reported. `credentials_unavailable` is why the ' +
    'credential listing could not be read, and is null both where it was read ' +
    'and where no task needed it — the listing is read only when at least one ' +
    'task names its credential by id alone, and a system whose tasks all ' +
    'carry their credential in full never calls it. This tool reports nothing ' +
    'about how replication is GOING: `replication_status` is where a task\'s ' +
    'state, last run, error and enabled switch are, for the same tasks under ' +
    'the same `id`. The netcat listen and connect addresses an `SSH+NETCAT` ' +
    "task also carries are not reported; the peer above is the SSH credential's " +
    'host either way.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const tasks = await firstValueFrom(system.client.api.query('replication.query'));
    const sources = tasks.map((task) => {
      const transport = textOrNull(task.transport);
      return {
        task: {
          id: numberOrNull(task.id),
          name: textOrNull(task.name),
          direction: textOrNull(task.direction),
          transport,
          source_datasets: strictTextList(task.source_datasets),
          target_dataset: textOrNull(task.target_dataset),
        },
        peer: peerSource(transport, task.ssh_credentials),
      };
    });
    // Read only where a task names its credential by id alone.
    const lookup: CredentialLookup = sources.some((source) => source.peer.kind === 'lookup')
      ? await readCredentials(system)
      : { peers: new Map(), error: null };
    return {
      credentials_unavailable: lookup.error,
      tasks: sources.map(({ task, peer }) => ({ ...task, ...resolvePeer(peer, lookup) })),
    };
  },
};

/** A ceiling on this tool's patience, not an estimate of a replication, which is unbounded. */
const REPLICATION_RUN_WATCH_MS = 30_000;

const REPLICATION_RUN_WATCH_SECONDS = REPLICATION_RUN_WATCH_MS / 1000;

/** This family's own success vocabulary; the same words `tasks_recent_runs` uses. */
const SUCCEEDED_RUN_STATES: ReadonlySet<string> = new Set(['SUCCESS', 'FINISHED']);

const REPLICATION_TASK_IDS_FROM = 'the ids this tool takes come from `replication_status`';

const REPLICATION_TASK_SWITCH = '`scheduled_task_set_enabled` with `kind` `replication`';

/** Strict: a coerced `"4"` or a `4.5` names no task. */
function parseReplicationTaskId(args: Record<string, unknown>): number {
  const id = requiredId(args['id']);
  return id;
}

/** Typed off the job directory, which `CallParams` cannot name. */
function replicationRunParams(id: number): JobParams<ApiSurface, 'replication.run'> {
  return [id];
}

function quoted(name: string | null): string {
  return name === null ? NONE_REPORTED : `"${name}"`;
}

/** A peer that could not be named is stated under its status, never left out. */
function peerPhrase(peer: PeerReading): string {
  if (peer.peer_host !== null) {
    const port = peer.peer_port === null ? '' : ` port ${peer.peer_port}`;
    return `host "${peer.peer_host}"${port}`;
  }
  return `a peer this tool could not name (\`peer_status\` ${peer.peer_status}, as \`replication_topology\` reports it)`;
}

/**
 * An unread `direction` is stated as such, not defaulted to `PUSH`, which would
 * name this system as the source of data it may be receiving.
 */
function endpointsSentence(task: Record<string, unknown>, peer: PeerReading): string {
  const sources = strictTextList(task['source_datasets']);
  const from =
    sources === null
      ? 'source datasets this tool could not read'
      : sources.map((name) => `"${name}"`).join(', ');
  const to = quoted(textOrNull(task['target_dataset']));
  const transport = textOrNull(task['transport']);
  if (transport === LOCAL_TRANSPORT) {
    return `It replicates ${from} to ${to}, both on this system (transport \`LOCAL\`).`;
  }
  const over = transport === null ? 'a transport the system did not report' : `\`${transport}\``;
  const where = peerPhrase(peer);
  switch (textOrNull(task['direction'])) {
    case 'PUSH':
      return `It sends ${from} from this system to ${to} on ${where}, over ${over}.`;
    case 'PULL':
      return `It pulls ${from} from ${where} into ${to} on this system, over ${over}.`;
    default:
      return (
        `Its direction could not be read, so which end holds ${from} and which holds ${to} is ` +
        `not established here; the other end is ${where}, over ${over}.`
      );
  }
}

function replicationRecursionSentence(task: Record<string, unknown>): string {
  const recursive = booleanOrNull(task['recursive']);
  if (recursive === null) {
    return (
      'Whether it also replicates those datasets\' children could not be read, so how much of ' +
      'the tree this run sends is not established here.'
    );
  }
  return recursive
    ? 'It replicates those datasets AND THEIR CHILDREN.'
    : 'It replicates those datasets only, not their children.';
}

/** An explicit `false` has already failed the plan, so two cases remain. */
function replicationEnabledSentence(task: Record<string, unknown>): string {
  return booleanOrNull(task['enabled']) === null
    ? 'Whether the task is enabled could not be read, and the middleware REFUSES to run a ' +
        `disabled task — so this call may be rejected; ${REPLICATION_TASK_SWITCH} is what ` +
        'switches one on.'
    : 'The task was enabled when this plan was made.';
}

/** In both the description and the guidance: it bears on choosing the tool too. */
const REPLICATION_FOLLOW_UP =
  'A RUN STILL GOING IS FOLLOWED BY THAT `job_id`, WHICH MATCHES `id` IN ' +
  "`tasks_recent_runs` — that tool reports the job's progress and state — " +
  'and by `task_id` in `replication_status`, which reports the task\'s own ' +
  'last-run state under the same `id`. ';

const REPLICATION_RUN_GUIDANCE =
  'THE WATCH ALSO ENDS IF FOLLOWING THE JOB FAILS — a dropped connection, a failed read of the job ' +
  'list — and that is reported as what was established rather than as the ' +
  'run having failed. A failure BEFORE anything was seen of the job fails ' +
  'this call instead, and even then MAY STILL HAVE STARTED THE RUN: check ' +
  '`tasks_recent_runs` rather than assuming nothing ran. `ended` is whether ' +
  'the job was ESTABLISHED to have reached a state it will not move out of. ' +
  'TRUE MEANS THE RUN IS OVER. FALSE MEANS NOTHING WAS ESTABLISHED AND IS NOT ' +
  'ONE ANSWER — the run is still going, or the watch was cut short by either ' +
  'of the failures above, or the job reached a state the system does not ' +
  'treat as ending a run, or the job reported a state this tool could not ' +
  'read, or no job was seen at all. `state` and `job_id` narrow that and DO ' +
  'NOT PARTITION IT. IN NONE OF THEM HAS ANYTHING FAILED. `succeeded` is true ' +
  'where the run ENDED in a state this catalog reads as success, false where ' +
  'it ENDED in any other state, and NULL WHERE NOTHING ESTABLISHED IT — every ' +
  'case where `ended` is false. A null `succeeded` IS NOT A FAILURE AND IS ' +
  'NOT A SUCCESS, and a `state` of `SUCCESS` beside `ended: false` is not a ' +
  'success either. `state` is the state the system last reported for the ' +
  'job, as the system spelled it and null where none was read; `SUCCESS` and ' +
  '`FINISHED` are the two this tool counts as success, and no state it does ' +
  "not know is ever read as one. The job's `result` is NOT read: " +
  '`replication.run` returns nothing, so a finished job carries a null result ' +
  'whether it worked or failed. `error` is the text the job recorded and is ' +
  'null where it recorded none. `finished_at` is when the job ended, as an ' +
  'ISO 8601 UTC timestamp, REPORTED ONLY WHERE `ended` IS TRUE and null ' +
  'where the job ended and recorded no time this tool could read. `job_id` ' +
  "is the job's numeric identity, TAKEN FROM THE JOB EVENT THAT NAMED THIS " +
  'REQUEST, so it is reported even where the watch established nothing else. ' +
  REPLICATION_FOLLOW_UP +
  '`job_id` is null where no job event ' +
  'named the job within the watch, or named it with an id this tool could ' +
  'not read; NEITHER MEANS THE RUN DID NOT START. `task_id` is the `id` that ' +
  'was asked for and `watched_seconds` the CEILING that applied to the ' +
  'watch, not how long it lasted. ' +
  WATCH_ERROR_GUIDANCE;

export const replicationRun: MutatingTool = {
  name: 'replication_run',
  description:
    'Runs one replication task on this TrueNAS system now, without waiting ' +
    'for its schedule, and reports how far it got. Two-phase: called without ' +
    'a confirmation_token it returns a plan for user approval; called with one ' +
    "it starts the run. `id` is the task's `id` as `replication_status` " +
    'reports it, on the system being targeted, and PLANNING AGAINST AN id NO ' +
    'REPLICATION TASK HAS FAILS naming that id. The plan names the task, what ' +
    'it replicates and where it sends it — the datasets, the direction, the ' +
    'transport and the peer, read the way `replication_topology` reads them — ' +
    'and whether it reaches into the datasets\' children. A RUN CAN DESTROY ' +
    'SNAPSHOTS AT THE DESTINATION, AND THE PLAN SAYS SO PLAINLY: under a ' +
    '`SOURCE` retention policy, snapshots there that no longer exist at the ' +
    'source; under `CUSTOM`, snapshots there older than the task\'s lifetime; ' +
    'and where the task allows replication from scratch and the two ends share ' +
    'no snapshot, EVERY snapshot at the destination. A policy or setting this ' +
    'tool could not read is stated as not established, never as harmless. ' +
    'THAT ACCOUNT IS READ FROM THE TRUENAS IMPLEMENTATION AND IS NOT SOMETHING ' +
    'THIS CATALOG CAN CHECK, and THIS TOOL DOES NOT ENUMERATE WHAT A RUN WILL ' +
    'DESTROY: it reads nothing at the destination. A DISABLED TASK IS REFUSED ' +
    'BY THE MIDDLEWARE, so the plan FAILS AT PLAN TIME where the task is ' +
    `switched off — ${REPLICATION_TASK_SWITCH} switches one back on. That ` +
    'check is made when the plan is made and IS NOT REPEATED at execute time, ' +
    'and a task whose `enabled` could not be read is not a task that is off, ' +
    'so the plan says so and proceeds. THE RESULT IS ABOUT THE JOB THIS CALL ' +
    'STARTED, AND "STARTED" IS NOT "SUCCEEDED". This tool WATCHES THE JOB FOR ' +
    'AT MOST `watched_seconds` AND THEN RETURNS WHATEVER IT HAS, leaving the ' +
    'run going; it never waits for the run to finish. NEITHER IT NOR ' +
    '`job_abort` CAN STOP THE RUN: TrueNAS 28 reports a `replication.run` job ' +
    'as not abortable. It cannot create, change or delete a replication task, ' +
    'and it ' +
    'CANNOT UNDO WHAT THE RUN DESTROYS AT THE DESTINATION. ' +
    REPLICATION_FOLLOW_UP.trimEnd(),
  resultGuidance: REPLICATION_RUN_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description:
          "The replication task's `id` as `replication_status` reports it, on the system being " +
          'targeted.',
      },
    },
    required: ['id'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // It triggers what an operator configured and changes when it runs, not what
  // it does; what a run can destroy is in the description and the plan.
  destructiveness: 'reversible',
  // An id means a different task on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return { id: parseReplicationTaskId(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const id = parseReplicationTaskId(rawArgs);
    // Matched on the response: a filter that did not apply returns every row.
    const rows = await firstValueFrom(
      ctx.system.client.api.query('replication.query', [['id', '=', id]]),
    );
    const task = rowWithId(rows, id);
    if (task === null) {
      throw new Error(`No replication task with id ${id} on this system — ${REPLICATION_TASK_IDS_FROM}`);
    }
    // Only an explicit false refuses; an unread switch is stated in the step.
    if (booleanOrNull(task['enabled']) === false) {
      throw new Error(
        `The replication task with id ${id} on this system is disabled, and the middleware ` +
          `refuses to run a disabled task — switch it on with ${REPLICATION_TASK_SWITCH} first`,
      );
    }
    // A failed credential lookup leaves the peer unnamed rather than failing the plan.
    const source = peerSource(textOrNull(task['transport']), task['ssh_credentials']);
    const lookup: CredentialLookup =
      source.kind === 'lookup' ? await readCredentials(ctx.system) : { peers: new Map(), error: null };
    const peer = resolvePeer(source, lookup);
    const effect = replicationEffect(task, 'this run');
    return [
      {
        method: 'replication.run',
        params: replicationRunParams(id),
        caution: effect.caution,
        description:
          `Run the replication task ${quoted(textOrNull(task['name']))} (id ${id}) now. ` +
          `${endpointsSentence(task, peer)} ${replicationRecursionSentence(task)} ` +
          `${effect.account} ${replicationEnabledSentence(task)} ` +
          'This starts a background job; the job is then followed through the ' +
          "client's own tracking, which reads `core.get_jobs` and changes " +
          `nothing, for at most ${REPLICATION_RUN_WATCH_SECONDS} seconds. The run ` +
          'continues after that whether or not it has finished.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const id = parseReplicationTaskId(rawArgs);
    const api = ctx.system.client.api;
    const job = await watchJob(
      api,
      api.callAndGetJobId('replication.run', replicationRunParams(id)),
      { watchMs: REPLICATION_RUN_WATCH_MS, successStates: SUCCEEDED_RUN_STATES },
    );
    return replicationRunResult(id, job);
  },
  task: {
    method: 'replication.run',
    async start(ctx, rawArgs) {
      const id = parseReplicationTaskId(rawArgs);
      return firstValueFrom(ctx.system.client.api.callAndGetJobId('replication.run', replicationRunParams(id)));
    },
    finish(_ctx, record) {
      const [id] = jobArguments(record);
      return Promise.resolve(
        replicationRunResult(parseReplicationTaskId({ id }), endedJob(record, SUCCEEDED_RUN_STATES)),
      );
    },
  },
};

/** `replication_run`'s result once its job is watched, or has ended as a task. */
function replicationRunResult(id: number, job: WatchedJob): Record<string, unknown> {
  return {
    task_id: id,
    job_id: job.job_id,
    watched_seconds: REPLICATION_RUN_WATCH_SECONDS,
    ended: job.ended,
    // `replication.run` declares `response: null`, so no `extra` is passed.
    succeeded: job.succeeded,
    state: job.job_state,
    error: job.error,
    finished_at: job.finished_at,
    watch_error: job.watch_error,
  };
}
