import { firstValueFrom } from 'rxjs';
import type { MutatingTool, PlanStep, ReadOnlyTool, ToolContext } from '@/catalog/tool';
import { Role, type FileTransferer, type FileTransferStatus } from '@/interfaces';
import {
  bytesText,
  errorText,
  isNotFound,
  isoOrNull,
  numberOrNull,
  plainPathArg,
  recordOrNull,
  RESERVED_DATASET_NAMES,
  textOrNull,
} from '@/tools/common';

/*
 * iso_download and iso_download_status. No method on this API surface fetches
 * a URL onto the system, and `filesystem.put` takes its bytes over an HTTP
 * upload, so the adapter's `FileTransferer` downloads the file where the server
 * runs, checks it, and only then uploads it. A transfer outlives the call that
 * started it, so both tools report a bounded watch of it. A path that holds
 * anything is refused, at plan time and again before the upload: replacing a
 * file the caller names would compose a destruction. `filesystem.put` has no
 * create-only mode, so a file made between that last check and the write is
 * still overwritten, and the plan and description say so.
 */

const ISO_DOWNLOAD_WATCH_MS = 30_000;

const ISO_DOWNLOAD_WATCH_SECONDS = ISO_DOWNLOAD_WATCH_MS / 1000;

const ISO_STATUS_WATCH_MS = 30_000;

const ISO_STATUS_WATCH_SECONDS = ISO_STATUS_WATCH_MS / 1000;

const EXAMPLE_PATH = '/mnt/tank/isos/installer.iso';

const SHA256_HEX = /^[0-9a-f]{64}$/;

const NO_TRANSFERER =
  'This server gives the system no file transferer, so nothing can be downloaded onto it here; the standalone ' +
  'truenas-mcp server gives every system one';

interface IsoDownloadArgs {
  url: string;
  path: string;
  /** Lower-case hex, or null. */
  sha256: string | null;
}

/** An http or https URL with no user name or password, which the audit trail would record. */
function urlArg(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') throw new Error('"url" is required and must be non-empty text');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('"url" must be an absolute http or https URL, such as "https://example.org/installer.iso"');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`"url" must be http or https; ${parsed.protocol.slice(0, -1)} is not fetched here`);
  }
  // Not quoted: the refusal would repeat the credential it refuses.
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(
      '"url" must not carry a user name or password: arguments are recorded in the audit trail and reach the model',
    );
  }
  return parsed.href;
}

/** A plain path under a pool's mountpoint, ending in `.iso`, outside the reserved datasets. */
function isoPathArg(raw: unknown): string {
  const path = plainPathArg(raw, 'path', EXAMPLE_PATH);
  const segments = path.slice(1).split('/');
  if (segments[0] !== 'mnt' || segments.length < 3) {
    throw new Error(`"path" must be a file under a pool's mountpoint, such as "${EXAMPLE_PATH}"`);
  }
  if (!path.toLowerCase().endsWith('.iso')) {
    throw new Error('"path" must end in ".iso": this tool puts installer images on the system and nothing else');
  }
  // A pool's name begins with a letter; what else TrueNAS mounts under /mnt, such as /mnt/.ix-apps, does not.
  const pool = segments[1] as string;
  if (!/^[A-Za-z]/.test(pool)) {
    throw new Error(`"/mnt/${pool}" is not a pool's mountpoint: a pool's name begins with a letter`);
  }
  const reserved = segments.slice(1, -1).find((segment) => RESERVED_DATASET_NAMES.includes(segment));
  if (reserved !== undefined) {
    throw new Error(`"${reserved}" is a dataset TrueNAS keeps for itself, so this tool writes nothing under it`);
  }
  return path;
}

function sha256Arg(raw: unknown): string | null {
  if (raw == null) return null;
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : null;
  if (text === null || !SHA256_HEX.test(text)) {
    throw new Error('"sha256" must be a SHA-256 checksum: 64 hexadecimal digits');
  }
  return text;
}

