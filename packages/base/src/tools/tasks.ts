import { isJobFinished } from '@truenas/api-client';
import type { CallParams, JobMethod, JobParams, JobState } from '@truenas/api-client';
import { firstValueFrom, of } from 'rxjs';
import { Role } from '@/interfaces';
import { ApiSurface, MutatingTool, PlanStep, ReadOnlyTool, ToolContext } from '@/catalog/tool';
import {
  agreement,
  booleanOrNull,
  endedJob,
  errorText,
  isoOrNull,
  jobArguments,
  jobMillis,
  NONE_REPORTED,
  numberOrNull,
  readStep,
  recordOrNull,
  requestedInstant,
  rowWithId,
  switchOutcome,
  switchSentence,
  textOrNull,
  WATCH_ERROR_GUIDANCE,
  watchJob,
  type WatchedJob,
  requiredId,
} from '@/tools/common';
import {
  cloudBackupEffect,
  cloudSyncEffect,
  cronEffect,
  initShutdownEffect,
  periodicSnapshotEffect,
  replicationEffect,
  rsyncEffect,
  RunScope,
  TaskEffect,
} from '@/tools/task-effects';
import { CronFields, DailyWindow, describeSchedule, FULL_DAY_BEGIN, FULL_DAY_END } from '@/tools/schedule';
import { cronJobStep, initShutdownStep, replicationAutoStep, WebUiStep, webUiSentence } from '@/tools/web-ui';

/**
 * Tasks family: the work a system does to itself on a schedule, and the jobs
 * it runs. The mutating tools act on kinds other families list too, and name a
 * task in its listing's terms.
 */

/** A task row's schedule, every field untyped: a row need not honour the client's type. */
interface Cron {
  minute?: unknown;
  hour?: unknown;
  dom?: unknown;
  month?: unknown;
  dow?: unknown;
  begin?: unknown;
  end?: unknown;
}


type Schedule = CronFields & DailyWindow;


function cronOf(schedule: unknown): Cron | null {
  return typeof schedule === 'object' && schedule !== null ? (schedule as Cron) : null;
}


/** Named field by field, so a schedule field a later release adds does not reach the caller. */
function cronFieldsOf(cron: Cron): CronFields {
  return {
    minute: textOrNull(cron.minute),
    hour: textOrNull(cron.hour),
    dom: textOrNull(cron.dom),
    month: textOrNull(cron.month),
    dow: textOrNull(cron.dow),
  };
}

/**
 * The cron fields and the daily window, which a cloud sync schedule does not
 * carry. Shared by `snapshot_tasks_list` and `snapshot_task_create`.
 */
function snapshotScheduleOf(value: unknown): Schedule | null {
  const cron = cronOf(value);
  return cron === null
    ? null
    : { ...cronFieldsOf(cron), begin: textOrNull(cron.begin), end: textOrNull(cron.end) };
}

export const snapshotTasksList: ReadOnlyTool = {
  name: 'snapshot_tasks_list',
  description:
    'Every periodic snapshot task on the system and the schedule it runs on. ' +
    '`id` is the task\'s numeric identity and `dataset` the dataset it ' +
    'snapshots, which matches `id` in `storage_list_datasets`. `recursive` is ' +
    "whether it snapshots that dataset's children too, and `enabled` whether " +
    'the task is switched on. A disabled task is listed and reported ' +
    '`enabled: false` rather than omitted, because a task nobody switched back ' +
    'on is exactly the one worth finding. Both are null where the system ' +
    'reported no value, which is not the same answer as false. ' +
    '`lifetime_value` and `lifetime_unit` are the retention — how long a ' +
    'snapshot this task takes is kept — as a number and one of `HOUR`, `DAY`, ' +
    '`WEEK`, `MONTH` or `YEAR`, so `2` and `WEEK` means its snapshots are ' +
    'destroyed a fortnight after they are taken. Each is null where the system ' +
    'reported no value, and a task whose retention could not be read is not a ' +
    'task that keeps its snapshots forever. `schedule` carries the cron fields ' +
    'as the system holds them: `minute`, `hour`, `dom` (day of the month), ' +
    '`month`, `dow` (day of the week), and `begin` and `end`, the daily window ' +
    'the task may run within. Each field is null where the system reported no ' +
    'value, and `schedule` itself is null where the task carries no readable ' +
    'schedule at all. `schedule_description` restates those fields in words — ' +
    '`at 02:00, every day`, or `every 4 hours at :00, every day, between 09:00 ' +
    'and 17:00`. It is null where the schedule is in a shape this tool does ' +
    'not render in words, and a null there says nothing about the task: it is ' +
    'a limit of this tool rather than a task without a schedule, and ' +
    '`schedule` is the exact account of when the task runs either way. This ' +
    'tool reports what is scheduled, not what happened — whether the last run ' +
    'of a task succeeded is not among these fields.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const tasks = await firstValueFrom(system.client.api.query('pool.snapshottask.query'));
    return tasks.map((task) => {
      const schedule = snapshotScheduleOf(task.schedule);
      return {
        id: task.id,
        dataset: task.dataset,
        // Null, not false: an unread switch is not a task that is off.
        enabled: task.enabled ?? null,
        recursive: task.recursive ?? null,
        schedule,
        schedule_description: schedule === null ? null : describeSchedule(schedule),
        lifetime_value: task.lifetime_value ?? null,
        lifetime_unit: task.lifetime_unit ?? null,
      };
    });
  },
};

/**
 * The states of a run that has ENDED, the same set as the client's
 * `isJobFinished`. Under any other state `time_finished` belongs to an earlier
 * run, so it is not reported as the last finish.
 */
const ENDED_JOB_STATES = new Set(['SUCCESS', 'FAILED', 'ABORTED', 'ERROR', 'FINISHED']);

/**
 * A job record: a cloud sync task's open `job` record, or a `core.get_jobs`
 * row, which is assignable since every field here is optional and `unknown`.
 */
interface LastRun {
  state?: unknown;
  time_finished?: unknown;
  error?: unknown;
}

function lastRunOf(job: unknown): LastRun | null {
  return typeof job === 'object' && job !== null ? (job as LastRun) : null;
}

/**
 * `job: null` (declared non-optional) is a task never run, so `NEVER_RUN`; an
 * unreadable record is null, which must not read as never run. Any other state
 * passes through as the system spelled it.
 */
function lastRunState(job: unknown): string | null {
  if (job === null) return 'NEVER_RUN';
  const reported = lastRunOf(job)?.state;
  return typeof reported === 'string' && reported.length > 0 ? reported : null;
}

function jobFinishedAt(run: LastRun | null, reported: string | null): string | null {
  if (run === null || reported === null || !ENDED_JOB_STATES.has(reported)) return null;
  return isoOrNull(jobMillis(run.time_finished));
}

/** An empty string is no error text, not an error message of no characters. */
function jobError(run: LastRun | null): string | null {
  const error = run?.error;
  return typeof error === 'string' && error.length > 0 ? error : null;
}

/**
 * One string field of a record, read without trusting the client's type for
 * it: a credential's declared `name`, for one, can arrive in the id-only form.
 */
function stringField(record: unknown, field: string): string | null {
  if (typeof record !== 'object' || record === null) return null;
  return textOrNull((record as Record<string, unknown>)[field]);
}

/**
 * Reads the whole-record and the id-only forms. Nothing else of the credential
 * is read: its `provider` holds the access key, token or password.
 */
function credentialId(credentials: unknown): number | null {
  const id =
    typeof credentials === 'object' && credentials !== null
      ? (credentials as { id?: unknown }).id
      : credentials;
  return numberOrNull(id);
}

export const cloudsyncTasksList: ReadOnlyTool = {
  name: 'cloudsync_tasks_list',
  description:
    'Every cloud sync task on the system: what it copies where, when it runs ' +
    "and how its last run went. `id` is the task's numeric identity and " +
    '`description` the name it was given, null where the system reported ' +
    'none. `direction` is `PUSH`, copying from this system out to the remote, ' +
    'or `PULL`, copying onto it. `path` is the local end — the source on a ' +
    '`PUSH` and the destination on a `PULL`. `bucket` and `folder` are the ' +
    'remote end; `bucket` is null on a provider that has no buckets, such as ' +
    'SFTP or WebDAV, and either is null where the system reported no value. ' +
    '`credential_id` and `credential_name` identify the stored credential the ' +
    'task authenticates with, and are the only account of it: no key, token, ' +
    'password or other secret appears anywhere in this result. `enabled` is ' +
    'whether the task is switched on and is null where the system reported no ' +
    'value; a disabled task is still listed, because a task nobody switched ' +
    'back on is exactly the one worth finding. `schedule` carries the cron ' +
    'fields as the system holds them: `minute`, `hour`, `dom` (day of the ' +
    'month), `month` and `dow` (day of the week). Each field is null where the ' +
    'system reported no value, and `schedule` itself is null where the task ' +
    'carries no readable schedule at all. A cloud sync task has no daily ' +
    'window, unlike a periodic snapshot task, so none is reported. ' +
    '`schedule_description` restates those fields in words — `at 02:00, every ' +
    'day`, or `every 4 hours at :00, on Monday and Thursday`. It is null where ' +
    'the schedule is in a shape this tool does not render in words, and a null ' +
    'there says nothing about the task: it is a limit of this tool rather than ' +
    'a task without a schedule, and `schedule` is the exact account of when ' +
    'the task runs either way. `state` is the state the system recorded for ' +
    'the last run. `SUCCESS`, `FINISHED`, `FAILED`, `ERROR` and `ABORTED` ' +
    'describe a run that ended; `RUNNING`, `WAITING`, `PENDING`, `HOLD` and ' +
    '`LOCKED` describe one that has not. `NEVER_RUN` is a task the system ' +
    'holds no run record for at all, and null is a run record this tool could ' +
    'not read — those two are different answers, and a task in either has not ' +
    'been shown to be working. A state a later TrueNAS release adds is passed ' +
    'through as the system spelled it, so `state` is not limited to that ' +
    'list. `finished_at` is when the last run ended, as an ISO 8601 UTC ' +
    'timestamp. It is reported only under the states that describe a run that ' +
    'ended, and is null under every other state including `RUNNING` — the ' +
    'system holds one job record per task, and while a run is going the time ' +
    'in it belongs to the run before. `error` is the text recorded with that ' +
    'run and is null where none was recorded, so a task in `FAILED` with a ' +
    'null `error` failed for a reason the system did not record; it has not ' +
    'succeeded. This tool reports tasks and their last run, not the contents ' +
    'of the remote — what is actually stored there is not among these fields.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const tasks = await firstValueFrom(system.client.api.query('cloudsync.query'));
    return tasks.map((task) => {
      const cron = cronOf(task.schedule);
      const schedule = cron === null ? null : cronFieldsOf(cron);
      const run = lastRunOf(task.job);
      const reported = lastRunState(task.job);
      return {
        id: task.id,
        description: stringField(task, 'description'),
        direction: task.direction,
        path: task.path,
        bucket: stringField(task.attributes, 'bucket'),
        folder: stringField(task.attributes, 'folder'),
        credential_id: credentialId(task.credentials),
        credential_name: stringField(task.credentials, 'name'),
        enabled: task.enabled ?? null,
        schedule,
        schedule_description: schedule === null ? null : describeSchedule(schedule),
        state: reported,
        finished_at: jobFinishedAt(run, reported),
        error: jobError(run),
      };
    });
  },
};

/** One section read, or the reason it could not be. */
interface Attempt<T> {
  value: T | null;
  error: string | null;
}

/**
 * One task type's rows, with a failure named rather than thrown. An answer that
 * is not a list is unreadable, never "none of that type". The read is a thunk
 * so a verb throwing synchronously is caught too.
 */
async function readTasks<T>(
  read: () => Promise<unknown>,
  noun: string,
  map: (row: unknown) => T,
): Promise<Attempt<T[]>> {
  try {
    const rows = await read();
    if (!Array.isArray(rows)) {
      return { value: null, error: `the system did not answer with a list of ${noun}` };
    }
    return { value: rows.map(map), error: null };
  } catch (reason) {
    return { value: null, error: errorText(reason) };
  }
}

/**
 * An unreadable entry is kept as a row of nulls: a listing one entry short
 * would say the system runs one fewer task on its own.
 */
function rowFields(row: unknown): Record<string, unknown> {
  return recordOrNull(row) ?? {};
}

function scheduleOf(row: Record<string, unknown>): CronFields | null {
  const cron = cronOf(row['schedule']);
  return cron === null ? null : cronFieldsOf(cron);
}

interface CronJobRow {
  id: number | null;
  description: string | null;
  user: string | null;
  enabled: boolean | null;
  schedule: CronFields | null;
  schedule_description: string | null;
  web_ui: WebUiStep;
}

/**
 * The `command` is NOT reported: it can hold an inlined password, key or token,
 * and a tool result reaches the model and the audit trail. `stdout` and
 * `stderr` are left out because the surface does not state which way round
 * they switch output.
 */
function mapCronJob(row: unknown): CronJobRow {
  const held = rowFields(row);
  const schedule = scheduleOf(held);
  const id = numberOrNull(held['id']);
  const description = textOrNull(held['description']);
  return {
    id,
    description,
    user: textOrNull(held['user']),
    enabled: booleanOrNull(held['enabled']),
    schedule,
    schedule_description: schedule === null ? null : describeSchedule(schedule),
    web_ui: cronJobStep(description, id),
  };
}

interface RsyncTaskRow {
  id: number | null;
  description: string | null;
  path: string | null;
  user: string | null;
  direction: string | null;
  mode: string | null;
  remote_host: string | null;
  remote_port: number | null;
  remote_module: string | null;
  remote_path: string | null;
  ssh_credential_id: number | null;
  ssh_credential_name: string | null;
  enabled: boolean | null;
  schedule: CronFields | null;
  schedule_description: string | null;
  state: string | null;
  finished_at: string | null;
  error: string | null;
}

/**
 * The SSH credential is read by id and name only: its `attributes` hold an SSH
 * private key, and a tool result reaches the model and its transcript.
 */
function mapRsyncTask(row: unknown): RsyncTaskRow {
  const held = rowFields(row);
  const schedule = scheduleOf(held);
  const run = lastRunOf(held['job']);
  const reported = lastRunState(held['job']);
  return {
    id: numberOrNull(held['id']),
    // The middleware's `desc`, under the name the other sections use.
    description: textOrNull(held['desc']),
    path: textOrNull(held['path']),
    user: textOrNull(held['user']),
    direction: textOrNull(held['direction']),
    mode: textOrNull(held['mode']),
    remote_host: textOrNull(held['remotehost']),
    remote_port: numberOrNull(held['remoteport']),
    remote_module: textOrNull(held['remotemodule']),
    remote_path: textOrNull(held['remotepath']),
    ssh_credential_id: credentialId(held['ssh_credentials']),
    ssh_credential_name: stringField(held['ssh_credentials'], 'name'),
    enabled: booleanOrNull(held['enabled']),
    schedule,
    schedule_description: schedule === null ? null : describeSchedule(schedule),
    state: reported,
    finished_at: jobFinishedAt(run, reported),
    error: jobError(run),
  };
}

interface CloudBackupRow {
  id: number | null;
  description: string | null;
  path: string | null;
  bucket: string | null;
  folder: string | null;
  credential_id: number | null;
  credential_name: string | null;
  keep_last: number | null;
  enabled: boolean | null;
  schedule: CronFields | null;
  schedule_description: string | null;
  state: string | null;
  finished_at: string | null;
  error: string | null;
}

/**
 * The row carries `password`, the repository's encryption passphrase, and a
 * credential whose `provider` holds the access key; naming fields one by one
 * keeps both, and `pre_script`/`post_script`, out of the result.
 */
function mapCloudBackup(row: unknown): CloudBackupRow {
  const held = rowFields(row);
  const schedule = scheduleOf(held);
  const run = lastRunOf(held['job']);
  const reported = lastRunState(held['job']);
  return {
    id: numberOrNull(held['id']),
    description: textOrNull(held['description']),
    path: textOrNull(held['path']),
    bucket: stringField(held['attributes'], 'bucket'),
    folder: stringField(held['attributes'], 'folder'),
    credential_id: credentialId(held['credentials']),
    credential_name: stringField(held['credentials'], 'name'),
    keep_last: numberOrNull(held['keep_last']),
    enabled: booleanOrNull(held['enabled']),
    schedule,
    schedule_description: schedule === null ? null : describeSchedule(schedule),
    state: reported,
    finished_at: jobFinishedAt(run, reported),
    error: jobError(run),
  };
}

interface InitShutdownScriptRow {
  id: number | null;
  comment: string | null;
  type: string | null;
  when: string | null;
  enabled: boolean | null;
  timeout: number | null;
  web_ui: WebUiStep;
}

/**
 * No `schedule` key at all: the script runs at a lifecycle point, and a null
 * schedule would read as one that could not be read. Neither `command` nor the
 * `script` path is reported, for {@link mapCronJob}'s reason.
 */
function mapInitShutdownScript(row: unknown): InitShutdownScriptRow {
  const held = rowFields(row);
  const id = numberOrNull(held['id']);
  const comment = textOrNull(held['comment']);
  return {
    id,
    comment,
    type: textOrNull(held['type']),
    when: textOrNull(held['when']),
    enabled: booleanOrNull(held['enabled']),
    // Unsuffixed: the surface states no unit.
    timeout: numberOrNull(held['timeout']),
    web_ui: initShutdownStep(comment, id),
  };
}

