import { firstValueFrom, Observable, timer } from 'rxjs';
import type { Subscription } from 'rxjs';
import type { Container, OperationMappings } from '@truenas/api-client';
import { Role } from '@/interfaces';
import { MutatingTool, PlanStep, ReadOnlyTool, ToolContext } from '@/catalog/tool';
import {
  booleanOrNull,
  errorText,
  isoOrNull,
  jobMillis,
  numberOrNull,
  recordOrNull,
  textOrNull,
} from '@/tools/common';

/**
 * Containers family: incus on v25.10, `container.*` on v27+. Written against
 * `client.ops`, not `api.call`, because every operation changes SHAPE between
 * versions:
 *
 * | operation         | v25.10                                  | v27+                               |
 * |--------------------|-----------------------------------------|------------------------------------|
 * | `containerQuery`   | `virt.instance.query`, `type=CONTAINER` | `container.query`                  |
 * | `containerStart`   | `virt.instance.start`, a job            | `container.start`, synchronous     |
 * | `containerStop`    | `virt.instance.stop`, a job             | `container.stop`, a job            |
 * | `containerRestart` | `virt.instance.restart`, a job          | `container.stop` then a sync start |
 *
 * Nothing here branches on the version, but the version is reported: four
 * `container_list` fields are filled by only one version's mapping, and `force`
 * means different things on each.
 *
 * There is no `container_delete`: its `recursive` option destroys datasets,
 * snapshots and clones irreversibly, which `catalog/catalog.ts` refuses.
 */

/** Not on the client's barrel, so derived from the operations rather than imported. */
type StopOptions = Parameters<OperationMappings['containerStop']>[1];
type RestartOptions = Parameters<OperationMappings['containerRestart']>[1];

/** Read through a guard: a declared type is not the value received. */
function negotiatedVersion(ctx: ToolContext): string | null {
  return textOrNull(recordOrNull(ctx.system.client.version)?.['version']);
}

function versionSentence(ctx: ToolContext): string {
  const version = negotiatedVersion(ctx);
  return version === null
    ? 'THE API VERSION NEGOTIATED WITH THIS SYSTEM COULD NOT BE READ, so which of the two ' +
        'readings below applies to this call is NOT established here.'
    : `The API version negotiated with this system is \`${version}\`.`;
}

/**
 * No guard over the list or row shape: the client's mapping builds them, and a
 * payload that is not a list fails inside the client. The VALUES it copies are
 * not narrowed, so {@link readContainerRow} guards each field. A failed read
 * throws rather than reading as no containers.
 */
async function queryContainers(ctx: ToolContext): Promise<Container[]> {
  return firstValueFrom(ctx.system.client.ops.containerQuery());
}

// ─── container_list ──────────────────────────────────────────────────────────

interface ContainerRow {
  id: string | null;
  name: string | null;
  status: string;
  autostart: boolean | null;
  description: string | null;
  cpu: string | null;
  memory: number | null;
  image_description: string | null;
}

/**
 * `status` is not guarded: the client maps the state word through a total
 * function answering `UNKNOWN` for unknown words, and a non-word fails the
 * whole listing, so a null could never occur.
 */
function readContainerRow(row: Container): ContainerRow {
  return {
    id: textOrNull(row.id),
    name: textOrNull(row.name),
    status: row.status,
    autostart: booleanOrNull(row.autostart),
    description: textOrNull(row.description),
    cpu: textOrNull(row.cpu),
    // No unit: the API declares none.
    memory: numberOrNull(row.memory),
    // v25.10 spreads the whole `VirtInstanceImage` into `image`, despite its
    // declared `{ description }`; read only that one field.
    image_description: textOrNull(recordOrNull(row.image)?.['description']),
  };
}

