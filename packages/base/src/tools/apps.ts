import type { CallParams, CallResponse, JobParams } from '@truenas/api-client';
import { EMPTY, firstValueFrom, lastValueFrom, takeUntil, tap, timeout, timer } from 'rxjs';
import { Role } from '@/interfaces';
import type { MutatingTool, PlanStep, ToolContext } from '@/catalog/tool';
import { ApiSurface, ReadOnlyTool, SystemHandle } from '@/catalog/tool';
import {
  defaultRunAs,
  defaultWebPort,
  folderEntryShape,
  formGaps,
  ownStorage,
  type FolderEntryShape,
} from '@/tools/app-form';
import { aclGrant, GRANT_SENT_SENTENCE, grantFor, grantRefusal, weighFolders } from '@/tools/app-folder-access';
import {
  booleanOrNull,
  errorText,
  isPlainPath,
  NO_REASON,
  recordOrNull,
  refuseArgs,
  strictTextList,
  textOrNull,
  watchJob,
  type WatchedJob,
} from '@/tools/common';
import { appInstallStep, webUiSentence } from '@/tools/web-ui';

/**
 * The applications family. Three tools, and they are three rather than one
 * because they answer three questions: `apps_list` is what is installed,
 * `app_engine_status` is whether the layer they run on is up at all, and
 * `apps_update_summary` is what a waiting update would actually change.
 *
 * **Why the engine and the updates are not one tool.** They arrived on one
 * ticket and both exist to make `apps_list` interpretable, which is the case
 * for folding them together. The case against is the one `CLAUDE.md` records
 * for `automated_tasks_list`: sections belong in one tool when the subject is
 * COMPLETENESS ACROSS KINDS — when a caller reaching only some of them gets a
 * confident answer with a category silently missing from it. That is not this.
 * A caller reading only the engine status is not given a wrong answer about
 * updates, and a caller reading only the updates is not given a wrong answer
 * about the engine; neither completes the other, and the two are read by
 * different calls over different subjects — one host-wide record with no
 * arguments, and one read per application. The name settles what is left: a
 * single tool over both would have to be named for the engine or for the apps,
 * and either name promises what only the other half delivers.
 *
 * What they do owe each other is a POINTER, and both descriptions carry one.
 * Twelve applications reporting as stopped because the engine is down is the
 * misreading this family is most likely to produce, and it is only avoidable if
 * a caller reading one tool knows the other exists.
 *
 * Six tools here mutate. `app_upgrade` and `app_rollback` move one application
 * between catalog versions, and ship together so the upgrade's reversal is a
 * tool rather than a call a reader has to go elsewhere for (#197); `app_start`
 * and `app_stop` power one application on and off, as a pair for the same
 * reason (truenas-mcp#6). `app_install` installs one from the TrueNAS app
 * catalog with its install form's defaults (truenas-mcp#40); nothing here
 * deletes one. `apps_pool_set` chooses the pool applications run on, and only
 * where none has been chosen (truenas-mcp#39).
 *
 * `app_logs` reads one application's container output, which is what a caller
 * reaches for after one of those tools did not leave the app running
 * (truenas-mcp#15).
 */

/** Applications installed on a system: what is deployed, what is running, and
 * what has an update waiting.
 *
 * Nothing else in the catalog knows an application exists, so "what is running
 * on this box" and "is anything out of date" are unanswerable without it — and
 * apps are where a home or small-business TrueNAS spends most of its
 * operational attention.
 *
 * The mapping is an allowlist rather than a trim, and it is doing two jobs at
 * once. Size is the loud one: an `app.query` row carries the app's full chart
 * metadata and `active_workloads` — every container, port and volume — so
 * passing it through would make this the most expensive
 * response in the catalog. Secrecy is the quiet one: `config` holds the values
 * the user filled in at install time, which routinely include an API key or a
 * claim token, so naming the output fields is what keeps them out of the tool
 * result and so out of the conversation, exactly as in `disks.ts`. Trimming is
 * the point of the tool rather than a nicety, on both counts.
 *
 * The query also names those fields, so the size job now starts at the wire
 * rather than at the mapping (#115). THAT DOES NOT RETIRE THE ALLOWLIST, and
 * the reason is in the client's own types: middleware honours `select` on its
 * CURRENT api version, and a client talking to a newer appliance over an older
 * version gets every non-required field's default filled back in. So a
 * projected row can arrive padded — with `config` on it — and the allowlist is
 * what keeps it out of the result either way. `select` narrows the read; only
 * the mapping bounds what a caller sees.
 */

/**
 * The host the client is connected over, without any port, or null where it
 * could not be read. The connection is a `shareReplay` starting with a closed
 * state, so it answers at once with the current host or null; a closed client
 * completes it instead, which `firstValueFrom` raises and the catch reads as
 * not known.
 */
async function connectedHost(system: SystemHandle): Promise<string | null> {
  try {
    const host = await firstValueFrom(system.client.connection.hostname$);
    return host === null ? null : new URL(`https://${host}`).hostname;
  } catch {
    return null;
  }
}

/** One web interface of an application, as `apps_list` reports it. */
interface WebInterface {
  name: string;
  url: string | null;
  address: string | null;
}

/**
 * An application's `portals` record, as one entry per portal.
 *
 * The middleware builds each value as `scheme://host[:port][path]` from the
 * app's own portal config, and a catalog app commonly names `0.0.0.0` as the
 * host. The web UI opens such a portal on the host the browser reached the
 * system on, and `address` does the same with the host this catalog connected
 * over. Every other URL is its own address, kept as the system spelled it.
 *
 * An entry whose value is not text is KEPT with nulls (#93): dropping it moves
 * the list towards empty, which reads as "no web interface".
 */
function webInterfaces(portals: unknown, host: string | null): WebInterface[] | null {
  const record = recordOrNull(portals);
  if (record === null) return null;
  return Object.entries(record).map(([name, value]) => {
    const url = textOrNull(value);
    return { name, url, address: url === null ? null : portalAddress(url, host) };
  });
}

/** Where a portal URL can be opened, or null where that could not be worked out. */
function portalAddress(url: string, host: string | null): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== '0.0.0.0') return url;
  if (host === null) return null;
  parsed.hostname = host;
  return parsed.href;
}

/**
 * How to read the `web_interfaces` of an `apps_list` result, delivered with it
 * as well as in the description (#131).
 */
const APPS_LIST_WEB_GUIDANCE =
  '`web_interfaces` lists the web interfaces the system reports for each app, one entry per portal: `name` is ' +
  'the portal\'s label (often "Web UI"), `url` the address exactly as the system reported it, and `address` the ' +
  'one to open. Where the system gives the host as 0.0.0.0, which means the system itself, `address` puts in the ' +
  'host this catalog is connected to, as the TrueNAS web UI does with the host the browser used; that host is ' +
  'how THIS catalog reaches the system, and a person on another network may need a different one. Any other ' +
  '`url` is its own `address`. `address` is null where the URL could not be parsed or where it names 0.0.0.0 and ' +
  'the connected host could not be read, and both are null where the system sent no URL text for that portal. ' +
  'AN EMPTY `web_interfaces` IS THE SYSTEM REPORTING NO WEB INTERFACE FOR THE APP. That is not proof the app ' +
  'has none: a custom app need not declare its web interface to the system, and the system reports none for an ' +
  'app whose portal settings it could not validate. A ' +
  'null `web_interfaces` is the system having sent nothing this tool could read as a list of portals. Neither is ' +
  'a statement that the app is running: `state` says that, and an address of a stopped app opens nothing.';

export const appsList: ReadOnlyTool = {
  name: 'apps_list',
  description:
    'Applications installed on a TrueNAS system: name, installed version, ' +
    'running state, whether an update is waiting, and the addresses its web ' +
    'interface can be reached on. Apps that are not ' +
    'running are included — `state` distinguishes STOPPED from CRASHED, and ' +
    'from the transient DEPLOYING and STOPPING. `upgrade_available` means a ' +
    'newer catalog version exists (`latest_version` names it); ' +
    '`image_updates_available` is the separate question of whether the ' +
    'containers the app already runs have newer images, which is the only ' +
    'kind of update a custom app can have. EVERY FIELD IS NULL WHERE THE ' +
    'SYSTEM REPORTED NO VALUE FOR IT, and A NULL IS NEVER TO BE READ AS THE ' +
    'NEGATIVE. A null `upgrade_available` or `image_updates_available` means ' +
    'NOTHING WAS ESTABLISHED about that kind of update; it is not the claim ' +
    'that none is waiting, which is FALSE. `latest_version` is null both ' +
    'where the system knows of no newer version and where it reported none, ' +
    'and this tool does not tell those two apart. A null `name`, `version` ' +
    'or `state` is the system having reported no value under that name, and ' +
    'a null `state` is NOT an app that is stopped. An app is never left out ' +
    'of the list for carrying one, so a null never shortens this list. THERE ' +
    'IS NO PARTIAL ANSWER HERE: the listing either succeeds or this tool ' +
    'fails, so a null is always about one field of one app rather than about ' +
    'a read that did not happen. ' +
    APPS_LIST_WEB_GUIDANCE,
  resultGuidance: APPS_LIST_WEB_GUIDANCE,
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // The options object is written INLINE, as the filter in
    // `reporting_app_vm_usage` is: the client infers the result type from the
    // options *literal*, so a `select` hoisted to a `const` widens and the rows
    // degrade from `Pick<AppEntry, …>` to `Partial<AppEntry>`. Imprecise rather
    // than unsound, but it would stop the compiler catching a field this
    // mapping reads and the select forgot.
    const apps = await firstValueFrom(
      system.client.api.query('app.query', [], {
        select: [
          'name',
          'version',
          'latest_version',
          'state',
          'upgrade_available',
          'image_updates_available',
          'portals',
        ],
      }),
    );
    const host = await connectedHost(system);
    return apps.map((app) => ({
      // `?? null` on every field, because a projection is the one read where a
      // field this tool names can be absent from the row rather than null on
      // it: middleware HONOURING the select returns those fields and no
      // others, so a name that is not a field on the release answering — one a
      // later release drops, or renames — comes back as no key at all. Not
      // honouring it is the opposite failure and needs no fallback: an
      // unrecognised parameter is dropped rather than refused, and the row
      // arrives whole.
      //
      // `undefined` serializes to no key, so without the fallback a caller
      // would get an object missing fields the description promises instead of
      // nulls it can see are absent — the reason `boot.ts` spells out an
      // unread section's fields rather than leaving them off.
      //
      // It is `?? null` and not `textOrNull`: this ticket is bandwidth, and a
      // guard would additionally change what a malformed value reports, which
      // is a change to what the tool says.
      name: app.name ?? null,
      // The catalog version of the app as installed. `human_version` is the
      // middleware's display string for the same thing and is deliberately
      // not surfaced: it splices the upstream software's version onto this
      // one, so the two read as disagreeing, and only `version` is comparable
      // with `latest_version`.
      version: app.version ?? null,
      latest_version: app.latest_version ?? null,
      state: app.state ?? null,
      upgrade_available: app.upgrade_available ?? null,
      image_updates_available: app.image_updates_available ?? null,
      web_interfaces: webInterfaces(app.portals, host),
    }));
  },
};

/**
 * The app engine's status words, as the pinned client declares them, derived
 * from the call rather than imported by name — the route `CLAUDE.md` records
 * for a generated type, since the `$N` suffix a colliding interface carries in
 * one release is not the one it carries in the next.
 */
type EngineStatus = CallResponse<ApiSurface, 'docker.status'>['status'];

/**
 * Which of the engine's status words mean applications can run, one entry per
 * member the PINNED surface declares.
 *
 * Typed as a total `Record` over the union ON PURPOSE, so that a member added to
 * the surface this reads cannot be left unmapped silently. What it does NOT do
 * is bound what a live system can send, and the client already shows why:
 * `ApiSurface` is `DefaultApiDirectory`, the OLDEST supported directory (seven
 * words), while a later one declares `MIGRATING` and `MIGRATION_FAILED` too. A
 * system running that release can send either of them TODAY.
 *
 * That is the reason the lookup below answers null for an unmapped word rather
 * than false. The exhaustiveness is a check on this file against the surface it
 * compiles against; the null is what keeps the answer honest about every
 * surface it does not.
 */
const ENGINE_RUNNING: Record<EngineStatus, boolean> = {
  PENDING: false,
  RUNNING: true,
  STOPPED: false,
  INITIALIZING: false,
  STOPPING: false,
  UNCONFIGURED: false,
  FAILED: false,
};

/** What a system answering `docker.status` with something else is reported as. */
const NOT_A_STATUS = 'the system did not answer with an app engine status';

/** What a system answering `app.query` with something else is reported as. */
const NOT_A_LIST = 'the system did not answer with a list of applications';

/** What an application the system named nothing is reported as. */
const NO_APP_NAME =
  'the system reported no name for this application, so no update summary was read';

/** What an application whose `upgrade_available` could not be read is reported as. */
const UPDATE_UNKNOWN =
  'the system did not report whether an update is waiting for this application, so no ' +
  'update summary was read';

/** What a system answering `app.upgrade_summary` with something else is reported as. */
const NOT_A_SUMMARY = 'the system did not answer with an upgrade summary';

/** The app engine as this tool reports it. */
interface Engine {
  running: boolean | null;
  status: string | null;
  description: string | null;
}

/**
 * The engine's fields on a read that did not happen.
 *
 * Spelled out rather than left off, for the reason `boot.ts` gives: `undefined`
 * serializes to no key at all, so a caller would receive an object missing
 * fields the description promises rather than nulls it can see are absent.
 */
const UNREAD_ENGINE: Engine = { running: null, status: null, description: null };

/**
 * Whether a status word means applications can run — and null where it means
 * nothing this catalog has read.
 *
 * A word that is not a declared member is UNKNOWN rather than not-running. That
 * is the direction rule `CLAUDE.md` records for an unreadable list entry,
 * applied to a boolean: `false` here says the app engine is down, which is more
 * than "the system used a word added after this was written" established.
 *
 * The membership test is `Object.hasOwn` and not `status in ENGINE_RUNNING`,
 * because `in` walks the prototype: `'toString'` and `'constructor'` are `in`
 * every object literal, and either would have been answered `undefined` — read
 * back as a boolean the field's type says cannot be one.
 */
