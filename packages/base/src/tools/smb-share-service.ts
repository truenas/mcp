import type { CallParams, JobParams } from '@truenas/api-client';
import { firstValueFrom } from 'rxjs';
import { ApiSurface, PlanStep, ToolContext } from '@/catalog/tool';
import { errorText, WATCH_ERROR_GUIDANCE, watchJob, WatchedJob } from '@/tools/common';
import {
  attemptService,
  SERVICE_JOB_SUCCESS_STATES,
  ServiceAttempt,
  ServiceLookup,
  serviceLookupOf,
  serviceReadParams,
} from '@/tools/services';
import { SMB_SERVICE } from '@/tools/smb';

/**
 * The SMB service behind a new share: what `smb_share_create`'s plan says about
 * it, the two calls that start it and keep it starting at boot, and the read
 * after them (truenas-mcp#55). Internal like `common.ts`, and not a family.
 *
 * A share created while `cifs` is stopped reads as a success and nobody can
 * connect to it. So by default the create is followed by `service.control`
 * START and `service.update` with `enable: true`, each its own plan step, and
 * `start_service: false` leaves the service alone for an administrator staging
 * shares. The two calls are the ones `service_control` and
 * `service_set_start_on_boot` make, and the service is read through
 * `services.ts`'s own `attemptService`, so a service has one reading (#44).
 *
 * THE TWO CALLS ARE SENT WHATEVER THE SERVICE READ AS. The plan reads the
 * service and states what it found, and `execute` does not read it before the
 * calls or skip one: the token binds the arguments and not the plan, so a call
 * skipped on a fresh reading would be `execute` branching on state the token
 * cannot bind (#119). Whether the middleware treats a START of a running
 * service as a no-op is `(unconfirmed)`, as `service_control` says, and the plan
 * says so where the service read as running.
 *
 * Both calls come after the create, so the create's failure is still the
 * tool's, and theirs are data in the result (#198): the share exists by then.
 */

/** How long the start's job is watched before the result reports what it has. */
const SMB_START_WATCH_MS = 30_000;

/** Seconds, for the plan and the result, so the bound is stated in one unit. */
export const SMB_START_WATCH_SECONDS = SMB_START_WATCH_MS / 1000;

/** The params of the start, typed off the JOB directory as `service_control`'s are. */
const START_PARAMS: JobParams<ApiSurface, 'service.control'> = ['START', SMB_SERVICE];

/** The params of the boot setting, the one field `service_set_start_on_boot` sends. */
const START_ON_BOOT_PARAMS: CallParams<ApiSurface, 'service.update'> = [SMB_SERVICE, { enable: true }];

/** Whether the service is running, as the plan and the result both read a state. */
type Running = 'YES' | 'NO' | 'UNKNOWN';

/**
 * YES only for `RUNNING` and NO only for `STOPPED`, the two words
 * `services_status` names; any other word, and a state not read, is UNKNOWN and
 * never read as running.
 */
function runningOf(state: string | null): Running {
  if (state === 'RUNNING') return 'YES';
  if (state === 'STOPPED') return 'NO';
  return 'UNKNOWN';
}

/** What the plan says the service is, from one read made when the plan is made. */
function readingSentence(attempt: ServiceAttempt): string {
  if (attempt.error !== null) {
    return (
      `The SMB service (\`${SMB_SERVICE}\`) could not be read when this plan was made ` +
      `(${attempt.error}), so whether it is running and whether it starts at ` +
      'boot are UNKNOWN — not assumed to be running.'
    );
  }
  const reading = attempt.reading;
  if (reading === null || !reading.listed) {
    return (
      `The system listed no \`${SMB_SERVICE}\` service when this plan was made, so whether ` +
      'anything serves SMB is UNKNOWN.'
    );
  }
  const { state, start_on_boot: boot } = reading;
  const running =
    state === null
      ? 'reported no run state this tool could read, so whether it is running is UNKNOWN'
      : `read as \`${state}\``;
  const atBoot =
    boot === null
      ? 'whether it starts at boot is UNKNOWN'
      : boot
        ? 'it IS set to start at boot'
        : 'it is NOT set to start at boot';
  return `When this plan was made the SMB service (\`${SMB_SERVICE}\`) ${running}, and ${atBoot}.`;
}

/**
 * What the create step says about the service, for either value of
 * `start_service`. Leaving it alone is stated in terms of whether anyone can
 * connect, because that is the reading the share's own success hides.
 */