const CONTAINER_LIST_RESULT_GUIDANCE =
  '`api_version` is the API version negotiated with this system, and FOUR OF ' +
  'THE FIELDS BELOW CANNOT BE READ WITHOUT IT. The client normalizes two ' +
  'different middleware payloads into one shape and neither fills all of it: ' +
  'on v25.10 `cpu`, `memory` and `image_description` are reported and ' +
  '`description` is NEVER SET; on v27 and later `description` is reported and ' +
  '`cpu`, `memory` and `image_description` are NEVER SET. A null in any of the ' +
  'four therefore has THREE CAUSES AND THIS TOOL SEPARATES NONE OF THEM: this ' +
  'version does not report that field at all; or it does and the container has ' +
  'no such value; or it does, the container had one, and it arrived in a form ' +
  'this tool would not read — the client copies these four across WITHOUT ' +
  'narrowing them, so a `cpu` that was not text or a `memory` that was not a ' +
  'finite number reads as null exactly like an absent one. `api_version` rules ' +
  'the FIRST cause in or out and says nothing about the other two; where it is ' +
  'null, none of the three is established. `containers` is every container on the ' +
  'system, unbounded: the operation takes no filter and no limit, so there is ' +
  'nothing to cap and nothing is dropped. An EMPTY list is a system running no ' +
  'containers; a listing that could not be read fails this tool instead and is ' +
  'reported as a failure for that system rather than as an empty list. `id` is ' +
  'the identifier the three power tools take, ON THIS SYSTEM AND AT THIS ' +
  'VERSION: it is the incus instance name on v25.10 and the decimal container ' +
  'id on v27 and later, so it is not portable between systems and must be read ' +
  'from this tool against the system being targeted. `status` is the state ' +
  'word the client normalized the payload to — `RUNNING`, `STOPPED`, ' +
  '`STOPPING`, `DEPLOYING`, `SUSPENDED`, `SUSPENDING`, `ERROR` or `UNKNOWN` — ' +
  'and `UNKNOWN` is a state the mapping had no word for, NOT a container at ' +
  'rest. `SUSPENDED` is paused with its memory retained and is not stopped ' +
  'either. IT IS NEVER NULL: the mapping is total over the state word, and a ' +
  'state it cannot read at all FAILS THE WHOLE LISTING rather than nulling one ' +
  "container's. `autostart` is whether the system brings it up at boot; on v27 and " +
  'later a container that reported no value for it reads `false`, which is the ' +
  "client's own default and not a value read off the system. `memory` is a " +
  'bare number WITH NO UNIT REPORTED — the API declares none and none is ' +
  'asserted here, so it is not to be converted. `cpu` is the CPU allowance as ' +
  'the system spelled it. `image_description` is the one field read out of the ' +
  "image record; the rest of that record is not reported. This tool reads and " +
  'changes nothing. IT DOES NOT LIST VIRTUAL MACHINES OF ANY KIND — the ' +
  'operation behind it filters to containers, and `vms_list` is what reports ' +
  'VMs: the libvirt-backed ones, and the legacy incus-backed ones TrueNAS ' +
  '25.10 still carries.';

export const containerList: ReadOnlyTool = {
  name: 'container_list',
  description:
    'Lists the containers on a TrueNAS system — incus on TrueNAS 25.10, ' +
    '`container.*` on 27 and later — with the state each is in, whether it ' +
    'starts at boot, and what the system records about its size and image. ' +
    'THIS IS THE CONTAINER STACK AND NOT EITHER VM STACK: `vms_list` reports ' +
    'virtual machines, including the legacy incus-backed VMs that share this ' +
    'subsystem on 25.10, and nothing here overlaps it. It reads through the version-agnostic container operation, ' +
    'so it answers on every supported TrueNAS version without the caller ' +
    'choosing a method — but the two versions populate DIFFERENT FIELDS, which ' +
    'is why the negotiated version is reported beside the containers. ' +
    'The `id` reported here is what `container_start`, `container_stop` and ' +
    '`container_restart` take, and it is per-system.',
  resultGuidance: CONTAINER_LIST_RESULT_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler(ctx) {
    return {
      api_version: negotiatedVersion(ctx),
      containers: (await queryContainers(ctx)).map(readContainerRow),
    };
  },
};

// ─── the three power tools ───────────────────────────────────────────────────

/*
 * The power tools. No operation answers with the updated container, so each
 * `execute` lists the containers before the call and again when the watch ends;
 * nothing branches on either read, since the token cannot bind them.
 */

const CONTAINER_IDS_FROM =
  'the ids these tools take come from `container_list`, read against the system being targeted';

/**
 * A number is refused: it is a VM id, and v27+ parses the container id as a
 * decimal integer, so a VM's number would silently name some container.
 */
function parseContainerId(args: Record<string, unknown>): string {
  const id = args['id'];
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error(
      '"id" is required and must be a non-empty STRING — the `id` `container_list` reports, ' +
        'which is the incus instance name on TrueNAS 25.10 and the decimal container id on 27 ' +
        'and later. A NUMBER is the id the `vm_start`/`vm_stop`/`vm_restart` tools take for a ' +
        'libvirt-backed virtual machine, which is a different stack these tools cannot reach.',
    );
  }
  return id;
}

/** Required by the client's option type, and never coerced: `"false"` is truthy. */
function parseForce(args: Record<string, unknown>): boolean {
  const force = args['force'];
  if (typeof force !== 'boolean') {
    throw new Error(
      '"force" is required and must be a boolean — this operation has no default for it, and ' +
        'what each value does to a running container is stated in the plan.',
    );
  }
  return force;
}

/** Null (none named) is not zero: the option is then omitted and the system default applies. */
function parseTimeout(args: Record<string, unknown>): number | null {
  const timeout = args['timeout'];
  if (timeout == null) return null;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 0) {
    throw new Error('"timeout" must be a whole number of zero or more');
  }
  return timeout;
}

interface ContainerReading {
  name: string | null;
  status: string;
}

/** Null where the read completed and listed none. `containerQuery` takes no filter. */
async function readContainer(ctx: ToolContext, id: string): Promise<ContainerReading | null> {
  const rows = await queryContainers(ctx);
  const row = rows.find((candidate) => textOrNull(candidate.id) === id);
  if (row === undefined) return null;
  const mapped = readContainerRow(row);
  return { name: mapped.name, status: mapped.status };
}