function engineRunning(status: string | null): boolean | null {
  if (status === null) return null;
  if (!Object.hasOwn(ENGINE_RUNNING, status)) return null;
  return ENGINE_RUNNING[status as EngineStatus];
}

export const appEngineStatus: ReadOnlyTool = {
  name: 'app_engine_status',
  description:
    'Whether the CONTAINER ENGINE that TrueNAS applications run on is up. This ' +
    'is the one call that tells "these applications are stopped" apart from ' +
    '"nothing on this system can run": when the engine is down every ' +
    'application reports as not running, and `apps_list` alone presents that as ' +
    'a list of independently broken applications. READ THIS BEFORE CONCLUDING ' +
    'ANYTHING FROM SEVERAL STOPPED APPLICATIONS. `running` is the answer: TRUE ' +
    'where the system reported a status meaning applications can run, FALSE ' +
    'WHERE IT REPORTED ONE MEANING THEY CANNOT — which is a positive finding, ' +
    'the engine is down — and NULL WHERE NOTHING WAS ESTABLISHED, which is any ' +
    'of three: the read failed, the system used a status word this catalog does ' +
    'not know, or it reported no status this tool could read at all. THOSE LAST ' +
    'TWO BOTH ANSWER WITH `unavailable` NULL, since the engine was read and only ' +
    'its status was not understood; they are told apart by `status`, which ' +
    'carries the unknown word in the second case and is null in the third. ' +
    'A NULL `running` IS NEVER TO BE READ AS THE FALSE ' +
    'ONE. `status` is the system\'s own word, passed through as it spelled it: ' +
    'RUNNING means the engine is up, STOPPED and FAILED mean it is not, ' +
    'PENDING, INITIALIZING and STOPPING are transient, and UNCONFIGURED means ' +
    'the applications feature has never been set up on this system — commonly ' +
    'because no pool has been chosen to hold it, which is a configuration ' +
    'answer rather than a fault and one `apps_pool_set` settles. THE SET IS NOT CLOSED and any other value is ' +
    'to be read as itself. `description` is the prose the system offered about ' +
    'that status, written for a person, and is null where it offered none. ' +
    '`unavailable` is null where the engine was read, and otherwise what the ' +
    'system said about the failure — AND THEN EVERY OTHER FIELD IS NULL ' +
    'BECAUSE NOTHING WAS READ, not because the system reported nothing. A ' +
    'system with no applications support at all answers here rather than ' +
    'failing. This tool reports the ENGINE and NOT the applications on it: ' +
    '`apps_list` is what is installed and what state each one is in, and ' +
    '`apps_update_summary` is what a waiting update would change. It does not ' +
    "report the engine's settings — its address pools, its dataset or its " +
    'network configuration are in no tool in this catalog — it does not report ' +
    'how many containers are running, and it starts, stops and configures ' +
    'nothing.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    try {
      const answer = await firstValueFrom(system.client.api.call('docker.status'));
      // Read through `recordOrNull` rather than reached into, as `boot.ts`
      // does: a system answering this call with something that is not a status
      // would otherwise throw naming a property, and the caller would see the
      // name of a field rather than the read that failed.
      const held = recordOrNull(answer);
      if (held === null) return { unavailable: NOT_A_STATUS, ...UNREAD_ENGINE };
      const status = textOrNull(held['status']);
      return {
        unavailable: null,
        running: engineRunning(status),
        status,
        description: textOrNull(held['description']),
      };
    } catch (reason) {
      // An engine that is not installed rejects here rather than answering, and
      // that is an answer about the system rather than a fault of the tool.
      return { unavailable: errorText(reason), ...UNREAD_ENGINE };
    }
  },
};

/**
 * An application as `app.query` reports it, narrowed to the fields
 * {@link candidateOf} reads — which are the fields the call's `select` names.
 *
 * The two are kept in step by the compiler rather than by hand: the handler
 * passes these rows straight to `candidateOf`, so a `select` that stops naming
 * one of them stops type-checking. The other direction — a `select` naming more
 * than this reads — is wasted bytes rather than a wrong answer, and nothing
 * catches it.
 */
type AppEntry = Pick<
  ApiSurface['call']['app.query']['entity'],
  'name' | 'version' | 'human_version' | 'upgrade_available'
>;

/**
 * One application's waiting update, or the stated reason none was read.
 *
 * `installed_*` come from the listing and are filled in even where the summary
 * could not be read: they are what the system already told us, and dropping
 * them with the summary would lose a fact that did not fail.
 */
interface UpdateEntry {
  app: string | null;
  unavailable: string | null;
  installed_version: string | null;
  installed_human_version: string | null;
  upgrade_version: string | null;
  upgrade_human_version: string | null;
  latest_version: string | null;
  latest_human_version: string | null;
}

/** What the listing said about one application, whatever the summary adds. */
interface Listed {
  app: string | null;
  installed_version: string | null;
  installed_human_version: string | null;
}

/**
 * One listed application, and either the name to ask by or the reason no call
 * will be made.
 *
 * A UNION rather than two nullable fields, so that "there is a reason not to
 * ask" and "there is no name to ask by" cannot disagree. Written as one shape
 * it needed a fallback name on a branch nothing can reach — a guard no test can
 * observe, which is a review finding this repository has already paid for once.
 *
 * `skip` holds a fact about the APPLICATION rather than about a read that
 * failed, which is the distinction `reporting_app_vm_usage` keeps when it
 * declines to ask a stopped VM for its memory.
 */
type Candidate =
  | { listed: Listed; name: string; skip: null }
  | { listed: Listed; name: null; skip: string };

/**
 * The applications whose update is worth asking about, and the reason for each
 * one that is listed but will not be asked.
 *
 * An application the system reported as having NO update waiting is left out
 * entirely — that is this tool's subject, and its absence is a claim the read
 * established. One whose `upgrade_available` could not be read is KEPT, because
 * dropping it would make the same claim without having established it: the
 * direction rule `CLAUDE.md` records, where a shorter list must not say more
 * than the read did.
 *
 * `app.upgrade_summary` is not called for such an application either. Whether
 * it rejects for one with no update waiting is unconfirmed against a live
 * system, and asking would turn "we do not know" into either a false answer or
 * an error reported as a failed read.
 */
function candidateOf(entry: AppEntry): Candidate | null {
  const waiting = booleanOrNull(entry.upgrade_available);
  if (waiting === false) return null;
  const name = textOrNull(entry.name);
  const listed: Listed = {
    app: name,
    installed_version: textOrNull(entry.version),
    // The upstream software's own version, which `apps_list` deliberately does
    // not surface: there it would sit beside a catalog `version` it is not
    // comparable with, and the two read as disagreeing. Here it has something
    // to be compared WITH — the human version the upgrade moves to — and that
    // pair is the only part of this result that says what the application
    // itself changes rather than what its packaging does.
    installed_human_version: textOrNull(entry.human_version),
  };
  if (waiting === null) return { listed, name: null, skip: UPDATE_UNKNOWN };
  if (name === null) return { listed, name: null, skip: NO_APP_NAME };
  return { listed, name, skip: null };
}

/**
 * An entry for an application that was listed and not read, or not asked about.
 *
 * The fields are named in the same order the read path names them rather than
 * spread, so every entry in `entries` carries its keys in one order whichever
 * branch produced it.
 */
function unread(listed: Listed, reason: string): UpdateEntry {
  return {
    app: listed.app,
    unavailable: reason,
    installed_version: listed.installed_version,
    installed_human_version: listed.installed_human_version,
    upgrade_version: null,
    upgrade_human_version: null,
    latest_version: null,
    latest_human_version: null,
  };
}

/**
 * One application's upgrade summary, with a failure named rather than thrown.
 *
 * NO SUMMARY MAY FAIL THE TOOL. Each is a separate call and one application's
 * catalog being unreachable must not take the rest of the report down with it —
 * the same seam `reporting_app_vm_usage` uses for its per-VM memory reads.
 */
async function readSummary(system: SystemHandle, candidate: Candidate): Promise<UpdateEntry> {
  // `skip` is the discriminant: non-null on exactly the shape whose `name` is
  // null, so the call below has a name to ask by without a fallback.
  if (candidate.skip !== null) return unread(candidate.listed, candidate.skip);
  const { listed } = candidate;
  try {
    const answer = await firstValueFrom(
      system.client.api.call('app.upgrade_summary', [candidate.name]),
    );
    const held = recordOrNull(answer);
    if (held === null) return unread(listed, NOT_A_SUMMARY);
    return {
      app: listed.app,
      unavailable: null,
      installed_version: listed.installed_version,
      installed_human_version: listed.installed_human_version,
      upgrade_version: textOrNull(held['upgrade_version']),
      upgrade_human_version: textOrNull(held['upgrade_human_version']),
      latest_version: textOrNull(held['latest_version']),
      latest_human_version: textOrNull(held['latest_human_version']),
    };
  } catch (reason) {
    return unread(listed, errorText(reason));
  }
}

export const appsUpdateSummary: ReadOnlyTool = {
  name: 'apps_update_summary',
  description:
    'For each installed application with a CATALOG UPDATE WAITING, what version ' +
    'it would move to. `apps_list` reports THAT an update exists; this reports ' +
    'WHAT IT IS, which is what an operator needs to decide whether to take it. ' +
    '`entries` is one entry per such application, in the order the system ' +
    'listed them, and is NULL WHENEVER `unavailable` IS NON-NULL. An EMPTY ' +
    '`entries` is a different answer — the applications were listed and none ' +
    'has an update waiting — and null is never to be read as that. ' +
    '`unavailable` at the top level is why the application listing could not be ' +
    'read; each ENTRY carries its own `unavailable` for why that one ' +
    "application's summary could not be, and one failing there never empties or " +
    'falsifies another. AN APPLICATION IS ABSENT FROM `entries` ONLY WHERE THE ' +
    'SYSTEM REPORTED THAT NO CATALOG UPDATE IS WAITING FOR IT. One whose update ' +
    'state could not be read is PRESENT with `unavailable` saying so, so a ' +
    'short list never quietly means "everything else is up to date". ' +
    '`app` is the application name, null where the system reported none — and ' +
    'an application with no name cannot be looked up, which is what that ' +
    "entry's `unavailable` says. `installed_version` and " +
    '`installed_human_version` come from the LISTING rather than the summary, ' +
    'so they are reported even for an entry whose summary failed. ' +
    '`upgrade_version` is the catalog version this upgrade would move to and ' +
    '`latest_version` is the newest the system knows of; THEY ARE NOT ALWAYS ' +
    'THE SAME, and where they differ the upgrade stops short of the newest. ' +
    'The `*_human_version` pair is the version of the SOFTWARE INSIDE the ' +
    'application rather than of its TrueNAS packaging, and the two vocabularies ' +
    'are not comparable: compare a human version only with another human ' +
    'version, and a plain version only with another plain version. Every field ' +
    'is null where the system reported no value this tool could read. ON AN ' +
    'ENTRY WHOSE `unavailable` IS NON-NULL, the four version fields above are ' +
    'ALL NULL and the three that came from the LISTING — `app`, ' +
    '`installed_version` and `installed_human_version` — still carry whatever ' +
    'the listing reported, because that read did not fail. A null among those ' +
    'three is the listing having reported no value, not the summary having ' +
    'failed. ' +
    'THE RELEASE NOTES ARE NOT REPORTED. The middleware offers a changelog and ' +
    'it is deliberately dropped: it is unbounded upstream prose returned once ' +
    'per application, and a cap on it could drop the very line naming a ' +
    'breaking change while still presenting itself as the answer to what the ' +
    'update alters. Neither is the list of OTHER versions available to upgrade ' +
    'to; every entry here is fixed in size, so this response grows only with ' +
    'the number of applications that have an update. NO OTHER KIND OF UPDATE IS ' +
    "COVERED: `apps_list`'s `image_updates_available` — whether the containers " +
    'an application already runs have newer images — is a separate question ' +
    'this tool says nothing about, and a custom application, which has no ' +
    'catalog version at all, never appears here even when its images are out of ' +
    'date. If several applications also report as not running, read ' +
    '`app_engine_status` before concluding anything about them. This tool ' +
    'upgrades nothing and changes nothing.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    let candidates: Candidate[];
    try {
      // Four fields, and NOT the seven `apps_list` asks for. The lists overlap
      // without either containing the other: `candidateOf` never reads
      // `latest_version` or `image_updates_available` — the newest catalog
      // version this tool reports comes from `app.upgrade_summary` rather than
      // from the listing — and it does read `human_version`, which `apps_list`
      // deliberately drops. A `select` shared between the two paths would ask
      // each of them for fields it has no mapping for.
      //
      // Written inline for the reason `apps_list` gives above.
      const rows = await firstValueFrom(
        system.client.api.query('app.query', [], {
          select: ['name', 'version', 'human_version', 'upgrade_available'],
        }),
      );
      if (!Array.isArray(rows)) return { unavailable: NOT_A_LIST, entries: null };
      // Chosen inside the `try` with the read that produced them, so a row that
      // cannot be reached into at all — a null or an undefined in the list — is
      // the LISTING being unreadable, which is an answer, rather than an
      // exception out of a tool that promises never to throw.
      //
      // That is narrower than "any row this cannot read". A string or a number
      // IS reached into successfully and answers `undefined` to every field, so
      // it becomes an entry saying the system did not report whether an update
      // is waiting for it. That is the direction rule again and it is the
      // intended answer: the system listed something, and dropping it would say
      // one fewer application has an update waiting than was established.
      candidates = rows.flatMap((row) => {
        const candidate = candidateOf(row);
        return candidate === null ? [] : [candidate];
      });
    } catch (reason) {
      return { unavailable: errorText(reason), entries: null };
    }
    // One read per application with an update waiting, all issued together.
    // Only those are asked at all, which is what keeps this bounded by the
    // applications that have an update rather than by every one installed.
    const entries = await Promise.all(
      candidates.map((candidate) => readSummary(system, candidate)),
    );
    return { unavailable: null, entries };
  },
};