function parseIsoDownloadArgs(args: Record<string, unknown>): IsoDownloadArgs {
  if (args['overwrite'] !== undefined) {
    throw new Error('"overwrite" is not accepted by this tool: it refuses a path that holds a file');
  }
  return { url: urlArg(args['url']), path: isoPathArg(args['path']), sha256: sha256Arg(args['sha256']) };
}

function isoDownloadRequested(args: IsoDownloadArgs): Record<string, unknown> {
  return { url: args.url, path: args.path, sha256: args.sha256 };
}

function transfererOf(ctx: ToolContext): FileTransferer {
  if (ctx.system.transfers === undefined) throw new Error(NO_TRANSFERER);
  return ctx.system.transfers;
}

function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/'));
}

/** Refuses anything at `path`, and a stat that fails other than as absent. */
async function checkAbsent(ctx: ToolContext, path: string): Promise<void> {
  let answer: unknown;
  try {
    answer = await firstValueFrom(ctx.system.client.api.call('filesystem.stat', [path]));
  } catch (reason) {
    if (isNotFound(reason)) return;
    throw new Error(
      `"${path}" could not be read (filesystem.stat failed: ${errorText(reason)}), so whether something is ` +
        'already there was not established and nothing is downloaded',
    );
  }
  const type = textOrNull(recordOrNull(answer)?.['type']);
  throw new Error(
    `"${path}" already exists on this system${type === null ? '' : ` (as \`${type}\`)`}, and this tool does ` +
      'not replace what it finds; name a new path',
  );
}

interface ParentSpace {
  available: number | null;
  error: string | null;
}

/**
 * The space available where the file goes. A missing directory refuses, as this
 * tool's own scope: it makes none. Any other failure is a supporting read's, stated.
 */
async function readParentSpace(ctx: ToolContext, parent: string): Promise<ParentSpace> {
  try {
    const answer = await firstValueFrom(ctx.system.client.api.call('filesystem.statfs', [parent]));
    return { available: numberOrNull(recordOrNull(answer)?.['avail_bytes']), error: null };
  } catch (reason) {
    if (isNotFound(reason)) {
      throw new Error(
        `The directory "${parent}" does not exist on this system, and this tool makes none; \`dataset_create\` ` +
          'makes a dataset',
      );
    }
    return { available: null, error: errorText(reason) };
  }
}

/*
 * The plan contacts nothing but the system: asking the URL for its length
 * before approval would let a model probe the server's network. So the size is
 * bounded during the download instead, by the space available at execute.
 */
function spaceSentence(parent: string, space: ParentSpace): string {
  const unasked = "The file's size is NOT ASKED BEFORE APPROVAL, since that would contact the URL";
  if (space.available === null) {
    return (
      `${unasked}. THE SPACE AVAILABLE IN "${parent}" COULD NOT BE READ ` +
      `(${space.error ?? 'filesystem.statfs reported no `avail_bytes` this tool could read'}), so whether it fits ` +
      'is NOT established here, and the download is bounded by that space only if it can be read when the ' +
      'transfer starts.'
    );
  }
  return (
    `${bytesText(space.available)} are available in "${parent}" as \`filesystem.statfs\` reports it. ${unasked}; ` +
    'the space is read again when the transfer starts, and A DOWNLOAD THAT DECLARES OR BRINGS MORE THAN IT IS ' +
    'STOPPED, WITH NOTHING WRITTEN TO THE SYSTEM.'
  );
}

function checksumSentence(sha256: string | null): string {
  return sha256 === null
    ? 'NO CHECKSUM IS CHECKED, since no `sha256` was given: the file is written as it was downloaded'
    : `its SHA-256 must be ${sha256}, and A MISMATCH FAILS THE TRANSFER WITH NOTHING WRITTEN TO THE SYSTEM`;
}

function sourceName(url: string): string {
  const parsed = new URL(url);
  const raw = parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1);
  let leaf: string;
  try {
    leaf = decodeURIComponent(raw);
  } catch {
    // A stray "%" is not an escape; the name is shown as written.
    leaf = raw;
  }
  return leaf === '' ? `a file from ${parsed.host}` : `${leaf} from ${parsed.host}`;
}