interface ContainerAttempt {
  reading: ContainerReading | null;
  error: string | null;
}

/**
 * Caught: failing the first read would waste an approval for a still-safe call,
 * and failing the second would report a landed mutation as failed.
 */
async function attemptContainer(ctx: ToolContext, id: string): Promise<ContainerAttempt> {
  try {
    return { reading: await readContainer(ctx, id), error: null };
  } catch (reason) {
    return { reading: null, error: errorText(reason) };
  }
}

type ContainerLookup = 'FOUND' | 'NOT_FOUND' | 'UNREADABLE';

function containerLookupOf(attempt: ContainerAttempt): ContainerLookup {
  if (attempt.error !== null) return 'UNREADABLE';
  return attempt.reading !== null ? 'FOUND' : 'NOT_FOUND';
}

function containerOutcome(
  id: string,
  ctx: ToolContext,
  previous: ContainerAttempt,
  resulting: ContainerAttempt,
): Record<string, unknown> {
  const previouslyStatus = previous.reading?.status ?? null;
  const resultingStatus = resulting.reading?.status ?? null;
  return {
    container_id: id,
    api_version: negotiatedVersion(ctx),
    previous_lookup: containerLookupOf(previous),
    previous_read_error: previous.error,
    previously_status: previouslyStatus,
    resulting_lookup: containerLookupOf(resulting),
    resulting_read_error: resulting.error,
    resulting_status: resultingStatus,
    changed:
      previouslyStatus === null || resultingStatus === null
        ? null
        : previouslyStatus !== resultingStatus,
  };
}

/** Named as well as identified, so an approver can spot a wrong id. */
function describeContainer(reading: ContainerReading, id: string): string {
  return `the container ${
    reading.name === null ? '(the system reported no name)' : `"${reading.name}"`
  } (id \`${id}\`)`;
}

function containerStateSentence(reading: ContainerReading): string {
  return (
    `Its state read as \`${reading.status}\` when this plan was made. THAT READING IS FROM PLAN ` +
    'TIME AND IS NOT RE-CHECKED when the call runs.'
  );
}

/**
 * One step for the read made on both sides of the call; listing it twice would
 * show two entries an approver cannot tell apart. `method` names the `ops`
 * operation, not a middleware method, because which method runs depends on
 * the version; the description names both.
 */
function containerReadStep(seconds: number): PlanStep {
  return {
    method: 'ops.containerQuery',
    params: [],
    description:
      'List every container on this system, to report the state this one was in before the ' +
      'call. Changes nothing. This is the version-agnostic container query: it reaches ' +
      '`virt.instance.query` filtered to containers on TrueNAS 25.10 and `container.query` on ' +
      '27 and later, and it takes no filter, so the whole list is read and the container is ' +
      `found in it. THIS SAME READ IS MADE AGAIN WHEN THE WATCH BELOW ENDS — UP TO ${seconds} ` +
      'SECONDS AFTER THE CALL IS MADE, AND NOT WHEN THE OPERATION FINISHES — to report the ' +
      'state reached by then. It is listed once because it is one call made twice.',
  };
}

/** This family's own vocabulary, stated in its own guidance; not shared with other families. */
const CONTAINER_JOB_SUCCESS_STATES = new Set(['SUCCESS', 'FINISHED']);

type OperationDispatch = 'JOB' | 'SYNCHRONOUS' | 'UNREADABLE' | 'UNESTABLISHED';

interface WatchedOperation {
  dispatch: OperationDispatch;
  job_id: number | null;
  job_state: string | null;
  job_succeeded: boolean | null;
  job_error: string | null;
  job_finished_at: string | null;
  operation_ended: boolean;
}

/**
 * Not `watchJob`: `ops` pipes the job-id and tracking stages together, so only
 * a coarser split is possible. An error before any emission fails the call
 * (even though the operation may have started); one after ends the watch.
 *
 * THE BOUND MUST NOT UNSUBSCRIBE. v27+ `containerRestart` is a stop job piped
 * through `toArray()` into a deferred `container.start`; unsubscribing at the
 * bound would leave the start NEVER SENT. So the timer races the subscription
 * and the subscription is left to end with the operation. Late errors are
 * dropped in the handler so they do not surface as unhandled rejections.
 *
 * `SYNCHRONOUS` is only `null` emitted (no job to correlate); `UNESTABLISHED`
 * is nothing seen inside the bound.
 */