/*
 * `app_upgrade` and `app_rollback`: moving one installed application between
 * catalog versions (#197).
 *
 * THEY SHIP TOGETHER for the reason #161 gave `vm_start` and `vm_stop`: an
 * upgrade whose reversal is an obvious, already-typed API call that no tool
 * offers would be a `reversible` mutation the catalog cannot reverse. Together
 * they make the field true for the VERSION — and only for the version, which is
 * the account of the data both descriptions and both plans carry (#122, #153):
 * an upgrade can migrate the application's own data, and rolling the version
 * back does not migrate it back.
 *
 * WHAT IS NOT SENT. `values` on an upgrade routinely carries passwords and
 * tokens, held on #179; `rollback_snapshot: true` restores the app's ix-volume
 * snapshot and discards data written since the upgrade, which is a destruction
 * this tool would author (#122, #128), held on #178. Both are refused by name,
 * and the rollback SENDS `rollback_snapshot: false` rather than leaving it out,
 * because the surface does not state the middleware's default and an omitted
 * field would hand that decision to it.
 *
 * THE JOB ANSWERS WITH AN `AppEntry`, AND ITS `config` HOLDS INSTALL-TIME
 * VALUES THAT ROUTINELY INCLUDE SECRETS (#115). It is read by named field, in
 * `extra`, as `certificate_csr_create` reads its entry (#195); so is the
 * listing read after the watch, since a projected row can arrive padded.
 */

/** The middleware's name for one application, as both tools take it. */
function parseAppName(args: Record<string, unknown>): string {
  const name = args['app_name'];
  if (typeof name !== 'string' || name === '') {
    throw new Error('"app_name" is required and must be the application\'s `name` as `apps_list` reports it');
  }
  return name;
}

/** One application as these two tools read it, by named field. */
interface AppReading {
  name: string | null;
  version: string | null;
  human_version: string | null;
  state: string | null;
  upgrade_available: boolean | null;
}

/** An application's fields where nothing was read, spelled out for `boot.ts`'s reason. */
const UNREAD_APP: AppReading = {
  name: null,
  version: null,
  human_version: null,
  state: null,
  upgrade_available: null,
};

/** One `AppEntry`-shaped record read through the allowlist, and nothing else of it. */
function appReading(record: Record<string, unknown> | null): AppReading {
  if (record === null) return UNREAD_APP;
  return {
    name: textOrNull(record['name']),
    version: textOrNull(record['version']),
    human_version: textOrNull(record['human_version']),
    state: textOrNull(record['state']),
    upgrade_available: booleanOrNull(record['upgrade_available']),
  };
}

/**
 * The params the listing read reaches the middleware with, for the plan step
 * that names it. The filter and the `select` are written here AND inlined in
 * {@link readApp}, because hoisted to a `const` they widen out of the client's
 * tuple and the rows degrade (#115, #153); a test asserts each half against the
 * literal it expects.
 */
function appReadParams(name: string): unknown {
  return [
    [['name', '=', name]],
    { select: ['name', 'version', 'human_version', 'state', 'upgrade_available'] },
  ];
}

/**
 * The application the system lists under this name, or null where it lists
 * none that is. Matched on the RESPONSE, not only in the filter: a dropped
 * filter returns every application, and the first of those is another one
 * (#121).
 */
async function readApp(ctx: ToolContext, name: string): Promise<AppReading | null> {
  const rows: unknown = await firstValueFrom(
    ctx.system.client.api.query('app.query', [['name', '=', name]], {
      select: ['name', 'version', 'human_version', 'state', 'upgrade_available'],
    }),
  );
  if (!Array.isArray(rows)) throw new Error(NOT_A_LIST);
  for (const row of rows) {
    const reading = appReading(recordOrNull(row));
    if (reading.name === name) return reading;
  }
  return null;
}

/**
 * The checks every plan here makes before anything is planned: the application
 * is listed, and the app engine is not reported as down. `verb` is what the
 * refusal says cannot be done.
 *
 * An engine whose status could not be read, or whose word this catalog does not
 * know, does NOT refuse — a state that could not be read refuses nothing (#161)
 * — and the returned sentence says the call may be rejected instead. An engine
 * READ as not running refuses, because the middleware cannot deploy an app
 * there and a plan promising the call would promise more than it delivers.
 *
 * THE ENGINE IS READ FIRST. Whether `app.query` still lists applications while
 * the engine is down is (unconfirmed) here; if it answers with none, checking
 * the application first would refuse with "no application named …" — naming a
 * missing app rather than the stopped engine that is the actual cause.
 */
async function planPreconditions(
  ctx: ToolContext,
  name: string,
  verb = 'deployed',
): Promise<{ app: AppReading; engine: string }> {
  const engine = await engineSentence(ctx, verb);
  let app: AppReading | null;
  try {
    app = await readApp(ctx, name);
  } catch (reason) {
    throw new Error(
      `Whether an application named "${name}" is installed could not be read (app.query failed: ` +
        `${errorText(reason)}), so nothing is planned`,
    );
  }
  if (app === null) {
    throw new Error(`No application named "${name}" is installed on this system; \`apps_list\` reports every name`);
  }
  return { app, engine };
}

/**
 * The engine half of {@link planPreconditions}: refuses an engine read as not
 * running, and otherwise answers the plan's sentence about it.
 */
async function engineSentence(ctx: ToolContext, verb: string): Promise<string> {
  let status: string | null = null;
  let failure: string | null = null;
  try {
    status = textOrNull(recordOrNull(await firstValueFrom(ctx.system.client.api.call('docker.status')))?.['status']);
  } catch (reason) {
    failure = errorText(reason);
  }
  const running = engineRunning(status);
  if (running === false) {
    throw new Error(
      `The app engine on this system reports ${status}, not RUNNING, so no application can be ${verb}; ` +
        '`app_engine_status` reports it',
    );
  }
  return running === true
    ? 'The app engine reads as RUNNING.'
    : failure !== null
      ? `Whether the app engine is running could not be read (${failure}), so the call may be rejected; ` +
        '`app_engine_status` reports it.'
      : `The app engine reported ${status === null ? 'no status this tool could read' : `the status ${status}, which this catalog does not know`}, ` +
        'so the call may be rejected; `app_engine_status` reports it.';
}

/** A version as a plan states it, naming an absence rather than dropping it. */
function versionPhrase(version: string | null, human: string | null): string {
  if (version === null) return 'a version the system reported no value for';
  return human === null ? `version ${version}` : `version ${version} (${human})`;
}

/**
 * The account of the data, in the one wording both descriptions and both plans
 * carry (#122): `reversible` is about the version, and this is the half the
 * field cannot say.
 */
const DATA_CAVEAT =
  'AN UPGRADE CAN MIGRATE THE APPLICATION\'S OWN DATA, AND A ROLLBACK RESTORES THE VERSION AND NOT THE ' +
  'DATA: an application whose new version migrated its data may not start on the old one. This catalog never ' +
  "restores the application's ix-volume snapshot on rollback, which would discard data written since the upgrade.";

/** The step for the read `execute` makes after the watch, in one wording for both tools. */
function appReadStep(name: string, seconds: number): PlanStep {
  return {
    method: 'app.query',
    params: appReadParams(name),
    description:
      `Read the application "${name}" again WHEN THE WATCH ENDS — UP TO ${seconds} SECONDS AFTER THE CALL IS ` +
      'MADE, AND NOT WHEN THE OPERATION FINISHES — to report the version and state reached by then. A ' +
      '`DEPLOYING` state there is an application still coming up, not a failed call. Changes nothing.',
  };
}

/** What the plan says about the watch, in the one wording both tools use. */
function appWatchSentence(seconds: number): string {
  return (
    "This starts a background job; the job is then followed through the client's own tracking, which reads " +
    `\`core.get_jobs\` and changes nothing, for at most ${seconds} seconds. The operation continues after that ` +
    'whether or not it has finished.'
  );
}

/**
 * The job states these two tools read as a run that worked. This family's own
 * (#86, #161), passed to `watchJob` rather than shared.
 */
const APP_JOB_SUCCESS_STATES = new Set(['SUCCESS', 'FINISHED']);

/** How long `app_upgrade` watches its job: a ceiling on its patience, not an estimate (#122). */
const APP_UPGRADE_WATCH_MS = 30_000;
const APP_UPGRADE_WATCH_SECONDS = APP_UPGRADE_WATCH_MS / 1000;

/** How long `app_rollback` watches its job. Its own number, equal though they are (#154). */
const APP_ROLLBACK_WATCH_MS = 30_000;
const APP_ROLLBACK_WATCH_SECONDS = APP_ROLLBACK_WATCH_MS / 1000;

/** The job's answer, through the allowlist, read only where the job ended (#195). */
interface AppJobAnswer {
  answered: AppReading | null;
}

function appJobAnswer(record: Record<string, unknown> | null, ended: boolean): AppJobAnswer {
  if (!ended) return { answered: null };
  const entry = recordOrNull(record?.['result']);
  return { answered: entry === null ? null : appReading(entry) };
}

/** One listing read made by `execute`: what it found, or the failure that stopped it. */
interface AppAttempt {
  reading: AppReading | null;
  error: string | null;
}

/**
 * One listing read made by `execute`, with its failure caught and named. Neither
 * read around a call may fail the tool (#161): before it, that would throw away
 * an approval for a call still safe to make; after it, it would report a call
 * that landed as a failed one.
 */
async function attemptApp(ctx: ToolContext, name: string): Promise<AppAttempt> {
  try {
    return { reading: await readApp(ctx, name), error: null };
  } catch (reason) {
    return { reading: null, error: errorText(reason) };
  }
}

/** What one of `execute`'s reads did, where the reading alone cannot say. */
function appLookupOf(attempt: AppAttempt): 'FOUND' | 'NOT_FOUND' | 'UNREADABLE' {
  if (attempt.error !== null) return 'UNREADABLE';
  return attempt.reading === null ? 'NOT_FOUND' : 'FOUND';
}

/**
 * The listing read after the watch, with its failure caught: the call has
 * already been made, and a failed read must not report it as a failed call
 * (#161).
 */
async function resultingApp(ctx: ToolContext, name: string): Promise<Record<string, unknown>> {
  const attempt = await attemptApp(ctx, name);
  const held = attempt.reading ?? UNREAD_APP;
  return {
    resulting_lookup: appLookupOf(attempt),
    resulting_read_error: attempt.error,
    resulting_version: held.version,
    resulting_human_version: held.human_version,
    resulting_state: held.state,
    resulting_upgrade_available: held.upgrade_available,
  };
}

/** What every job-backed tool here says about its watch, in one wording. */
const APP_WATCH_GUIDANCE =
  '`ended` is whether the job was ESTABLISHED to have reached a state it will not move out of. FALSE MEANS ' +
  'NOTHING WAS ESTABLISHED: the job may still be running, the watch may have been cut short by a dropped ' +
  'connection, or no job was seen at all — `job_state` and `job_id` narrow that and do not partition it, and ' +
  'in none of them has anything failed. `succeeded` is true where the job ended in `SUCCESS` or `FINISHED`, ' +
  'false where it ended in any other state, and null wherever `ended` is false. `error` is the text the job ' +
  'recorded, null where it recorded none. `finished_at` is when the job ended, as an ISO 8601 UTC timestamp, ' +
  "and null wherever `ended` is false. `job_id` is the job's numeric identity, taken from the job event that " +
  'named this request; it is null where no such event was seen, which does not mean nothing started. ' +
  '`watched_seconds` is the ceiling that applied, not how long the watch lasted. ';

/** The half of both results' guidance that is about the job and the read after it. */
const APP_JOB_GUIDANCE =
  APP_WATCH_GUIDANCE +
  "`answered` is the application as the job's own answer describes it — `name`, `version`, `human_version`, `state` and " +
  '`upgrade_available` and nothing else — read only where `ended` is true and null everywhere else, and also ' +
  'null where the job ended without answering with an application. THE APPLICATION\'S `config` IS NEVER IN ' +
  'THIS RESULT, in any form. `resulting_version`, `resulting_human_version`, `resulting_state` and ' +
  '`resulting_upgrade_available` are a fresh read of `app.query` made WHEN THE WATCH ENDS, NOT WHEN THE ' +
  'OPERATION DOES, so a `DEPLOYING` state there is an application still coming up and not a failed call. ' +
  '`resulting_lookup` says what that read did: `FOUND`, `NOT_FOUND`, or `UNREADABLE` with ' +
  '`resulting_read_error` naming why, and the four fields are null under the last two. A `FOUND` beside a null ' +
  'field is the system having reported no value for it. `answered` and the `resulting_*` fields are two ' +
  'readings at two moments and may disagree; neither is the other corrected.';

/** `app_upgrade`'s arguments. */
interface AppUpgradeArgs {
  name: string;
  version: string | null;
  snapshotHostpaths: boolean;
}

function parseAppUpgradeArgs(args: Record<string, unknown>): AppUpgradeArgs {
  refuseArgs(
    args,
    ['values'],
    "an application's values routinely carry passwords and tokens, which this catalog does not take as " +
      'arguments; the upgrade keeps the values the application already has',
  );
  const name = parseAppName(args);
  const version = args['app_version'];
  if (version != null && (typeof version !== 'string' || version === '')) {
    throw new Error('"app_version" must be a catalog version, such as one `apps_update_summary` names');
  }
  const snapshot = args['snapshot_hostpaths'];
  if (snapshot != null && typeof snapshot !== 'boolean') {
    throw new Error('"snapshot_hostpaths" must be a boolean');
  }
  return { name, version: version ?? null, snapshotHostpaths: snapshot !== false };
}

/** The upgrade's params, in one place so the plan names exactly the call `execute` makes. */
function appUpgradeParams(args: AppUpgradeArgs): JobParams<ApiSurface, 'app.upgrade'> {
  return args.version === null
    ? [args.name, { snapshot_hostpaths: args.snapshotHostpaths }]
    : [args.name, { app_version: args.version, snapshot_hostpaths: args.snapshotHostpaths }];
}

/**
 * What the plan says the upgrade moves to, read off `app.upgrade_summary`.
 *
 * A supporting read (#154): a failure is stated, not refused, since the
 * middleware decides the target and the summary only describes it. No
 * changelog is quoted, for `apps_update_summary`'s reason (#101).
 */
