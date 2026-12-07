import { describe, expect, it, vi } from 'vitest';
import { of, throwError } from 'rxjs';
import type { SystemHandle, ToolContext } from '@/catalog/tool';
import type { FileTransferer, FileTransferStatus } from '@/interfaces';
import { isoDownload, isoDownloadStatus } from '@/tools/index';

type Answer = { value: unknown } | { fails: unknown };

const emit = (answer: Answer) => ('fails' in answer ? throwError(() => answer.fails) : of(answer.value));

const ABSENT: Answer = { fails: Object.assign(new Error('No such file'), { errname: 'ENOENT' }) };

const PATH = '/mnt/tank/isos/debian.iso';

const URL_ = 'https://cdimage.example.org/debian/debian-13.iso';

const SUM = 'ab'.repeat(32);

function status(over: Partial<FileTransferStatus> = {}): FileTransferStatus {
  return {
    id: 't1',
    url: URL_,
    path: PATH,
    phase: 'DOWNLOADING',
    failure: null,
    error: null,
    totalBytes: 700 * 2 ** 20,
    downloadedBytes: 0,
    sha256: null,
    expectedSha256: null,
    uploadJobId: null,
    startedAt: Date.parse('2026-12-01T10:00:00Z'),
    endedAt: null,
    ...over,
  };
}

interface Options {
  stat?: Answer | Answer[];
  statfs?: Answer;
  listed?: FileTransferStatus[];
  watched?: FileTransferStatus | null;
  transfers?: false;
}

function isoSystem(options: Options = {}) {
  const stats = Array.isArray(options.stat) ? [...options.stat] : [options.stat ?? ABSENT];
  const call = vi.fn((method: string) => {
    if (method === 'filesystem.stat') return emit(stats.length > 1 ? (stats.shift() as Answer) : (stats[0] as Answer));
    if (method === 'filesystem.statfs') return emit(options.statfs ?? { value: { avail_bytes: 50 * 2 ** 30 } });
    throw new Error(`unexpected call ${method}`);
  });
  const transfers = {
    start: vi.fn(() => status()),
    list: vi.fn(() => options.listed ?? []),
    watch: vi.fn(() => Promise.resolve(options.watched === undefined ? status() : options.watched)),
  } satisfies FileTransferer;
  const system = {
    name: 'nas',
    client: { api: { call } },
    ...(options.transfers === false ? {} : { transfers }),
  } as unknown as SystemHandle;
  const ctx: ToolContext = { system };
  return { ctx, call, transfers };
}

const args = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ url: URL_, path: PATH, ...over });