function createServiceSentence(attempt: ServiceAttempt, start: boolean): string {
  const reading = readingSentence(attempt);
  if (start) {
    return (
      ` ${reading} The steps after this one start it now and set it to start at every boot, ` +
      'whatever this reading says, so the share can be reached and still can after a reboot.'
    );
  }
  const left = {
    YES: 'The share can be reached while it keeps running.',
    NO: 'NOBODY CAN CONNECT TO THIS SHARE UNTIL THE SMB SERVICE IS STARTED.',
    UNKNOWN:
      'WHETHER ANYONE CAN CONNECT TO THIS SHARE IS NOT ESTABLISHED: nobody can until the SMB ' +
      'service is running.',
  }[runningOf(attempt.reading?.state ?? null)];
  const boot =
    attempt.reading?.start_on_boot === true
      ? ''
      : ' Unless it is set to start at boot, nobody can connect after a reboot until it is started again.';
  return (
    ` ${reading} THE SMB SERVICE IS LEFT AS IT IS (\`start_service\` false). ${left}${boot} ` +
    '`service_control` starts it and `service_set_start_on_boot` sets it to start at boot.'
  );
}

/** The start step, which says it is sent whatever the plan-time reading said. */
function startStep(attempt: ServiceAttempt): PlanStep {
  const already =
    attempt.reading?.state === 'RUNNING'
      ? ' It already read as `RUNNING`, and the start is still sent: whether the system treats ' +
        'the start of a running service as a no-op is (unconfirmed).'
      : '';
  return {
    method: 'service.control',
    params: START_PARAMS,
    description:
      `Start the SMB service (\`${SMB_SERVICE}\`) so the share can be reached.${already} ` +
      'Starting a service interrupts nothing already connected. This starts a background job, ' +
      "followed through the client's own tracking, which reads `core.get_jobs` and changes " +
      `nothing, for at most ${SMB_START_WATCH_SECONDS} seconds; the start continues after that. ` +
      'IF IT FAILS, THE SHARE IS STILL CREATED: the failure is reported in the result, not ' +
      'raised.',
    summary: 'Start the SMB service',
    kind: 'change',
  };
}

/** The boot step: the one field `service_set_start_on_boot` sends. */
function startOnBootStep(attempt: ServiceAttempt): PlanStep {
  const already =
    attempt.reading?.start_on_boot === true
      ? ' It already read as set to start at boot, and the call is still sent.'
      : '';
  return {
    method: 'service.update',
    params: START_ON_BOOT_PARAMS,
    description:
      `Set the SMB service (\`${SMB_SERVICE}\`) to start at every boot; \`enable\` is the only ` +
      `field sent.${already} IF IT FAILS, THE SHARE IS STILL CREATED: the failure is reported ` +
      'in the result, not raised.',
    summary: 'Set the SMB service to start at boot',
    kind: 'change',
  };
}

/** The read after every call, which is what the result's `smb_service` reports. */
function serviceReadStep(): PlanStep {
  return {
    method: 'service.query',
    params: serviceReadParams(),
    description:
      'Read the services this system reports, after the calls above, to report whether the SMB ' +
      `service (\`${SMB_SERVICE}\`) is running and set to start at boot. Changes nothing, and ` +
      'reads every service rather than filtering for one.',
    summary: 'Check the SMB service is running',
    kind: 'check',
  };
}

/**
 * The create step's `caution` where the service is left alone: whether anyone
 * can connect, which the share's own success hides. Absent where it starts the
 * service, and where it read as running and not read as off at boot: a boot
 * setting that could not be read is the description's to state, not a claim.
 */
function createServiceCaution(attempt: ServiceAttempt, start: boolean): string | undefined {
  if (start) return undefined;
  const afterReboot =
    attempt.reading?.start_on_boot === false
      ? 'Nobody can connect after a reboot until the SMB service is started again'
      : undefined;
  return {
    YES: afterReboot,
    NO: 'The SMB service is stopped, so nobody can connect yet',
    UNKNOWN: "Nobody can connect until the SMB service is running, and whether it is couldn't be read",
  }[runningOf(attempt.reading?.state ?? null)];
}

/**
 * The service half of `smb_share_create`'s plan: a sentence and a caution for
 * the create step, and the steps after it. The plan-time read is not a step,
 * since `execute` does not make it (#119), and its failure is stated rather
 * than failing the plan (#154).
 */