async function upgradeTargetSentence(ctx: ToolContext, args: AppUpgradeArgs): Promise<string> {
  const asked = args.version === null ? 'the version the system treats as latest' : `version ${args.version}`;
  try {
    const answer: unknown = await firstValueFrom(
      args.version === null
        ? ctx.system.client.api.call('app.upgrade_summary', [args.name])
        : ctx.system.client.api.call('app.upgrade_summary', [args.name, { app_version: args.version }]),
    );
    const summary = recordOrNull(answer);
    const target = textOrNull(summary?.['upgrade_version']);
    if (target === null) {
      return `It moves to ${asked}; the upgrade summary named no target version this tool could read.`;
    }
    return (
      `It moves to ${versionPhrase(target, textOrNull(summary?.['upgrade_human_version']))}, as the system's ` +
      'upgrade summary names it. `apps_update_summary` reports the same summary; no changelog is quoted here.'
    );
  } catch (reason) {
    return (
      `It moves to ${asked}; the upgrade summary could not be read (${errorText(reason)}), so the target ` +
      'version is not established here, and the call may be rejected.'
    );
  }
}

/** Whether host paths are snapshotted, in the plan's words. */
function hostpathSentence(snapshot: boolean): string {
  return snapshot
    ? "A snapshot of the application's host-path volumes is taken before upgrading (`snapshot_hostpaths` is " +
        'true); exactly which paths it covers is (unconfirmed) here, and no tool in this catalog restores it.'
    : 'NO SNAPSHOT OF HOST-PATH VOLUMES IS TAKEN (`snapshot_hostpaths` is false), so data a migration changes ' +
        'there has no copy made by this call.';
}

const APP_UPGRADE_GUIDANCE =
  '`app_name` is the application named, and `requested_version` and `requested_snapshot_hostpaths` are what ' +
  'was sent — a null `requested_version` is the version the system treats as latest. ' +
  APP_JOB_GUIDANCE;

export const appUpgrade: MutatingTool = {
  name: 'app_upgrade',
  description:
    'Upgrades one installed application on a TrueNAS system to a named catalog version, or to the one the ' +
    'system treats as latest. Two-phase: called without a confirmation_token it returns a plan for user ' +
    'approval; called with one it starts the upgrade. `app_name` is the `name` `apps_list` reports; AN ' +
    'APPLICATION THE SYSTEM DOES NOT LIST FAILS THE PLAN, naming it, and so does an app engine reported as ' +
    'not running, naming `app_engine_status`. `app_version` is optional; `apps_update_summary` names the ' +
    'version an upgrade would move to. `snapshot_hostpaths` defaults to TRUE: a snapshot of the ' +
    "application's host-path volumes is taken first, though exactly which paths it covers is (unconfirmed). " +
    'The plan states the current version, the target version as the system\'s upgrade summary names it, and ' +
    "whether host paths will be snapshotted. NO `values` ARE TAKEN — the application's install-time values " +
    'routinely hold secrets — so the upgrade keeps the values it has. `destructiveness` is `reversible`: ' +
    '`app_rollback` moves the application back to a version it previously ran. ' +
    DATA_CAVEAT +
    ' THE RESULT IS ABOUT THE JOB THIS CALL STARTED: the tool watches it for at most `watched_seconds` and ' +
    'then returns what it has, leaving the upgrade going. ' +
    APP_UPGRADE_GUIDANCE,
  resultGuidance: APP_UPGRADE_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      app_name: { type: 'string', description: "The application's `name` as `apps_list` reports it." },
      app_version: {
        type: 'string',
        description: 'The catalog version to move to. Omitted, the system chooses its latest.',
      },
      snapshot_hostpaths: {
        type: 'boolean',
        default: true,
        description: "Snapshot the application's host-path volumes before upgrading. Default true.",
      },
    },
    required: ['app_name'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // The version can be moved back, and `app_rollback` is in this catalog. What
  // a migration did to the data cannot, and the description says so (#122, #153).
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const args = parseAppUpgradeArgs(rawArgs);
    return { app_name: args.name, app_version: args.version, snapshot_hostpaths: args.snapshotHostpaths };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseAppUpgradeArgs(rawArgs);
    const { app, engine } = await planPreconditions(ctx, args.name);
    const waiting =
      args.version === null && app.upgrade_available === false
        ? ' THE SYSTEM REPORTS NO UPGRADE WAITING for it; whether the middleware rejects this call or does ' +
          'nothing is (unconfirmed) here.'
        : '';
    return [
      {
        method: 'app.upgrade',
        params: appUpgradeParams(args),
        description:
          `Upgrade the application "${args.name}", now at ${versionPhrase(app.version, app.human_version)}. ` +
          `${await upgradeTargetSentence(ctx, args)}${waiting} ${hostpathSentence(args.snapshotHostpaths)} ` +
          `${engine} ${DATA_CAVEAT} ${appWatchSentence(APP_UPGRADE_WATCH_SECONDS)} What was read for this ` +
          'plan is not read again before the call.',
      },
      appReadStep(args.name, APP_UPGRADE_WATCH_SECONDS),
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseAppUpgradeArgs(rawArgs);
    const api = ctx.system.client.api;
    const job: WatchedJob & AppJobAnswer = await watchJob(
      api,
      api.callAndGetJobId('app.upgrade', appUpgradeParams(args)),
      { watchMs: APP_UPGRADE_WATCH_MS, successStates: APP_JOB_SUCCESS_STATES, extra: appJobAnswer },
    );
    return {
      app_name: args.name,
      requested_version: args.version,
      requested_snapshot_hostpaths: args.snapshotHostpaths,
      watched_seconds: APP_UPGRADE_WATCH_SECONDS,
      ...job,
      ...(await resultingApp(ctx, args.name)),
    };
  },
};

/** `app_rollback`'s arguments. */
interface AppRollbackArgs {
  name: string;
  version: string;
}

function parseAppRollbackArgs(args: Record<string, unknown>): AppRollbackArgs {
  refuseArgs(
    args,
    ['rollback_snapshot'],
    "restoring the application's ix-volume snapshot discards data written since the upgrade, which this " +
      'catalog does not author; this tool always sends rollback_snapshot false',
  );
  const name = parseAppName(args);
  const version = args['app_version'];
  if (typeof version !== 'string' || version === '') {
    throw new Error('"app_version" is required and must be one of the versions `app.rollback_versions` lists');
  }
  return { name, version };
}

/** The rollback's params. `rollback_snapshot` is SENT as false, never left out. */
function appRollbackParams(args: AppRollbackArgs): JobParams<ApiSurface, 'app.rollback'> {
  return [args.name, { app_version: args.version, rollback_snapshot: false }];
}

const APP_ROLLBACK_GUIDANCE =
  '`app_name` is the application named and `requested_version` the version it was asked to move back to. ' +
  APP_JOB_GUIDANCE;

export const appRollback: MutatingTool = {
  name: 'app_rollback',
  description:
    'Moves one installed application on a TrueNAS system back to a catalog version it previously ran. ' +
    'Two-phase: called without a confirmation_token it returns a plan for user approval; called with one it ' +
    'starts the rollback. `app_name` is the `name` `apps_list` reports and `app_version` is required; AN ' +
    'APPLICATION THE SYSTEM DOES NOT LIST FAILS THE PLAN, naming it, as does an app engine reported as not ' +
    'running, naming `app_engine_status`, and A VERSION THE SYSTEM DOES NOT LIST AMONG THE ONES IT CAN ROLL ' +
    'BACK TO FAILS IT TOO, naming the ones it does — as does a list that could not be read. ' +
    DATA_CAVEAT +
    ' This tool always sends `rollback_snapshot: false` and takes no argument to change that, so the ' +
    "application's data is left as the newer version left it. `destructiveness` is `reversible`: `app_upgrade` " +
    'moves the version forward again. THE RESULT IS ABOUT THE JOB THIS CALL STARTED: the tool watches it for ' +
    'at most `watched_seconds` and then returns what it has, leaving the rollback going. ' +
    APP_ROLLBACK_GUIDANCE,
  resultGuidance: APP_ROLLBACK_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      app_name: { type: 'string', description: "The application's `name` as `apps_list` reports it." },
      app_version: {
        type: 'string',
        description: 'The catalog version to move back to; the plan fails on one the system cannot roll back to.',
      },
    },
    required: ['app_name', 'app_version'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // The version can be moved forward again with `app_upgrade`. The data is the
  // newer version's and is not rolled back, which the description says (#153).
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const args = parseAppRollbackArgs(rawArgs);
    return { app_name: args.name, app_version: args.version };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseAppRollbackArgs(rawArgs);
    const { app, engine } = await planPreconditions(ctx, args.name);
    let versions: string[] | null;
    try {
      versions = strictTextList(
        await firstValueFrom(ctx.system.client.api.call('app.rollback_versions', [args.name])),
      );
    } catch (reason) {
      throw new Error(
        `The versions "${args.name}" can roll back to could not be read (app.rollback_versions failed: ` +
          `${errorText(reason)}), so nothing is planned`,
      );
    }
    // Unreadable refuses as well as failed, so a version never reaches approval
    // unchecked (#190).
    if (versions === null) {
      throw new Error(
        `The system did not answer with a list of versions "${args.name}" can roll back to, so nothing is planned`,
      );
    }
    if (!versions.includes(args.version)) {
      throw new Error(
        `"${args.name}" cannot roll back to version ${args.version}; the system lists ` +
          (versions.length === 0 ? 'no version it can roll back to' : versions.join(', ')),
      );
    }
    return [
      {
        method: 'app.rollback',
        params: appRollbackParams(args),
        description:
          `Roll the application "${args.name}" back from ${versionPhrase(app.version, app.human_version)} to ` +
          `version ${args.version}, which the system lists among the versions it can roll back to. ` +
          "`rollback_snapshot` is sent as false: the application's ix-volume snapshot is NOT restored, so its " +
          `data stays as the newer version left it. ${engine} ${DATA_CAVEAT} ` +
          `${appWatchSentence(APP_ROLLBACK_WATCH_SECONDS)} What was read for this plan is not read again before ` +
          'the call.',
      },
      appReadStep(args.name, APP_ROLLBACK_WATCH_SECONDS),
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseAppRollbackArgs(rawArgs);
    const api = ctx.system.client.api;
    const job: WatchedJob & AppJobAnswer = await watchJob(
      api,
      api.callAndGetJobId('app.rollback', appRollbackParams(args)),
      { watchMs: APP_ROLLBACK_WATCH_MS, successStates: APP_JOB_SUCCESS_STATES, extra: appJobAnswer },
    );
    return {
      app_name: args.name,
      requested_version: args.version,
      watched_seconds: APP_ROLLBACK_WATCH_SECONDS,
      ...job,
      ...(await resultingApp(ctx, args.name)),
    };
  },
};

/*
 * `app_start` and `app_stop`: powering one installed application on and off
 * (truenas-mcp#6).
 *
 * THEY SHIP TOGETHER for #161's reason: a start shipped alone would be a
 * `reversible` mutation whose reversal no tool offers.
 *
 * NEITHER METHOD CHECKS THE APPLICATION'S STATE. Read from the middleware's
 * `plugins/apps/app_scale.py` (`start_app` and `stop_app`, on `master`): a start
 * runs compose `up` with `force_recreate`, and a stop runs compose `down`,
 * whatever state the application is in. So neither plan refuses an application
 * already in the state it aims at, and the result says it was (#119). The two
 * are not alike there: a stop of a stopped application has nothing running to
 * interrupt, and a start of a running one RECREATES ITS CONTAINERS, which
 * interrupts what it serves. The plan says which, from the plan-time read.
 *
 * Both methods answer `null`, so the state is read on both sides of the call, as
 * `vm_start` does (#161), and the plan names that read once (#156). Nothing
 * branches on either read.
 */

/** The state each of the two tools aims at. */
type AppPowerTarget = 'RUNNING' | 'STOPPED';

/** States in which an application is serving nothing a call could interrupt, as `system_reboot` reads them (#201). */
const APP_NOT_SERVING = new Set(['STOPPED', 'CRASHED']);

/** How long `app_start` watches its job (#122). */
const APP_START_WATCH_MS = 30_000;
const APP_START_WATCH_SECONDS = APP_START_WATCH_MS / 1000;

/** How long `app_stop` watches its job. Its own number, equal though they are (#154). */
const APP_STOP_WATCH_MS = 30_000;
const APP_STOP_WATCH_SECONDS = APP_STOP_WATCH_MS / 1000;

/** What a start does to a running application, in the one wording the description and the plan share. */
const APP_START_RECREATES =
  "THE MIDDLEWARE STARTS AN APPLICATION BY RECREATING ITS CONTAINERS, WHATEVER STATE IT IS IN, so anything it is " +
  'serving is interrupted while they come back. That is read from the TrueNAS implementation, not from the API ' +
  'surface.';

/** What a stop does, in the one wording the description and the plan share. */
const APP_STOP_INTERRUPTS =
  "STOPPING AN APPLICATION INTERRUPTS WHATEVER IT IS SERVING: its containers are taken down and stay down until it " +
  'is started again, which `app_start` does.';

/** The step for the read `execute` makes on both sides of the call: one call made twice (#156). */
function appStateReadStep(name: string, seconds: number): PlanStep {
  return {
    method: 'app.query',
    params: appReadParams(name),
    description:
      `Read the application "${name}" immediately before the call, to report the state it was in. Changes ` +
      `nothing. THIS SAME READ IS MADE AGAIN WHEN THE WATCH BELOW ENDS — UP TO ${seconds} SECONDS AFTER THE ` +
      'CALL IS MADE, AND NOT WHEN THE OPERATION FINISHES — to report the state reached by then. It is listed ' +
      'once because it is one call made twice.',
  };
}

/** The plan-time state, as the plan states it. */
function appStatePhrase(state: string | null): string {
  return state === null ? 'The system reported no state for it' : `It reads as ${state}`;
}

/** What starting the application does, given the state it read as when the plan was made. */
function appStartSentence(state: string | null): string {
  if (state !== null && APP_NOT_SERVING.has(state)) {
    return `It reads as ${state}, so it is serving nothing this start interrupts.`;
  }
  if (state === 'RUNNING') {
    return (
      'IT IS ALREADY RUNNING. That is not an error and the call is not refused, but it is NOT A NO-OP: ' +
      APP_START_RECREATES
    );
  }
  return `${appStatePhrase(state)}. ${APP_START_RECREATES}`;
}