async function watchOperation(
  operation: Observable<unknown>,
  options: { watchMs: number; successStates: ReadonlySet<string> },
): Promise<WatchedOperation> {
  let completed = false;
  let sawEmission = false;
  let sawUnreadable = false;
  let lastJob: Record<string, unknown> | null = null;
  let failed = false;
  let failure: unknown = null;
  await new Promise<void>((resolve) => {
    let settled = false;
    let expiry: Subscription | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      expiry?.unsubscribe();
      resolve();
    };
    operation.subscribe({
      next: (emitted: unknown) => {
        sawEmission = true;
        const record = recordOrNull(emitted);
        if (record !== null) lastJob = record;
        else if (emitted !== null) sawUnreadable = true;
      },
      error: (reason: unknown) => {
        // Only an error before any emission is the call's. After the bound this
        // records nothing and `finish` is a no-op.
        if (!sawEmission && !settled) {
          failed = true;
          failure = reason;
        }
        finish();
      },
      complete: () => {
        completed = true;
        finish();
      },
    });
    if (!settled) expiry = timer(options.watchMs).subscribe(finish);
  });
  if (failed) throw failure;
  const job: Record<string, unknown> | null = lastJob;
  const dispatch: OperationDispatch =
    job !== null
      ? 'JOB'
      : sawUnreadable
        ? 'UNREADABLE'
        : sawEmission
          ? 'SYNCHRONOUS'
          : 'UNESTABLISHED';
  // A completion carrying nothing establishes nothing.
  const ended = completed && sawEmission;
  const state = textOrNull(job?.['state']);
  return {
    dispatch,
    job_id: numberOrNull(job?.['id']),
    job_state: state,
    // Gated on `ended`: a state that merely looks terminal is not a success.
    job_succeeded: ended && state !== null ? options.successStates.has(state) : null,
    job_error: textOrNull(job?.['error']),
    job_finished_at: ended ? isoOrNull(jobMillis(job?.['time_finished'])) : null,
    operation_ended: ended,
  };
}

function watchSentence(seconds: number): string {
  return (
    `This tool then follows the operation for at most ${seconds} seconds and reports what it ` +
    'has; the operation continues after that whether or not it has finished, and following it ' +
    'changes nothing.'
  );
}

const CONTAINER_OUTCOME_GUIDANCE =
  '`api_version` is the API version negotiated with this system, and it is what ' +
  'makes `dispatch` readable. `dispatch` says WHAT KIND OF ANSWER the operation ' +
  'gave, which differs by version: `JOB` means it started a background job and ' +
  'a job record was seen, `SYNCHRONOUS` means this version performs the ' +
  'operation inline and there is NO JOB TO CORRELATE — a null `job_id` beside ' +
  'it is the expected answer and not a failure — `UNREADABLE` means something ' +
  'arrived that was neither, and `UNESTABLISHED` means nothing at all was seen ' +
  'inside the watch, which is NOT evidence that nothing happened. `job_id`, ' +
  '`job_state`, `job_succeeded`, `job_error` and `job_finished_at` are all ' +
  'about a job and are ALL NULL unless `dispatch` is `JOB`. `job_id` is the ' +
  "job's numeric identity as the last job record reported it; it is null where " +
  'no job record carried a number this tool could read, WHICH IS NOT EVIDENCE ' +
  'THE OPERATION DID NOT START. `job_state` is the state the system last ' +
  'reported, passed through as it spelled it. `operation_ended` is whether the ' +
  'operation was ESTABLISHED to be over. TRUE MEANS IT IS OVER. FALSE IS NOT ' +
  'ONE ANSWER — the operation is still going, or the watch was cut short by a ' +
  'failure while following it, or nothing was seen of it at all — AND IN NONE ' +
  'OF THEM HAS ANYTHING FAILED. `job_succeeded` is true where the operation ' +
  'ended and the job ended in a state this catalog reads as success, false ' +
  'where it ended in any other state, and NULL WHERE NOTHING ESTABLISHED IT, ' +
  'which is every case where `operation_ended` is false. A state that looks ' +
  'like a success does not make one: `job_succeeded` is null beside a ' +
  '`job_state` of `SUCCESS` where the operation was not established to be over. ' +
  '`SUCCESS` and `FINISHED` are the two states counted; no other is ever read ' +
  'as a success. `job_error` is the text the job recorded and is null where it ' +
  'recorded none. `job_finished_at` is when the job ended, as an ISO 8601 UTC ' +
  'timestamp, REPORTED ONLY WHERE `operation_ended` IS TRUE. `watched_seconds` ' +
  'is the CEILING that applied, not how long the watch lasted. THE CONTAINER ' +
  'STATES ARE READ RATHER THAN ASSUMED: the operation answers with no updated ' +
  'container, so this tool lists the containers immediately before the call and ' +
  'again WHEN THE WATCH ENDS — which is not when the operation ends, so a ' +
  'container part-way through reports the state it was part-way to. ' +
  '`previously_status` and `resulting_status` are those two readings of the ' +
  'same state word `container_list` reports. `changed` is the two compared, and ' +
  'is NULL WHERE EITHER IS, WHICH IS NOT "NOTHING CHANGED". `previous_lookup` ' +
  'and `resulting_lookup` say what each read did: `FOUND` named this container, ' +
  '`NOT_FOUND` completed and listed none under this id, `UNREADABLE` failed — ' +
  'with `previous_read_error` and `resulting_read_error` naming why and null ' +
  'otherwise. THOSE THREE PARTITION IT, unlike the equivalent on the VM tools: ' +
  'a container that was `FOUND` ALWAYS carries a status, because the state word ' +
  'is produced by a total mapping that answers `UNKNOWN` where it has no word, ' +
  'and a state that mapping cannot read at all fails the whole read and is ' +
  'reported as `UNREADABLE`. A null status therefore means `NOT_FOUND` or ' +
  '`UNREADABLE` and nothing else. THE CALL IS MADE IN ALL OF THOSE CASES AND ' +
  'NOTHING BRANCHES ON EITHER READ — a read that failed after the call is not a ' +
  'failed call.';

