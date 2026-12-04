/**
 * The VM console seam the server gives every system it connects, so
 * `vm_console_read` and `vm_console_write` can attach to a VM's serial console.
 *
 * Sockets are Node's global `WebSocket`, which dials through the same global
 * dispatcher as `fetch`, so a system's pinned certificate or `allowSelfSigned`
 * (`pinning.ts`) covers it. The origin is read from the connection on every
 * attach, as `content.ts` reads it for a download. The auth token travels in
 * the socket's first frame; nothing here logs or quotes it.
 */

import {
  SerialConsoleError,
  createShellConsole,
  keepConsoles,
  type ConsoleFactory,
  type ConsoleSocketOpener,
} from '@truenas/mcp-base';
import { connectedOrigin } from '@/content';

/** One socket through the global `WebSocket`, binary frames handed over as bytes. */
export const openWebSocket: ConsoleSocketOpener = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('open', () => handlers.onOpen());
  socket.addEventListener('message', (event: MessageEvent) => {
    const data: unknown = event.data;
    if (typeof data === 'string') handlers.onMessage(data);
    else if (data instanceof ArrayBuffer) handlers.onMessage(new Uint8Array(data));
  });
  socket.addEventListener('close', () => handlers.onClose());
  socket.addEventListener('error', (event) => handlers.onError(event));
  return {
    send: (data) => {
      // WebSocket drops a frame sent while closing or closed without a word.
      if (socket.readyState !== WebSocket.OPEN) throw new Error('The console socket is not open');
      socket.send(data);
    },
    close: () => socket.close(),
  };
};

/**
 * A {@link ConsoleFactory} that attaches over the system's own connection,
 * and can keep a console attached for the life of the process.
 */
export function shellConsoleFactory(open: ConsoleSocketOpener = openWebSocket): ConsoleFactory {
  return (_target, client) => keepConsoles({
    async attach(vmId, maxBytes) {
      const baseUrl = await connectedOrigin(client);
      if (baseUrl === null) {
        throw new SerialConsoleError(
          'TRANSPORT',
          vmId,
          `The system is not connected, so the console of VM ${vmId} could not be attached`,
        );
      }
      return createShellConsole({ client, baseUrl, open }).attach(vmId, maxBytes);
    },
  });
}