/** What stopping the application does, given the state it read as when the plan was made. */
function appStopSentence(state: string | null): string {
  if (state === 'STOPPED') {
    return (
      'IT IS ALREADY STOPPED. That is not an error and the call is not refused: the middleware takes an ' +
      "application's containers down whatever state it is in, as read from the TrueNAS implementation, so the " +
      'call is made and the result reports that it was already stopped.'
    );
  }
  return `${appStatePhrase(state)}. ${APP_STOP_INTERRUPTS}`;
}

/** The two reads around the call, as the result reports them. */
function appPowerOutcome(
  target: AppPowerTarget,
  previous: AppAttempt,
  resulting: AppAttempt,
): Record<string, unknown> {
  const before = previous.reading?.state ?? null;
  const after = resulting.reading?.state ?? null;
  return {
    previous_lookup: appLookupOf(previous),
    previous_read_error: previous.error,
    previously_state: before,
    already_in_requested_state: before === null ? null : before === target,
    resulting_lookup: appLookupOf(resulting),
    resulting_read_error: resulting.error,
    resulting_state: after,
    changed: before === null || after === null ? null : before !== after,
  };
}

/** The part of both results' guidance that is about the two state reads. */
const APP_POWER_GUIDANCE =
  '`app_name` is the application named and `requested_state` the state this call aims at: `RUNNING` for ' +
  '`app_start`, `STOPPED` for `app_stop`. ' +
  APP_WATCH_GUIDANCE +
  "THE APPLICATION'S STATE IS READ RATHER THAN ASSUMED: the call answers with nothing, so this tool reads " +
  '`app.query` immediately before the call and again WHEN THE WATCH ENDS, WHICH IS NOT WHEN THE OPERATION DOES. ' +
  '`previously_state` and `resulting_state` are those two readings, in the state words `apps_list` reports; ' +
  '`resulting_state` is the state the application had reached when the watch ended, so a transitional ' +
  '`DEPLOYING` or `STOPPING` there is an application part-way, not a failed call. `previous_lookup` and ' +
  '`resulting_lookup` say what each read did: `FOUND`, `NOT_FOUND`, or `UNREADABLE` with `previous_read_error` ' +
  'or `resulting_read_error` naming why. The state is null under the last two, and a null state beside `FOUND` ' +
  'is the system having reported none. `already_in_requested_state` is whether the read before the call found ' +
  'the application in `requested_state`; TRUE IS NOT AN ERROR and the call is made anyway. It is null wherever ' +
  '`previously_state` is. `changed` is the two readings compared, and is NULL WHERE EITHER IS, WHICH IS NOT ' +
  '"NOTHING CHANGED". THE CALL IS MADE WHATEVER EITHER READ SAID, and a read that failed after the call is not ' +
  'a failed call.';

const APP_START_GUIDANCE =
  APP_POWER_GUIDANCE +
  ' `changed: false` ON A START DOES NOT MEAN NOTHING HAPPENED: an application already `RUNNING` has its ' +
  'containers recreated and reads `RUNNING` on both sides.';

/** The precondition refusal's words for these two tools. */
const APP_POWER_VERB = 'started or stopped';

export const appStart: MutatingTool = {
  name: 'app_start',
  description:
    'Starts one installed application on a TrueNAS system. Two-phase: called without a confirmation_token it ' +
    'returns a plan for user approval; called with one it starts the application. `app_name` is the `name` ' +
    '`apps_list` reports; AN APPLICATION THE SYSTEM DOES NOT LIST FAILS THE PLAN, naming it, and so does an app ' +
    'engine reported as not running, naming `app_engine_status`. The plan names the application, its version and ' +
    'the state it read as. AN APPLICATION ALREADY RUNNING IS NOT REFUSED AND IS NOT AN ERROR, BUT STARTING ONE IS ' +
    `NOT A NO-OP: ${APP_START_RECREATES} \`destructiveness\` is \`reversible\`: \`app_stop\` stops it again. ` +
    'THE RESULT IS ABOUT THE JOB THIS CALL STARTED: the tool watches it for at most `watched_seconds` and then ' +
    'returns what it has, leaving the start going. ' +
    APP_START_GUIDANCE,
  resultGuidance: APP_START_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      app_name: { type: 'string', description: "The application's `name` as `apps_list` reports it." },
    },
    required: ['app_name'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Starting destroys nothing and `app_stop` is in this catalog.
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return { app_name: parseAppName(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const name = parseAppName(rawArgs);
    const { app, engine } = await planPreconditions(ctx, name, APP_POWER_VERB);
    return [
      appStateReadStep(name, APP_START_WATCH_SECONDS),
      {
        method: 'app.start',
        params: [name],
        description:
          `Start the application "${name}", at ${versionPhrase(app.version, app.human_version)}. ` +
          `${appStartSentence(app.state)} ${engine} ${appWatchSentence(APP_START_WATCH_SECONDS)} The state above is ` +
          'from plan time; the read before the call reports the state then, and the call is made whatever it says.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const name = parseAppName(rawArgs);
    const api = ctx.system.client.api;
    const previous = await attemptApp(ctx, name);
    const job = await watchJob(api, api.callAndGetJobId('app.start', [name]), {
      watchMs: APP_START_WATCH_MS,
      successStates: APP_JOB_SUCCESS_STATES,
    });
    const resulting = await attemptApp(ctx, name);
    return {
      app_name: name,
      requested_state: 'RUNNING',
      watched_seconds: APP_START_WATCH_SECONDS,
      ...job,
      ...appPowerOutcome('RUNNING', previous, resulting),
    };
  },
};

export const appStop: MutatingTool = {
  name: 'app_stop',
  description:
    'Stops one installed application on a TrueNAS system. Two-phase: called without a confirmation_token it ' +
    'returns a plan for user approval; called with one it stops the application. `app_name` is the `name` ' +
    '`apps_list` reports; AN APPLICATION THE SYSTEM DOES NOT LIST FAILS THE PLAN, naming it, and so does an app ' +
    'engine reported as not running, naming `app_engine_status`. The plan names the application, its version and ' +
    `the state it read as. ${APP_STOP_INTERRUPTS} AN APPLICATION ALREADY STOPPED IS NOT REFUSED AND IS NOT AN ` +
    'ERROR: the call is made and the result says it was already stopped. `destructiveness` is `reversible`: ' +
    '`app_start` starts it again. THE RESULT IS ABOUT THE JOB THIS CALL STARTED: the tool watches it for at most ' +
    '`watched_seconds` and then returns what it has, leaving the stop going. ' +
    APP_POWER_GUIDANCE,
  resultGuidance: APP_POWER_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      app_name: { type: 'string', description: "The application's `name` as `apps_list` reports it." },
    },
    required: ['app_name'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Stopping takes containers down without removing volumes or images, and
  // `app_start` is in this catalog.
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return { app_name: parseAppName(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const name = parseAppName(rawArgs);
    const { app, engine } = await planPreconditions(ctx, name, APP_POWER_VERB);
    return [
      appStateReadStep(name, APP_STOP_WATCH_SECONDS),
      {
        method: 'app.stop',
        params: [name],
        description:
          `Stop the application "${name}", at ${versionPhrase(app.version, app.human_version)}. ` +
          `${appStopSentence(app.state)} ${engine} ${appWatchSentence(APP_STOP_WATCH_SECONDS)} The state above is ` +
          'from plan time; the read before the call reports the state then, and the call is made whatever it says.',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const name = parseAppName(rawArgs);
    const api = ctx.system.client.api;
    const previous = await attemptApp(ctx, name);
    const job = await watchJob(api, api.callAndGetJobId('app.stop', [name]), {
      watchMs: APP_STOP_WATCH_MS,
      successStates: APP_JOB_SUCCESS_STATES,
    });
    const resulting = await attemptApp(ctx, name);
    return {
      app_name: name,
      requested_state: 'STOPPED',
      watched_seconds: APP_STOP_WATCH_SECONDS,
      ...job,
      ...appPowerOutcome('STOPPED', previous, resulting),
    };
  },
};

/*
 * `app_logs`: the recent output of one application's containers, read-only.
 *
 * `app_start`, `app_stop` and `app_upgrade` change an application, and the
 * question after any of them is why it did not come up; the containers' own
 * output is what answers it, and `vm_logs` is the same tool for a VM.
 *
 * THE CONTENT COMES OVER THE EVENT SOURCE, NOT THE FILE SEAM (#72). Docker keeps
 * a container's log where `filesystem.get` has no business reaching, and the one
 * endpoint naming it is `app.container_log_follow`, an event source taking
 * `{ app_name, container_id, tail_lines }`. #72 found that route unreachable
 * because the client mapped every event source to `never`; 9.x types them, and
 * `api.events(name, params)` subscribes. The middleware does the bounding there,
 * which #72 named as the better route.
 *
 * A FOLLOW NEVER ENDS, SO THE READ DECIDES WHEN IT HAS THE TAIL. The source sends
 * the last `tail_lines` lines and then keeps following, with nothing marking the
 * end of the tail. So each container's stream is read until it goes quiet
 * ({@link APP_LOG_QUIET_MS} after a line), until it completes, or until a ceiling
 * ({@link APP_LOG_CEILING_MS}), and released. One more line than asked for is
 * requested, so that receiving more than the bound is how `truncated` is known.
 *
 * NO LINE AT ALL IS NOT AN EMPTY LOG. A container that sent nothing within
 * {@link APP_LOG_FIRST_LINE_MS} has logged nothing, or sits on a system slower
 * than the wait, and nothing here tells the two apart; `NOTHING_ARRIVED` says
 * so rather than `READ` with no lines, which would be the first answer asserted.
 *
 * The audit trail records arguments and not results, so log content does not
 * reach it. What a container printed is passed through as written, and that is
 * the application's own text: it can hold anything the application chose to
 * print, a credential among them, and the description says so.
 */

/** Lines returned per container when the caller names no bound. */
const DEFAULT_APP_LOG_LINES = 100;

/** The most lines a caller may ask for, per container. */
const MAX_APP_LOG_LINES = 1000;

/** Characters kept of one line; a longer one is cut and the container reports `truncated`. */
const MAX_APP_LOG_LINE_CHARS = 2000;

/** How long a container may send nothing before its log is `NOTHING_ARRIVED`. */
const APP_LOG_FIRST_LINE_MS = 5_000;

/** How long the stream may go quiet after a line before the tail is taken as delivered. */
const APP_LOG_QUIET_MS = 1_000;

/** The ceiling on one container's read, whatever the stream is still doing. */
const APP_LOG_CEILING_MS = 15_000;

/** Why a container listing is refused when it is not one. */
const NOT_A_CONTAINER_LISTING = 'the system did not answer with a container listing';

/** How far one container's read got; see the block comment above for `NOTHING_ARRIVED`. */
type AppLogStatus = 'READ' | 'NOTHING_ARRIVED' | 'UNREADABLE' | 'NO_CONTAINER_ID';

/** One line of a container's output, as the event carried it. */
interface AppLogLine {
  timestamp: string | null;
  text: string | null;
}

/** One container as `app.container_ids` lists it, by named field. */
interface AppContainer {
  service_name: string | null;
  container_id: string | null;
  image: string | null;
  state: string | null;
}

/** One container's log, in the shape this tool reports it. */
interface AppContainerLog extends AppContainer {
  log_status: AppLogStatus;
  log_error: string | null;
  lines: AppLogLine[];
  truncated: boolean;
}

/**
 * The line bound the caller asked for, or the default where they asked for
 * none. Strict for `vm_logs`'s reason: a caller quietly given fewer lines than
 * asked cannot tell that from a log holding only that many.
 */
function appLogLines(raw: unknown): number {
  if (raw == null) return DEFAULT_APP_LOG_LINES;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_APP_LOG_LINES) {
    throw new Error(`"lines" must be a whole number between 1 and ${MAX_APP_LOG_LINES}`);
  }
  return raw;
}

/** The container the caller narrowed to, or null where they named none. */
function appLogContainer(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== 'string' || raw === '') {
    throw new Error('"container" must be a service name or container id as `app_logs` reports them');
  }
  return raw;
}

/**
 * Every container the system lists for the application, stopped ones included.
 *
 * The id is read off each entry's own `id`, never off the key it sits under:
 * the key's meaning is not stated on the surface, and `id` is what the log
 * source takes. A failed read throws, because a list that could not be read is
 * not an application with no containers.
 */
async function appContainers(system: SystemHandle, name: string): Promise<AppContainer[]> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(system.client.api.call('app.container_ids', [name, { alive_only: false }]));
  } catch (reason) {
    throw new Error(`The containers of the application "${name}" could not be listed: ${errorText(reason)}`, {
      cause: reason,
    });
  }
  const listing = recordOrNull(answer);
  if (listing === null) {
    throw new Error(`The containers of the application "${name}" could not be listed: ${NOT_A_CONTAINER_LISTING}`);
  }
  return Object.values(listing).map((value) => {
    const entry = recordOrNull(value);
    return {
      service_name: textOrNull(entry?.['service_name']),
      container_id: textOrNull(entry?.['id']),
      image: textOrNull(entry?.['image']),
      state: textOrNull(entry?.['state']),
    };
  });
}

/** One event's line, with the line end the follow carries removed and the length bounded. */
function appLogLine(event: unknown): { line: AppLogLine; cut: boolean } {
  const fields = recordOrNull(recordOrNull(event)?.['fields']);
  const text = textOrNull(fields?.['data'])?.replace(/\r?\n$/, '') ?? null;
  const cut = text !== null && text.length > MAX_APP_LOG_LINE_CHARS;
  return {
    line: { timestamp: textOrNull(fields?.['timestamp']), text: cut ? text.slice(0, MAX_APP_LOG_LINE_CHARS) : text },
    cut,
  };
}

/**
 * One container's recent output, read until the stream goes quiet, completes or
 * reaches the ceiling, and then released.
 *
 * A stream that fails is reported rather than raised, as `vm_logs` reports a
 * log it could not open: the other containers' output is still an answer.
 */
async function readContainerLog(
  system: SystemHandle,
  appName: string,
  container: AppContainer,
  wanted: number,
): Promise<AppContainerLog> {
  const id = container.container_id;
  if (id === null) {
    return { ...container, log_status: 'NO_CONTAINER_ID', log_error: null, lines: [], truncated: false };
  }
  const received: AppLogLine[] = [];
  let cut = false;
  // Set where the stream completed or went quiet; false where the ceiling cut it.
  let ended = false;
  try {
    await lastValueFrom(
      system.client.api
        .events('app.container_log_follow', { app_name: appName, container_id: id, tail_lines: wanted + 1 })
        .pipe(
          tap({
            next(event) {
              if (event.msg !== 'added') return;
              const read = appLogLine(event);
              received.push(read.line);
              cut ||= read.cut;
            },
            complete() {
              ended = true;
            },
          }),
          // Going quiet is the tail having been delivered, so it ends the read
          // as completing does rather than failing it.
          timeout({
            first: APP_LOG_FIRST_LINE_MS,
            each: APP_LOG_QUIET_MS,
            with: () => {
              ended = true;
              return EMPTY;
            },
          }),
          takeUntil(timer(APP_LOG_CEILING_MS)),
        ),
      { defaultValue: null },
    );
  } catch (reason) {
    return { ...container, log_status: 'UNREADABLE', log_error: errorText(reason), lines: [], truncated: false };
  }
  // Even a stream that completed without a line is reported this way: what ends
  // the source is not stated on the surface, so completing is not established
  // to mean the container logged nothing.
  if (received.length === 0) {
    return { ...container, log_status: 'NOTHING_ARRIVED', log_error: null, lines: [], truncated: false };
  }
  return {
    ...container,
    log_status: 'READ',
    log_error: null,
    lines: received.slice(-wanted),
    // More than the bound, a line cut short, or a stream still sending when the
    // ceiling ended it: each means this is not the whole of the recent log.
    truncated: received.length > wanted || cut || !ended,
  };
}

/**
 * How to read an `app_logs` result, delivered with it as well as in the
 * description (#131). The pointer to `app_engine_status` for an empty
 * `containers` is selection class and stays in the description too.
 */
const APP_LOGS_GUIDANCE =
  'Each entry in `containers` is one container: `service_name` is the application service it runs, ' +
  "`container_id` the container's id, `image` its image and `state` the state the system reported for it, " +
  'each null where the system reported none. An EMPTY `containers` is the system listing no containers for ' +
  'the application, which an application that is not running may well do; `app_engine_status` says whether ' +
  'the engine is up. `requested_lines` is the bound applied to each container. Each line is ' +
  '`{ timestamp, text }`, OLDEST FIRST, with `timestamp` as the system wrote it or null, and `text` null where ' +
  `the line could not be read; a line longer than ${MAX_APP_LOG_LINE_CHARS} characters is cut there. ` +
  '`truncated` is true whenever what came back is not the whole of the recent log — more lines than the ' +
  'bound, a line cut short, or a container still writing when the read stopped — and a caller watching a ' +
  "live problem should read again rather than treat one answer as final. `log_status` says how far each " +
  "container's read got, and ONLY `READ` CARRIES LINES. `NOTHING_ARRIVED` is no line within " +
  `${APP_LOG_FIRST_LINE_MS / 1000} seconds: A CONTAINER THAT HAS LOGGED NOTHING AND A SYSTEM SLOWER THAN THE ` +
  'WAIT LOOK THE SAME, so it is not evidence that the container is silent. `UNREADABLE` is a log the system ' +
  'would not give up, with `log_error` carrying what it said. `NO_CONTAINER_ID` is a container listed without ' +
  'an id, whose log cannot be asked for. `log_error` is null under every state but `UNREADABLE`, and `lines` ' +
  'is empty and `truncated` false under every state but `READ`. NO field beyond those named here is returned.';

export const appLogs: ReadOnlyTool = {
  name: 'app_logs',
  description:
    "The recent log output of one installed application's containers, read-only. `app_name` is the `name` " +
    '`apps_list` reports. The result has one entry per container the system lists for the application, ' +
    'stopped ones included where the system still has them, so EVERY LINE IS ATTRIBUTABLE to its container and ' +
    'service. A name the system does not know, or an app engine that is down, is an error carrying what the ' +
    'system said; `app_engine_status` says whether the engine is up. `container` narrows the read to the ' +
    'containers whose service name or container id equals it, and naming one the application does not have is ' +
    `an error listing the services it does. \`lines\` is the most lines to return PER CONTAINER: ` +
    `${DEFAULT_APP_LOG_LINES} by default, ${MAX_APP_LOG_LINES} at most, and a value outside that range is an ` +
    'error rather than a quietly smaller answer. THE LOG IS FOLLOWED AND READ UNTIL IT GOES QUIET: the system ' +
    'sends the last lines and then keeps sending new ones, so each container is read until ' +
    `${APP_LOG_QUIET_MS / 1000} second passes with no line, or for ${APP_LOG_CEILING_MS / 1000} seconds at ` +
    "most, and a call can take that long. THE TEXT IS THE APPLICATION'S OWN OUTPUT, passed through as written, " +
    'and can contain anything the application printed, a credential among them. This tool reads output and ' +
    "nothing else: it does not start, stop or change an application, and a virtual machine's log is `vm_logs`. " +
    APP_LOGS_GUIDANCE,
  resultGuidance: APP_LOGS_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      app_name: { type: 'string', description: "The application's `name` as `apps_list` reports it." },
      container: {
        type: 'string',
        description: 'Read only the containers whose `service_name` or `container_id` is this. Omitted, every one.',
      },
      lines: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_APP_LOG_LINES,
        description: `The most log lines to return per container, newest last. Omitted, ${DEFAULT_APP_LOG_LINES}.`,
      },
    },
    required: ['app_name'],
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }, args) {
    // Every argument is read before anything is called, so an unreadable one is
    // an error rather than a question asked and its answer thrown away.
    const name = parseAppName(args);
    const wanted = appLogLines(args['lines']);
    const selector = appLogContainer(args['container']);
    const listed = await appContainers(system, name);
    const chosen =
      selector === null
        ? listed
        : listed.filter((entry) => entry.service_name === selector || entry.container_id === selector);
    if (selector !== null && chosen.length === 0) {
      const services = listed.map((entry) => entry.service_name ?? 'an unnamed service');
      throw new Error(
        `The application "${name}" has no container whose service name or id is "${selector}"; ` +
          (services.length === 0 ? 'the system lists no containers for it.' : `its services are ${services.join(', ')}.`),
      );
    }
    return {
      app_name: name,
      requested_lines: wanted,
      containers: await Promise.all(chosen.map((entry) => readContainerLog(system, name, entry, wanted))),
    };
  },
};