const NOTHING_REPLACED_SENTENCE =
  'Just before the upload the path is read once more, and the transfer FAILS rather than replace anything that ' +
  'appeared there since. `filesystem.put` has no create-only mode, so A FILE MADE THERE BETWEEN THAT READ AND ' +
  'THE WRITE WOULD STILL BE OVERWRITTEN.';

const PARTIAL_WRITE_SENTENCE =
  'A WRITE THAT FAILS PART-WAY LEAVES A PARTIAL FILE at the path, reported as a FAILED transfer; NO TOOL IN THIS ' +
  'CATALOG DELETES A FILE.';

const UNVERIFIED_TLS_SENTENCE =
  "Whether the download's certificate is verified is this MCP server's own TLS policy: where that accepts the " +
  "URL's host without verifying its certificate (as it may for a system set up to allow a self-signed one), the " +
  'SHA-256 is the only check on what arrives.';

function putStep(args: IsoDownloadArgs, space: ParentSpace): PlanStep {
  return {
    method: 'filesystem.put',
    params: [args.path, { append: false }],
    kind: 'change',
    summary: `Download ${sourceName(args.url)} and save it as ${args.path}`,
    description:
      `Download ${args.url} WHERE THIS MCP SERVER RUNS, NOT ON THE SYSTEM, into a private temporary file there ` +
      `(its host needs room for the whole file, which is not checked); ${checksumSentence(args.sha256)}. Only ` +
      `then upload it to "${args.path}" with \`filesystem.put\`, over the system's own address with a single-use ` +
      `token from \`auth.generate_token\`. ${spaceSentence(parentOf(args.path), space)} ` +
      `${NOTHING_REPLACED_SENTENCE} No \`mode\` is sent, so the file gets the system's default. ` +
      `${UNVERIFIED_TLS_SENTENCE} The transfer runs in the background of this server and outlives this call: it ` +
      `is watched for ${ISO_DOWNLOAD_WATCH_SECONDS} seconds, \`iso_download_status\` follows it after that, and ` +
      `it is lost if this server process stops. ${PARTIAL_WRITE_SENTENCE}`,
  };
}

/** One transfer as the tools report it; `checksum_matched` is null unless both sums are known. */
function transferRow(status: FileTransferStatus): Record<string, unknown> {
  return {
    transfer_id: status.id,
    url: status.url,
    path: status.path,
    phase: status.phase,
    failure: status.failure,
    error: status.error,
    total_bytes: status.totalBytes,
    downloaded_bytes: status.downloadedBytes,
    sha256: status.sha256,
    expected_sha256: status.expectedSha256,
    checksum_matched:
      status.sha256 === null || status.expectedSha256 === null ? null : status.sha256 === status.expectedSha256,
    upload_job_id: status.uploadJobId,
    started_at: isoOrNull(status.startedAt),
    ended_at: isoOrNull(status.endedAt),
  };
}

const TRANSFER_ROW_GUIDANCE =
  '`phase` is DOWNLOADING (to a temporary file where this server runs; nothing is on the system yet), ' +
  'UPLOADING (being written to `path` on the system), SUCCEEDED or FAILED. ONLY SUCCEEDED MEANS THE FILE AT ' +
  '`path` IS WHOLE: it is set once the system reported the write job `upload_job_id` ended in SUCCESS. ' +
  '`failure` names the stage of a FAILED transfer — DOWNLOAD, CHECKSUM_MISMATCH and DESTINATION_EXISTS wrote ' +
  'nothing to the system; UPLOAD may have left a partial file at `path` — and `error` says why. ' +
  '`total_bytes` is the length the URL declared, null where it declared none, and `downloaded_bytes` what has ' +
  'arrived so far. `sha256` is computed over every byte downloaded and is null until the download completed; ' +
  '`checksum_matched` compares it with `expected_sha256`, the one asked for, and is null where either is null — ' +
  'null is NOT a match. `started_at` and `ended_at` are ISO 8601; `ended_at` is null while it is under way.';

