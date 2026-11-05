import { firstValueFrom } from 'rxjs';
import { Role } from '@/interfaces';
import { ReadOnlyTool } from '@/catalog/tool';
import { numberOrNull, textOrNull } from '@/tools/common';

/**
 * Cloud credentials family: the stored cloud credentials, by name and provider
 * only.
 *
 * A credential row is almost entirely secret material (keys, OAuth tokens,
 * passwords), and each provider spells its secrets differently, with new
 * providers in any release. Only the three named fields may reach a caller;
 * a copy with known secrets removed would leak the next provider's.
 */

/**
 * The provider type (`S3`, `AZUREBLOB`, ...). Older releases send `provider` as
 * a bare name; newer ones as an object whose `type` is that name. Nothing else
 * is read out of the object. Null means unreadable, never "no provider".
 */
function providerType(row: object): string | null {
  const provider = (row as Record<string, unknown>)['provider'];
  const named = textOrNull(provider);
  if (named !== null) return named;
  if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) return null;
  return textOrNull((provider as Record<string, unknown>)['type']);
}

export const cloudCredentialsList: ReadOnlyTool = {
  name: 'cloud_credentials_list',
  description:
    'Every cloud credential stored on this system, by name and provider only. ' +
    '`id` is the credential\'s numeric identity and is what `credential_id` ' +
    'on a task from `cloudsync_tasks_list` refers to, so the two together ' +
    'answer which account a backup is actually going to. It is null where the ' +
    'system reported no id this tool could read, and such a credential cannot ' +
    'be matched to a task from here. `name` is the credential as the system ' +
    'names it, which is what the web UI shows and what `credential_name` on a ' +
    'task repeats; it is null where the system reported none. `provider` is ' +
    'the provider type as the system spells it — `S3`, `AZUREBLOB`, `SFTP`, ' +
    '`GOOGLE_DRIVE` and so on — and is null where the system named no provider ' +
    'type this tool could read. A NULL PROVIDER IS NOT A CREDENTIAL WITHOUT ' +
    'ONE: every stored credential has a provider, so a null there is one worth ' +
    'looking at directly. THIS TOOL RETURNS NO SECRET MATERIAL AND NO ' +
    'CREDENTIAL CONFIGURATION OF ANY KIND. The stored record holds the access ' +
    'key, secret key, account key, OAuth token, password or private key the ' +
    'credential authenticates with, and also its endpoint, region, host and ' +
    'account name; NONE of that appears here, and no field a later ' +
    'TrueNAS release adds to a credential — including a whole new provider ' +
    'with secrets spelled some new way — can appear without a code change, ' +
    'because the three fields above are named explicitly rather than copied ' +
    'with the known secrets removed. It follows that this tool cannot answer ' +
    'which account or host a credential authenticates to: the NAME is the ' +
    'only account of that, and a name is whatever a person typed. This tool ' +
    'also does not say whether a credential still works — nothing here ' +
    'contacts the provider — and does not create, update, delete or verify ' +
    'one. A credential listed here is not evidence that anything uses it; ' +
    '`cloudsync_tasks_list` is what says which tasks reference which ' +
    'credential.',
  inputSchema: { type: 'object', properties: {} },
  requiredRole: Role.ReadOnly,
  mutating: false,
  async handler({ system }) {
    // Unbounded: a system holds a handful of cloud credentials at most.
    const credentials = await firstValueFrom(
      system.client.api.query('cloudsync.credentials.query'),
    );
    return credentials.map((credential) => ({
      // The same guard `cloudsync_tasks_list` reads `credential_id` with, so
      // the two join.
      id: numberOrNull(credential.id),
      name: textOrNull(credential.name),
      provider: providerType(credential),
    }));
  },
};