/*
 * `apps_pool_set`: choosing the pool applications run on, where none has been
 * chosen yet (truenas-mcp#39).
 *
 * `docker.update` takes the pool beside every other app engine setting, and on a
 * system that already has one it MOVES the applications: read from the
 * middleware's `plugins/docker/config.py` (`do_update`, on `master`), a changed
 * pool stops every running application and the engine before the new one is
 * written, and `migrate_applications` copies their data across. Moving is out of
 * this tool's scope, so a pool already chosen refuses, and so does a setting
 * that could not be read: a check that defaults to "nothing chosen" lets the move
 * reach approval unchecked (#193). `migrate_applications` is refused as an
 * argument and SENT as false (#197).
 *
 * THE CHECK IS A STEP AND IS MADE AGAIN IN `execute`, as `user_create`'s is
 * (#187). The token binds the pool name and not the setting the plan read, so a
 * pool chosen elsewhere between plan and approval would turn this call into the
 * move; it is refused before anything is sent. That is a refusal, not a branch.
 *
 * The result reads the engine through `app_engine_status`'s handler when the
 * watch ends, so readiness has one reading (#44).
 */

/** How long `apps_pool_set` watches its job: a ceiling on its patience, not an estimate (#122). */
const APPS_POOL_WATCH_MS = 30_000;
const APPS_POOL_WATCH_SECONDS = APPS_POOL_WATCH_MS / 1000;

function parseAppsPool(args: Record<string, unknown>): string {
  refuseArgs(
    args,
    ['migrate_applications'],
    'moving applications to another pool is not in this catalog; this tool always sends migrate_applications false',
  );
  const pool = args['pool'];
  if (typeof pool !== 'string' || pool === '') {
    throw new Error('"pool" is required and must be a data pool\'s name as `storage_pool_status` reports it');
  }
  return pool;
}

/** The update's params, in one place so the plan names exactly the call `execute` makes. */
function appsPoolParams(pool: string): JobParams<ApiSurface, 'docker.update'> {
  return [{ pool, migrate_applications: false }];
}

/**
 * Refuses unless the system reports that no pool has been chosen for
 * applications. Only an explicit null is "none": a pool named, a value of
 * another type, a field missing and a failed read all refuse.
 */
async function assertNoAppsPool(ctx: ToolContext): Promise<void> {
  let held: Record<string, unknown> | null;
  try {
    held = recordOrNull(await firstValueFrom(ctx.system.client.api.call('docker.config')));
  } catch (reason) {
    throw new Error(
      `Which pool applications use could not be read (docker.config failed: ${errorText(reason)}), so ` +
        'no pool is set',
    );
  }
  const current = held?.['pool'];
  if (current === null) return;
  const named = textOrNull(current);
  if (named !== null && named !== '') {
    throw new Error(
      `Applications on this system already use the pool "${named}". This tool only chooses a pool where none ` +
        'has been chosen; moving applications to another pool is not in this catalog',
    );
  }
  throw new Error('The system did not report which pool applications use, so no pool is set');
}

/** Refuses a pool `pool.query` does not list by that name, matched on the response (#121, #153). */
async function assertPoolListed(ctx: ToolContext, pool: string): Promise<void> {
  let rows: unknown;
  try {
    rows = await firstValueFrom(ctx.system.client.api.query('pool.query', [['name', '=', pool]]));
  } catch (reason) {
    throw new Error(`Whether a pool named "${pool}" exists could not be read (pool.query failed: ${errorText(reason)})`);
  }
  const listed = (Array.isArray(rows) ? rows : []).some((row) => textOrNull(recordOrNull(row)?.['name']) === pool);
  if (!listed) {
    throw new Error(
      `No pool named "${pool}" on this system — \`storage_pool_status\` lists the data pools by name, and the ` +
        'boot pool is not one of them',
    );
  }
}

/** The job's answer, through the allowlist, read only where the job ended (#195). */
interface AppsPoolAnswer {
  answered: { pool: string | null; dataset: string | null } | null;
}

function appsPoolAnswer(record: Record<string, unknown> | null, ended: boolean): AppsPoolAnswer {
  if (!ended) return { answered: null };
  const entry = recordOrNull(record?.['result']);
  if (entry === null) return { answered: null };
  return { answered: { pool: textOrNull(entry['pool']), dataset: textOrNull(entry['dataset']) } };
}

/** `app_engine_status`'s answer, re-read field by field as a composite owes it (#44). */
async function engineAfter(system: SystemHandle): Promise<Record<string, unknown>> {
  const held = recordOrNull(await appEngineStatus.handler({ system }, {}));
  return {
    unavailable: textOrNull(held?.['unavailable']),
    running: booleanOrNull(held?.['running']),
    status: textOrNull(held?.['status']),
    description: textOrNull(held?.['description']),
  };
}

const APPS_POOL_SET_GUIDANCE =
  '`requested_pool` is the pool named. ' +
  APP_WATCH_GUIDANCE +
  "`answered` is the app engine's settings as the job's own answer gives them — `pool`, and `dataset`, the " +
  'dataset the system keeps applications in — read only where `ended` is true and null everywhere else, and ' +
  'also null where the job ended without answering with settings. `engine` is `app_engine_status` read WHEN THE ' +
  'WATCH ENDS, with its fields and their meanings: `engine.running` true is applications being ready to ' +
  'install, and a PENDING or INITIALIZING `status` there is an engine still coming up, not a failed call.';

export const appsPoolSet: MutatingTool = {
  name: 'apps_pool_set',
  description:
    'Chooses the pool TrueNAS applications run on, on a system where NONE HAS BEEN CHOSEN YET — the case ' +
    '`app_engine_status` reports as UNCONFIGURED, and until which no application can be installed. Two-phase: ' +
    'called without a confirmation_token it returns a plan for user approval; called with one it starts the ' +
    'change. `pool` is a data pool\'s name as `storage_pool_status` reports it; A POOL THE SYSTEM DOES NOT LIST ' +
    'FAILS THE PLAN. WHERE APPLICATIONS ALREADY USE A POOL THE PLAN FAILS, NAMING IT, and so does a setting that ' +
    'could not be read; the same check is made again immediately before the call, and refuses it there. ' +
    'MOVING APPLICATIONS TO ANOTHER POOL IS NOT IN THIS CATALOG: `migrate_applications` is refused and sent as ' +
    'false, and no other app engine setting is taken. The system keeps its applications\' data in a dataset it ' +
    'makes on the chosen pool. `destructiveness` is `reversible`, but NO TOOL HERE UNDOES IT: clearing the ' +
    'pool again stops the app engine and every application on it. THE RESULT IS ABOUT THE JOB THIS CALL ' +
    'STARTED: the tool watches it for at most `watched_seconds`, leaving it going, and then reads the app ' +
    'engine as `app_engine_status` does, which says whether applications are ready to install. ' +
    APPS_POOL_SET_GUIDANCE,
  resultGuidance: APPS_POOL_SET_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      pool: {
        type: 'string',
        description: "The data pool to hold applications, by its name as `storage_pool_status` reports it.",
      },
    },
    required: ['pool'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // A pool can be cleared again, by a call no tool here makes; the description
  // says so and what clearing it stops (#153).
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    return { pool: parseAppsPool(rawArgs) };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const pool = parseAppsPool(rawArgs);
    await assertNoAppsPool(ctx);
    await assertPoolListed(ctx, pool);
    return [
      {
        method: 'docker.config',
        params: [],
        description:
          'Read which pool applications use AGAIN, immediately before the call. If one has been chosen since ' +
          'this plan was made, the call is refused and nothing is sent. Changes nothing.',
        summary: 'Check no pool has been chosen for apps since, right before it runs',
        kind: 'check',
      },
      {
        method: 'docker.update',
        params: appsPoolParams(pool),
        description:
          `Choose the pool "${pool}" to hold applications. The system reports no pool chosen today, so no ` +
          'application is installed for this to move or stop. The system makes the dataset it keeps ' +
          'applications in on that pool and starts the app engine there. `migrate_applications` is sent as ' +
          'false. A system not licensed for applications rejects the call. ' +
          `${appWatchSentence(APPS_POOL_WATCH_SECONDS)}`,
        summary: `Use pool ${pool} for apps`,
        kind: 'change',
      },
      {
        method: 'docker.status',
        params: [],
        description:
          `Read the app engine's status WHEN THE WATCH ENDS — UP TO ${APPS_POOL_WATCH_SECONDS} SECONDS AFTER ` +
          'THE CALL IS MADE — as `app_engine_status` reports it, to say whether applications are ready to ' +
          'install. An engine still INITIALIZING there is not a failed call. Changes nothing.',
        summary: 'Check the app engine is ready',
        kind: 'check',
      },
    ];
  },
  async execute(ctx, rawArgs) {
    const pool = parseAppsPool(rawArgs);
    await assertNoAppsPool(ctx);
    const api = ctx.system.client.api;
    const job: WatchedJob & AppsPoolAnswer = await watchJob(api, api.callAndGetJobId('docker.update', appsPoolParams(pool)), {
      watchMs: APPS_POOL_WATCH_MS,
      successStates: APP_JOB_SUCCESS_STATES,
      extra: appsPoolAnswer,
    });
    return {
      requested_pool: pool,
      watched_seconds: APPS_POOL_WATCH_SECONDS,
      ...job,
      engine: await engineAfter(ctx.system),
    };
  },
};