const CONTAINER_VERB_PREAMBLE =
  'THIS IS THE CONTAINER STACK AND NOT EITHER VM STACK: `vm_start`, ' +
  '`vm_stop` and `vm_restart` power the libvirt-backed virtual machines and ' +
  'take a NUMERIC id, and nothing here powers a legacy incus VM. ' +
  '`id` is the STRING `container_list` reports for this container on the ' +
  'system being targeted — an incus instance name on TrueNAS 25.10, a ' +
  'decimal `container.*` id on 27 and later — so it is per-system and per-version, ' +
  'and a number is refused with an error saying which tools take one. PLANNING ' +
  'AGAINST AN id NO CONTAINER HAS FAILS naming that id, so an approved plan is ' +
  'always about a container that existed when it was made. WHETHER THE ' +
  'MIDDLEWARE ACCEPTS THIS CALL FOR A CONTAINER ALREADY IN THE STATE IT AIMS ' +
  'AT IS (unconfirmed) HERE — it is not on the API surface and was not run ' +
  'against a live system — so the plan neither refuses such a container nor ' +
  'promises the call will be accepted. THE CALL IS MADE THROUGH THE ' +
  "VERSION-AGNOSTIC CONTAINER OPERATION rather than a named middleware method, " +
  'because the method these operations reach changes between versions; the plan ' +
  'names both, and names the version this system negotiated. A FAILURE BEFORE ' +
  'ANYTHING WAS SEEN OF THE OPERATION FAILS THIS CALL, and even then MAY STILL ' +
  'HAVE STARTED IT: read `container_list` rather than assuming nothing ' +
  'happened.';

// ─── container_start ─────────────────────────────────────────────────────────

/** Each tool keeps its own bound: a ceiling on one tool's patience, not shared. */
const CONTAINER_START_WATCH_MS = 30_000;
const CONTAINER_START_WATCH_SECONDS = CONTAINER_START_WATCH_MS / 1000;

const CONTAINER_START_GUIDANCE =
  'A START IS NOT AN INSTANT even where `dispatch` is `SYNCHRONOUS`: the ' +
  'operation returns once the container has been asked to start, so ' +
  '`resulting_status` can still read `STOPPED` or a transitional word on a ' +
  'container that comes up moments later — call `container_list` again to ' +
  'settle it. ' +
  CONTAINER_OUTCOME_GUIDANCE +
  ' THIS TOOL CANNOT STOP OR RESTART A CONTAINER (`container_stop` and ' +
  '`container_restart` do), cannot resume a suspended one, and cannot create, ' +
  'change or delete one — NOTHING IN THIS CATALOG DELETES A CONTAINER.';

