import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { e2eName, useJourney } from './journey';
import { needs } from './needs';
import { SYSTEM } from './session';

/**
 * Tier 4, a create journey (journey.ts): iso_download planned, confirmed and
 * read back off a real TrueNAS through iso_download_status and the suite's
 * own client. The server under test downloads where it runs, so the spec
 * serves a small ".iso" from this process on loopback, and the system needs
 * no egress; the upload to the system is the leg under test. The file is
 * written in a dataset the spec makes in the test pool, which teardown
 * destroys with the file.
 */

const IMAGE = Buffer.from('truenas-mcp e2e installer image\n'.repeat(4096));
const SUM = createHash('sha256').update(IMAGE).digest('hex');

needs('pool').describe('iso_download on a real TrueNAS system', () => {
  const journey = useJourney();
  const dataset = `${journey.pool}/${e2eName('iso')}`;
  const path = `/mnt/${dataset}/installer.iso`;
  let http: Server;
  let url: string;
  /** Requests the image server answered; the plan must make none. */
  let served = 0;
  journey.created({
    what: `dataset ${dataset}`,
    remove: (admin) => admin.destroyDataset(dataset),
    exists: (admin) => admin.datasetExists(dataset),
  });

  beforeAll(async () => {
    http = createServer((_request, response) => {
      served += 1;
      response.writeHead(200, { 'content-length': IMAGE.length });
      response.end(IMAGE);
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/installer.iso`;
    await journey.admin().createDataset(dataset);
  }, 60_000);

  afterAll(async () => {
    await new Promise((resolve) => http.close(resolve));
  });

  it('plans without writing, then downloads, checks and writes the file', async () => {
    const admin = journey.admin();
    const { value } = await journey.actThenRead({
      tool: 'iso_download',
      args: { url, path, sha256: SUM },
      planned: async (plan) => {
        expect(plan).toContain(`- [${SYSTEM}] Check that nothing is at ${path} yet`);
        expect(plan).toContain(`- [${SYSTEM}] Download installer.iso from 127.0.0.1`);
        expect(plan).toContain("The file's size is NOT ASKED BEFORE APPROVAL");
        expect(served).toBe(0);
        expect(await admin.fileSize(path)).toBeNull();
      },
      reads: { path, phase: 'SUCCEEDED', file_exists: true, file_size_bytes: IMAGE.length },
    });

    expect(value).toMatchObject({
      path,
      phase: 'SUCCEEDED',
      failure: null,
      downloaded_bytes: IMAGE.length,
      sha256: SUM,
      checksum_matched: true,
    });
    expect(await admin.fileSize(path)).toBe(IMAGE.length);
  });

  it('refuses a path that now holds a file', async () => {
    const outcome = await journey.planOnly('iso_download', { url, path });
    expect(outcome).toMatchObject({ failure: expect.stringContaining('already exists on this system') as unknown });
  });
});