/**
 * One tool with four sections rather than four tools, so a kind that could not
 * be read is visible in the answer. Not `scheduled_…`: an init/shutdown script
 * is not scheduled.
 */
export const automatedTasksList: ReadOnlyTool = {
  name: 'automated_tasks_list',
  description:
    'Every cron job, rsync task, cloud backup task and init/shutdown script on ' +
    'the system — the four remaining kinds of work a TrueNAS system starts on ' +
    'its own. THIS TOOL DOES NOT LIST PERIODIC SNAPSHOT TASKS OR CLOUD SYNC ' +
    'TASKS: those are `snapshot_tasks_list` and `cloudsync_tasks_list`, and an ' +
    'answer here says nothing about either. CLOUD BACKUP IS A DIFFERENT ENGINE ' +
    'FROM CLOUD SYNC, with its own tasks and its own schedule, so ' +
    '`cloud_backup_tasks` here and `cloudsync_tasks_list` are two separate ' +
    'sets and neither includes the other. `tasks_recent_runs` answers the ' +
    'other half: this lists what is ARRANGED, that lists what actually RAN. ' +
    'The result has FOUR SECTIONS — `cron_jobs`, `rsync_tasks`, ' +
    '`cloud_backup_tasks` and `init_shutdown_scripts` — which come from ' +
    'SEPARATE READS AND CAN FAIL INDEPENDENTLY. Each carries `unavailable`: ' +
    'null where that section was read, and otherwise what the system said ' +
    'about the failure — and then `entries` IS NULL BECAUSE THAT TASK TYPE WAS ' +
    'NEVER LISTED, not because the system holds none of them. An EMPTY ' +
    '`entries` is the opposite answer: the system listed that task type and ' +
    'there were none. A failure in one section never empties or falsifies ' +
    'another. Across every section, `id` is the numeric identity the ' +
    'middleware holds the task under, `enabled` is whether it is switched on, ' +
    'and a DISABLED TASK IS STILL LISTED and reported `enabled: false` rather ' +
    'than omitted, because a task nobody switched back on is exactly the one ' +
    'worth finding. Any field is null where the system reported no value this ' +
    'tool could read, and a null `enabled` is neither on nor off. AN ENTRY ' +
    'WHOSE FIELDS ARE ALL NULL IS STILL A TASK THE SYSTEM LISTED: it is kept ' +
    'rather than dropped, so the number of entries stays true. ' +
    'In `cron_jobs`: every job runs a shell command, and `user` is the account ' +
    'it runs it as — a job running arbitrary commands as root is visible here ' +
    'and nowhere else in this catalog. THE COMMAND ITSELF IS NOT RETURNED by any ' +
    'tool in this catalog: it is whatever the operator typed and can hold an ' +
    'inlined password, key or token. `web_ui`, on each entry here and in ' +
    '`init_shutdown_scripts`, names the web UI page that shows it, as read from ' +
    'TrueNAS\'s current source (an earlier release may differ). ' +
    '`description` is the name the job was given. ' +
    'Whether the job\'s output is discarded or mailed is NOT reported. ' +
    'In `rsync_tasks`: `path` is the local end and `direction` is `PUSH`, ' +
    'copying from this system out to the remote, or `PULL`, copying onto it. ' +
    '`mode` is `SSH` or `MODULE` — how the task reaches the remote end. ' +
    '`remote_host`, `remote_port`, `remote_module` and `remote_path` are the ' +
    'remote end as the TASK ITSELF records it, and WHICH OF THEM A TASK ' +
    'CARRIES DEPENDS ON ITS MODE; each is null where the task records no ' +
    'value, which for a field its mode does not use is the normal case and is ' +
    'not a failure to read it. `ssh_credential_id` and `ssh_credential_name` ' +
    'identify the stored SSH credential and are the ONLY account of it: no ' +
    'private key, passphrase or host key appears anywhere in this result. THAT ' +
    "CREDENTIAL CAN ITSELF HOLD THE REMOTE SYSTEM'S HOSTNAME AND PORT, and " +
    'this tool does not read inside it — so a null `remote_host` on a task ' +
    'that names a credential is NOT evidence that the task has no remote host. ' +
    'NOTHING IN THIS CATALOG DESCRIBES A STORED SSH CREDENTIAL beyond the id ' +
    'and name here — `cloud_credentials_list` covers the cloud provider ' +
    'credentials a cloud sync or cloud backup task uses, which are a different ' +
    'store. `description` is the name the task was given. ' +
    'In `cloud_backup_tasks`: `path` is the local end, `bucket` and `folder` ' +
    'the remote one, and `bucket` is null on a provider that has no buckets. ' +
    '`credential_id` and `credential_name` identify the stored cloud ' +
    'credential and are the ONLY account of it. THE PASSPHRASE THE BACKUP ' +
    'REPOSITORY IS ENCRYPTED WITH IS NOT RETURNED, and neither are the access ' +
    'key, token or password inside the credential, or the scripts the task ' +
    'runs before and after itself. `keep_last` is how many backup snapshots ' +
    'the task retains. ' +
    'In `cron_jobs`, `rsync_tasks` and `cloud_backup_tasks`, `schedule` ' +
    'carries the cron fields as the system holds them: `minute`, `hour`, `dom` ' +
    '(day of the month), `month` and `dow` (day of the week). Each field is ' +
    'null where the system reported no value, and `schedule` itself is null ' +
    'where the task carries no readable schedule at all. None of these three ' +
    'has a daily window, unlike a periodic snapshot task, so none is reported. ' +
    '`schedule_description` restates those fields in words — `at 02:00, every ' +
    'day`, or `every 4 hours at :00, on Monday and Thursday`. It is null where ' +
    'the schedule is in a shape this tool does not render in words, and a null ' +
    'there says nothing about the task: it is a limit of this tool rather than ' +
    'a task without a schedule, and `schedule` is the exact account of when ' +
    'the task runs either way. ' +
    'In `rsync_tasks` and `cloud_backup_tasks` only, `state` is the state the ' +
    'system recorded for the LAST RUN. `SUCCESS`, `FINISHED`, `FAILED`, ' +
    '`ERROR` and `ABORTED` describe a run that ended; `RUNNING`, `WAITING`, ' +
    '`PENDING`, `HOLD` and `LOCKED` describe one that has not. `NEVER_RUN` is ' +
    'a task the system holds no run record for at all, and null is a run ' +
    'record this tool could not read — those two are different answers, and a ' +
    'task in either has not been shown to be working. A state a later TrueNAS ' +
    'release adds is passed through as the system spelled it, so `state` is ' +
    'not limited to that list. `finished_at` is when the last run ended, as an ' +
    'ISO 8601 UTC timestamp, reported only under the states that describe a ' +
    'run that ended and null under every other state including `RUNNING`. ' +
    '`error` is the text recorded with that run and is null where none was ' +
    'recorded, so a task in `FAILED` with a null `error` failed for a reason ' +
    'the system did not record; it has not succeeded. A CRON JOB ROW AND AN ' +
    'INIT/SHUTDOWN SCRIPT ROW CARRY NO RUN RECORD AT ALL, so those two ' +
    'sections report no `state`, `finished_at` or `error`, and NOTHING HERE ' +
    'SAYS WHETHER A CRON JOB HAS EVER SUCCEEDED — an entry in either section ' +
    'is a statement that the work is arranged and none at all about how it ' +
    'went. ' +
    'In `init_shutdown_scripts`: THESE ARE NOT SCHEDULED AND CARRY NO ' +
    'SCHEDULE. They run at a point in the system\'s lifecycle, which `when` ' +
    'names — `PREINIT` and `POSTINIT` are two points during startup and ' +
    '`SHUTDOWN` is on the way down — and no section field states a time of ' +
    'day, because there is none to state. `type` is `COMMAND`, a shell command ' +
    'inlined into the entry, or `SCRIPT`, a script file on the system. NEITHER ' +
    'THE COMMAND NOR THE SCRIPT PATH IS RETURNED, for the cron job\'s reason; ' +
    '`web_ui` names where the web UI shows them. `comment` is the free-text ' +
    'label the entry was given. `timeout` is ' +
    'how long the system waits for the entry before moving on, as the bare ' +
    'number the system reports. NO UNIT IS REPORTED FOR IT — the API states ' +
    'none — so read it as itself and ask rather than converting it. ' +
    'This tool only reports. It does not create, edit, run, enable, disable or ' +
    'delete any task, and it does not report the output of one.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    const [cronJobs, rsyncTasks, cloudBackups, scripts] = await Promise.all([
      readTasks(
        () => firstValueFrom(system.client.api.query('cronjob.query')),
        'cron jobs',
        mapCronJob,
      ),
      readTasks(
        () => firstValueFrom(system.client.api.query('rsynctask.query')),
        'rsync tasks',
        mapRsyncTask,
      ),
      readTasks(
        () => firstValueFrom(system.client.api.query('cloud_backup.query')),
        'cloud backup tasks',
        mapCloudBackup,
      ),
      readTasks(
        () => firstValueFrom(system.client.api.query('initshutdownscript.query')),
        'init/shutdown scripts',
        mapInitShutdownScript,
      ),
    ]);
    return {
      cron_jobs: { unavailable: cronJobs.error, entries: cronJobs.value },
      rsync_tasks: { unavailable: rsyncTasks.error, entries: rsyncTasks.value },
      cloud_backup_tasks: { unavailable: cloudBackups.error, entries: cloudBackups.value },
      init_shutdown_scripts: { unavailable: scripts.error, entries: scripts.value },
    };
  },
};

/** The middleware holds every job since it started, often thousands. */
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

function windowStart(raw: unknown, now: number): number {
  return requestedInstant(raw, 'since') ?? now - DEFAULT_WINDOW_MS;
}

/** Strict: coercing `"false"` or `0` would answer a different question. */
function failedOnly(raw: unknown): boolean {
  if (raw == null) return false;
  if (typeof raw !== 'boolean') throw new Error('"failed_only" must be a boolean');
  return raw;
}

/**
 * What `failed_only` EXCLUDES, rather than the failures it keeps, so a failure
 * state a later release adds survives the filter.
 */
const SUCCEEDED_JOB_STATES = new Set(['SUCCESS', 'FINISHED']);
const UNDER_WAY_JOB_STATES = new Set(['RUNNING', 'WAITING', 'PENDING', 'HOLD', 'LOCKED']);

/** An unreadable state counts as not succeeded, so it is never hidden from the failures. */
function notSucceeded(state: string | null): boolean {
  return state === null || !(SUCCEEDED_JOB_STATES.has(state) || UNDER_WAY_JOB_STATES.has(state));
}

/** Null, never zero: unread progress is not a job that has not started. */
function progressPercent(progress: unknown): number | null {
  const percent =
    typeof progress === 'object' && progress !== null
      ? (progress as { percent?: unknown }).percent
      : undefined;
  return typeof percent === 'number' && Number.isFinite(percent) ? percent : null;
}

/** Strict for the reason {@link failedOnly} is. */
function runningOnly(raw: unknown): boolean {
  if (raw == null) return false;
  if (typeof raw !== 'boolean') throw new Error('"running_only" must be a boolean');
  return raw;
}

/**
 * Written as what it excludes: a shorter list says less is running, so an
 * unknown or unread state is kept.
 */
function notEnded(state: string | null): boolean {
  return state === null || !ENDED_JOB_STATES.has(state);
}

/**
 * The arguments that narrow a listing are refused beside a named job rather
 * than applied: the default window would hide a long-running job. A flag sent
 * as `false` narrows nothing and is accepted.
 */
function namedJob(args: Record<string, unknown>): number | null {
  const raw = args['job_id'];
  if (raw == null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new Error('"job_id" must be a whole number');
  }
  if (args['since'] != null) {
    throw new Error('"job_id" names one job; "since" cannot be given with it');
  }
  for (const flag of ['failed_only', 'running_only']) {
    if (args[flag] === true) {
      throw new Error(`"job_id" names one job; "${flag}" cannot be given with it`);
    }
  }
  return raw;
}

/**
 * Bandwidth only: an unrecognised query parameter is dropped rather than
 * refused, so the handler matches the id on the response as well.
 */
function jobFilter(id: number | null): [['id', '=', number]] | [] {
  return id === null ? [] : [['id', '=', id]];
}

/**
 * A named job, and `running_only` without a `since`, take no bound: the default
 * day would drop exactly the long-running job worth following.
 */
function listingStart(
  args: Record<string, unknown>,
  id: number | null,
  running: boolean,
): number | null {
  if (id !== null) return null;
  if (running && args['since'] == null) return null;
  return windowStart(args['since'], Date.now());
}

/**
 * A job row's `arguments` and `credentials` can hold passwords, and `result`
 * and `logs_excerpt` are unbounded; none is reported. The mapping, not
 * `select`, is what guarantees that.
 */
