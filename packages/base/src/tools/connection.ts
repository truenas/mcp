import { ReadOnlyTool } from '@/catalog/tool';
import { Role } from '@/interfaces';

/**
 * Answers from the registry rather than from the system: only a connected
 * system reaches the handler, and the fan-out answers for an unavailable one
 * with the reason it is not connected.
 */
export const systemsConnectionStatus: ReadOnlyTool = {
  name: 'systems_connection_status',
  description:
    'Whether this server is connected to and authenticated with each configured ' +
    'TrueNAS system. Call it with `systems: "all"` to find out which systems are ' +
    'usable and which are not. A connected system answers `connected: true`, from ' +
    "the connection's own state, without a request to the system. A system that " +
    'could not be reached or authenticated, at startup or since, answers with an ' +
    'error saying why, in the words the connection failed with — for example a ' +
    'refused or timed-out connection (wrong address, network or firewall), a ' +
    'certificate the server would not trust, or credentials the system rejected ' +
    '(an expired or revoked API key) — and when connecting it was last tried. Use ' +
    'that to help the user fix the cause; the API key itself is never reported. ' +
    'Any call aimed at a system that is not connected, this one included, tries ' +
    'to connect it again first, at most once every 30 seconds per system.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  handler: () => Promise.resolve({ connected: true }),
};