/*
 * `app_install`: installing one application from the TrueNAS app catalog
 * (truenas-mcp#40).
 *
 * NO `values` ARE TAKEN. An install form's values routinely hold passwords and
 * tokens, and tool arguments are recorded verbatim in the audit trail (S3.3).
 * What is sent is nothing but the person's folders, as
 * `storage.additional_storage` entries, each with the one ACL entry for the
 * run-as user where the caller asked for it with `grant_access`
 * (`app-folder-access.ts`, #52), and the middleware fills every other field with the form's default (`app-form.ts` says where that was read). A
 * form that requires a secret, or any other field with no default, refuses
 * and names the web UI page holding the install form, so the person is sent
 * to the page rather than told it is done "outside this catalog".
 *
 * THE CATALOG AND THE FORM ARE READ AGAIN IN `execute`, and the same refusals
 * made before anything is sent, as `apps_pool_set` checks again (#187). The
 * token binds the arguments and not the catalog, and a catalog refreshed in
 * between could have changed the form. Where no version is named, the one sent
 * is the latest the catalog lists at the call; the plan names the one it read.
 */

/** How long `app_install` watches its job: a ceiling on its patience, not an estimate (#122). */
const APP_INSTALL_WATCH_MS = 30_000;
const APP_INSTALL_WATCH_SECONDS = APP_INSTALL_WATCH_MS / 1000;

/** The names the middleware accepts for an installed app, read from its `AppCreateArgs` model. */
const INSTALL_NAME = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
const INSTALL_NAME_MAX = 40;

/** One of the person's folders, attached to the app. */
interface InstallFolder {
  path: string;
  mountPath: string;
  readOnly: boolean;
  /** Whether the run-as user is given an entry on the folder (#52). */
  grantAccess: boolean;
}

/** `app_install`'s arguments. */
interface AppInstallArgs {
  catalogApp: string;
  name: string;
  train: string | null;
  version: string | null;
  folders: InstallFolder[];
}

function optionalText(args: Record<string, unknown>, key: string, what: string): string | null {
  const value = args[key];
  if (value == null) return null;
  if (typeof value !== 'string' || value === '') throw new Error(`"${key}" must be ${what}`);
  return value;
}

/**
 * Both paths must be plain (`isPlainPath`): `/mnt//` is `/mnt` itself, `//` is
 * the container's root, and `/media/` beside `/media` would pass the duplicate
 * check below while naming one directory.
 */
function parseFolder(raw: unknown, index: number): InstallFolder {
  const where = `"folders" entry ${index + 1}`;
  const plainly = 'written plainly, with no empty, "." or ".." part and no trailing slash';
  const entry = recordOrNull(raw);
  const path = entry?.['path'];
  if (typeof path !== 'string' || !path.startsWith('/mnt/') || !isPlainPath(path)) {
    throw new Error(
      `${where}: "path" must be an existing folder's full path under /mnt, ${plainly}, such as "/mnt/tank/media"`,
    );
  }
  const mountPath = entry?.['mount_path'];
  if (typeof mountPath !== 'string' || !isPlainPath(mountPath)) {
    throw new Error(
      `${where}: "mount_path" must be the absolute path the app sees the folder at, other than "/" and ` +
        `${plainly}, such as "/media"`,
    );
  }
  const readOnly = entry?.['read_only'];
  if (readOnly != null && typeof readOnly !== 'boolean') throw new Error(`${where}: "read_only" must be a boolean`);
  const grantAccess = entry?.['grant_access'];
  if (grantAccess != null && typeof grantAccess !== 'boolean') {
    throw new Error(`${where}: "grant_access" must be a boolean`);
  }
  return { path, mountPath, readOnly: readOnly === true, grantAccess: grantAccess === true };
}

function parseAppInstallArgs(args: Record<string, unknown>): AppInstallArgs {
  refuseArgs(
    args,
    ['values'],
    "an application's install values routinely hold passwords and tokens, which this catalog does not take as " +
      "arguments; the install form's defaults are used, with the folders named",
  );
  refuseArgs(
    args,
    ['custom_app', 'custom_compose_config', 'custom_compose_config_string'],
    'this tool installs an app from the TrueNAS app catalog only',
  );
  const catalogApp = args['catalog_app'];
  if (typeof catalogApp !== 'string' || catalogApp === '') {
    throw new Error('"catalog_app" is required and must be the app\'s name in the TrueNAS app catalog, such as "jellyfin"');
  }
  const name = optionalText(args, 'app_name', 'the name to install the app under') ?? catalogApp;
  if (!INSTALL_NAME.test(name) || name.length > INSTALL_NAME_MAX) {
    throw new Error(
      `"${name}" cannot name an installed app: it must be 1 to ${INSTALL_NAME_MAX} lowercase letters, digits ` +
        'and "-", starting with a letter and not ending with "-"; pass "app_name" to choose one',
    );
  }
  const rawFolders = args['folders'] ?? [];
  if (!Array.isArray(rawFolders)) throw new Error('"folders" must be a list of folders to attach');
  const folders = rawFolders.map(parseFolder);
  const mountPaths = folders.map((folder) => folder.mountPath);
  const repeated = mountPaths.find((path, index) => mountPaths.indexOf(path) !== index);
  if (repeated !== undefined) throw new Error(`Two folders are attached at "${repeated}"; each needs its own mount_path`);
  return {
    catalogApp,
    name,
    train: optionalText(args, 'train', 'a catalog train, such as "stable"'),
    version: optionalText(args, 'version', 'a catalog version of the app'),
    folders,
  };
}

/** The catalog entry an install is made from, as read for it. */
interface CatalogChoice {
  title: string;
  train: string;
  version: string;
  humanVersion: string | null;
  questions: unknown[];
}

/** The params of the catalog read that finds an app's train: every train, not only the preferred ones. */
const CATALOG_APPS_PARAMS: CallParams<ApiSurface, 'catalog.apps'> = [{ retrieve_all_trains: true }];

/**
 * The train the catalog lists the app in. `catalog.apps` answers apps keyed by
 * train and then by name; `app.available`, which filters, is not on the oldest
 * surface (#91). An app listed in more than one train refuses: which one is the
 * caller's choice.
 */
async function catalogTrain(ctx: ToolContext, app: string): Promise<string> {
  let answer: Record<string, unknown> | null;
  try {
    answer = recordOrNull(await firstValueFrom(ctx.system.client.api.call('catalog.apps', CATALOG_APPS_PARAMS)));
  } catch (reason) {
    throw new Error(
      `Whether the catalog offers an app named "${app}" could not be read (catalog.apps failed: ` +
        `${errorText(reason)}), so nothing is installed`,
    );
  }
  if (answer === null) {
    throw new Error(`The system did not answer with the app catalog, so whether it offers "${app}" is not known`);
  }
  const trains = Object.keys(answer).filter((train) => {
    const apps = recordOrNull(answer[train]);
    return apps !== null && Object.hasOwn(apps, app);
  });
  if (trains.length === 0) {
    throw new Error(`The TrueNAS app catalog lists no app named "${app}"; "catalog_app" is the catalog's name for it`);
  }
  if (trains.length > 1) {
    throw new Error(`The catalog lists "${app}" in more than one train (${trains.join(', ')}); name one as "train"`);
  }
  return trains[0] as string;
}

/** The catalog entry and install form for the train and version asked for, or the refusal saying why not. */
async function readCatalogChoice(ctx: ToolContext, args: AppInstallArgs): Promise<CatalogChoice> {
  const app = args.catalogApp;
  const train = args.train ?? (await catalogTrain(ctx, app));
  let details: Record<string, unknown> | null;
  try {
    details = recordOrNull(await firstValueFrom(ctx.system.client.api.call('catalog.get_app_details', [app, { train }])));
  } catch (reason) {
    throw new Error(
      `The catalog entry for "${app}" in the ${train} train could not be read (catalog.get_app_details failed: ` +
        `${errorText(reason)}), so nothing is installed`,
    );
  }
  const versions = recordOrNull(details?.['versions']);
  const version = args.version ?? textOrNull(details?.['latest_version']);
  if (versions === null || version === null) {
    throw new Error(`The catalog entry for "${app}" did not state its versions, so nothing is installed`);
  }
  const entry = Object.hasOwn(versions, version) ? recordOrNull(versions[version]) : null;
  if (entry === null) {
    const listed = Object.keys(versions);
    throw new Error(
      `The catalog lists no version ${version} of "${app}"; it lists ${listed.length === 0 ? 'none' : listed.join(', ')}`,
    );
  }
  if (entry['healthy'] === false) {
    throw new Error(
      `Version ${version} of "${app}" is marked unhealthy in the catalog ` +
        `(${textOrNull(entry['healthy_error']) ?? NO_REASON}), so nothing is installed`,
    );
  }
  if (entry['supported'] === false) {
    throw new Error(`Version ${version} of "${app}" needs features this system does not support, so nothing is installed`);
  }
  const questions = recordOrNull(entry['schema'])?.['questions'];
  if (!Array.isArray(questions)) {
    throw new Error(`The install form of "${app}" version ${version} could not be read, so nothing is installed`);
  }
  return {
    title: textOrNull(details?.['title']) ?? app,
    train,
    version,
    humanVersion: textOrNull(entry['human_version']),
    questions,
  };
}

/** Where the person goes instead, in one wording for every refusal that sends them there (#38). */
function installPageSentence(args: AppInstallArgs, choice: CatalogChoice, action: string): string {
  return ` ${webUiSentence(appInstallStep(choice.train, args.catalogApp, choice.title, `${action}, then install it`))}`;
}

/** A folder's `host_path_config`: the path, or the ACL entry that names it where one is asked for (#52). */
function hostPathConfig(folder: InstallFolder, shape: FolderEntryShape, uid: number | null): Record<string, unknown> {
  const grant = grantFor(folder);
  if (grant !== null && uid !== null) return { acl_enable: true, acl: aclGrant(folder.path, uid, grant) };
  return { ...(shape.aclEnable ? { acl_enable: false } : {}), path: folder.path };
}

/**
 * The values sent: the folders as additional storage entries, each with the
 * run-as user's entry where `grant_access` asks for one and `uid` names it, and
 * nothing else.
 */
function installValues(folders: InstallFolder[], shape: FolderEntryShape | null, uid: number | null = null): Record<string, unknown> {
  if (folders.length === 0 || shape === null) return {};
  return {
    storage: {
      additional_storage: folders.map((folder) => ({
        type: 'host_path',
        ...(shape.readOnly ? { read_only: folder.readOnly } : {}),
        mount_path: folder.mountPath,
        host_path_config: hostPathConfig(folder, shape, uid),
      })),
    },
  };
}

/** What an install sends. */
interface InstallValues {
  values: Record<string, unknown>;
  optionalSecrets: string[];
  shape: FolderEntryShape | null;
  /** The user the form runs the app as, which an entry names; null where the form states none. */
  uid: number | null;
}

/**
 * The values an install sends, from the arguments and the form alone: no
 * folder is read, so which folders get an entry is what `grant_access` says
 * (#52). Refuses an entry the form cannot carry. Made at plan time and again in
 * `execute`.
 */
function installValuesFor(args: AppInstallArgs, choice: CatalogChoice): InstallValues {
  const { shape, optionalSecrets } = checkedForm(args, choice);
  const uid = defaultRunAs(choice.questions)?.user ?? null;
  const asked = args.folders.filter((folder) => folder.grantAccess).map((folder) => `"${folder.path}"`);
  if (asked.length > 0 && (shape === null || !shape.acl || uid === null)) {
    throw new Error(
      `"grant_access" is asked for ${asked.join(', ')}, but the install form of "${choice.title}" ` +
        `${uid === null ? 'states no user the app runs as for an entry to name' : 'offers no way to give one'}. ` +
        'Pass "grant_access" false to install without it.',
    );
  }
  return { values: installValues(args.folders, shape, uid), optionalSecrets, shape, uid };
}

/**
 * The form's shape for the folders, or the refusal naming the install page: a
 * form that cannot take the folders, or requires a secret or another field with
 * no default. Made at plan time and again in `execute`.
 */