const ISO_DOWNLOAD_GUIDANCE =
  '`requested` is exactly what was asked for. The rest describe the transfer as the watch of ' +
  '`watched_seconds` left it. ' +
  TRANSFER_ROW_GUIDANCE +
  ' AN ISO ROUTINELY OUTLIVES THE WATCH: a phase of DOWNLOADING or UPLOADING is an ordinary answer, and ' +
  '`iso_download_status` with this `transfer_id` follows it.';

export const isoDownload: MutatingTool = {
  name: 'iso_download',
  description:
    'Puts an installer ISO onto one TrueNAS system from a URL, so `vm_create` can take it as `iso_path`. ' +
    'Two-phase: called without a confirmation_token it returns a plan for user approval; called with one it ' +
    'starts the transfer. NO METHOD ON THIS API DOWNLOADS A URL ONTO THE SYSTEM, SO THIS MCP SERVER DOWNLOADS ' +
    'THE FILE WHERE IT RUNS, into a temporary file there, checks it, and only then uploads it with ' +
    "`filesystem.put`: the file crosses this server's network twice, and its host needs room for all of it. " +
    '`url` is http or https with no user name or password. `path` is the new file, under a pool\'s mountpoint ' +
    `and ending in ".iso", such as "${EXAMPLE_PATH}"; its directory must exist. ANYTHING ALREADY AT \`path\` ` +
    'FAILS THE PLAN, and is checked again just before the upload; `filesystem.put` cannot refuse to overwrite, ' +
    'so only a file made in the moment between that check and the write is replaced. `sha256` is the ' +
    'checksum the download must have; a mismatch fails the transfer and NOTHING IS WRITTEN TO THE SYSTEM, and ' +
    'without it nothing is checked. The plan states the space available where the file goes, and contacts ' +
    'nothing but the system; a download larger than that space is stopped with nothing written. The transfer ' +
    `runs in the background: it is watched for ${ISO_DOWNLOAD_WATCH_SECONDS} ` +
    'seconds, `iso_download_status` follows it by `transfer_id` after that, and it is lost if this server ' +
    'stops. A write that fails part-way leaves a partial file. Only a server that gives the system a file ' +
    'transferer offers this; the standalone server does. `destructiveness` is `reversible` because nothing is ' +
    'deleted or replaced that the tool found, and that MUST NOT be read as "this catalog can undo it": NO TOOL ' +
    'HERE DELETES A FILE.',
  resultGuidance: ISO_DOWNLOAD_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', minLength: 1, description: 'The ISO to download, http or https.' },
      path: {
        type: 'string',
        minLength: 1,
        description: `The new file on the system, ending in ".iso", e.g. "${EXAMPLE_PATH}"; it must not exist.`,
      },
      sha256: {
        type: 'string',
        description: 'The SHA-256 the download must have, as 64 hex digits. Omitted, nothing is checked.',
      },
    },
    required: ['url', 'path'],
  },
  requiredRole: Role.Full,
  mutating: true,
  // Nothing found at the path is replaced, and nothing in this catalog deletes the file; the description says so.
  destructiveness: 'reversible',
  singleSystem: true,
  normalizeArgs(rawArgs) {
    return isoDownloadRequested(parseIsoDownloadArgs(rawArgs));
  },
  async plan(ctx, rawArgs): Promise<PlanStep[]> {
    const args = parseIsoDownloadArgs(rawArgs);
    const transfers = transfererOf(ctx);
    const underWay = transfers.list().find((status) => status.path === args.path && status.endedAt === null);
    if (underWay !== undefined) {
      throw new Error(`Transfer "${underWay.id}" is already writing "${args.path}"; \`iso_download_status\` follows it`);
    }
    await checkAbsent(ctx, args.path);
    const space = await readParentSpace(ctx, parentOf(args.path));
    return [
      {
        method: 'filesystem.stat',
        params: [args.path],
        kind: 'check',
        summary: `Check that nothing is at ${args.path} yet`,
        description:
          `Read "${args.path}" again before anything is downloaded, and refuse if anything is there; nothing ` +
          'was when this plan was made. This changes nothing.',
      },
      putStep(args, space),
    ];
  },
  async execute(ctx, rawArgs) {
    const args = parseIsoDownloadArgs(rawArgs);
    const transfers = transfererOf(ctx);
    await checkAbsent(ctx, args.path);
    const space = await readParentSpace(ctx, parentOf(args.path));
    const started = transfers.start({
      url: args.url,
      path: args.path,
      sha256: args.sha256,
      maxBytes: space.available,
    });
    const watched = (await transfers.watch(started.id, ISO_DOWNLOAD_WATCH_MS)) ?? started;
    return {
      requested: isoDownloadRequested(args),
      watched_seconds: ISO_DOWNLOAD_WATCH_SECONDS,
      ...transferRow(watched),
    };
  },
};