export const tasksRecentRuns: ReadOnlyTool = {
  name: 'tasks_recent_runs',
  description:
    'Recent background jobs on the system, with failures called out. Every ' +
    'long-running operation on TrueNAS is a job — scrubs, replication, cloud ' +
    'sync, app upgrades, updates — so this answers what the system has been ' +
    'doing and what went wrong, across all of them at once. `id` is the ' +
    "job's numeric identity and `method` the API method it runs, such as " +
    '`pool.scrub.run` or `app.upgrade`; the method is what says which kind of ' +
    'operation a job is. `state` is the state the system recorded. `SUCCESS` ' +
    'and `FINISHED` describe a run that succeeded; `FAILED`, `ERROR` and ' +
    '`ABORTED` one that did not; `RUNNING`, `WAITING`, `PENDING`, `HOLD` and ' +
    '`LOCKED` one still under way. A state a later TrueNAS release adds is ' +
    'passed through as the system spelled it, so `state` is not limited to ' +
    'that list, and null is a state this tool could not read — a job in either ' +
    'has not been shown to have worked. `progress_percent` is how far through ' +
    'the job is, and `progress_description` what it says it is doing; each is ' +
    'null where the system reported no value, and a null percent is not zero. ' +
    '`started_at` is when the job started and `finished_at` when it ended, ' +
    'both as ISO 8601 UTC timestamps. `finished_at` is reported only under the ' +
    'states that describe a run that ended, and is null under every other ' +
    'state including `RUNNING`. Either is null where the system recorded no ' +
    'time this tool can read. `error` is the text recorded with a job that ' +
    'failed and is null where none was recorded, so a job in `FAILED` with a ' +
    'null `error` failed for a reason the system did not record; it has not ' +
    'succeeded. `failed_only` restricts the result to jobs that have not ' +
    'succeeded and are not still under way — the failure states above, plus ' +
    'any state this tool does not recognise or could not read, so a failure ' +
    'is never hidden by being unfamiliar. `running_only` restricts the result ' +
    'to jobs that have not ended — the under-way states above, plus any state ' +
    'this tool does not recognise or could not read, so a running job is ' +
    'never hidden by being unfamiliar either; the two cannot both be set. ' +
    '`since` bounds the result to jobs started at or after an ISO 8601 ' +
    'instant; omitted, THE LAST 24 HOURS, except under `running_only`, where ' +
    'omitting it reports every job still running however long ago it ' +
    'started. Otherwise an empty result means nothing matched within that ' +
    'window rather than that the system has never run the job in question. ' +
    'Pass `since` to look further back. A job whose start time could not be ' +
    'read is returned under any window, because nothing places it outside ' +
    'one. `job_id` asks about ONE job: the `job_id` a job-backed tool such as ' +
    '`cloudsync_run` returns, which is `id` here. It is reported whenever it ' +
    'started, as a list of at most one row, and cannot be combined with ' +
    '`since` or with either flag set true. An empty list means the system lists no job with that ' +
    'id, not that the job succeeded. The arguments a job ' +
    'was called with, its result, its credentials and its logs are NOT ' +
    'returned: arguments and credentials can hold passwords and keys, and no ' +
    'secret passes through this tool. This lists jobs, which are operations ' +
    'the system ran; what is arranged to start some of them is ' +
    '`snapshot_tasks_list`, `cloudsync_tasks_list` and `automated_tasks_list`, ' +
    'and a task that has never run has no job here at all. Note that the ' +
    'SCHEDULED runs of a cron job, and an init/shutdown script running at boot ' +
    'or shutdown, do not go through the job system and so DO NOT APPEAR HERE ' +
    'AT ALL — an empty result says nothing about either.',
  inputSchema: {
    type: 'object',
    properties: {
      failed_only: {
        type: 'boolean',
        default: false,
        description:
          'Only report jobs that did not succeed and are not still running. ' +
          'Default false, which reports every job in the window.',
      },
      running_only: {
        type: 'boolean',
        default: false,
        description:
          'Only report jobs that have not ended. Default false. Without ' +
          '`since`, no time bound applies.',
      },
      since: {
        type: 'string',
        description:
          'Only report jobs started at or after this instant, as an ISO 8601 ' +
          'timestamp — "2026-08-28T09:00:00Z" — or a date, "2026-08-28", ' +
          'which is midnight. A time given without a timezone is read as UTC. ' +
          'Omitted, the last 24 hours, or no bound under `running_only`.',
      },
      job_id: {
        type: 'integer',
        description:
          'Report only this job, whenever it started: the `job_id` a ' +
          'job-backed tool returned. Not combinable with `since`, or with ' +
          '`failed_only` or `running_only` set true.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    const id = namedJob(args);
    const failed = failedOnly(args['failed_only']);
    const running = runningOnly(args['running_only']);
    if (failed && running) {
      throw new Error('"failed_only" and "running_only" cannot both be set');
    }
    const since = listingStart(args, id, running);
    const jobs = await firstValueFrom(
      // `select` is bandwidth, not the boundary: an unrecognised option is
      // dropped rather than refused.
      system.client.api.query('core.get_jobs', jobFilter(id), {
        select: ['id', 'method', 'state', 'progress', 'time_started', 'time_finished', 'error'],
      }),
    );
    const rows = [];
    for (const job of jobs) {
      if (id !== null && job.id !== id) continue;
      const state = textOrNull(job.state);
      if (failed && !notSucceeded(state)) continue;
      if (running && !notEnded(state)) continue;
      const startedMillis = jobMillis(job.time_started);
      // A job with no readable start time is kept: nothing places it outside.
      if (since !== null && startedMillis !== null && startedMillis < since) continue;
      rows.push({
        id: job.id,
        method: job.method,
        state,
        // Not passed through: `progress.extra` is per-method and unbounded.
        progress_percent: progressPercent(job.progress),
        progress_description: stringField(job.progress, 'description'),
        started_at: isoOrNull(startedMillis),
        finished_at: jobFinishedAt(job, state),
        error: jobError(job),
      });
    }
    return rows;
  },
};

/**
 * `scheduled_task_set_enabled`: one tool over six kinds, since all six take
 * `(id, { enabled })` and answer with the updated entity. The kind is required
 * and never inferred: task ids are per-table, so id 3 names a different task
 * under each kind. Init/shutdown scripts are not a kind here because they are
 * not scheduled; {@link automatedTaskSetEnabled} takes them. Only `enabled` is
 * sent, so a concurrent edit to other fields is not reverted.
 */

/**
 * One kind of scheduled task. The methods are literal strings inside `read` and
 * `update` so the client's parameter types apply; `readMethod` and
 * `updateMethod` restate them for the plan.
 */
interface TaskKind {
  kind: string;
  noun: string;
  /** The catalog tool whose rows carry the `id` this tool takes. */
  listedBy: string;
  /**
   * The tool that reports this kind's cron fields: null for `replication`,
   * since `replication_status` carries no `schedule`.
   */
  cronFieldsListedBy: string | null;
  readMethod: string;
  updateMethod: string;
  read(ctx: ToolContext, id: number): Promise<unknown>;
  update(ctx: ToolContext, id: number, enabled: boolean): Promise<unknown>;
  /** Whether the schedule declares a daily window (`begin`/`end`) as well. */
  hasWindow: boolean;
  setSchedule(ctx: ToolContext, id: number, schedule: SentSchedule): Promise<unknown>;
  /**
   * The task in its listing's terms. A null value is stated as absent rather
   * than dropped, so a missing description is visible to the approver.
   */
  label(row: Record<string, unknown>): [string, string | null][];
  /** What the task deletes each run, stated wherever a plan re-arms it. */
  effect(row: Record<string, unknown>, scope: RunScope): TaskEffect;
}

/**
 * The window is read for every kind: one without `begin` reads it as null, and
 * `describeSchedule` renders nothing for a half window.
 */
function taskSchedule(row: Record<string, unknown>): (CronFields & Partial<DailyWindow>) | null {
  const cron = cronOf(row['schedule']);
  if (cron === null) return null;
  return { ...cronFieldsOf(cron), begin: textOrNull(cron.begin), end: textOrNull(cron.end) };
}

/**
 * A schedule not rendered in words is stated as that, never as no schedule, and
 * points at the tool reporting its cron fields where one does. Takes the
 * pointer rather than a {@link TaskKind} so {@link snapshotTaskRun} can share it.
 */
function schedulePhrase(cronFieldsListedBy: string | null, row: Record<string, unknown>): string {
  return `schedule ${scheduleWordsOf(cronFieldsListedBy, row)}`;
}

/** {@link schedulePhrase} without the word "schedule" in front. */
function scheduleWordsOf(cronFieldsListedBy: string | null, row: Record<string, unknown>): string {
  const schedule = taskSchedule(row);
  const words = schedule === null ? null : describeSchedule(schedule);
  if (words !== null) return words;
  return cronFieldsListedBy === null
    ? '(not rendered in words here, and no tool in this catalog reports its cron fields)'
    : `(not rendered in words here; \`${cronFieldsListedBy}\` reports its cron fields)`;
}

function taskLabels(spec: TaskKind, row: Record<string, unknown>): string[] {
  return spec
    .label(row)
    .map(([name, value]) => `${name} ${value === null ? NONE_REPORTED : `"${value}"`}`);
}

/** The task as its listing names it, so the approver recognises more than an id. */
function describeTask(spec: TaskKind, row: Record<string, unknown>, id: number): string {
  const labelled = taskLabels(spec, row);
  return `the ${spec.noun} with ${[...labelled, schedulePhrase(spec.cronFieldsListedBy, row)].join(', ')} (id ${id})`;
}

const TASK_KINDS: TaskKind[] = [
  {
    kind: 'periodic_snapshot',
    noun: 'periodic snapshot task',
    listedBy: 'snapshot_tasks_list',
    cronFieldsListedBy: 'snapshot_tasks_list',
    readMethod: 'pool.snapshottask.query',
    updateMethod: 'pool.snapshottask.update',
    read: (ctx, id) =>
      firstValueFrom(ctx.system.client.api.query('pool.snapshottask.query', [['id', '=', id]])),
    update: (ctx, id, enabled) =>
      firstValueFrom(ctx.system.client.api.call('pool.snapshottask.update', [id, { enabled }])),
    hasWindow: true,
    setSchedule: (ctx, id, schedule) =>
      firstValueFrom(ctx.system.client.api.call('pool.snapshottask.update', [id, { schedule }])),
    label: (row) => [['dataset', textOrNull(row['dataset'])]],
    effect: periodicSnapshotEffect,
  },
  {
    kind: 'cloud_sync',
    noun: 'cloud sync task',
    listedBy: 'cloudsync_tasks_list',
    cronFieldsListedBy: 'cloudsync_tasks_list',
    readMethod: 'cloudsync.query',
    updateMethod: 'cloudsync.update',
    read: (ctx, id) =>
      firstValueFrom(ctx.system.client.api.query('cloudsync.query', [['id', '=', id]])),
    update: (ctx, id, enabled) =>
      firstValueFrom(ctx.system.client.api.call('cloudsync.update', [id, { enabled }])),
    hasWindow: false,
    setSchedule: (ctx, id, schedule) =>
      firstValueFrom(ctx.system.client.api.call('cloudsync.update', [id, { schedule }])),
    // The remote end is named because a SYNC or MOVE deletes there on a PUSH.
    label: (row) => [
      ['description', textOrNull(row['description'])],
      ['path', textOrNull(row['path'])],
      ['direction', textOrNull(row['direction'])],
      ['remote bucket', stringField(row['attributes'], 'bucket')],
      ['remote folder', stringField(row['attributes'], 'folder')],
    ],
    effect: cloudSyncEffect,
  },
  {
    kind: 'replication',
    noun: 'replication task',
    listedBy: 'replication_status',
    cronFieldsListedBy: null,
    readMethod: 'replication.query',
    updateMethod: 'replication.update',
    read: (ctx, id) =>
      firstValueFrom(ctx.system.client.api.query('replication.query', [['id', '=', id]])),
    update: (ctx, id, enabled) =>
      firstValueFrom(ctx.system.client.api.call('replication.update', [id, { enabled }])),
    hasWindow: true,
    setSchedule: (ctx, id, schedule) =>
      firstValueFrom(ctx.system.client.api.call('replication.update', [id, { schedule }])),
    label: (row) => [
      ['name', textOrNull(row['name'])],
      ['target dataset', textOrNull(row['target_dataset'])],
    ],
    effect: replicationEffect,
  },
  {
    kind: 'cron',
    noun: 'cron job',
    listedBy: 'automated_tasks_list',
    cronFieldsListedBy: 'automated_tasks_list',
    readMethod: 'cronjob.query',
    updateMethod: 'cronjob.update',
    read: (ctx, id) =>
      firstValueFrom(ctx.system.client.api.query('cronjob.query', [['id', '=', id]])),
    update: (ctx, id, enabled) =>
      firstValueFrom(ctx.system.client.api.call('cronjob.update', [id, { enabled }])),
    hasWindow: false,
    setSchedule: (ctx, id, schedule) =>
      firstValueFrom(ctx.system.client.api.call('cronjob.update', [id, { schedule }])),
    // Never the `command`: it can hold an inlined secret, and a plan is recorded.
    label: (row) => [
      ['description', textOrNull(row['description'])],
      ['user', textOrNull(row['user'])],
    ],
    effect: cronEffect,
  },
  {
    kind: 'rsync',
    noun: 'rsync task',
    listedBy: 'automated_tasks_list',
    cronFieldsListedBy: 'automated_tasks_list',
    readMethod: 'rsynctask.query',
    updateMethod: 'rsynctask.update',
    read: (ctx, id) =>
      firstValueFrom(ctx.system.client.api.query('rsynctask.query', [['id', '=', id]])),
    update: (ctx, id, enabled) =>
      firstValueFrom(ctx.system.client.api.call('rsynctask.update', [id, { enabled }])),
    hasWindow: false,
    setSchedule: (ctx, id, schedule) =>
      firstValueFrom(ctx.system.client.api.call('rsynctask.update', [id, { schedule }])),
    label: (row) => [
      ['description', textOrNull(row['desc'])],
      ['path', textOrNull(row['path'])],
      ['direction', textOrNull(row['direction'])],
    ],
    effect: rsyncEffect,
  },
  {
    kind: 'cloud_backup',
    noun: 'cloud backup task',
    listedBy: 'automated_tasks_list',
    cronFieldsListedBy: 'automated_tasks_list',
    readMethod: 'cloud_backup.query',
    updateMethod: 'cloud_backup.update',
    read: (ctx, id) =>
      firstValueFrom(ctx.system.client.api.query('cloud_backup.query', [['id', '=', id]])),
    update: (ctx, id, enabled) =>
      firstValueFrom(ctx.system.client.api.call('cloud_backup.update', [id, { enabled }])),
    hasWindow: false,
    setSchedule: (ctx, id, schedule) =>
      firstValueFrom(ctx.system.client.api.call('cloud_backup.update', [id, { schedule }])),
    label: (row) => [
      ['description', textOrNull(row['description'])],
      ['path', textOrNull(row['path'])],
    ],
    effect: cloudBackupEffect,
  },
];

const TASK_KINDS_BY_NAME = new Map(TASK_KINDS.map((spec) => [spec.kind, spec]));

interface TaskSwitch {
  spec: TaskKind;
  id: number;
  enabled: boolean;
}

/** Strict: coercing `"false"` would switch ON a task the caller asked to switch off. */
function parseIdAndEnabled(args: Record<string, unknown>): { id: number; enabled: boolean } {
  const id = parseTaskId(args);
  const enabled = args['enabled'];
  if (typeof enabled !== 'boolean') {
    throw new Error('"enabled" is required and must be a boolean');
  }
  return { id, enabled };
}

function parseTaskId(args: Record<string, unknown>): number {
  const id = requiredId(args['id']);
  return id;
}

function parseTaskKind(args: Record<string, unknown>): TaskKind {
  const kind = args['kind'];
  const spec = typeof kind === 'string' ? TASK_KINDS_BY_NAME.get(kind) : undefined;
  if (spec === undefined) {
    throw new Error(
      `"kind" is required and must be one of ${TASK_KINDS.map((one) => one.kind).join(', ')}`,
    );
  }
  return spec;
}

/** The kind is checked first, so the error names the argument most likely wrong. */
function parseSwitch(args: Record<string, unknown>): TaskSwitch {
  return { spec: parseTaskKind(args), ...parseIdAndEnabled(args) };
}

/** Names the kind as well as the id: the right id under the wrong kind is the likely mistake. */
function noSuchTask(spec: TaskKind, id: number): Error {
  return new Error(
    `No ${spec.noun} with id ${id} on this system — the kind searched was ` +
      `"${spec.kind}", whose ids come from \`${spec.listedBy}\``,
  );
}

export const scheduledTaskSetEnabled: MutatingTool = {
  name: 'scheduled_task_set_enabled',
  description:
    'Turns one scheduled task on this TrueNAS system on or off, and changes ' +
    'nothing else about it. Two-phase: called without a confirmation_token it ' +
    'returns a plan for user approval; called with one it switches the task. ' +
    'THE TASK IS NAMED BY `kind` AND `id` TOGETHER, AND `id` ALONE IS NEVER ' +
    'ENOUGH: task ids are per-table integers, so id 3 exists under every kind ' +
    'and means a different task under each. `kind` is one of ' +
    '`periodic_snapshot`, whose ids come from `snapshot_tasks_list`; ' +
    '`cloud_sync`, from `cloudsync_tasks_list`; `replication`, from ' +
    '`replication_status`; `cron`, from the `cron_jobs` section of ' +
    '`automated_tasks_list`; `rsync`, from its `rsync_tasks` section; and ' +
    '`cloud_backup`, from its `cloud_backup_tasks` section. Every one of those ' +
    'listing tools reports the `id` this tool takes, so no second lookup is ' +
    'needed. INIT/SHUTDOWN SCRIPTS ARE NOT COVERED: they are not scheduled — ' +
    'they run at a point in the system\'s lifecycle — and ' +
    '`automated_task_set_enabled` is the tool that switches one of those on or ' +
    'off, taking its ids from the `init_shutdown_scripts` section of ' +
    '`automated_tasks_list`. `enabled` is the state to move the task to, true ' +
    'or false, and is required: there is no toggle, because a toggle acts on a ' +
    'state read after the plan was approved. ONLY THE `enabled` FIELD IS SENT. ' +
    'The schedule, paths, retention, credentials and every other setting are ' +
    'left exactly as they are, and this tool cannot change them, cannot create ' +
    'or delete a task, and cannot run one now; `scheduled_task_set_schedule` ' +
    'is the tool that changes when a task runs. THE PLAN NAMES THE TASK IN ' +
    'HUMAN TERMS — its description or name, its dataset or path, and its ' +
    'schedule in words — beside the kind and the id, so that what is approved ' +
    'is recognisable. ENABLING ONE STATES WHAT EACH RUN DELETES, in the plan ' +
    'and its caution. A cron job\'s `command` is NOT repeated in the plan, as ' +
    'it can contain a secret. PLANNING AGAINST AN id NO ' +
    'TASK OF THAT KIND HAS FAILS, naming the id, the kind searched and the ' +
    'tool that lists it — so an approved plan is always a plan about a task ' +
    'that existed when it was made, and a failure here is very often the wrong ' +
    '`kind` rather than a missing task. SWITCHING A TASK TO THE STATE IT IS ' +
    'ALREADY IN IS NOT AN ERROR, and the result says which of the two ' +
    'happened. `requested_enabled` is what was asked for. ' +
    '`previously_enabled` is the task\'s state as read immediately before the ' +
    'call. `resulting_enabled` is the state read back off the response the ' +
    'update itself answered with, which is the updated task. `changed` is true ' +
    'where those two disagree and false where they are the same, WHICH IS TWO ' +
    'OUTCOMES AND NOT ONE: either the task was already in the requested state, ' +
    'or the call did not apply and left it in the other one. `confirmed` is ' +
    'what tells those two apart, and `changed` must not be read without it. ' +
    'ALL THREE OF ' +
    '`previously_enabled`, `resulting_enabled` AND `changed` ARE NULL WHERE ' +
    'THE STATE BEHIND THEM COULD NOT BE ESTABLISHED, WHICH IS NOT "NOTHING ' +
    'CHANGED", and `changed` is null whenever either of the other two is. ' +
    '`confirmed` is whether `resulting_enabled` is what was requested: true is ' +
    'the system reporting back the state that was asked for, FALSE IS THE ' +
    'SYSTEM REPORTING THE OTHER STATE AND IS NOT A SUCCESS — the call did not ' +
    'reject and the task is not in the requested state — and null is a ' +
    'response that stated no `enabled` this tool could read, under which ' +
    'nothing here establishes what the task is now set to. `lookup` says what ' +
    'the read before the call did: `FOUND` is a read that named this task, ' +
    '`NOT_FOUND` a read that completed and listed no task of that kind with ' +
    'that id (it was deleted between the plan and the confirmation), and ' +
    '`UNREADABLE` a read that failed, with `lookup_error` naming why. IT HAS ' +
    'THREE VALUES AND `previously_enabled` HAS FOUR CAUSES FOR ITS NULL: the ' +
    'two above, and ALSO `FOUND` where the task stated no `enabled` this tool ' +
    'could read as a boolean. So `lookup` alone does not tell them apart, and ' +
    '`FOUND` beside a null `previously_enabled` is that fourth case. THE ' +
    'UPDATE IS ATTEMPTED IN ALL THREE CASES, because what runs must be what ' +
    'was approved. DISABLING A TASK IS CHEAP TO DO AND EXPENSIVE TO FORGET: a ' +
    'disabled backup, replication or snapshot task stops protecting anything ' +
    'and announces that nowhere — the listing tools report it as ' +
    '`enabled: false` and nothing raises an alert. This tool is the exact ' +
    'inverse of itself with `enabled` flipped.',
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: TASK_KINDS.map((spec) => spec.kind),
        description:
          'Which kind of scheduled task the id names. `periodic_snapshot` ' +
          '(ids from `snapshot_tasks_list`), `cloud_sync` (from ' +
          '`cloudsync_tasks_list`), `replication` (from `replication_status`), ' +
          '`cron`, `rsync` and `cloud_backup` (from the matching sections of ' +
          '`automated_tasks_list`). Required: an id alone names a different ' +
          'task under every kind.',
      },
      id: {
        type: 'integer',
        description:
          "The task's `id` as its listing tool reports it, on the system being " +
          'targeted. It is unique only within its own kind.',
      },
      enabled: {
        type: 'boolean',
        description:
          'The state to move the task to: true switches it on, false switches ' +
          'it off. Required — this is not a toggle.',
      },
    },
    required: ['kind', 'id', 'enabled'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // An id means a different task on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { spec, id, enabled } = parseSwitch(rawArgs);
    return { kind: spec.kind, id, enabled };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { spec, id, enabled } = parseSwitch(rawArgs);
    const row = rowWithId(await spec.read(ctx, id), id);
    if (row === null) throw noSuchTask(spec, id);
    // Only switching a task on re-arms what it deletes; switching it off stops that.
    const effect = enabled ? spec.effect(row, 'each run') : null;
    return [
      readStep(spec.readMethod, spec.noun, id),
      {
        method: spec.updateMethod,
        params: [id, { enabled }],
        description:
          `${enabled ? 'Enable' : 'Disable'} ${describeTask(spec, row, id)}. ` +
          `Only the enabled flag is sent. ${switchSentence(booleanOrNull(row['enabled']), enabled)}` +
          (effect === null ? '' : ` ${effect.account}`),
        caution: effect?.caution,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const { spec, id, enabled } = parseSwitch(rawArgs);
    return {
      kind: spec.kind,
      id,
      requested_enabled: enabled,
      ...(await switchOutcome(
        () => spec.read(ctx, id),
        () => spec.update(ctx, id, enabled),
        id,
        enabled,
      )),
    };
  },
};

/**
 * `scheduled_task_set_schedule`: `scheduled_task_set_enabled` with `schedule`
 * in place of `enabled`, over the same {@link TaskKind} table.
 *
 * All five cron fields are required: whether the middleware merges a partial
 * `schedule` or fills defaults is not established. Where a window-bearing kind
 * is sent no window, the plan says the stored one may not survive.
 *
 * A replication task's null `schedule` means it runs after its snapshot task
 * (the UI's reading, unconfirmed), so setting one changes the trigger, and this
 * tool cannot set it back to null. One whose `auto` is false is refused, as
 * TrueNAS refuses it. The retention-change read is plan-time only, so it is not
 * a step.
 */

/** The five cron fields, and a window only where one was asked for. */
interface SentSchedule {
  minute: string;
  hour: string;
  dom: string;
  month: string;
  dow: string;
  begin?: string;
  end?: string;
}

const CRON_FIELD_NAMES = ['minute', 'hour', 'dom', 'month', 'dow'] as const;

const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const WINDOW_KINDS = TASK_KINDS.filter((spec) => spec.hasWindow).map((spec) => spec.kind);

interface ScheduleChange {
  spec: TaskKind;
  id: number;
  schedule: SentSchedule;
}

/**
 * An unknown key is refused rather than dropped: a window misspelled
 * `start`/`stop` would otherwise vanish silently.
 */
function parseSentSchedule(spec: TaskKind, raw: unknown): SentSchedule {
  const given = recordOrNull(raw);
  if (given === null) {
    throw new Error('"schedule" is required and must be an object');
  }
  const unknown = Object.keys(given).filter(
    (key) => !(CRON_FIELD_NAMES as readonly string[]).includes(key) && key !== 'begin' && key !== 'end',
  );
  if (unknown.length > 0) {
    throw new Error(
      `"schedule" takes only ${CRON_FIELD_NAMES.join(', ')}, begin and end — not ${unknown.join(', ')}`,
    );
  }
  const fields: Partial<Record<(typeof CRON_FIELD_NAMES)[number], string>> = {};
  for (const name of CRON_FIELD_NAMES) {
    const value = given[name];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(
        `"schedule.${name}" is required and must be a non-empty string — all five cron ` +
          'fields are sent together, because what the system does with a missing one is ' +
          'not established',
      );
    }
    fields[name] = value;
  }
  const schedule = fields as SentSchedule;
  const { begin, end } = given;
  if (begin === undefined && end === undefined) return schedule;
  if (!spec.hasWindow) {
    throw new Error(
      `"schedule.begin" and "schedule.end" are accepted only for ${WINDOW_KINDS.join(' and ')} ` +
        `— a ${spec.noun} has no daily window`,
    );
  }
  if (
    typeof begin !== 'string' ||
    typeof end !== 'string' ||
    !CLOCK_TIME.test(begin) ||
    !CLOCK_TIME.test(end)
  ) {
    throw new Error('"schedule.begin" and "schedule.end" must be given together, each as HH:MM');
  }
  return { ...schedule, begin, end };
}

function parseScheduleChange(args: Record<string, unknown>): ScheduleChange {
  const spec = parseTaskKind(args);
  const id = parseTaskId(args);
  return { spec, id, schedule: parseSentSchedule(spec, args['schedule']) };
}

/**
 * Falls back to the fields verbatim: only ever called on what the caller sent.
 * A stored schedule goes through {@link scheduleWordsOf} instead.
 */
function requestedWords(schedule: SentSchedule): string {
  const words = describeSchedule({ ...schedule, begin: schedule.begin ?? null, end: schedule.end ?? null });
  if (words !== null) return words;
  const fields = [
    ...CRON_FIELD_NAMES.map((name) => `${name} "${schedule[name]}"`),
    ...(schedule.begin === undefined ? [] : [`begin "${schedule.begin}"`, `end "${schedule.end}"`]),
  ];
  return `(not rendered in words here) ${fields.join(', ')}`;
}

/**
 * The window only for kinds that have one. Null for both an explicit null and
 * an unreadable value; {@link isExplicitNull} separates them.
 */
function readSchedule(spec: TaskKind, value: unknown): Record<string, string | null> | null {
  const cron = cronOf(value);
  if (cron === null) return null;
  return spec.hasWindow
    ? { ...cronFieldsOf(cron), begin: textOrNull(cron.begin), end: textOrNull(cron.end) }
    : { ...cronFieldsOf(cron) };
}

/** The window only where one was sent, so no comparison checks a window nobody asked for. */
function sentFields(schedule: SentSchedule): Record<string, string> {
  const { minute, hour, dom, month, dow, begin, end } = schedule;
  return begin === undefined || end === undefined
    ? { minute, hour, dom, month, dow }
    : { minute, hour, dom, month, dow, begin, end };
}

function isExplicitNull(value: unknown): boolean {
  return value === null;
}

/** Null where any compared key is null in either reading. */
function sameFields(
  wanted: Record<string, string | null>,
  got: Record<string, string | null>,
): boolean | null {
  for (const key of Object.keys(wanted)) {
    if (wanted[key] === null || (got[key] ?? null) === null) return null;
  }
  return Object.keys(wanted).every((key) => wanted[key] === got[key]);
}

/**
 * A stored null is no schedule of its own, not an unreadable one, matching
 * `previously_unscheduled`. Only for replication does it change the trigger.
 */
function currentScheduleSentence(spec: TaskKind, row: Record<string, unknown>): string {
  if (!isExplicitNull(row['schedule'])) {
    return `Its schedule now is ${scheduleWordsOf(spec.cronFieldsListedBy, row)}.`;
  }
  if (spec.kind !== 'replication') {
    return 'It has no schedule of its own now (its `schedule` is null).';
  }
  return (
    'It has no schedule of its own now (its `schedule` is null), which, for a task that ' +
    'runs automatically, TrueNAS presents as running after its periodic snapshot task ' +
    '(unconfirmed from this catalog), so setting one changes what triggers it and not ' +
    'only when it runs.'
  );
}

/**
 * TrueNAS refuses a schedule on a replication task whose `auto` is false, so
 * that refuses here; an unreadable `auto` refuses nothing and the plan says
 * the call may be rejected. Empty for every other kind.
 */
function replicationAutoSentence(spec: TaskKind, row: Record<string, unknown>, id: number): string {
  if (spec.kind !== 'replication') return '';
  const auto = booleanOrNull(row['auto']);
  if (auto === true) return '';
  if (auto === null) {
    return (
      ' Whether it runs automatically (its `auto`) could not be read, and TrueNAS refuses a ' +
      'schedule for a replication task that does not, so this call may be rejected.'
    );
  }
  throw new Error(
    `Refusing: the ${spec.noun} with ${taskLabels(spec, row).join(', ')} (id ${id}) does not ` +
      'run automatically (its `auto` is false), and TrueNAS refuses a schedule for a replication ' +
      `task that does not. ${webUiSentence(replicationAutoStep(textOrNull(row['name']), id))} ` +
      'After that, this tool can set its schedule.',
  );
}

/**
 * Whether an unsent window survives the update is unconfirmed, so neither
 * outcome is asserted.
 */
function windowSentence(spec: TaskKind, schedule: SentSchedule, row: Record<string, unknown>): string {
  if (!spec.hasWindow || schedule.begin !== undefined) return '';
  const stored = readSchedule(spec, row['schedule']);
  const begin = stored?.['begin'] ?? null;
  const end = stored?.['end'] ?? null;
  const now =
    begin === null || end === null
      ? 'its current window could not be read'
      : begin === FULL_DAY_BEGIN && end === FULL_DAY_END
        ? 'its current window is the whole day'
        : `its current window is between ${begin} and ${end}`;
  return (
    ` No daily window is sent, and ${now}; whether the system keeps the stored window or ` +
    'resets it to the whole day is (unconfirmed) — pass `begin` and `end` to set it.'
  );
}

/** The counts cover every dataset; only this many are named. */
const RETENTION_DATASETS_NAMED = 5;

/**
 * All or nothing: a count one short would read as fewer snapshots affected. A
 * failure is stated and does not fail the plan.
 */
async function retentionChangeSentence(
  ctx: ToolContext,
  id: number,
  schedule: SentSchedule,
): Promise<string> {
  const method = '`pool.snapshottask.update_will_change_retention_for`';
  let answer: unknown;
  try {
    answer = await firstValueFrom(
      ctx.system.client.api.call('pool.snapshottask.update_will_change_retention_for', [
        id,
        { schedule },
      ]),
    );
  } catch (reason) {
    return (
      ` Whether this changes the retention of existing snapshots could not be established: ` +
      `${method} failed (${errorText(reason)}).`
    );
  }
  const held = recordOrNull(answer);
  const entries = Object.entries(held ?? {});
  const readable = entries.every(
    ([, names]) => Array.isArray(names) && names.every((name) => typeof name === 'string'),
  );
  if (held === null || !readable) {
    return (
      ' Whether this changes the retention of existing snapshots could not be established: ' +
      `${method} answered with something this tool could not read.`
    );
  }
  const counts = entries.map(([dataset, names]): [string, number] => [
    dataset,
    (names as string[]).length,
  ]);
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0) {
    return ` TrueNAS reports, through ${method}, that this changes the retention of no existing snapshot.`;
  }
  const named = counts
    .slice(0, RETENTION_DATASETS_NAMED)
    .map(([dataset, count]) => `${dataset} (${count})`);
  const more = counts.length - named.length;
  return (
    ` TrueNAS reports, through ${method}, that this changes the retention of ${total} existing ` +
    `snapshot${total === 1 ? '' : 's'} on ${counts.length} dataset${counts.length === 1 ? '' : 's'} — ` +
    `${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}. It names them and not what happens to ` +
    'each: a snapshot this task stops owning may be kept indefinitely or taken over by another ' +
    "task's retention (unconfirmed). `snapshots_list` with `report_scheduled_removal` reports " +
    'their removal dates as they stand.'
  );
}