export async function smbServicePlan(
  ctx: ToolContext,
  start: boolean,
): Promise<{ sentence: string; caution: string | undefined; steps: PlanStep[] }> {
  const attempt = await attemptService(ctx, SMB_SERVICE);
  const calls = start ? [startStep(attempt), startOnBootStep(attempt)] : [];
  return {
    sentence: createServiceSentence(attempt, start),
    caution: createServiceCaution(attempt, start),
    steps: [...calls, serviceReadStep()],
  };
}

/** How the start went: its rejection before any job was seen, or the watch. */
type StartOutcome = { call_error: string | null } & WatchedJob;

/** What the boot setting call did. */
interface StartOnBootOutcome {
  call_error: string | null;
}

/** The result's account of the service. */
export interface SmbServiceOutcome {
  service: string;
  start_service: boolean;
  start: StartOutcome | null;
  start_on_boot_update: StartOnBootOutcome | null;
  lookup: ServiceLookup;
  read_error: string | null;
  state: string | null;
  start_on_boot: boolean | null;
  running: Running;
}

/** A start whose call failed before any job was seen, in the watch's own fields. */
function failedStart(reason: unknown): StartOutcome {
  return {
    call_error: errorText(reason),
    job_id: null,
    ended: false,
    succeeded: null,
    job_state: null,
    error: null,
    finished_at: null,
    watch_error: null,
  };
}

async function startService(ctx: ToolContext): Promise<StartOutcome> {
  const api = ctx.system.client.api;
  try {
    const job = await watchJob(api, api.callAndGetJobId('service.control', START_PARAMS), {
      watchMs: SMB_START_WATCH_MS,
      successStates: SERVICE_JOB_SUCCESS_STATES,
    });
    return { call_error: null, ...job };
  } catch (reason) {
    return failedStart(reason);
  }
}

async function setStartOnBoot(ctx: ToolContext): Promise<StartOnBootOutcome> {
  try {
    // The answer is the row id and says nothing about the setting; the read
    // after the calls is what reports it.
    await firstValueFrom(ctx.system.client.api.call('service.update', START_ON_BOOT_PARAMS));
    return { call_error: null };
  } catch (reason) {
    return { call_error: errorText(reason) };
  }
}

/**
 * The calls after the create, made or not by `start` alone, and the read after
 * them. Nothing here throws: the share already exists.
 */
export async function smbServiceAfterCreate(ctx: ToolContext, start: boolean): Promise<SmbServiceOutcome> {
  const started = start ? await startService(ctx) : null;
  const booted = start ? await setStartOnBoot(ctx) : null;
  const resulting = await attemptService(ctx, SMB_SERVICE);
  const state = resulting.reading?.state ?? null;
  return {
    service: SMB_SERVICE,
    start_service: start,
    start: started,
    start_on_boot_update: booted,
    lookup: serviceLookupOf(resulting),
    read_error: resulting.error,
    state,
    start_on_boot: resulting.reading?.start_on_boot ?? null,
    running: runningOf(state),
  };
}

/** How to read `smb_service`; part of `smb_share_create`'s result guidance. */
export const SMB_SERVICE_GUIDANCE =
  '`smb_service` says whether the share can be reached, which `share` does not: ' +
  'A SHARE THAT EXISTS IS NOT A SHARE ANYONE CAN CONNECT TO. `start_service` is ' +
  'whether the start and the boot setting were sent. `start` is the start, null ' +
  'where it was not sent: `call_error` is why the call failed before any job ' +
  'was seen and null otherwise, and the other fields are the job as ' +
  '`service_control` reports one — `ended` false means nothing was established ' +
  `within the ${SMB_START_WATCH_SECONDS}-second watch, not that it failed. ` +
  '`start_on_boot_update` is the boot setting call, null where it was not sent, ' +
  'with `call_error` likewise. A FAILURE OF EITHER DOES NOT UNDO THE SHARE. ' +
  '`state` and `start_on_boot` are read from `service.query` after those calls, ' +
  'as `services_status` reports them, and are null where they could not be read; ' +
  '`lookup` and `read_error` say what that read did, as on `service_control`. ' +
  '`running` is YES only where `state` is `RUNNING`, NO only where it is ' +
  '`STOPPED`, and UNKNOWN otherwise — a state not read is never taken as ' +
  'running. A running service is not proof a client can connect: the network, ' +
  "the share's settings and the dataset's ACL still decide, and `share_access` " +
  'weighs the last two. In `start`, ' +
  WATCH_ERROR_GUIDANCE;