/** What `filesystem.stat` reads at the path now; absent and unreadable kept apart. */
async function fileNow(ctx: ToolContext, path: string): Promise<Record<string, unknown>> {
  try {
    const answer = await firstValueFrom(ctx.system.client.api.call('filesystem.stat', [path]));
    return { file_exists: true, file_size_bytes: numberOrNull(recordOrNull(answer)?.['size']), file_error: null };
  } catch (reason) {
    if (isNotFound(reason)) {
      return { file_exists: false, file_size_bytes: null, file_error: null };
    }
    return { file_exists: null, file_size_bytes: null, file_error: errorText(reason) };
  }
}

async function statusRow(ctx: ToolContext, status: FileTransferStatus): Promise<Record<string, unknown>> {
  return { ...transferRow(status), ...(await fileNow(ctx, status.path)) };
}

const ISO_DOWNLOAD_STATUS_GUIDANCE =
  '`transfers` lists the transfers `iso_download` started on this system in this server process, oldest ' +
  'first, or the one asked for; `watched_seconds` is the longest that one was waited on to end, 0 for a list. ' +
  TRANSFER_ROW_GUIDANCE +
  ' `file_exists`, `file_size_bytes` and `file_error` are what `filesystem.stat` read at `path` when this ' +
  'answered: `file_exists` false is absent, null with `file_error` set is unreadable. A file there while the ' +
  'phase is UPLOADING is still being written, and a size equal to `total_bytes` is NOT evidence it is whole — ' +
  'only SUCCEEDED is.';

export const isoDownloadStatus: ReadOnlyTool = {
  name: 'iso_download_status',
  description:
    'Follows the transfers `iso_download` started on one TrueNAS system: where each stands (downloading where ' +
    'this MCP server runs, uploading to the system, succeeded or failed), its progress and checksum, and what ' +
    'is at its path on the system now. With `transfer_id`, the one transfer, waited on for up to ' +
    `${ISO_STATUS_WATCH_SECONDS} seconds to end; without it, every transfer, not waited on. Transfers are kept ` +
    'by this server process only, so none from before it last started are listed. Only a server that gives ' +
    'the system a file transferer offers this; the standalone server does.',
  resultGuidance: ISO_DOWNLOAD_STATUS_GUIDANCE,
  inputSchema: {
    type: 'object',
    properties: {
      transfer_id: {
        type: 'string',
        minLength: 1,
        description: 'The `transfer_id` `iso_download` answered with. Omitted, every transfer is listed.',
      },
    },
  },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler(ctx, args) {
    const transfers = transfererOf(ctx);
    const id = args['transfer_id'];
    if (id == null) {
      const rows = await Promise.all(transfers.list().map((status) => statusRow(ctx, status)));
      return { watched_seconds: 0, transfers: rows };
    }
    if (typeof id !== 'string' || id === '') throw new Error('"transfer_id" must be non-empty text');
    const status = await transfers.watch(id, ISO_STATUS_WATCH_MS);
    if (status === null) {
      throw new Error(
        `No transfer "${id}" was started on this system by this server process; transfers are not kept across ` +
          'restarts, and without `transfer_id` this tool lists those that were',
      );
    }
    return { watched_seconds: ISO_STATUS_WATCH_SECONDS, transfers: [await statusRow(ctx, status)] };
  },
};