const SCHEDULE_SET_GUIDANCE =
  '`requested_schedule` is exactly what was sent. `previous_schedule` is the ' +
  "task's schedule as read immediately before the call, and `resulting_schedule` " +
  'is the schedule read back off the response the update itself answered with, ' +
  'which is the updated task — never copied from the request. Each carries ' +
  '`minute`, `hour`, `dom`, `month` and `dow`, and for `periodic_snapshot` and ' +
  '`replication` also `begin` and `end`; a field the system reported no value for ' +
  'is null. `previous_schedule` is null where the read before the call failed or ' +
  'listed no such task, where the task stored no schedule at all, and where it ' +
  'stored something this tool could not read as a schedule — ' +
  '`previously_unscheduled` is true for the stored null, which is how a ' +
  'replication task that runs after its periodic snapshot task is stored; false ' +
  'where the read found the task and it stored anything else, including the ' +
  'unreadable case, so `FOUND` beside a null `previous_schedule` and a false ' +
  '`previously_unscheduled` is a schedule this tool could not read; and null ' +
  'where the read failed or found no such task. `lookup` says what that read did: ' +
  '`FOUND`, `NOT_FOUND` (deleted between the plan and the confirmation), or ' +
  '`UNREADABLE` with `lookup_error` naming why; THE UPDATE IS ATTEMPTED IN ALL ' +
  'THREE CASES, because what runs must be what was approved. `changed` is true ' +
  'where the two readings differ in any field and false where every field is the ' +
  'same, WHICH IS TWO OUTCOMES AND NOT ONE: the task already had that schedule, or ' +
  'the call did not apply. `confirmed` is what tells those apart, and `changed` ' +
  'must not be read without it. `changed` is null wherever either reading is ' +
  'missing or has a null in a field it compares — except that a task that stored ' +
  'no schedule and now reports a full one is `changed: true`. `confirmed` is ' +
  'whether `resulting_schedule` holds every field that was sent, compared as the ' +
  'strings were spelled: true is the system reporting back the schedule asked ' +
  'for; FALSE IS NOT A SUCCESS — the call did not reject and the stored schedule ' +
  'is not the one requested, which includes a response storing no schedule at ' +
  'all; null is a response that stated no schedule this tool could read in full, ' +
  'under which nothing here establishes what the task is now set to. A system ' +
  'that stored an equivalent schedule under a different spelling (`00` for `0`, ' +
  'say) reads as `false`; whether any does is not established. Where no window was ' +
  'sent, `confirmed` does not compare one, and `resulting_schedule` is where to ' +
  'see which window the task ended up with.';