describe('iso_download arguments', () => {
  it('normalizes to url, path and a lower-case sha256', () => {
    expect(isoDownload.normalizeArgs?.(args({ sha256: ` ${SUM.toUpperCase()} `, extra: 1 }))).toEqual({
      url: URL_,
      path: PATH,
      sha256: SUM,
    });
    expect(isoDownload.normalizeArgs?.(args())).toEqual({ url: URL_, path: PATH, sha256: null });
  });

  it.each([
    [{ url: '' }, '"url" is required'],
    [{ url: 'not a url' }, 'absolute http or https URL'],
    [{ url: 'ftp://example.org/a.iso' }, 'ftp is not fetched here'],
    [{ path: 'tank/a.iso' }, 'must be an absolute path'],
    [{ path: '/mnt/tank/../etc/a.iso' }, 'written plainly'],
    [{ path: '/root/a.iso' }, "under a pool's mountpoint"],
    [{ path: '/mnt/a.iso' }, "under a pool's mountpoint"],
    [{ path: '/mnt/tank/isos/a.img' }, 'must end in ".iso"'],
    [{ path: '/mnt/tank/.system/a.iso' }, '".system" is a dataset TrueNAS keeps for itself'],
    [{ path: '/mnt/tank/ix-apps/x/a.iso' }, '"ix-apps" is a dataset TrueNAS keeps for itself'],
    [{ path: '/mnt/.ix-apps/a.iso' }, `"/mnt/.ix-apps" is not a pool's mountpoint`],
    [{ path: '/mnt/1pool/a.iso' }, `"/mnt/1pool" is not a pool's mountpoint`],
    [{ path: '/mnt/ix-applications/a.iso' }, '"ix-applications" is a dataset TrueNAS keeps for itself'],
    [{ sha256: 'abc' }, '64 hexadecimal digits'],
    [{ sha256: 5 }, '64 hexadecimal digits'],
    [{ overwrite: true }, 'refuses a path that holds a file'],
  ])('refuses %j', (over, message) => {
    expect(() => isoDownload.normalizeArgs?.(args(over))).toThrow(message);
  });

  it('accepts an upper-case .ISO ending and a file in the pool root', () => {
    expect(isoDownload.normalizeArgs?.(args({ path: '/mnt/tank/DEBIAN.ISO' }))).toMatchObject({
      path: '/mnt/tank/DEBIAN.ISO',
    });
  });

  it('refuses a URL carrying credentials without quoting them', () => {
    let message = '';
    try {
      isoDownload.normalizeArgs?.(args({ url: 'https://bob:hunter2@example.org/a.iso' }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('must not carry a user name or password');
    expect(message).not.toContain('hunter2');
  });
});

describe('iso_download plan', () => {
  it('checks the path, then downloads, checks and uploads, stating the space and contacting no URL', async () => {
    const { ctx, call, transfers } = isoSystem();
    const steps = await isoDownload.plan(ctx, args({ sha256: SUM }));
    expect(steps.map((step) => [step.method, step.kind])).toEqual([
      ['filesystem.stat', 'check'],
      ['filesystem.put', 'change'],
    ]);
    expect(steps[0]?.params).toEqual([PATH]);
    expect(steps[1]?.params).toEqual([PATH, { append: false }]);
    expect(steps[1]?.summary).toBe(`Download debian-13.iso from cdimage.example.org and save it as ${PATH}`);
    const put = steps[1]?.description ?? '';
    expect(put).toContain('WHERE THIS MCP SERVER RUNS, NOT ON THE SYSTEM');
    expect(put).toContain(`its SHA-256 must be ${SUM}, and A MISMATCH FAILS THE TRANSFER WITH NOTHING WRITTEN`);
    expect(put).toContain(
      '53687091200 bytes (50 GiB) are available in "/mnt/tank/isos" as `filesystem.statfs` reports it. ' +
        "The file's size is NOT ASKED BEFORE APPROVAL",
    );
    expect(put).toContain('A DOWNLOAD THAT DECLARES OR BRINGS MORE THAN IT IS STOPPED, WITH NOTHING WRITTEN');
    expect(put).toContain('LEAVES A PARTIAL FILE');
    expect(put).toContain('without verifying its certificate');
    expect(put).not.toContain('allowSelfSigned');
    expect(call).toHaveBeenCalledWith('filesystem.statfs', ['/mnt/tank/isos']);
    expect(transfers.start).not.toHaveBeenCalled();
  });

  it('says nothing is checked without a sha256', async () => {
    const { ctx } = isoSystem();
    const steps = await isoDownload.plan(ctx, args());
    expect(steps[1]?.description).toContain('NO CHECKSUM IS CHECKED, since no `sha256` was given');
  });

  it('states unread space rather than failing', async () => {
    const failed = isoSystem({ statfs: { fails: new Error('permission denied') } });
    const text = (await isoDownload.plan(failed.ctx, args()))[1]?.description ?? '';
    expect(text).toContain('THE SPACE AVAILABLE IN "/mnt/tank/isos" COULD NOT BE READ (permission denied)');
    expect(text).toContain('bounded by that space only if it can be read when the transfer starts');

    const unreported = isoSystem({ statfs: { value: {} } });
    expect((await isoDownload.plan(unreported.ctx, args()))[1]?.description).toContain(
      'filesystem.statfs reported no `avail_bytes`',
    );
  });

  it('refuses anything already at the path', async () => {
    const { ctx } = isoSystem({ stat: { value: { type: 'FILE', size: 10 } } });
    await expect(isoDownload.plan(ctx, args())).rejects.toThrow(
      `"${PATH}" already exists on this system (as \`FILE\`), and this tool does not replace what it finds`,
    );
    const untyped = isoSystem({ stat: { value: {} } });
    await expect(isoDownload.plan(untyped.ctx, args())).rejects.toThrow(`"${PATH}" already exists on this system,`);
  });

  it('refuses a stat that fails other than as absent', async () => {
    const { ctx } = isoSystem({ stat: { fails: new Error('EACCES') } });
    await expect(isoDownload.plan(ctx, args())).rejects.toThrow(
      'could not be read (filesystem.stat failed: EACCES), so whether something is already there was not established',
    );
  });

  it('refuses a directory that does not exist', async () => {
    const { ctx } = isoSystem({ statfs: ABSENT });
    await expect(isoDownload.plan(ctx, args())).rejects.toThrow(
      'The directory "/mnt/tank/isos" does not exist on this system, and this tool makes none',
    );
  });

  it('refuses a path another transfer is still writing, but not one that ended', async () => {
    const busy = isoSystem({ listed: [status({ id: 'busy' })] });
    await expect(isoDownload.plan(busy.ctx, args())).rejects.toThrow('Transfer "busy" is already writing');
    const ended = isoSystem({ listed: [status({ phase: 'FAILED', endedAt: Date.now() })] });
    await expect(isoDownload.plan(ended.ctx, args())).resolves.toHaveLength(2);
  });

  it('refuses where the server gives the system no transferer', async () => {
    const { ctx } = isoSystem({ transfers: false });
    await expect(isoDownload.plan(ctx, args())).rejects.toThrow('This server gives the system no file transferer');
  });

  it('names a URL with no file name by its host', async () => {
    const { ctx } = isoSystem();
    const steps = await isoDownload.plan(ctx, args({ url: 'https://example.org/' }));
    expect(steps[1]?.summary).toBe(`Download a file from example.org and save it as ${PATH}`);
    const stray = await isoDownload.plan(ctx, args({ url: 'https://example.org/a%zz.iso' }));
    expect(stray[1]?.summary).toContain('Download a%zz.iso from example.org');
  });
});

describe('iso_download execute', () => {
  it('reads the path again, starts the transfer bounded by the space, and reports the watch', async () => {
    const done = status({
      phase: 'SUCCEEDED',
      downloadedBytes: 734003200,
      sha256: SUM,
      expectedSha256: SUM,
      uploadJobId: 41,
      endedAt: Date.parse('2026-12-01T10:00:20Z'),
    });
    const { ctx, call, transfers } = isoSystem({ watched: done });
    const value = await isoDownload.execute(ctx, args({ sha256: SUM }));
    expect(call).toHaveBeenCalledWith('filesystem.stat', [PATH]);
    expect(call).toHaveBeenCalledWith('filesystem.statfs', ['/mnt/tank/isos']);
    expect(transfers.start).toHaveBeenCalledWith({ url: URL_, path: PATH, sha256: SUM, maxBytes: 50 * 2 ** 30 });
    expect(transfers.watch).toHaveBeenCalledWith('t1', 30_000);
    expect(value).toEqual({
      requested: { url: URL_, path: PATH, sha256: SUM },
      watched_seconds: 30,
      transfer_id: 't1',
      url: URL_,
      path: PATH,
      phase: 'SUCCEEDED',
      failure: null,
      error: null,
      total_bytes: 734003200,
      downloaded_bytes: 734003200,
      sha256: SUM,
      expected_sha256: SUM,
      checksum_matched: true,
      upload_job_id: 41,
      started_at: '2026-12-01T10:00:00.000Z',
      ended_at: '2026-12-01T10:00:20.000Z',
    });
  });

  it('reports a mismatch as not matched, and a sum not yet known as null', async () => {
    const mismatch = isoSystem({
      watched: status({ phase: 'FAILED', failure: 'CHECKSUM_MISMATCH', sha256: 'cd'.repeat(32), expectedSha256: SUM }),
    });
    expect(await isoDownload.execute(mismatch.ctx, args({ sha256: SUM }))).toMatchObject({
      phase: 'FAILED',
      failure: 'CHECKSUM_MISMATCH',
      checksum_matched: false,
    });
    const going = isoSystem({ watched: status({ expectedSha256: SUM }) });
    expect(await isoDownload.execute(going.ctx, args({ sha256: SUM }))).toMatchObject({
      phase: 'DOWNLOADING',
      checksum_matched: null,
      ended_at: null,
    });
  });

  it('starts unbounded where the space cannot be read, and refuses a directory that went away', async () => {
    const unread = isoSystem({ statfs: { fails: new Error('permission denied') } });
    await isoDownload.execute(unread.ctx, args());
    expect(unread.transfers.start).toHaveBeenCalledWith({ url: URL_, path: PATH, sha256: null, maxBytes: null });

    const gone = isoSystem({ statfs: ABSENT });
    await expect(isoDownload.execute(gone.ctx, args())).rejects.toThrow('does not exist on this system');
    expect(gone.transfers.start).not.toHaveBeenCalled();
  });

  it('falls back to the started status where the watch lost it', async () => {
    const { ctx } = isoSystem({ watched: null });
    expect(await isoDownload.execute(ctx, args())).toMatchObject({ transfer_id: 't1', phase: 'DOWNLOADING' });
  });

  it('refuses, starting nothing, where something appeared at the path since the plan', async () => {
    const { ctx, transfers } = isoSystem({ stat: { value: { type: 'FILE' } } });
    await expect(isoDownload.execute(ctx, args())).rejects.toThrow('already exists');
    expect(transfers.start).not.toHaveBeenCalled();
  });

  it('refuses where the server gives the system no transferer', async () => {
    const { ctx } = isoSystem({ transfers: false });
    await expect(isoDownload.execute(ctx, args())).rejects.toThrow('no file transferer');
  });
});

describe('iso_download_status', () => {
  it('lists every transfer without waiting, with what is at each path now', async () => {
    const { ctx, transfers } = isoSystem({
      listed: [
        status({ id: 'a', path: '/mnt/tank/a.iso' }),
        status({ id: 'b', path: '/mnt/tank/b.iso' }),
        status({ id: 'c', path: '/mnt/tank/c.iso' }),
      ],
      stat: [{ value: { type: 'FILE', size: 1024 } }, ABSENT, { fails: new Error('EACCES') }],
    });
    const value = (await isoDownloadStatus.handler(ctx, {})) as { watched_seconds: number; transfers: unknown[] };
    expect(transfers.watch).not.toHaveBeenCalled();
    expect(value.watched_seconds).toBe(0);
    expect(value.transfers).toEqual([
      expect.objectContaining({ transfer_id: 'a', file_exists: true, file_size_bytes: 1024, file_error: null }),
      expect.objectContaining({ transfer_id: 'b', file_exists: false, file_size_bytes: null, file_error: null }),
      expect.objectContaining({ transfer_id: 'c', file_exists: null, file_size_bytes: null, file_error: 'EACCES' }),
    ]);
  });

  it('waits on the one transfer asked for', async () => {
    const { ctx, transfers } = isoSystem({ watched: status({ phase: 'UPLOADING' }) });
    const value = await isoDownloadStatus.handler(ctx, { transfer_id: 't1' });
    expect(transfers.watch).toHaveBeenCalledWith('t1', 30_000);
    expect(value).toMatchObject({ watched_seconds: 30, transfers: [{ transfer_id: 't1', phase: 'UPLOADING' }] });
  });

  it('refuses an id this server never started, and one that is not text', async () => {
    const { ctx } = isoSystem({ watched: null });
    await expect(isoDownloadStatus.handler(ctx, { transfer_id: 'gone' })).rejects.toThrow(
      'No transfer "gone" was started on this system by this server process',
    );
    await expect(isoDownloadStatus.handler(ctx, { transfer_id: 7 })).rejects.toThrow('must be non-empty text');
  });

  it('refuses where the server gives the system no transferer', async () => {
    const { ctx } = isoSystem({ transfers: false });
    await expect(isoDownloadStatus.handler(ctx, {})).rejects.toThrow('no file transferer');
  });
});
