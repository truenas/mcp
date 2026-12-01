/**
 * The file content reader the server gives every system it connects, so a
 * tool that reads a file (`vm_logs`) can reach it.
 *
 * Downloads go through Node's global `fetch`, so a system's pinned certificate
 * (`pinning.ts`) and `allowSelfSigned` cover them as they cover the socket: both
 * dial through the global dispatcher and read NODE_TLS_REJECT_UNAUTHORIZED. The origin
 * is read from the connection at the start of every read, so a read after a
 * failover goes to the new host; a failover during one read can still send its
 * download to the old one. The minted URL carries a single-use token; nothing
 * here logs or quotes it.
 */

import {
  FileContentError,
  createDownloadContentReader,
  type ContentFetcher,
  type ContentReaderFactory,
} from '@truenas/mcp-base';
import { firstValueFrom } from 'rxjs';

type SystemClient = Parameters<ContentReaderFactory>[1];

/** One GET through the global `fetch`, with the body handed back as a byte reader. */
export const fetchContent: ContentFetcher = async (url) => {
  const response = await fetch(url);
  if (!response.ok) {
    // Nothing reads a failed response's body, and an unread one holds the
    // connection open. The status alone is the failure.
    try {
      await response.body?.cancel();
    } catch {
      // A failed cancel must not replace the status.
    }
    return { status: response.status, body: null };
  }
  return { status: response.status, body: response.body?.getReader() ?? null };
};

/** A {@link ContentReaderFactory} that downloads over the system's own connection. */
export function downloadReaderFactory(fetcher: ContentFetcher = fetchContent): ContentReaderFactory {
  return (_target, client) => ({
    async readTail(path, maxLines) {
      const baseUrl = await connectedOrigin(client);
      if (baseUrl === null) {
        throw new FileContentError(
          'TRANSPORT',
          path,
          `The system is not connected, so "${path}" could not be downloaded`,
        );
      }
      return createDownloadContentReader({ client, baseUrl, fetch: fetcher }).readTail(
        path,
        maxLines,
      );
    },
  });
}

/**
 * The scheme and host the client is connected over, e.g.
 * `https://nas.local:8443`, or null while it is not connected.
 */
export async function connectedOrigin(client: SystemClient): Promise<string | null> {
  let host: string | null;
  try {
    host = await firstValueFrom(client.connection.hostname$);
  } catch {
    // A closed client completes `hostname$` without a value.
    host = null;
  }
  if (host === null || host === '') return null;
  return `${client.connection.protocol}//${host}`;
}