export const scheduledTaskSetSchedule: MutatingTool = {
  name: 'scheduled_task_set_schedule',
  description:
    'Changes when one scheduled task on this TrueNAS system runs, and changes ' +
    'nothing else about it. Two-phase: called without a confirmation_token it ' +
    'returns a plan for user approval; called with one it sends the new ' +
    'schedule. THE TASK IS NAMED BY `kind` AND `id` TOGETHER, AND `id` ALONE IS ' +
    'NEVER ENOUGH: task ids are per-table integers, so id 3 exists under every ' +
    'kind and means a different task under each. `kind` is one of ' +
    '`periodic_snapshot`, whose ids come from `snapshot_tasks_list`; ' +
    '`cloud_sync`, from `cloudsync_tasks_list`; `replication`, from ' +
    '`replication_status`; `cron`, from the `cron_jobs` section of ' +
    '`automated_tasks_list`; `rsync`, from its `rsync_tasks` section; and ' +
    '`cloud_backup`, from its `cloud_backup_tasks` section — the same six ' +
    '`scheduled_task_set_enabled` takes. Init/shutdown scripts have no schedule ' +
    'and are not covered. `schedule` takes ALL FIVE cron fields — `minute`, ' +
    '`hour`, `dom`, `month`, `dow`, as cron spells them — and refuses a schedule ' +
    'missing any, as what the system does with a missing field is not ' +
    'established. `begin` and `end`, the daily window as `HH:MM`, are ' +
    'accepted for `periodic_snapshot` and `replication` only, and only together. ' +
    'WHERE A WINDOW-BEARING TASK IS SENT NO WINDOW, WHETHER IT KEEPS ITS STORED ONE ' +
    'OR IS RESET TO THE WHOLE DAY IS NOT ESTABLISHED, and the plan says so. ONLY ' +
    'THE `schedule` FIELD IS SENT: enabled state, retention, naming schema, ' +
    'transfer mode, paths, a cron job\'s command and every other setting are left ' +
    'as they are; this tool cannot create or delete a task, cannot run one now, ' +
    'and cannot switch one on or off — `scheduled_task_set_enabled` does that. THE ' +
    'PLAN STATES THE CURRENT SCHEDULE AND THE REQUESTED ONE IN THE SAME WORDS the ' +
    'listing tools use, beside the task in human terms and WHAT EACH RUN ' +
    'DELETES, never a cron job\'s `command`. ' +
    'A REPLICATION TASK WITH NO SCHEDULE OF ' +
    'ITS OWN runs after its periodic snapshot task (unconfirmed here), so giving ' +
    'it one changes what triggers it; THIS TOOL CANNOT SET A SCHEDULE BACK TO ' +
    'NONE, so that is not undoable here. ONE THAT DOES NOT RUN AUTOMATICALLY ' +
    '(`auto` false) IS REFUSED: TrueNAS rejects the call. ' +
    'FOR A PERIODIC SNAPSHOT TASK THE SCHEDULE DECIDES ' +
    'WHICH EXISTING SNAPSHOTS ITS RETENTION OWNS, so the plan reports what ' +
    '`pool.snapshottask.update_will_change_retention_for` says the change does to ' +
    'them — snapshots this task stops owning can be kept indefinitely or fall to ' +
    "another task's retention — or that it could not be read, which does not fail " +
    'the plan. PLANNING AGAINST AN id NO TASK OF THAT KIND HAS FAILS, naming the ' +
    'kind searched and the tool that lists it; a failure here is very ' +
    'often the wrong `kind` rather than a missing task. SENDING A TASK THE SCHEDULE ' +
    'IT ALREADY HAS IS NOT AN ERROR.',
  resultGuidance: SCHEDULE_SET_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: TASK_KINDS.map((spec) => spec.kind),
        description:
          'Which kind of scheduled task the id names. `periodic_snapshot` ' +
          '(ids from `snapshot_tasks_list`), `cloud_sync` (from ' +
          '`cloudsync_tasks_list`), `replication` (from `replication_status`), ' +
          '`cron`, `rsync` and `cloud_backup` (from the matching sections of ' +
          '`automated_tasks_list`). Required: an id alone names a different ' +
          'task under every kind.',
      },
      id: {
        type: 'integer',
        description:
          "The task's `id` as its listing tool reports it, on the system being " +
          'targeted. It is unique only within its own kind.',
      },
      schedule: {
        type: 'object',
        description:
          'The new schedule. All five cron fields are required and are sent ' +
          'together. `begin` and `end` are the daily window, accepted for ' +
          '`periodic_snapshot` and `replication` only, and only as a pair.',
        properties: {
          minute: { type: 'string', description: 'Cron minute field, e.g. "0" or "*/15".' },
          hour: { type: 'string', description: 'Cron hour field, e.g. "2" or "*".' },
          dom: { type: 'string', description: 'Cron day-of-month field, e.g. "*" or "1".' },
          month: { type: 'string', description: 'Cron month field, e.g. "*".' },
          dow: {
            type: 'string',
            description: 'Cron day-of-week field, e.g. "*" or "mon"; 0 and 7 are both Sunday.',
          },
          begin: {
            type: 'string',
            description: 'Start of the daily window, HH:MM. periodic_snapshot and replication only.',
          },
          end: {
            type: 'string',
            description: 'End of the daily window, HH:MM. periodic_snapshot and replication only.',
          },
        },
        required: [...CRON_FIELD_NAMES],
        additionalProperties: false,
      },
    },
    required: ['kind', 'id', 'schedule'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // An id means a different task on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { spec, id, schedule } = parseScheduleChange(rawArgs);
    return { kind: spec.kind, id, schedule };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { spec, id, schedule } = parseScheduleChange(rawArgs);
    const row = rowWithId(await spec.read(ctx, id), id);
    if (row === null) throw noSuchTask(spec, id);
    const auto = replicationAutoSentence(spec, row, id);
    const stored = readSchedule(spec, row['schedule']);
    const already =
      stored !== null && sameFields(sentFields(schedule), stored) === true
        ? ' Every field this sends already has that value on the task, which is not an error.'
        : '';
    const retention =
      spec.kind === 'periodic_snapshot' ? await retentionChangeSentence(ctx, id, schedule) : '';
    const effect = spec.effect(row, 'each run');
    return [
      readStep(spec.readMethod, spec.noun, id),
      {
        method: spec.updateMethod,
        params: [id, { schedule }],
        description:
          `Change when the ${spec.noun} with ${taskLabels(spec, row).join(', ')} (id ${id}) ` +
          `runs, to ${requestedWords(schedule)}. Only the schedule is sent. ` +
          `${currentScheduleSentence(spec, row)}${auto}${already}${windowSentence(spec, schedule, row)}` +
          `${retention} ${effect.account}`,
        caution: effect.caution,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const { spec, id, schedule } = parseScheduleChange(rawArgs);
    let row: Record<string, unknown> | null = null;
    let lookupError: string | null = null;
    try {
      row = rowWithId(await spec.read(ctx, id), id);
    } catch (reason) {
      lookupError = errorText(reason);
    }
    // Issued whatever the read said: skipping it would be `execute` branching
    // on state the confirmation token cannot bind.
    const updated = recordOrNull(await spec.setSchedule(ctx, id, schedule));
    const previous = row === null ? null : readSchedule(spec, row['schedule']);
    const previouslyUnscheduled = row === null ? null : isExplicitNull(row['schedule']);
    const resulting = updated === null ? null : readSchedule(spec, updated['schedule']);
    const resultingUnscheduled = updated !== null && isExplicitNull(updated['schedule']);
    let changed: boolean | null = null;
    if (previous !== null && resulting !== null) {
      const same = sameFields(previous, resulting);
      changed = same === null ? null : !same;
    } else if (previouslyUnscheduled === true && resulting !== null) {
      changed = Object.values(resulting).every((value) => value !== null) ? true : null;
    }
    const confirmed = resultingUnscheduled
      ? false
      : resulting === null
        ? null
        : sameFields(sentFields(schedule), resulting);
    return {
      kind: spec.kind,
      id,
      requested_schedule: schedule,
      lookup: lookupError !== null ? 'UNREADABLE' : row === null ? 'NOT_FOUND' : 'FOUND',
      lookup_error: lookupError,
      previous_schedule: previous,
      previously_unscheduled: previouslyUnscheduled,
      resulting_schedule: resulting,
      changed,
      confirmed,
    };
  },
};

/**
 * `snapshot_task_create`. Its `schedule` is parsed by `parseSentSchedule`, so
 * it and `scheduled_task_set_schedule` accept the same schedules. Every field
 * the plan names is sent, never left to a default: a schedule without a window
 * is sent `00:00`–`23:59`. The plan leads with the retention, a deletion nobody
 * approves again. The dataset check is plan-time only.
 */

type SnapshotTaskCreatePayload = CallParams<ApiSurface, 'pool.snapshottask.create'>[0];

type LifetimeUnit = NonNullable<SnapshotTaskCreatePayload['lifetime_unit']>;

/** Over the declared union, so a unit the client adds or drops fails to compile. */
const LIFETIME_UNITS: Record<LifetimeUnit, true> = {
  HOUR: true,
  DAY: true,
  WEEK: true,
  MONTH: true,
  YEAR: true,
};

const LIFETIME_UNIT_NAMES = Object.keys(LIFETIME_UNITS) as LifetimeUnit[];

interface SnapshotTaskCreate {
  dataset: string;
  recursive: boolean;
  enabled: true;
  lifetime_value: number;
  lifetime_unit: LifetimeUnit;
  schedule: Required<SentSchedule>;
}

/** Strict on `recursive`: a coerced `"false"` would snapshot every child dataset. */
function parseSnapshotTaskCreate(args: Record<string, unknown>): SnapshotTaskCreate {
  const dataset = textOrNull(args['dataset']);
  if (dataset === null) {
    throw new Error('"dataset" is required and must be a dataset name, as `storage_list_datasets` reports it');
  }
  const value = args['lifetime_value'];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('"lifetime_value" is required and must be a whole number of at least 1');
  }
  const unit = args['lifetime_unit'];
  if (typeof unit !== 'string' || !Object.hasOwn(LIFETIME_UNITS, unit)) {
    throw new Error(`"lifetime_unit" is required and must be one of ${LIFETIME_UNIT_NAMES.join(', ')}`);
  }
  const recursive = args['recursive'] ?? false;
  if (typeof recursive !== 'boolean') {
    throw new Error('"recursive" must be a boolean');
  }
  const spec = TASK_KINDS_BY_NAME.get('periodic_snapshot') as TaskKind;
  const schedule = parseSentSchedule(spec, args['schedule']);
  return {
    dataset,
    recursive,
    enabled: true,
    lifetime_value: value,
    lifetime_unit: unit as LifetimeUnit,
    schedule: { ...schedule, begin: schedule.begin ?? FULL_DAY_BEGIN, end: schedule.end ?? FULL_DAY_END },
  };
}

/** Matched on the response, never the row count: an unapplied filter returns every dataset. */
async function snapshotDatasetExists(ctx: ToolContext, dataset: string): Promise<boolean> {
  const rows: unknown = await firstValueFrom(
    ctx.system.client.api.query('pool.dataset.query', [['id', '=', dataset]], {
      extra: { retrieve_children: false, properties: ['used'] },
    }),
  );
  return Array.isArray(rows) && rows.some((row) => textOrNull(recordOrNull(row)?.['id']) === dataset);
}

function retentionText(task: SnapshotTaskCreate): string {
  return `${task.lifetime_value} ${task.lifetime_unit}`;
}

function creationRetentionSentence(task: SnapshotTaskCreate): string {
  return (
    'SNAPSHOTS OLDER THAN THE RETENTION PERIOD ARE REMOVED AUTOMATICALLY: each snapshot this task ' +
    `takes is destroyed once it is older than ${retentionText(task)}, by the retention pass that ends ` +
    'every scheduled run, with nobody asked again. That pass is system-wide — it also applies every ' +
    "other periodic snapshot task's retention, as `snapshot_task_run` describes. Existing snapshots of " +
    "this dataset whose names match this task's naming schema may fall under its retention too, and be " +
    'destroyed once older than the period (unconfirmed); `snapshots_list` with ' +
    '`report_scheduled_removal` reports removal dates once the task exists.'
  );
}

/** `snapshot_tasks_list`'s fields, in its key order, each through a guard. */
function createdSnapshotTask(row: Record<string, unknown>): Record<string, unknown> {
  const schedule = snapshotScheduleOf(row['schedule']);
  return {
    id: numberOrNull(row['id']),
    dataset: textOrNull(row['dataset']),
    enabled: booleanOrNull(row['enabled']),
    recursive: booleanOrNull(row['recursive']),
    schedule,
    schedule_description: schedule === null ? null : describeSchedule(schedule),
    lifetime_value: numberOrNull(row['lifetime_value']),
    lifetime_unit: textOrNull(row['lifetime_unit']),
  };
}

function comparableTask(
  task: Record<string, unknown>,
): Record<string, string | number | boolean | null> {
  const schedule = (recordOrNull(task['schedule']) ?? {}) as Record<string, string | null>;
  const field = (name: string) => schedule[name] ?? null;
  return {
    dataset: task['dataset'] as string | null,
    recursive: task['recursive'] as boolean | null,
    enabled: task['enabled'] as boolean | null,
    lifetime_value: task['lifetime_value'] as number | null,
    lifetime_unit: task['lifetime_unit'] as string | null,
    ...Object.fromEntries([...CRON_FIELD_NAMES, 'begin', 'end'].map((name) => [name, field(name)])),
  };
}

const SNAPSHOT_TASK_CREATE_GUIDANCE =
  '`requested` is exactly what was sent. `task` is the created task read back off the response the ' +
  'create itself answered with — never copied from the request — in the fields `snapshot_tasks_list` ' +
  'reports: `id`, which is what `scheduled_task_set_enabled`, `scheduled_task_set_schedule` and ' +
  '`snapshot_task_run` take with `kind` `periodic_snapshot`; `dataset`; `enabled`; `recursive`; ' +
  '`schedule` with its seven fields; `schedule_description`; `lifetime_value` and `lifetime_unit`. ' +
  'Each is null where the response carried no value this tool could read, and `task` is null where ' +
  'the response was not a record. `confirmed` is whether `task` holds every value sent: true is the ' +
  'system reporting back what was asked for; FALSE IS NOT A SUCCESS — the call did not reject and at ' +
  'least one value was stored as something else, compared as the strings were spelled, so a cron ' +
  'field stored under a different spelling reads as false; and null is a response in which some ' +
  'value sent could not be read back and none read back as different. A null `task` means nothing ' +
  'here establishes that a task was created, and is not evidence that none was — ' +
  '`snapshot_tasks_list` shows what the system now holds.';

export const snapshotTaskCreate: MutatingTool = {
  name: 'snapshot_task_create',
  description:
    'Creates one periodic snapshot task for one dataset on this TrueNAS system: a schedule on which ' +
    'the system snapshots the dataset, and a retention period after which those snapshots are ' +
    'destroyed. Two-phase: called without a confirmation_token it returns a plan for user approval; ' +
    'called with one it creates the task. `dataset` is the dataset\'s name as ' +
    '`storage_list_datasets` reports it, and PLANNING AGAINST A DATASET THE SYSTEM DOES NOT LIST ' +
    'FAILS, naming it. `schedule` is what `scheduled_task_set_schedule` takes for ' +
    '`periodic_snapshot`: ALL FIVE cron fields — `minute`, `hour`, `dom`, `month`, `dow` — and ' +
    'optionally `begin` and `end`, the daily window as `HH:MM`, only together; WITHOUT THEM THE ' +
    'WHOLE DAY, 00:00 TO 23:59, IS SENT. `lifetime_value` and `lifetime_unit` are the retention, ' +
    `a whole number and one of ${LIFETIME_UNIT_NAMES.map((unit) => `\`${unit}\``).join(', ')}. ` +
    '`recursive` is whether the dataset\'s children are snapshotted too, and is sent as false when ' +
    'omitted. The task is created ENABLED. THE PLAN STATES THAT SNAPSHOTS OLDER THAN THE RETENTION ' +
    'PERIOD ARE REMOVED AUTOMATICALLY, by a retention pass that ends every scheduled run and is ' +
    "system-wide, and that existing snapshots whose names match the task's naming schema may fall " +
    'under its retention (unconfirmed). The naming schema, exclusions, whether empty snapshots are ' +
    'taken and VMware sync are not taken by this tool and are left to the system\'s defaults; ' +
    '`snapshot_tasks_list` does not report them either. Whether the system accepts a second task ' +
    'on a dataset that already has one is not checked here. `destructiveness` is `reversible`, ' +
    'but NO TOOL IN THIS CATALOG DELETES A PERIODIC SNAPSHOT TASK: undoing this means disabling it ' +
    'with `scheduled_task_set_enabled`, or deleting it outside this catalog, and neither brings back ' +
    'a snapshot its retention already destroyed.',
  resultGuidance: SNAPSHOT_TASK_CREATE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      dataset: {
        type: 'string',
        description: 'The dataset to snapshot, as `storage_list_datasets` reports it, e.g. "tank/media".',
      },
      schedule: {
        type: 'object',
        description:
          'When the task snapshots the dataset. All five cron fields are required. `begin` and `end` ' +
          'are the daily window, only as a pair; without them the whole day is sent.',
        properties: {
          minute: { type: 'string', description: 'Cron minute field, e.g. "0" or "*/15".' },
          hour: { type: 'string', description: 'Cron hour field, e.g. "2" or "*".' },
          dom: { type: 'string', description: 'Cron day-of-month field, e.g. "*" or "1".' },
          month: { type: 'string', description: 'Cron month field, e.g. "*".' },
          dow: {
            type: 'string',
            description: 'Cron day-of-week field, e.g. "*" or "mon"; 0 and 7 are both Sunday.',
          },
          begin: { type: 'string', description: 'Start of the daily window, HH:MM.' },
          end: { type: 'string', description: 'End of the daily window, HH:MM.' },
        },
        required: [...CRON_FIELD_NAMES],
        additionalProperties: false,
      },
      lifetime_value: {
        type: 'integer',
        minimum: 1,
        description: 'How many `lifetime_unit`s each snapshot is kept before it is destroyed.',
      },
      lifetime_unit: { type: 'string', enum: LIFETIME_UNIT_NAMES, description: 'The unit of `lifetime_value`.' },
      recursive: {
        type: 'boolean',
        description: "Also snapshot the dataset's children. Default false, and sent either way.",
      },
    },
    required: ['dataset', 'schedule', 'lifetime_value', 'lifetime_unit'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return { ...parseSnapshotTaskCreate(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const task = parseSnapshotTaskCreate(rawArgs);
    if (!(await snapshotDatasetExists(ctx, task.dataset))) {
      throw new Error(
        `No dataset "${task.dataset}" on this system — \`storage_list_datasets\` lists them by name`,
      );
    }
    return [
      {
        method: 'pool.snapshottask.create',
        params: [task],
        description:
          `Create a periodic snapshot task for dataset "${task.dataset}" ` +
          `(${task.recursive ? 'AND ITS CHILDREN' : 'that dataset only, not its children'}), ` +
          `${requestedWords(task.schedule)}, keeping each snapshot for ${retentionText(task)}. ` +
          `It is created enabled. ${creationRetentionSentence(task)} The naming schema, exclusions, ` +
          "whether empty snapshots are taken and VMware sync are not sent, so the system's defaults " +
          'apply to them.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const task = parseSnapshotTaskCreate(rawArgs);
    const created = recordOrNull(
      await firstValueFrom(ctx.system.client.api.call('pool.snapshottask.create', [task])),
    );
    const row = created === null ? null : createdSnapshotTask(created);
    return {
      requested: task,
      task: row,
      confirmed:
        row === null
          ? null
          : agreement(comparableTask(task as unknown as Record<string, unknown>), comparableTask(row)),
    };
  },
};