function checkedForm(args: AppInstallArgs, choice: CatalogChoice): { shape: FolderEntryShape | null; optionalSecrets: string[] } {
  const shape = args.folders.length === 0 ? null : folderEntryShape(choice.questions);
  const folderStep = args.folders.length === 0 ? '' : ' and add each folder as additional storage';
  if (args.folders.length > 0 && shape === null) {
    throw new Error(
      `The install form of "${choice.title}" offers no list of additional storage this tool can add a folder to.` +
        installPageSentence(args, choice, 'add each folder in its storage section'),
    );
  }
  if (shape !== null && !shape.readOnly && args.folders.some((folder) => folder.readOnly)) {
    throw new Error(
      `The install form of "${choice.title}" offers no read-only choice for additional storage.` +
        installPageSentence(args, choice, 'add each folder in its storage section'),
    );
  }
  const values = installValues(args.folders, shape);
  const gaps = formGaps(choice.questions, values);
  if (gaps.secrets.length > 0) {
    throw new Error(
      `The install form of "${choice.title}" asks for a password or other secret the person has to choose: ` +
        `${gaps.secrets.join('; ')}. This catalog never takes a secret, so it does not install this app.` +
        installPageSentence(args, choice, `choose ${gaps.secrets.join('; ')}${folderStep}`),
    );
  }
  if (gaps.required.length > 0) {
    throw new Error(
      `The install form of "${choice.title}" requires ${gaps.required.join('; ')}, with no default, and this ` +
        'tool fills in nothing but the folders.' +
        installPageSentence(args, choice, `fill in ${gaps.required.join('; ')}${folderStep}`),
    );
  }
  return { shape, optionalSecrets: gaps.optionalSecrets };
}

/** Refuses a folder `filesystem.stat` does not read as a directory. A plan-time read only. */
async function checkFolder(ctx: ToolContext, folder: InstallFolder): Promise<void> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(ctx.system.client.api.call('filesystem.stat', [folder.path]));
  } catch (reason) {
    throw new Error(
      `The folder "${folder.path}" could not be read (filesystem.stat failed: ${errorText(reason)}), so nothing is ` +
        'planned',
    );
  }
  const type = textOrNull(recordOrNull(answer)?.['type']);
  if (type !== 'DIRECTORY') {
    throw new Error(
      `"${folder.path}" is not a folder: the system reports it as ${type ?? 'something it named no type for'}`,
    );
  }
}

/** Refuses an install name the system already lists an application under. A plan-time read only. */
async function assertNameFree(ctx: ToolContext, name: string): Promise<void> {
  let held: AppReading | null;
  try {
    held = await readApp(ctx, name);
  } catch (reason) {
    throw new Error(
      `Whether an application named "${name}" is already installed could not be read (app.query failed: ` +
        `${errorText(reason)}), so nothing is planned`,
    );
  }
  if (held !== null) {
    throw new Error(`An application named "${name}" is already installed; pass "app_name" to install under another name`);
  }
}

/** The install's params, in one place so the plan names exactly the call `execute` makes. */
function appInstallParams(
  args: AppInstallArgs,
  choice: CatalogChoice,
  values: Record<string, unknown>,
): JobParams<ApiSurface, 'app.create'> {
  return [{ app_name: args.name, catalog_app: args.catalogApp, train: choice.train, version: choice.version, values }];
}

/** A storage kind from the form, in the plan's words. */
function storageKind(type: string | null): string {
  switch (type) {
    case 'ix_volume':
      return 'a dataset the system creates for the app';
    case 'host_path':
      return 'a folder on the system';
    case 'temporary':
      return 'temporary storage';
    case 'tmpfs':
      return 'temporary storage in memory';
    case null:
      return 'a kind the form states no default for';
    default:
      return `the kind "${type}"`;
  }
}

/** Which folders the app will reach, in the plan's words. */
function reachSentence(args: AppInstallArgs, questions: unknown[], accesses: string[] | null): string {
  const own = ownStorage(questions);
  const ownText =
    own.length === 0
      ? 'The form names no storage of the app\'s own.'
      : `Its own storage takes the form's defaults: ${own.map((s) => `${s.label}, ${storageKind(s.type)}`).join('; ')}.`;
  if (args.folders.length === 0) return `${ownText} NO FOLDER OF THE PERSON'S IS ATTACHED.`;
  const attached = args.folders
    .map(
      (f) =>
        `"${f.path}", seen inside the app at "${f.mountPath}", ${f.readOnly ? 'READ ONLY' : 'TO READ AND WRITE'}`,
    )
    .join('; ');
  const runAs = defaultRunAs(questions);
  const who =
    runAs === null || runAs.user === null
      ? 'the account the app runs as, which the form states no default for'
      : `the account the app runs as, user ID ${runAs.user}${runAs.group === null ? '' : ` and group ID ${runAs.group}`} by ` +
        `the form's default${runAs.user === 568 ? ', understood to be the built-in `apps` user (unconfirmed)' : ''}`;
  if (accesses === null) {
    return (
      `${ownText} The person's folders it can reach: ${attached}. No permissions are changed: the app reaches a ` +
      `folder only where that folder's permissions admit ${who}.`
    );
  }
  const sent = args.folders.some((folder) => folder.grantAccess)
    ? GRANT_SENT_SENTENCE
    : "No folder's permissions are changed.";
  return `${ownText} The person's folders attached: ${attached}. It runs as ${who}. ${accesses.join(' ')} ${sent}`;
}

/** How the app will be reached once running, in the plan's words. */
function reachableSentence(questions: unknown[]): string {
  const port = defaultWebPort(questions);
  if (port === null) {
    return (
      'The form states no default web port this tool reads; `apps_list` reports the app\'s web address once it ' +
      'is installed, where it declares one.'
    );
  }
  return (
    `Once running, its web interface is published on port ${port} of this system, the form's default, so it is ` +
    `reached at the system's address on port ${port}. Whether that port is free is not read here, and the ` +
    'install is rejected where another app holds it. `apps_list` reports the exact address once it is installed.'
  );
}

/** Whether the read after the watch found the app running; null where it found no state. */
function runningAfter(after: Record<string, unknown>): boolean | null {
  const state = after['resulting_state'];
  return typeof state === 'string' ? state === 'RUNNING' : null;
}

const APP_INSTALL_GUIDANCE =
  '`catalog_app`, `app_name`, `train` and `version` are what was sent, the train and version as read from the ' +
  'catalog immediately before the call; `folders` are the folders attached, each with `path`, `mount_path` and ' +
  '`read_only`, and `access_grant`, the access of the entry sent for the run-as user (READ or MODIFY), null ' +
  'where `grant_access` asked for none. An entry sent is not an entry applied: `access_refusal` is set only where ' +
  'the system refused the install because a folder given an entry held files by the time of the call, and ' +
  'nothing was installed then. ' +
  '`running` is true where the read made when the watch ends found the app RUNNING, false where it ' +
  'found any other state — `DEPLOYING` is an app still coming up, not a failed install — and null where that ' +
  'read found no state. ' +
  APP_JOB_GUIDANCE;

export const appInstall: MutatingTool = {
  name: 'app_install',
  description:
    'Installs one application from the TrueNAS app catalog, such as Jellyfin, with its install form\'s default ' +
    'settings, and can attach folders the person already has so the app can reach their files. Two-phase: ' +
    'called without a confirmation_token it returns a plan for user approval; called with one it starts the ' +
    'install. `catalog_app` is the app\'s name in the catalog. `app_name` is the name it is installed under, ' +
    'the catalog name where omitted; A NAME ALREADY INSTALLED FAILS THE PLAN. `train` is needed only where the ' +
    'catalog lists the app in more than one; `version` defaults to the latest the catalog lists. `folders` ' +
    'attaches existing folders, each a `path` under /mnt, the `mount_path` the app sees it at, and `read_only` ' +
    '(default false: the app can change the files); each must be a folder the system lists, and the app\'s ' +
    'install form must offer additional storage. The plan says, folder by folder, whether its permissions let in ' +
    'the account the app runs as. Where they do not and the folder is empty, it offers an entry, and `grant_access` ' +
    '(default false) on that folder gives the account access as part of the install, through the form\'s own ACL ' +
    'option: one entry for that user alone, READ for a folder attached read-only and MODIFY for one attached ' +
    'read-write, added to what is there. NOTHING IS GIVEN THAT `grant_access` DID NOT ASK FOR, AND ONLY EVER ON AN ' +
    'EMPTY FOLDER: the permissions of anything already in a folder are never changed. `grant_access` on a folder ' +
    'holding files, with ACLs switched off, or already letting the account in fails the plan; without it, such a ' +
    'folder is left as it is and the plan says whether the app will reach it, naming the web UI page where a ' +
    'person can fix that. NO `values` ARE TAKEN: ' +
    "an app's settings routinely hold passwords, and this catalog never takes a secret. WHERE THE INSTALL FORM " +
    'REQUIRES A PASSWORD OR OTHER SECRET, OR ANY OTHER SETTING WITH NO DEFAULT, THE PLAN FAILS, naming each ' +
    'one and the web UI page holding that app\'s install form, where the person installs it instead. The plan ' +
    'says what is installed, which folders the app can reach, and the port its web interface is published on. ' +
    'An app engine reported as not running fails the plan, naming `app_engine_status`. The catalog and the ' +
    'form are read again immediately before the call, with the same refusals. `destructiveness` is ' +
    '`reversible`, BUT NO TOOL IN THIS CATALOG DELETES AN APP, so undoing this is a deletion a person makes in ' +
    'the web UI. THE RESULT IS ABOUT THE JOB THIS CALL STARTED: the tool watches it for at most ' +
    '`watched_seconds`, leaving the install going, and then reads the app to say whether it is running. ' +
    APP_INSTALL_GUIDANCE,
  resultGuidance: APP_INSTALL_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      catalog_app: { type: 'string', description: 'The app\'s name in the TrueNAS app catalog, such as "jellyfin".' },
      app_name: {
        type: 'string',
        description:
          'The name to install it under: lowercase letters, digits and "-", at most 40. Omitted, the catalog name.',
      },
      train: { type: 'string', description: 'The catalog train. Omitted, the one the catalog lists the app in.' },
      version: { type: 'string', description: 'The catalog version. Omitted, the latest the catalog lists.' },
      folders: {
        type: 'array',
        description: 'Existing folders to attach, so the app can reach the files in them.',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'The folder\'s full path, under /mnt, such as "/mnt/tank/media".' },
            mount_path: { type: 'string', description: 'Where the app sees it, an absolute path such as "/media".' },
            read_only: { type: 'boolean', default: false, description: 'Keep the app from changing the files.' },
            grant_access: {
              type: 'boolean',
              default: false,
              description:
                'Give the account the app runs as one ACL entry on this folder, where the plan offers one: only on ' +
                'an empty folder whose permissions do not already let it in.',
            },
          },
          required: ['path', 'mount_path'],
        },
      },
    },
    required: ['catalog_app'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // An installed app can be deleted, by a call no tool here makes; the
  // description says so (#153).
  destructiveness: 'reversible',
  normalizeArgs(rawArgs) {
    const args = parseAppInstallArgs(rawArgs);
    return {
      catalog_app: args.catalogApp,
      app_name: args.name,
      train: args.train,
      version: args.version,
      folders: args.folders.map((f) => ({
        path: f.path,
        mount_path: f.mountPath,
        read_only: f.readOnly,
        grant_access: f.grantAccess,
      })),
    };
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseAppInstallArgs(rawArgs);
    const engine = await engineSentence(ctx, 'installed');
    await assertNameFree(ctx, args.name);
    const choice = await readCatalogChoice(ctx, args);
    const { values, optionalSecrets, shape, uid } = installValuesFor(args, choice);
    for (const folder of args.folders) await checkFolder(ctx, folder);
    const accesses =
      shape === null || uid === null
        ? null
        : await weighFolders(ctx.system, args.folders, { uid, title: choice.title, canGrant: shape.acl });
    const optional =
      optionalSecrets.length === 0
        ? ''
        : ` The form also offers ${optionalSecrets.join('; ')}, a secret it does not require, which is left empty.`;
    const reads: PlanStep[] = [
      ...(args.train === null
        ? [
            {
              method: 'catalog.apps',
              params: CATALOG_APPS_PARAMS,
              description: `Read which train the catalog lists "${args.catalogApp}" in AGAIN, immediately before the call. Changes nothing.`,
            },
          ]
        : []),
      {
        method: 'catalog.get_app_details',
        params: [args.catalogApp, { train: choice.train }],
        description:
          'Read the catalog entry and its install form AGAIN, immediately before the call. Where the form then ' +
          'needs a secret or another setting this tool does not fill in, the call is refused and nothing is ' +
          'sent. Changes nothing.',
      },
    ];
    return [
      ...reads,
      {
        method: 'app.create',
        params: appInstallParams(args, choice, values),
        description:
          `Install "${choice.title}" from the TrueNAS app catalog (${choice.train} train), ` +
          `${versionPhrase(choice.version, choice.humanVersion)}, as the application "${args.name}". Every ` +
          "setting takes the install form's default, which the system fills in; no `values` are taken beyond " +
          `the folders. ${reachSentence(args, choice.questions, accesses)} ${reachableSentence(choice.questions)}${optional} ` +
          `${engine} ${appWatchSentence(APP_INSTALL_WATCH_SECONDS)}` +
          (args.version === null
            ? ' Where the catalog lists a newer version by the time of the call, that one is installed.'
            : ''),
      },
      appReadStep(args.name, APP_INSTALL_WATCH_SECONDS),
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseAppInstallArgs(rawArgs);
    const choice = await readCatalogChoice(ctx, args);
    const { values } = installValuesFor(args, choice);
    const api = ctx.system.client.api;
    let job: WatchedJob & AppJobAnswer;
    try {
      job = await watchJob(api, api.callAndGetJobId('app.create', appInstallParams(args, choice, values)), {
        watchMs: APP_INSTALL_WATCH_MS,
        successStates: APP_JOB_SUCCESS_STATES,
        extra: appJobAnswer,
      });
    } catch (reason) {
      const refusal = grantRefusal(errorText(reason), args.folders);
      throw refusal === null ? reason : new Error(`${refusal} (${errorText(reason)})`);
    }
    const after = await resultingApp(ctx, args.name);
    return {
      catalog_app: args.catalogApp,
      app_name: args.name,
      train: choice.train,
      version: choice.version,
      folders: args.folders.map((f) => ({
        path: f.path,
        mount_path: f.mountPath,
        read_only: f.readOnly,
        access_grant: grantFor(f),
      })),
      watched_seconds: APP_INSTALL_WATCH_SECONDS,
      ...job,
      access_refusal: job.succeeded === false ? grantRefusal(job.error, args.folders) : null,
      ...after,
      running: runningAfter(after),
    };
  },
};