export const containerStart: MutatingTool = {
  name: 'container_start',
  description:
    'Powers on one container on a TrueNAS system. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it ' +
    'starts the container. It takes the id and nothing else. ' +
    CONTAINER_VERB_PREAMBLE +
    ' WHETHER THIS STARTS A BACKGROUND JOB DEPENDS ON THE VERSION, and the ' +
    'result says which happened rather than assuming: TrueNAS 25.10 runs it as ' +
    'a job, and 27 and later perform it inline and report no job at all.',
  resultGuidance: CONTAINER_START_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description:
          "The container's `id` as `container_list` reports it, on the system " +
          'being targeted. A string, never a number.',
      },
    },
    required: ['id'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // An id means a different container on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return { id: parseContainerId(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const id = parseContainerId(rawArgs);
    const reading = await readContainer(ctx, id);
    if (reading === null) {
      throw new Error(`No container with id \`${id}\` on this system — ${CONTAINER_IDS_FROM}`);
    }
    return [
      containerReadStep(CONTAINER_START_WATCH_SECONDS),
      {
        method: 'ops.containerStart',
        params: [id],
        description:
          `Start ${describeContainer(reading, id)}. ${containerStateSentence(reading)} ` +
          `${versionSentence(ctx)} This reaches \`virt.instance.start\` — a background job — on ` +
          'TrueNAS 25.10, and `container.start` on 27 and later, where it is performed inline ' +
          `and starts no job. ${watchSentence(CONTAINER_START_WATCH_SECONDS)}`,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const id = parseContainerId(rawArgs);
    const previous = await attemptContainer(ctx, id);
    const watched = await watchOperation(ctx.system.client.ops.containerStart(id), {
      watchMs: CONTAINER_START_WATCH_MS,
      successStates: CONTAINER_JOB_SUCCESS_STATES,
    });
    const resulting = await attemptContainer(ctx, id);
    return {
      ...containerOutcome(id, ctx, previous, resulting),
      watched_seconds: CONTAINER_START_WATCH_SECONDS,
      ...watched,
    };
  },
};

// ─── container_stop ──────────────────────────────────────────────────────────

/*
 * On v27+ the mapping writes `force` into both `container.stop`'s `force` and
 * `force_after_timeout`, and does not send `timeout`, which that API lacks.
 * `timeout` has no declared unit, so none is asserted.
 */

const CONTAINER_STOP_WATCH_MS = 30_000;
const CONTAINER_STOP_WATCH_SECONDS = CONTAINER_STOP_WATCH_MS / 1000;

interface ContainerStopArgs {
  id: string;
  force: boolean;
  timeout: number | null;
}

function parseContainerStopArgs(args: Record<string, unknown>): ContainerStopArgs {
  return { id: parseContainerId(args), force: parseForce(args), timeout: parseTimeout(args) };
}

/** `timeout` is omitted, not `undefined`, since the plan shows these params to a person. */
function stopOptions(args: ContainerStopArgs): StopOptions {
  return args.timeout === null ? { force: args.force } : { force: args.force, timeout: args.timeout };
}

/**
 * Per tool because on 25.10 a restart is `virt.instance.restart`, not a stop;
 * a shared sentence would name a method the restart does not call.
 */
const STOP_FORCE_ON_2510 =
  "On TrueNAS 25.10 that is `virt.instance.stop`'s own force, which takes the container down " +
  'without waiting for it.';
const RESTART_FORCE_ON_2510 =
  "On TrueNAS 25.10 that is `virt.instance.restart`'s own `stop_args.force`: the restart is one " +
  'job there, and this is how that job takes the container down, without waiting for it, before ' +
  'starting it again.';

function forceSentence(force: boolean, timeout: number | null, olderForce: string): string {
  const chosen = force
    ? `FORCE IS TRUE FOR THIS CALL. ${olderForce} On 27 and later this one ` +
      'argument sets BOTH `container.stop`\'s `force` and its `force_after_timeout`, so the ' +
      'container is brought down whether or not it goes on its own. EITHER WAY, ANYTHING THE ' +
      'CONTAINER HAD NOT WRITTEN TO DISK CAN BE LOST.'
    : 'Force is false for this call, so the container is asked to stop and is given the chance ' +
      'to go on its own. WHAT THE SYSTEM DOES WITH A CONTAINER THAT HAS NOT STOPPED BY THEN IS ' +
      '(unconfirmed) here — it is not on this API surface and was not run against a live ' +
      'system — so a container still reading as running afterwards is not evidence this call ' +
      'failed.';
  const wait =
    timeout === null
      ? 'No timeout was named, so none is sent and the system\'s own default applies.'
      : `A timeout of ${timeout} was named. THE API DECLARES NO UNIT FOR THAT NUMBER and none ` +
        'is asserted here. IT IS HONOURED ONLY ON TrueNAS 25.10: `container.stop` on 27 and ' +
        'later has no timeout parameter at all, so on those versions THIS NUMBER IS NOT SENT ' +
        'and the system\'s own default applies instead.';
  return `${chosen} ${wait}`;
}

const CONTAINER_STOP_GUIDANCE =
  CONTAINER_OUTCOME_GUIDANCE +
  ' THIS TOOL CANNOT STOP A RUNNING JOB once it has started one, cannot start ' +
  'a container (`container_start` does) or restart one (`container_restart` ' +
  'does), cannot suspend or resume one, and CANNOT RECOVER DATA A FORCED STOP ' +
  'LOST — starting the container again brings it up from what reached the disk.';

export const containerStop: MutatingTool = {
  name: 'container_stop',
  description:
    'Powers off one container on a TrueNAS system and reports how far it got. ' +
    'Two-phase: called without a confirmation_token it returns a plan for user ' +
    'approval; called with one it starts the stop. ' +
    CONTAINER_VERB_PREAMBLE +
    ' `force` IS REQUIRED AND HAS NO DEFAULT — the operation declares it ' +
    'required, and which of two shutdown paths runs is your choice. `force: ' +
    'true` brings the container down without waiting for it and ANYTHING IT HAD ' +
    'NOT WRITTEN TO DISK CAN BE LOST; `force: false` asks it to stop and lets ' +
    'it go on its own. WHAT `force` REACHES DIFFERS BY VERSION: on TrueNAS ' +
    "25.10 it is `virt.instance.stop`'s own force, and on 27 and later this one " +
    "argument sets BOTH `container.stop`'s `force` and its " +
    '`force_after_timeout`, so there is no way here to ask for "graceful, then ' +
    'force" on those versions. `timeout` is optional and IS NOT SENT AT ALL ON ' +
    '27 AND LATER, where `container.stop` has no timeout parameter — a number ' +
    'given there is silently not applied by the API, which is why this tool ' +
    'says so rather than implying the guest was given that long. NO UNIT IS ' +
    'ASSERTED for it: the API declares none and it is not to be converted. ' +
    'Omitted, no timeout is sent and the system\'s own default applies. ' +
    'THE RESULT IS ABOUT THE OPERATION THIS CALL STARTED, AND "STARTED" IS NOT ' +
    '"STOPPED".',
  resultGuidance: CONTAINER_STOP_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description:
          "The container's `id` as `container_list` reports it, on the system " +
          'being targeted. A string, never a number.',
      },
      force: {
        type: 'boolean',
        description:
          'Bring the container down without waiting for it to stop on its own. ' +
          'Required — there is no default. Unwritten data can be lost. On ' +
          'TrueNAS 27 and later this also sets `force_after_timeout`.',
      },
      timeout: {
        type: 'integer',
        minimum: 0,
        description:
          'How long the system waits for the container to stop, in the unit ' +
          'the API declares for it, which is none. HONOURED ONLY ON TrueNAS ' +
          '25.10: it is not sent on 27 and later, which have no such ' +
          "parameter. Omitted, the system's own default applies.",
      },
    },
    required: ['id', 'force'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Records the operation; data a forced stop loses is stated in the description and plan.
  destructiveness: 'reversible',
  // An id means a different container on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const args = parseContainerStopArgs(rawArgs);
    return args.timeout === null
      ? { id: args.id, force: args.force }
      : { id: args.id, force: args.force, timeout: args.timeout };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseContainerStopArgs(rawArgs);
    const reading = await readContainer(ctx, args.id);
    if (reading === null) {
      throw new Error(`No container with id \`${args.id}\` on this system — ${CONTAINER_IDS_FROM}`);
    }
    return [
      containerReadStep(CONTAINER_STOP_WATCH_SECONDS),
      {
        method: 'ops.containerStop',
        params: [args.id, stopOptions(args)],
        description:
          `Stop ${describeContainer(reading, args.id)}. ${containerStateSentence(reading)} ` +
          `${versionSentence(ctx)} This reaches \`virt.instance.stop\` on TrueNAS 25.10 and ` +
          '`container.stop` on 27 and later, a background job on both. ' +
          `${forceSentence(args.force, args.timeout, STOP_FORCE_ON_2510)} ` +
          watchSentence(CONTAINER_STOP_WATCH_SECONDS),
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseContainerStopArgs(rawArgs);
    const previous = await attemptContainer(ctx, args.id);
    const watched = await watchOperation(
      ctx.system.client.ops.containerStop(args.id, stopOptions(args)),
      { watchMs: CONTAINER_STOP_WATCH_MS, successStates: CONTAINER_JOB_SUCCESS_STATES },
    );
    const resulting = await attemptContainer(ctx, args.id);
    return {
      ...containerOutcome(args.id, ctx, previous, resulting),
      requested_force: args.force,
      requested_timeout: args.timeout,
      watched_seconds: CONTAINER_STOP_WATCH_SECONDS,
      ...watched,
    };
  },
};

// ─── container_restart ───────────────────────────────────────────────────────

const CONTAINER_RESTART_WATCH_MS = 30_000;
const CONTAINER_RESTART_WATCH_SECONDS = CONTAINER_RESTART_WATCH_MS / 1000;

type ContainerRestartArgs = ContainerStopArgs;

function parseContainerRestartArgs(args: Record<string, unknown>): ContainerRestartArgs {
  return parseContainerStopArgs(args);
}

function restartOptions(args: ContainerRestartArgs): RestartOptions {
  return stopOptions(args);
}

/** One text so no edit keeps "stop then start" and drops that a failed stop still starts. */
const RESTART_COMPOSITION =
  'A RESTART IS ONE MIDDLEWARE JOB ON TrueNAS 25.10 AND TWO CALLS ON 27 AND LATER, and the ' +
  'difference is not cosmetic. On 25.10 this is `virt.instance.restart`, which the middleware ' +
  'performs as a single job. On 27 and later THERE IS NO SUCH METHOD and the operation composes ' +
  'one: it runs `container.stop` as a job and then calls `container.start` inline once that job ' +
  'COMPLETES — INCLUDING WHERE THE STOP JOB COMPLETED IN A FAILED STATE, so a failed stop does ' +
  'not prevent the start being attempted; only a stop that errors outright does. On those ' +
  'versions NOTHING IS REPORTED ABOUT THE OPERATION UNTIL THE STOP HAS FINISHED, so a watch ' +
  'that runs out while the container is still shutting down reports having seen nothing rather ' +
  'than reporting progress. NONE OF THAT IS ON THE API SURFACE — it is read from the client\'s ' +
  'own composition and is NOT something this catalog can check.';

const CONTAINER_RESTART_GUIDANCE =
  'A `changed: false` ACROSS A RESTART IS THE ORDINARY ANSWER FOR ONE THAT ' +
  'WORKED, since a container that was running and is running again read the ' +
  'same both times — `changed` is the two status readings compared and is NOT a ' +
  'statement about whether the container was restarted. A restart also passes ' +
  'THROUGH being stopped on its way back up, so a `resulting_status` of ' +
  '`STOPPED` is as likely to be a container part-way through as one that failed ' +
  'to come back, AND THIS TOOL DOES NOT SEPARATE THE TWO. ' +
  CONTAINER_OUTCOME_GUIDANCE +
  ' Where the operation was composed from a stop and a start, `job_state`, ' +
  '`job_succeeded` and `job_error` are ALL ABOUT THE STOP HALF — the start half ' +
  'runs inline and reports no job — so a `job_succeeded` of true says the ' +
  'container was stopped and says nothing about whether it came back; ' +
  '`resulting_status` is what speaks to that. THIS TOOL CANNOT STOP A RUNNING ' +
  'JOB once it has started one, cannot start or stop a container without the ' +
  'other half (`container_start` and `container_stop` do), cannot suspend or ' +
  'resume one, and CANNOT RECOVER DATA A FORCED STOP LOST.';

export const containerRestart: MutatingTool = {
  name: 'container_restart',
  description:
    'Restarts one container on a TrueNAS system — stopping it and starting it ' +
    'again — and reports how far it got. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it ' +
    'starts the restart. ' +
    CONTAINER_VERB_PREAMBLE +
    ' ' +
    RESTART_COMPOSITION +
    ' `force` IS REQUIRED AND HAS NO DEFAULT, and it governs how the container ' +
    'is BROUGHT DOWN — `virt.instance.restart`\'s own `stop_args` on TrueNAS ' +
    '25.10, where the restart is one job, and the stopping half\'s ' +
    '`container.stop` options on 27 and later, where it is two calls. `force: ' +
    'true` brings the container down without waiting for it and ' +
    'ANYTHING IT HAD NOT WRITTEN TO DISK CAN BE LOST; `force: false` asks it to ' +
    'stop and lets it go on its own. On TrueNAS 27 and later this one argument ' +
    'sets BOTH the stop\'s `force` and its `force_after_timeout`. `timeout` is ' +
    'optional, IS NOT SENT AT ALL ON 27 AND LATER — those versions have no such ' +
    'parameter — and NO UNIT IS ASSERTED for it. Omitted, the system\'s own ' +
    'default applies. THE RESULT IS ABOUT THE OPERATION THIS CALL STARTED, AND ' +
    '"STARTED" IS NOT "RESTARTED".',
  resultGuidance: CONTAINER_RESTART_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description:
          "The container's `id` as `container_list` reports it, on the system " +
          'being targeted. A string, never a number.',
      },
      force: {
        type: 'boolean',
        description:
          'Bring the container down without waiting for it to stop on its own, ' +
          'in the stopping half of the restart. Required — there is no ' +
          'default. Unwritten data can be lost. On TrueNAS 27 and later this ' +
          'also sets `force_after_timeout`.',
      },
      timeout: {
        type: 'integer',
        minimum: 0,
        description:
          'How long the system waits for the container to stop, in the unit ' +
          'the API declares for it, which is none. HONOURED ONLY ON TrueNAS ' +
          '25.10: it is not sent on 27 and later, which have no such ' +
          "parameter. Omitted, the system's own default applies.",
      },
    },
    required: ['id', 'force'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // As `container_stop`: the field records the operation, not data a forced stop loses.
  destructiveness: 'reversible',
  // An id means a different container on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const args = parseContainerRestartArgs(rawArgs);
    return args.timeout === null
      ? { id: args.id, force: args.force }
      : { id: args.id, force: args.force, timeout: args.timeout };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseContainerRestartArgs(rawArgs);
    const reading = await readContainer(ctx, args.id);
    if (reading === null) {
      throw new Error(`No container with id \`${args.id}\` on this system — ${CONTAINER_IDS_FROM}`);
    }
    return [
      containerReadStep(CONTAINER_RESTART_WATCH_SECONDS),
      {
        method: 'ops.containerRestart',
        params: [args.id, restartOptions(args)],
        description:
          `Restart ${describeContainer(reading, args.id)}. ${containerStateSentence(reading)} ` +
          `${versionSentence(ctx)} ${RESTART_COMPOSITION} ` +
          `${forceSentence(args.force, args.timeout, RESTART_FORCE_ON_2510)} ` +
          watchSentence(CONTAINER_RESTART_WATCH_SECONDS),
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseContainerRestartArgs(rawArgs);
    const previous = await attemptContainer(ctx, args.id);
    const watched = await watchOperation(
      ctx.system.client.ops.containerRestart(args.id, restartOptions(args)),
      { watchMs: CONTAINER_RESTART_WATCH_MS, successStates: CONTAINER_JOB_SUCCESS_STATES },
    );
    const resulting = await attemptContainer(ctx, args.id);
    return {
      ...containerOutcome(args.id, ctx, previous, resulting),
      requested_force: args.force,
      requested_timeout: args.timeout,
      watched_seconds: CONTAINER_RESTART_WATCH_SECONDS,
      ...watched,
    };
  },
};