/**
 * `cloudsync_run`: starts one cloud sync task and watches the job for a bounded
 * time through {@link watchJob}, reporting how it ended or that it is still
 * going, with the job id either way. Awaiting completion would outlive the
 * host's timeout and lose the only handle on the run. Ending the watch does
 * not end the sync: `trackJob` only observes.
 *
 * `cloudsync.sync` declares `response: null`, so the outcome is read from
 * `state` and `result` is never read. The plan names one call: `execute`
 * re-reads nothing, and the tracking's `core.get_jobs` is named in the step's
 * description, since its params do not exist until the call is made.
 */

/**
 * A ceiling on this tool's patience, not an estimate of a sync: it has to sit
 * inside the host's timeout, which is not readable from here.
 */
const SYNC_WATCH_MS = 30_000;

const SYNC_WATCH_SECONDS = SYNC_WATCH_MS / 1000;

interface SyncRun {
  id: number;
  dryRun: boolean;
}

/** Strict: a coerced `dry_run` would move real data under an approval for a dry run. */
function parseRun(args: Record<string, unknown>): SyncRun {
  const id = requiredId(args['id']);
  const dryRun = args['dry_run'];
  if (dryRun != null && typeof dryRun !== 'boolean') {
    throw new Error('"dry_run" must be a boolean');
  }
  return { id, dryRun: dryRun === true };
}

/**
 * Typed off the job directory, which `CallParams` cannot name. The options are
 * always sent, so the plan shows one call shape.
 */
function syncParams(run: SyncRun): JobParams<ApiSurface, 'cloudsync.sync'> {
  return [run.id, { dry_run: run.dryRun }];
}

/**
 * Names the remote end, and the credential by name AND id: the id-only form
 * has no name, and a lone name label would state an absence that is not one.
 * Nothing else of the credential is read.
 */
function describeCloudSyncTask(task: Record<string, unknown>, id: number): string {
  const credentials = task['credentials'];
  const credential = credentialId(credentials);
  const labelled: [string, string | null][] = [
    ['description', stringField(task, 'description')],
    ['path', stringField(task, 'path')],
    ['direction', stringField(task, 'direction')],
    ['transfer mode', stringField(task, 'transfer_mode')],
    ['remote bucket', stringField(task['attributes'], 'bucket')],
    ['remote folder', stringField(task['attributes'], 'folder')],
    ['credential name', stringField(credentials, 'name')],
    ['credential id', credential === null ? null : String(credential)],
  ];
  const named = labelled.map(
    ([name, value]) => `${name} ${value === null ? NONE_REPORTED : `"${value}"`}`,
  );
  return `the cloud sync task with ${named.join(', ')} (id ${id})`;
}

export const cloudsyncRun: MutatingTool = {
  name: 'cloudsync_run',
  description:
    'Starts one cloud sync task on this TrueNAS system now, without waiting ' +
    'for its schedule, and reports how far it got. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it ' +
    'starts the sync. `id` is the task\'s `id` as `cloudsync_tasks_list` ' +
    'reports it, on the system being targeted, and PLANNING AGAINST AN id NO ' +
    'CLOUD SYNC TASK HAS FAILS naming that id — so an approved plan is always ' +
    'about a task that existed when it was made. The plan names the task the ' +
    'way that listing does: its description, its local path, its direction, the ' +
    'remote bucket and folder, and the stored credential by name and id — both, ' +
    'as that listing reports them, since a task can name its credential by ' +
    'either. No key, ' +
    'token or password appears in the plan or in the result. `dry_run` reports ' +
    'what the sync would do without moving any data, and DEFAULTS TO FALSE, so ' +
    'an omitted `dry_run` copies for real. A DRY RUN STILL STARTS A JOB AND ' +
    'STILL CONTACTS THE REMOTE — it is not a local simulation, and it costs ' +
    'whatever listing the remote costs. THE RESULT IS ABOUT THE JOB THIS CALL ' +
    'STARTED, AND "STARTED" IS NOT "SUCCEEDED". A cloud sync is unbounded — ' +
    'minutes for a small delta, hours for a first upload — so this tool ' +
    'WATCHES THE JOB FOR AT MOST `watched_seconds` AND THEN RETURNS WHATEVER ' +
    'IT HAS, leaving the sync running. It never waits for the copy to finish. ' +
    'THE WATCH ALSO ENDS IF FOLLOWING THE JOB FAILS — a dropped connection, a ' +
    'failed read of the job list — and that is reported as what was ' +
    'established rather than as the sync having failed, since the run was ' +
    'already under way. A failure BEFORE anything was seen of the job fails ' +
    'this call instead, and even then MAY STILL HAVE STARTED THE SYNC: check ' +
    '`cloudsync_tasks_list` rather than assuming nothing ran. ' +
    '`ended` is whether the job was ESTABLISHED to have reached a state it ' +
    'will not move out of. TRUE MEANS THE RUN IS OVER. FALSE MEANS NOTHING WAS ' +
    'ESTABLISHED AND IS NOT ONE ANSWER — the sync is still going, or the watch ' +
    'was cut short by either of the failures above, or the job reached a state ' +
    'the system does not treat as ending a run and so may or may not be over, ' +
    'or the job reported a state this tool could not read, or no job was seen ' +
    'at all. `state` and `job_id` narrow that and DO NOT PARTITION IT: a ' +
    'non-null `state` beside `ended: false` is any of the first three and this ' +
    'tool cannot say which, a null `state` beside a `job_id` is a job the ' +
    'system NAMED and then said nothing readable about — following it failed, ' +
    'or the watch ran out before anything came back, or the state it reported ' +
    'could not be read, and this tool cannot say which of those either — and ' +
    'both null is a job no event named within the watch OR one whose id was ' +
    'unreadable and whose state was too. IN NONE OF THEM HAS ANYTHING ' +
    'FAILED. `succeeded` is the answer to "did it work": true where the run ' +
    'ENDED in a state this catalog reads as success, false where it ENDED in ' +
    'any other state, and NULL WHERE NOTHING ESTABLISHED IT — which is every ' +
    'case above where `ended` is false. A null `succeeded` IS NOT A FAILURE ' +
    'AND IS NOT A SUCCESS, and A STATE THAT LOOKS LIKE A SUCCESS DOES NOT MAKE ' +
    'ONE: `succeeded` is null beside a `state` of `SUCCESS` where the run was ' +
    'not established to be over, since a job can still move out of a state ' +
    'this tool merely saw. NO STATE THIS CATALOG DOES NOT KNOW IS EVER READ AS ' +
    'A SUCCESS, whether the run ended in it or the watch ended without the run ' +
    'ending — so a state a later TrueNAS release adds reports as itself and ' +
    'never as a success. `state` is the state the system last ' +
    'reported, passed through as the system spelled it and null where none was ' +
    'read; `SUCCESS` and `FINISHED` are the two this tool counts as success. ' +
    'The job\'s `result` is NOT read and could not settle any of this: ' +
    '`cloudsync.sync` returns nothing, so a finished job carries a null result ' +
    'whether it worked or failed. `error` is the text the job recorded and is ' +
    'null where it recorded none, so a job that ended without succeeding and ' +
    'with a null `error` failed for a reason the system did not record — it ' +
    'has not succeeded. `finished_at` is when the job ended, as an ISO 8601 ' +
    'UTC timestamp, REPORTED ONLY WHERE `ended` IS TRUE — so it moves with ' +
    '`ended` and never contradicts it — and NULL EVERYWHERE ELSE EVEN IF THE ' +
    'JOB RECORD CARRIES A TIME, since a run that was not established to be ' +
    'over has not been established to have ended then. It is also null where ' +
    'the job ended and recorded no time this tool could read. `job_id` is the ' +
    'job\'s numeric identity, TAKEN FROM THE JOB EVENT THAT NAMED THIS ' +
    'REQUEST rather than from anything read about the job afterwards — so it ' +
    'is reported even where the watch established nothing else at all — and it ' +
    'MATCHES `id` IN `tasks_recent_runs`, WHICH IS HOW A SYNC THAT WAS STILL ' +
    'RUNNING IS FOLLOWED UP — this tool reports no progress percentage and no ' +
    'live status, and that tool reports both. `job_id` is null where no job ' +
    'event named the job within the watch, and ALSO where such an event was ' +
    'seen and the id it carried was not a number this tool could read — so a ' +
    'null `job_id` beside a non-null `state` is the second of those. NEITHER MEANS ' +
    'THE SYNC DID ' +
    'NOT START: the call was made, and `cloudsync_tasks_list` will report the ' +
    'run against the task. `task_id` is the `id` that was asked for and ' +
    '`dry_run` what was actually sent. `watched_seconds` is the CEILING that ' +
    'applied to the watch and not how long it actually lasted — a job that ' +
    'ended in two seconds still reports the full bound. THIS TOOL CANNOT STOP ' +
    'A RUNNING SYNC — `job_abort`, given this result\'s `job_id`, is how a run ' +
    'is stopped — and it ' +
    'cannot change, create or delete a task, and cannot sync anything that is ' +
    'not already a task on the system. WHAT THE RUN DOES TO THE DATA IS THE ' +
    "TASK'S OWN `transfer_mode`, WHICH THE PLAN NAMES AND THIS TOOL DOES NOT " +
    'CHANGE: `COPY` deletes nothing, `SYNC` makes the destination match the ' +
    'source and so DELETES whatever at the destination is not at the source, ' +
    'and `MOVE` DELETES THE SOURCE once the copy lands — with `direction` ' +
    'saying which end is which, this system being the source on a `PUSH` and ' +
    'the destination on a `PULL`. NOTHING HERE UNDOES ANY OF THAT. The run ' +
    'itself can be stopped from the TrueNAS UI, which is all this tool\'s ' +
    "`destructiveness` records; the bytes it has already written or deleted " +
    'stay written or deleted.',
  resultGuidance: WATCH_ERROR_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description:
          "The cloud sync task's `id` as `cloudsync_tasks_list` reports it, on " +
          'the system being targeted.',
      },
      dry_run: {
        type: 'boolean',
        default: false,
        description:
          'Report what the sync would do without moving data. Default false, ' +
          'which copies for real. A dry run still starts a job and still ' +
          'contacts the remote.',
      },
    },
    required: ['id'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Triggers an operation the task's owner authored: this changes when, not
  // what. The data account is in the description and the plan.
  destructiveness: 'reversible',
  // An id means a different task on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const run = parseRun(rawArgs);
    return { id: run.id, dry_run: run.dryRun };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const run = parseRun(rawArgs);
    const rows = await firstValueFrom(
      ctx.system.client.api.query('cloudsync.query', [['id', '=', run.id]]),
    );
    const task = rowWithId(rows, run.id);
    if (task === null) {
      throw new Error(
        `No cloud sync task with id ${run.id} on this system — the ids this ` +
          'tool takes come from `cloudsync_tasks_list`',
      );
    }
    const effect = cloudSyncEffect(task, 'this run');
    return [
      {
        method: 'cloudsync.sync',
        params: syncParams(run),
        description:
          `${run.dryRun ? 'Dry-run' : 'Run'} ${describeCloudSyncTask(task, run.id)} now. ` +
          `${effect.account} ` +
          `${
            run.dryRun
              ? 'This is a dry run: it transfers and deletes nothing, and still contacts the remote.'
              : 'This run does all of that for real.'
          } ` +
          'This starts a background job; the job is then followed through the ' +
          "client's own tracking, which reads `core.get_jobs` and changes " +
          `nothing, for at most ${SYNC_WATCH_SECONDS} seconds. The sync ` +
          'continues after that whether or not it has finished.',
        // A dry run deletes nothing, so it has nothing to warn of.
        caution: run.dryRun ? undefined : effect.caution,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const run = parseRun(rawArgs);
    const api = ctx.system.client.api;
    const job = await watchJob(api, api.callAndGetJobId('cloudsync.sync', syncParams(run)), {
      watchMs: SYNC_WATCH_MS,
      successStates: SUCCEEDED_JOB_STATES,
    });
    return syncRunResult(run, job);
  },
  task: {
    method: 'cloudsync.sync',
    async start(ctx, rawArgs) {
      return firstValueFrom(ctx.system.client.api.callAndGetJobId('cloudsync.sync', syncParams(parseRun(rawArgs))));
    },
    finish(_ctx, record) {
      const [id, options] = jobArguments(record);
      // The middleware's own default where the job lists no options.
      const run = parseRun({ id, dry_run: recordOrNull(options)?.['dry_run'] ?? false });
      return Promise.resolve(syncRunResult(run, endedJob(record, SUCCEEDED_JOB_STATES)));
    },
  },
};

/** `cloudsync_run`'s result once its job is watched, or has ended as a task. */
function syncRunResult(run: SyncRun, job: WatchedJob): Record<string, unknown> {
  return {
    task_id: run.id,
    dry_run: run.dryRun,
    job_id: job.job_id,
    watched_seconds: SYNC_WATCH_SECONDS,
    ended: job.ended,
    // No `extra`: `result` is null on this method whatever happened.
    succeeded: job.succeeded,
    // Not through `lastRunState`, whose null means a task never run.
    state: job.job_state,
    error: job.error,
    // Gated on `ended`, not on {@link ENDED_JOB_STATES}, so it cannot
    // contradict `ended` if the client's terminal set ever widens.
    finished_at: job.finished_at,
    watch_error: job.watch_error,
  };
}

/**
 * `automated_task_set_enabled`: the init/shutdown scripts that
 * {@link scheduledTaskSetEnabled} refuses, under a name that claims no
 * schedule. The name is broader than the tool: `automated_tasks_list` has four
 * sections and this acts on one. Ids are per-table and there is no `kind` to
 * require, so a cron job's id is accepted silently; the description states the
 * boundary first, and the plan names the script so an approver can spot the
 * wrong one. Only `enabled` is sent.
 */

/**
 * The lifecycle point is passed through, not glossed: `automated_tasks_list`
 * describes it. An unread `when` is stated, never defaulted to startup.
 */
function lifecycleSentence(row: Record<string, unknown>): string {
  const when = textOrNull(row['when']);
  const point =
    when === null
      ? 'The system reported no lifecycle point for it this tool could read'
      : `It runs at ${when}`;
  return (
    `${point} — an init/shutdown script runs at a point in the system's ` +
    'lifecycle rather than at a time of day, has no schedule at all, and ' +
    '`automated_tasks_list` is where each lifecycle point is described.'
  );
}

/**
 * Never `command` or `script`: a command can hold an inlined secret, and a plan
 * is recorded. `type` says which of the two is in use without either.
 */
function describeInitShutdownScript(row: Record<string, unknown>, id: number): string {
  const labelled: [string, string | null][] = [
    ['comment', textOrNull(row['comment'])],
    ['when', textOrNull(row['when'])],
    ['type', textOrNull(row['type'])],
  ];
  const named = labelled.map(
    ([name, value]) => `${name} ${value === null ? NONE_REPORTED : `"${value}"`}`,
  );
  return `the init/shutdown script with ${named.join(', ')} (id ${id})`;
}

const SCRIPT_IDS_FROM = 'the `init_shutdown_scripts` section of `automated_tasks_list`';

/** The filter is bandwidth only; callers check the id with {@link rowWithId}. */
function readScript(ctx: ToolContext, id: number): Promise<unknown> {
  return firstValueFrom(
    ctx.system.client.api.query('initshutdownscript.query', [['id', '=', id]]),
  );
}

export const automatedTaskSetEnabled: MutatingTool = {
  name: 'automated_task_set_enabled',
  description:
    'Turns one init/shutdown script on this TrueNAS system on or off, and ' +
    'changes nothing else about it. Two-phase: called without a ' +
    'confirmation_token it returns a plan for user approval; called with one it ' +
    'switches the script. THIS TOOL ACTS ON INIT/SHUTDOWN SCRIPTS AND ON ' +
    'NOTHING ELSE. `automated_tasks_list` has four sections and `id` HERE COMES ' +
    'FROM ITS `init_shutdown_scripts` SECTION ONLY: a cron job, an rsync task ' +
    'or a cloud backup task is switched by `scheduled_task_set_enabled`, with ' +
    'its `kind` set to `cron`, `rsync` or `cloud_backup`, and that tool also ' +
    'covers periodic snapshot, cloud sync and replication tasks. THIS TOOL ' +
    'CANNOT TELL THAT IT WAS HANDED AN id FROM THE WRONG SECTION: task ids are ' +
    'per-table integers, so id 3 exists under every kind and names a different ' +
    'task under each, and there is no `kind` argument here because this tool ' +
    'covers exactly one. CHECK THE PLAN NAMES THE ENTRY YOU MEANT before ' +
    'approving it. It exists separately because an init/shutdown script IS NOT ' +
    'SCHEDULED — it runs at a point in the system\'s lifecycle, which `when` ' +
    'names — so a tool named for scheduled tasks cannot carry it. `enabled` is ' +
    'the state to move the script to, true or false, and is required: there is ' +
    'no toggle, because a toggle acts on a state read after the plan was ' +
    'approved. ONLY THE `enabled` FIELD IS SENT. The script\'s type, its ' +
    'command or path, its lifecycle point and its timeout are left exactly as ' +
    'they are, and this tool cannot change them, cannot create or delete a ' +
    'script, and cannot run one now. THE PLAN NAMES THE SCRIPT IN HUMAN TERMS ' +
    '— its `comment`, its `when` and its `type` — beside the id, so that what ' +
    'is approved is recognisable. NEITHER THE `command` NOR THE `script` PATH ' +
    'IS REPEATED IN THE PLAN: a command is whatever an operator typed and can ' +
    'contain a secret, so no tool here returns either; the web UI shows ' +
    'both. NO SCHEDULE IS STATED ANYWHERE, because there is ' +
    'none — `automated_tasks_list` describes what each lifecycle point means. ' +
    'PLANNING AGAINST AN id NO INIT/SHUTDOWN SCRIPT HAS FAILS, naming the id ' +
    'and the section its ids come from — so an approved plan is always a plan ' +
    'about a script that existed when it was made, and a failure here is very ' +
    'often an id belonging to one of the other three sections rather than a ' +
    'missing script. SWITCHING A SCRIPT TO THE STATE IT IS ALREADY IN IS NOT AN ' +
    'ERROR, and the result says which of the two happened. `requested_enabled` ' +
    'is what was asked for. `previously_enabled` is the script\'s state as read ' +
    'immediately before the call. `resulting_enabled` is the state read back ' +
    'off the response the update itself answered with, which is the updated ' +
    'script. `changed` is true where those two disagree and false where they ' +
    'are the same, WHICH IS TWO OUTCOMES AND NOT ONE: either the script was ' +
    'already in the requested state, or the call did not apply and left it in ' +
    'the other one. `confirmed` is what tells those two apart, and `changed` ' +
    'must not be read without it. ALL THREE OF `previously_enabled`, ' +
    '`resulting_enabled` AND `changed` ARE NULL WHERE THE STATE BEHIND THEM ' +
    'COULD NOT BE ESTABLISHED, WHICH IS NOT "NOTHING CHANGED", and `changed` is ' +
    'null whenever either of the other two is. `confirmed` is whether ' +
    '`resulting_enabled` is what was requested: true is the system reporting ' +
    'back the state that was asked for, FALSE IS THE SYSTEM REPORTING THE OTHER ' +
    'STATE AND IS NOT A SUCCESS — the call did not reject and the script is not ' +
    'in the requested state — and null is a response that stated no `enabled` ' +
    'this tool could read, under which nothing here establishes what the script ' +
    'is now set to. `lookup` says what the read before the call did: `FOUND` is ' +
    'a read that named this script, `NOT_FOUND` a read that completed and ' +
    'listed no init/shutdown script with that id (it was deleted between the ' +
    'plan and the confirmation), and `UNREADABLE` a read that failed, with ' +
    '`lookup_error` naming why. IT HAS THREE VALUES AND `previously_enabled` ' +
    'HAS FOUR CAUSES FOR ITS NULL: the two above, and ALSO `FOUND` where the ' +
    'script stated no `enabled` this tool could read as a boolean. So `lookup` ' +
    'alone does not tell them apart, and `FOUND` beside a null ' +
    '`previously_enabled` is that fourth case. THE UPDATE IS ATTEMPTED IN ALL ' +
    'THREE CASES, because what runs must be what was approved. WHAT A DISABLED ' +
    'SCRIPT COSTS IS NOT VISIBLE UNTIL THE SYSTEM NEXT REACHES THAT POINT IN ' +
    'ITS LIFECYCLE: a `PREINIT` or `POSTINIT` script switched off announces ' +
    'nothing until the next boot, and a `SHUTDOWN` one not until the system is ' +
    'going down. `automated_tasks_list` reports it as `enabled: false` and ' +
    'nothing raises an alert. This tool is the exact inverse of itself with ' +
    '`enabled` flipped.',
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description:
          "The init/shutdown script's `id` as the `init_shutdown_scripts` " +
          'section of `automated_tasks_list` reports it, on the system being ' +
          'targeted. It is unique only within that section: the same integer ' +
          'names a different task in the other three, and this tool cannot ' +
          'tell the difference.',
      },
      enabled: {
        type: 'boolean',
        description:
          'The state to move the script to: true switches it on, false ' +
          'switches it off. Required — this is not a toggle.',
      },
    },
    required: ['id', 'enabled'],
  },
  requiredRole: Role.Full,
  mutating: true,
  destructiveness: 'reversible',
  // An id means a different script on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    const { id, enabled } = parseIdAndEnabled(rawArgs);
    return { id, enabled };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const { id, enabled } = parseIdAndEnabled(rawArgs);
    const row = rowWithId(await readScript(ctx, id), id);
    // Likeliest cause: an id from another section of the same listing.
    if (row === null) {
      throw new Error(
        `No init/shutdown script with id ${id} on this system — the ids this ` +
          `tool takes come from ${SCRIPT_IDS_FROM}`,
      );
    }
    const effect = enabled ? initShutdownEffect(row, 'each run') : null;
    return [
      readStep('initshutdownscript.query', 'init/shutdown script', id),
      {
        method: 'initshutdownscript.update',
        params: [id, { enabled }],
        description:
          `${enabled ? 'Enable' : 'Disable'} ${describeInitShutdownScript(row, id)}. ` +
          `${lifecycleSentence(row)} Only the enabled flag is sent. ` +
          `${switchSentence(booleanOrNull(row['enabled']), enabled)}` +
          (effect === null ? '' : ` ${effect.account}`),
        caution: effect?.caution,
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const { id, enabled } = parseIdAndEnabled(rawArgs);
    return {
      id,
      requested_enabled: enabled,
      ...(await switchOutcome(
        () => readScript(ctx, id),
        () =>
          firstValueFrom(
            ctx.system.client.api.call('initshutdownscript.update', [id, { enabled }]),
          ),
        id,
        enabled,
      )),
    };
  },
};

