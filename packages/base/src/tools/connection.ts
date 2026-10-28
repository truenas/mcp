import { ReadOnlyTool } from '@/catalog/tool';
import { Role } from '@/interfaces';

/**
 * Answers from the registry rather than from the system: a connected system's
 * handler runs and reports so, and an unavailable one never reaches it — the
 * fan-out answers for it with the reason it could not connect (#4).
 */
export const systemsConnectionStatus: ReadOnlyTool = {
  name: 'systems_connection_status',
  description:
    'Whether this server connected to and authenticated with each configured ' +
    'TrueNAS system when it started. Call it with `systems: "all"` to find out ' +
    'which systems are usable and which are not. A system that connected answers ' +
    '`connected: true`. A system that could not be reached or authenticated ' +
    'answers with an error saying why, in the words the connection attempt ' +
    'failed with — for example a refused or timed-out connection (wrong address, ' +
    'network or firewall), a certificate the server would not trust, or ' +
    'credentials the system rejected (an expired or revoked API key). Use that to ' +
    'help the user fix the cause; the API key itself is never reported. A system ' +
    'that failed is not retried: once the cause is fixed, the server has to be ' +
    'restarted to connect to it. `connected: true` is the state at startup and ' +
    'does not re-check the connection now; a call to another tool is what shows ' +
    'whether the system still answers.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  handler: () => Promise.resolve({ connected: true }),
};