/**
 * `snapshot_task_run`: starts one periodic snapshot task and watches the job
 * through {@link watchJob}, as {@link cloudsyncRun} does.
 *
 * A run PRUNES: `pool.snapshottask.run` goes round zettarepl's loop and ends in
 * the retention pass, which applies EVERY periodic snapshot task's retention,
 * not only this one's. The plan states that mechanism and scope and points at
 * `snapshots_list` rather than computing which snapshots go; the account comes
 * from the TrueNAS implementation, not the API surface, and says so.
 *
 * The middleware refuses a disabled task, so the plan fails on an explicit
 * `enabled: false` only; an unread switch is stated, not refused.
 */

/** Its own bound, equal to {@link SYNC_WATCH_MS}: the two need not move together. */
const SNAPSHOT_RUN_WATCH_MS = 30_000;

const SNAPSHOT_RUN_WATCH_SECONDS = SNAPSHOT_RUN_WATCH_MS / 1000;

const SNAPSHOT_TASK_IDS_FROM = 'the ids this tool takes come from `snapshot_tasks_list`';

const SNAPSHOT_TASK_SWITCH = '`scheduled_task_set_enabled` with `kind` `periodic_snapshot`';

function parseSnapshotTaskId(args: Record<string, unknown>): number {
  const id = requiredId(args['id']);
  return id;
}

function snapshotRunParams(id: number): JobParams<ApiSurface, 'pool.snapshottask.run'> {
  return [id];
}

function describePeriodicSnapshotTask(task: Record<string, unknown>, id: number): string {
  const dataset = textOrNull(task['dataset']);
  return `the periodic snapshot task with dataset ${
    dataset === null ? NONE_REPORTED : `"${dataset}"`
  }, ${schedulePhrase('snapshot_tasks_list', task)} (id ${id})`;
}

/** An unread `recursive` is stated, never defaulted to "just that dataset". */
function recursionSentence(task: Record<string, unknown>): string {
  const recursive = booleanOrNull(task['recursive']);
  if (recursive === null) {
    return (
      "Whether it also snapshots that dataset's children could not be read, so how much of " +
      'the tree this run snapshots is not established here.'
    );
  }
  return recursive
    ? "It snapshots that dataset AND ITS CHILDREN."
    : 'It snapshots that dataset only, not its children.';
}

/**
 * A task's retention appears to own only the snapshots whose names fall on
 * its schedule (unconfirmed), and a run takes one named for when it runs, so
 * the task's retention is not stated as the run's own snapshot's (#180).
 */
const RUN_SNAPSHOT_REMOVAL =
  "The snapshot this run takes is named for the time it runs, and a task's retention covers " +
  'only the snapshots whose names fall on its schedule (unconfirmed), so where this run is off ' +
  "the task's schedule NO TASK'S RETENTION IS REPORTED TO REMOVE ITS SNAPSHOT: " +
  '`snapshots_list` with `report_scheduled_removal` reports, once it is taken, whether any ' +
  'removal applies to it.';

/** An unreadable retention is stated as such, never as snapshots kept forever. */
function retentionSentence(task: Record<string, unknown>): string {
  const value = numberOrNull(task['lifetime_value']);
  const unit = textOrNull(task['lifetime_unit']);
  if (value === null || unit === null) {
    return (
      "This task's own retention could not be read here — which is a gap in this reading " +
      `rather than a task that keeps its snapshots forever. ${RUN_SNAPSHOT_REMOVAL}`
    );
  }
  return (
    `Its own retention is ${value} ${unit}, as \`snapshot_tasks_list\` reports it. ` +
    RUN_SNAPSHOT_REMOVAL
  );
}

/** An explicit `false` has already failed the plan; an unread switch may be rejected. */
function snapshotTaskEnabledSentence(task: Record<string, unknown>): string {
  return booleanOrNull(task['enabled']) === null
    ? 'Whether the task is enabled could not be read, and the middleware REFUSES to run a ' +
        `disabled task — so this call may be rejected; ${SNAPSHOT_TASK_SWITCH} is what ` +
        'switches one on.'
    : 'The task was enabled when this plan was made.';
}

/**
 * One text, so no edit keeps the system-wide scope and drops the two
 * protections that bound it, or the reverse. The name-schema protection is a
 * condition on the NAME: a hand-taken snapshot whose name matches a schema is
 * not protected.
 */
const RETENTION_PASS =
  'RUNNING THIS DOES NOT ONLY TAKE A SNAPSHOT. The run ends in the same retention pass a ' +
  'scheduled fire ends in, and THAT PASS IS SYSTEM-WIDE: it considers EVERY periodic ' +
  'snapshot task on this system rather than only the one being run, so snapshots belonging ' +
  'to OTHER tasks whose retention had already lapsed can be destroyed by this run. Two ' +
  "things it leaves alone: a snapshot whose name matches no task's naming schema is skipped " +
  'entirely — which is a fact about the NAME and not about who took the snapshot, so a ' +
  'snapshot taken by hand through `snapshots_create` or otherwise is outside this pass ONLY ' +
  "where the name it was given matches no task's schema, and NOTHING IN THIS CATALOG CHECKS " +
  'THAT; and the newest snapshot for a naming schema is kept where destroying it would ' +
  'leave that schema with none. THIS PLAN DOES NOT SAY WHICH SNAPSHOTS WILL BE DESTROYED ' +
  'and this tool does not compute it: call `snapshots_list` with `report_scheduled_removal` ' +
  'first, which reports the removal the middleware itself works out per snapshot.';

export const snapshotTaskRun: MutatingTool = {
  name: 'snapshot_task_run',
  description:
    'Runs one periodic snapshot task on this TrueNAS system now, without ' +
    'waiting for its schedule, and reports how far it got. Two-phase: called ' +
    'without a confirmation_token it returns a plan for user approval; called ' +
    "with one it starts the run. `id` is the task's `id` as " +
    '`snapshot_tasks_list` reports it, on the system being targeted, and ' +
    'PLANNING AGAINST AN id NO PERIODIC SNAPSHOT TASK HAS FAILS naming that id ' +
    '— so an approved plan is always about a task that existed when it was ' +
    'made. The plan names the task the way that listing does: its dataset, ' +
    "whether it recurses into that dataset's children, its schedule in words, " +
    'and its retention. THIS RUN DOES NOT ONLY TAKE A SNAPSHOT — IT ALSO ' +
    'APPLIES RETENTION, WHICH DESTROYS SNAPSHOTS, AND THE RETENTION PASS IS ' +
    'SYSTEM-WIDE: it considers every periodic snapshot task on the system, not ' +
    'only the one being run, so snapshots owned by OTHER tasks whose retention ' +
    'had lapsed can be destroyed by this call. Two things it leaves alone: a ' +
    "snapshot whose name matches no task's naming schema is skipped entirely " +
    '— WHICH IS A FACT ABOUT THE NAME AND NOT ABOUT WHO TOOK THE SNAPSHOT, so ' +
    'a snapshot taken by hand through `snapshots_create` is outside this pass ' +
    "ONLY where the name it was given matches no task's schema, and NOTHING " +
    'HERE CHECKS THAT — and the newest snapshot for a naming schema is kept ' +
    'where destroying it would leave that schema with none. THIS TOOL DOES ' +
    'NOT ENUMERATE WHAT A RUN WILL DESTROY AND MUST NOT ' +
    'BE READ AS HAVING CHECKED: call `snapshots_list` with ' +
    '`report_scheduled_removal` beforehand, which reports the removal the ' +
    'middleware itself computes per snapshot. THAT WHOLE ACCOUNT OF THE ' +
    'PRUNING IS READ FROM THE TRUENAS IMPLEMENTATION AND IS NOT SOMETHING THIS ' +
    'CATALOG CAN CHECK: nothing the API surface declares says a run applies ' +
    'retention, says it applies system-wide, or says which snapshots survive, ' +
    'so this tool states the mechanism and its scope and reports nothing about ' +
    'the outcome. A DISABLED TASK IS REFUSED BY THE MIDDLEWARE, so the plan ' +
    'reads `enabled` and FAILS AT PLAN TIME, naming the task, where the task ' +
    'is switched off — `scheduled_task_set_enabled` with `kind` ' +
    '`periodic_snapshot` is what switches one back on. That check is made when ' +
    'the plan is made and IS NOT REPEATED at execute time, so a task disabled ' +
    'between the plan and the confirmation is rejected by the middleware ' +
    'instead; and a task whose `enabled` could not be READ is not a task that ' +
    'is off, so the plan says so and proceeds rather than guessing. THE RESULT ' +
    'IS ABOUT THE JOB THIS CALL STARTED, AND "STARTED" IS NOT "SUCCEEDED". ' +
    'Taking the snapshot is ordinarily quick and the retention pass behind it ' +
    'need not be, so this tool WATCHES THE JOB FOR AT MOST `watched_seconds` ' +
    'AND THEN RETURNS WHATEVER IT HAS, leaving the run going. It never waits ' +
    'for the run to finish. THE WATCH ALSO ENDS IF FOLLOWING THE JOB FAILS — a ' +
    'dropped connection, a failed read of the job list — and that is reported ' +
    'as what was established rather than as the run having failed, since it ' +
    'was already under way. A failure BEFORE anything was seen of the job ' +
    'fails this call instead, and even then MAY STILL HAVE STARTED THE RUN: ' +
    'check `tasks_recent_runs` rather than assuming nothing ran. `ended` is ' +
    'whether the job was ESTABLISHED to have reached a state it will not move ' +
    'out of. TRUE MEANS THE RUN IS OVER. FALSE MEANS NOTHING WAS ESTABLISHED ' +
    'AND IS NOT ONE ANSWER — the run is still going, or the watch was cut ' +
    'short by either of the failures above, or the job reached a state the ' +
    'system does not treat as ending a run and so may or may not be over, or ' +
    'the job reported a state this tool could not read, or no job was seen at ' +
    'all. `state` and `job_id` narrow that and DO NOT PARTITION IT: a non-null ' +
    '`state` beside `ended: false` is any of the first three and this tool ' +
    'cannot say which, a null `state` beside a `job_id` is a job the system ' +
    'NAMED and then said nothing readable about — following it failed, or the ' +
    'watch ran out before anything came back, or the state it reported could ' +
    'not be read, and this tool cannot say which of those either — and both ' +
    'null is a job no event named within the watch OR one whose id was ' +
    'unreadable and whose state was too. IN NONE OF THEM HAS ANYTHING FAILED, ' +
    'AND IN NONE OF THEM HAS THE RETENTION PASS BEEN SHOWN NOT TO HAVE RUN. ' +
    '`succeeded` is the answer to "did it work": true where the run ENDED in a ' +
    'state this catalog reads as success, false where it ENDED in any other ' +
    'state, and NULL WHERE NOTHING ESTABLISHED IT — which is every case above ' +
    'where `ended` is false. A null `succeeded` IS NOT A FAILURE AND IS NOT A ' +
    'SUCCESS, and A STATE THAT LOOKS LIKE A SUCCESS DOES NOT MAKE ONE: ' +
    '`succeeded` is null beside a `state` of `SUCCESS` where the run was not ' +
    'established to be over, since a job can still move out of a state this ' +
    'tool merely saw. NO STATE THIS CATALOG DOES NOT KNOW IS EVER READ AS A ' +
    'SUCCESS, whether the run ended in it or the watch ended without the run ' +
    'ending — so a state a later TrueNAS release adds reports as itself and ' +
    'never as a success. `state` is the state the system last reported, passed ' +
    'through as the system spelled it and null where none was read; `SUCCESS` ' +
    "and `FINISHED` are the two this tool counts as success. The job's " +
    '`result` is NOT read and could not settle any of this: ' +
    '`pool.snapshottask.run` returns nothing, so a finished job carries a null ' +
    'result whether it worked or failed. `error` is the text the job recorded ' +
    'and is null where it recorded none, so a job that ended without ' +
    'succeeding and with a null `error` failed for a reason the system did not ' +
    'record — it has not succeeded. `finished_at` is when the job ended, as an ' +
    'ISO 8601 UTC timestamp, REPORTED ONLY WHERE `ended` IS TRUE — so it moves ' +
    'with `ended` and never contradicts it — and NULL EVERYWHERE ELSE EVEN IF ' +
    'THE JOB RECORD CARRIES A TIME, since a run that was not established to be ' +
    'over has not been established to have ended then. It is also null where ' +
    "the job ended and recorded no time this tool could read. `job_id` is the " +
    "job's numeric identity, TAKEN FROM THE JOB EVENT THAT NAMED THIS REQUEST " +
    'rather than from anything read about the job afterwards — so it is ' +
    'reported even where the watch established nothing else at all — and it ' +
    'MATCHES `id` IN `tasks_recent_runs`, WHICH IS HOW A RUN THAT WAS STILL ' +
    'GOING IS FOLLOWED UP — this tool reports no progress percentage and no ' +
    'live status, and that tool reports both. `job_id` is null where no job ' +
    'event named the job within the watch, and ALSO where such an event was ' +
    'seen and the id it carried was not a number this tool could read — so a ' +
    'null `job_id` beside a non-null `state` is the second of those. NEITHER ' +
    'MEANS THE RUN DID NOT START: the call was made, and `tasks_recent_runs` ' +
    'will report it. `task_id` is the `id` that was asked for and ' +
    '`watched_seconds` the CEILING that applied to the watch, not how long it ' +
    'actually lasted — a run that ended in two seconds still reports the full ' +
    'bound. THIS TOOL CANNOT STOP A RUNNING JOB — `job_abort`, given this ' +
    "result's `job_id`, is how a run is stopped — and it cannot create, change or " +
    'delete a task, cannot snapshot anything that is not already a task on the ' +
    'system, and CANNOT UNDO THE RETENTION THE RUN APPLIES — a destroyed ' +
    'snapshot stays destroyed. Running the task again takes another snapshot; ' +
    'it does not bring one back.',
  resultGuidance: WATCH_ERROR_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description:
          "The periodic snapshot task's `id` as `snapshot_tasks_list` reports " +
          'it, on the system being targeted.',
      },
    },
    required: ['id'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Triggers what the task's owner configured: this changes when, not what.
  // The pruning is accounted for in the description and the plan.
  destructiveness: 'reversible',
  // An id means a different task on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return { id: parseSnapshotTaskId(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const id = parseSnapshotTaskId(rawArgs);
    const rows = await firstValueFrom(
      ctx.system.client.api.query('pool.snapshottask.query', [['id', '=', id]]),
    );
    const task = rowWithId(rows, id);
    if (task === null) {
      throw new Error(
        `No periodic snapshot task with id ${id} on this system — ${SNAPSHOT_TASK_IDS_FROM}`,
      );
    }
    // Only an explicit false: an unread switch is not a task that is off.
    if (booleanOrNull(task['enabled']) === false) {
      throw new Error(
        `The periodic snapshot task with id ${id} on this system is disabled, and the ` +
          `middleware refuses to run a disabled task — switch it on with ${SNAPSHOT_TASK_SWITCH} ` +
          'first',
      );
    }
    return [
      {
        method: 'pool.snapshottask.run',
        params: snapshotRunParams(id),
        description:
          `Run ${describePeriodicSnapshotTask(task, id)} now. ` +
          `${recursionSentence(task)} ${retentionSentence(task)} ` +
          `${snapshotTaskEnabledSentence(task)} ` +
          `${RETENTION_PASS} ` +
          'This starts a background job; the job is then followed through the ' +
          "client's own tracking, which reads `core.get_jobs` and changes " +
          `nothing, for at most ${SNAPSHOT_RUN_WATCH_SECONDS} seconds. The run ` +
          'continues after that whether or not it has finished.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const id = parseSnapshotTaskId(rawArgs);
    const api = ctx.system.client.api;
    const job = await watchJob(
      api,
      api.callAndGetJobId('pool.snapshottask.run', snapshotRunParams(id)),
      { watchMs: SNAPSHOT_RUN_WATCH_MS, successStates: SUCCEEDED_JOB_STATES },
    );
    return snapshotRunResult(id, job);
  },
  task: {
    method: 'pool.snapshottask.run',
    async start(ctx, rawArgs) {
      const id = parseSnapshotTaskId(rawArgs);
      return firstValueFrom(ctx.system.client.api.callAndGetJobId('pool.snapshottask.run', snapshotRunParams(id)));
    },
    finish(_ctx, record) {
      const [id] = jobArguments(record);
      return Promise.resolve(snapshotRunResult(parseSnapshotTaskId({ id }), endedJob(record, SUCCEEDED_JOB_STATES)));
    },
  },
};

/** `snapshot_task_run`'s result once its job is watched, or has ended as a task. */
function snapshotRunResult(id: number, job: WatchedJob): Record<string, unknown> {
  return {
    task_id: id,
    job_id: job.job_id,
    watched_seconds: SNAPSHOT_RUN_WATCH_SECONDS,
    ended: job.ended,
    // No `extra`: `result` is null on this method whatever happened.
    succeeded: job.succeeded,
    state: job.job_state,
    error: job.error,
    finished_at: job.finished_at,
    watch_error: job.watch_error,
  };
}

/**
 * The job methods `job_abort` stops, each with what an aborted run leaves
 * behind. Data-movement jobs only, whose partial state the next run already
 * copes with; a pool replace or an update stopped half-way can be worse than
 * either end. `replication.run` is left off because TrueNAS 28 reports its
 * jobs as not abortable (#140). `satisfies` makes a method that is not a job
 * fail to compile.
 */
const ABORTABLE_JOB_METHODS = {
  'cloudsync.sync':
    'a cloud sync stopped part-way has transferred some files and not others, and in `SYNC` or `MOVE` mode ' +
    'may already have deleted some of what the run would have deleted, at the destination or at the source ' +
    '(unconfirmed).',
  'cloud_backup.sync':
    'a cloud backup stopped part-way records no snapshot for the run, and what it had already uploaded may stay ' +
    'in the repository, unreferenced, until the repository is pruned (unconfirmed).',
  'rsynctask.run':
    'an rsync stopped part-way has copied some files and not others, and where the task deletes files the ' +
    'source no longer has, may already have deleted some of them at the destination (unconfirmed).',
  'pool.snapshottask.run':
    'a periodic snapshot run stopped part-way may or may not have taken its snapshot, and its system-wide ' +
    'retention pass may have destroyed some of what it would have destroyed and not the rest — see ' +
    '`snapshot_task_run` (unconfirmed).',
  'vm.device.convert':
    'a disk image conversion stopped part-way leaves its destination holding a partial image that will not ' +
    'boot, and nothing here removes it — for `vm_disk_image_import` that is the zvol it created (unconfirmed).',
} as const satisfies Partial<Record<JobMethod<ApiSurface>, string>>;

type AbortableJobMethod = keyof typeof ABORTABLE_JOB_METHODS;

/** `Object.hasOwn` rather than `in`, which would accept `'constructor'`. */
function isAbortableJobMethod(method: string): method is AbortableJobMethod {
  return Object.hasOwn(ABORTABLE_JOB_METHODS, method);
}

const ABORTABLE_JOB_NAMES = Object.keys(ABORTABLE_JOB_METHODS)
  .map((method) => `\`${method}\``)
  .join(', ');

const JOB_IDS_FROM =
  'the ids this tool takes are the `job_id` a job-backed tool such as `cloudsync_run` returns, or `id` in ' +
  '`tasks_recent_runs`';

/** A ceiling on this tool's patience after the call. */
const ABORT_WATCH_MS = 30_000;
const ABORT_WATCH_SECONDS = ABORT_WATCH_MS / 1000;

const ABORTED_JOB_STATES = new Set(['ABORTED']);

function parseJobId(args: Record<string, unknown>): number {
  const id = requiredId(args['id']);
  return id;
}

/**
 * Matched on the response. `select` is bandwidth; the named reads are what keep
 * the job's arguments, credentials, result and logs out of the plan.
 */
async function readJob(ctx: ToolContext, id: number): Promise<Record<string, unknown> | null> {
  const rows = await firstValueFrom(
    ctx.system.client.api.query('core.get_jobs', [['id', '=', id]], {
      select: ['id', 'method', 'state', 'abortable', 'description', 'progress', 'time_started'],
    }),
  );
  return rowWithId(rows, id);
}

function describeJob(job: Record<string, unknown>, id: number, method: string): string {
  const description = textOrNull(job['description']);
  const percent = progressPercent(job['progress']);
  const doing = stringField(job['progress'], 'description');
  const started = isoOrNull(jobMillis(job['time_started']));
  return (
    `job ${id}, a \`${method}\` run ` +
    `${description === null ? 'with no description of its own' : `described as "${description}"`}, ` +
    `${percent === null ? 'with no progress reported' : `${percent}% through`}` +
    `${doing === null ? '' : ` ("${doing}")`}, ` +
    `${started === null ? 'with no start time reported' : `started ${started}`}`
  );
}

/**
 * Checked at plan time AND again by `execute`: the token binds the id, not the
 * job, and an id may name a different job by then. `abortable` refuses unless
 * it is an explicit `true`.
 */
function jobInScope(
  job: Record<string, unknown> | null,
  id: number,
): { job: Record<string, unknown>; method: AbortableJobMethod } {
  if (job === null) throw new Error(`No job with id ${id} on this system — ${JOB_IDS_FROM}`);
  const method = textOrNull(job['method']);
  if (method === null) {
    throw new Error(
      `Job ${id} reported no method this tool could read, so it cannot be checked against the jobs this tool aborts`,
    );
  }
  if (!isAbortableJobMethod(method)) {
    throw new Error(`Job ${id} runs \`${method}\`, which this tool does not abort — it aborts only ${ABORTABLE_JOB_NAMES}`);
  }
  const abortable = booleanOrNull(job['abortable']);
  if (abortable !== true) {
    throw new Error(
      abortable === false
        ? `Job ${id} (\`${method}\`) reports itself as not abortable`
        : `Job ${id} (\`${method}\`) did not report whether it is abortable, and this tool aborts only a job that reports itself abortable`,
    );
  }
  return { job, method };
}

/**
 * {@link readJob}'s params, written twice because a hoisted `select` widens out
 * of the call's types. The spec asserts the read used exactly these, which is
 * what keeps the two in step.
 */
function readJobParams(id: number): unknown {
  return [
    [['id', '=', id]],
    { select: ['id', 'method', 'state', 'abortable', 'description', 'progress', 'time_started'] },
  ];
}

const ABORT_GUIDANCE =
  '`aborted` is true where the job was read to have ENDED in `ABORTED`, false where it ended in any other state ' +
  '— IT FINISHED FIRST, WHICH IS NOT AN ERROR, and `state` says how — and null wherever `ended` is false. ' +
  '`ended` is whether the job was ESTABLISHED, within the watch, to have reached a state it will not move out ' +
  'of. `confirmed` is true wherever `ended` is; FALSE WHERE THE JOB WAS LAST READ IN A STATE IT CAN STILL MOVE ' +
  'OUT OF, so the abort was not seen to take and the job may still be running; and null where no state was read ' +
  'at all — following the job failed, or the system listed no such job. `abort_error` is the text ' +
  '`core.job_abort` rejected with, and null where it did not reject; a rejection beside an ended job is ' +
  '(unconfirmed) as the job having finished first, since whether the middleware rejects or does nothing for a ' +
  'job that has ended is not read from here. `state` is the state last read, as the system spelled it, and null ' +
  'where none was read. `error` is the text the job recorded, null where it recorded none. `finished_at` is when ' +
  'the job ended, as an ISO 8601 UTC timestamp, null wherever `ended` is false. `watched_seconds` is the ' +
  'ceiling that applied to the watch, not how long it lasted. `job_id` is the `id` that was asked for, and ' +
  '`tasks_recent_runs` reports the job under it afterwards. ' +
  WATCH_ERROR_GUIDANCE;

export const jobAbort: MutatingTool = {
  name: 'job_abort',
  description:
    'Stops one running background job on this TrueNAS system, of a kind on a fixed list, and reports the state ' +
    'it ended in. Two-phase: called without a confirmation_token it returns a plan for user approval; called ' +
    `with one it aborts the job. \`id\` is the job's id on the system being targeted — ${JOB_IDS_FROM}. THE ` +
    'PLAN FAILS, naming the reason, for a job the system does not list, a job whose method is not on the list ' +
    'below, a job that does not report itself abortable, and a job that has already ended. The plan names the ' +
    "job's method, its description, its progress and when it started. THE JOBS THIS TOOL ABORTS, AND WHAT AN " +
    'ABORTED RUN LEAVES BEHIND: ' +
    Object.entries(ABORTABLE_JOB_METHODS)
      .map(([method, leaves]) => `\`${method}\`: ${leaves}`)
      .join(' ') +
    ' Only `cloudsync.sync` has been seen on a live system to report itself abortable; the others are ' +
    '(unconfirmed). A REPLICATION RUN CANNOT BE STOPPED: TrueNAS 28 reports a `replication.run` job as not ' +
    'abortable.' +
    ' NOTHING ELSE IS ABORTED HERE: a pool replace, a system update, a certificate create or a pool or dataset ' +
    'operation stopped half-way can leave state worse than either end. The task-specific abort methods, which ' +
    'take a task id rather than a job id, are not used. `destructiveness` is `reversible` because an abort ' +
    'authors no destruction; WHAT THE RUN ALREADY DID IS NOT UNDONE, and nothing here resumes it — running the ' +
    'task again starts a new run. THE CONFIRMATION BINDS THE id, NOT THE JOB: the system numbers its jobs, and ' +
    'whether an id can name a different job after a middleware restart or an HA failover is (unconfirmed). So ' +
    'the call reads the job again first and REFUSES, SENDING NOTHING, where the id then names no job, a job ' +
    'off the list, or one that does not report itself abortable; a different job ON the list under the same id ' +
    'is not told apart from the one the plan named. A job that finishes between the plan and its confirmation ' +
    'is not refused, and is reported in the state it finished in. After the call the tool follows the job for ' +
    'at most `watched_seconds` and returns what it has.',
  resultGuidance: ABORT_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description:
          "The job's id on the system being targeted: the `job_id` a job-backed tool returned, or `id` in " +
          '`tasks_recent_runs`.',
      },
    },
    required: ['id'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Authors no destruction; what the run already did is not undone, which the
  // description says.
  destructiveness: 'reversible',
  // An id means a different job on every system.
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return { id: parseJobId(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const id = parseJobId(rawArgs);
    const { job, method } = jobInScope(await readJob(ctx, id), id);
    // An unread state refuses nothing. Plan-time only: a job that ends before
    // the confirmation is reported, not refused.
    const state = textOrNull(job['state']);
    if (state !== null && isJobFinished({ state: state as JobState })) {
      throw new Error(`Job ${id} (\`${method}\`) has already ended, in ${state}; there is nothing to abort`);
    }
    const stateSentence =
      state === null
        ? 'Its state could not be read, so whether it is still running is not established here.'
        : `It was ${state} when this plan was made.`;
    return [
      {
        method: 'core.get_jobs',
        params: readJobParams(id),
        description:
          `Read job ${id} again — the read this plan was made from — and REFUSE, SENDING NOTHING, where the ` +
          'system then lists no such job, or lists one whose method is not on the list or that does not report ' +
          'itself abortable: the confirmation binds the id, not the job. Changes nothing.',
      },
      {
        method: 'core.job_abort',
        params: [id],
        description:
          `Abort ${describeJob(job, id, method)}. ${stateSentence} WHAT AN ABORTED \`${method}\` RUN ` +
          `LEAVES BEHIND: ${ABORTABLE_JOB_METHODS[method]} Nothing here undoes what the run already did. ` +
          'Whether the job has ended is not checked again: a job that finishes between this plan and its ' +
          'confirmation makes the call reject or do nothing — which of the two is (unconfirmed) — and the ' +
          'result reports the state it finished in, which is not an error.',
      },
      {
        method: 'core.get_jobs',
        params: [[['id', '=', id]]],
        description:
          `Read job ${id} after the abort call, through the client's own tracking, which follows the job ` +
          `until it reaches a state it will not move out of, or for at most ${ABORT_WATCH_SECONDS} seconds, ` +
          'to report the state it ended in. Changes nothing.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const id = parseJobId(rawArgs);
    const api = ctx.system.client.api;
    // A refusal before anything is sent, not a branch; a failed read refuses
    // too. Whether the job has ended is reported below, not refused.
    jobInScope(await readJob(ctx, id), id);
    // A rejection is data: a job that finished first may be why.
    let abortError: string | null = null;
    try {
      await firstValueFrom(api.call('core.job_abort', [id]));
    } catch (reason) {
      abortError = errorText(reason);
    }
    // Followed, not read once: whether the job is already `ABORTED` when the
    // call answers is unconfirmed. The job exists, so the id goes straight to
    // the tracking and no watch error can fail the call.
    const job = await watchJob(api, of(id), {
      watchMs: ABORT_WATCH_MS,
      successStates: ABORTED_JOB_STATES,
    });
    return {
      job_id: id,
      abort_error: abortError,
      watched_seconds: ABORT_WATCH_SECONDS,
      ended: job.ended,
      aborted: job.succeeded,
      confirmed: job.ended ? true : job.job_state === null ? null : false,
      state: job.job_state,
      error: job.error,
      finished_at: job.finished_at,
      watch_error: job.watch_error,
    };
  },
};
