import { describe, expect, it } from 'vitest';
import {
  appInstallStep,
  cronJobStep,
  initShutdownStep,
  passwordStep,
  smbAccessStep,
  WEB_UI_SOURCE,
  webUiSentence,
} from '@/tools/web-ui';

/**
 * The web UI steps a tool names where it stops at a password (truenas-mcp#38):
 * the page, a path selecting the account, and what to do there.
 */
describe('web UI steps', () => {
  it('selects an account by username on the users page, escaping it for the path', () => {
    expect(smbAccessStep('alice')).toMatchObject({
      page: 'Credentials > Users',
      path: '/ui/credentials/users?username=alice',
      item: 'the account "alice"',
    });
    expect(passwordStep('bob smith&co').path).toBe('/ui/credentials/users?username=bob%20smith%26co');
  });

  it('names an account known only by id, and opens the page unselected', () => {
    expect(passwordStep({ id: 7 })).toMatchObject({
      path: '/ui/credentials/users',
      item: 'the account with id 7 (adding "?username=" and the username `users_list` reports for it to the path selects it)',
    });
    expect(smbAccessStep(null)).toMatchObject({ path: '/ui/credentials/users', item: 'the account, selected in the list' });
  });

  it('says what to set, and only SMB access where SMB is the step', () => {
    expect(smbAccessStep('alice').action).toContain('tick "SMB Access" under Allow Access');
    expect(passwordStep('alice').action).not.toContain('SMB');
    expect(passwordStep('alice').action).toContain('"SSH Public Keys"');
  });

  it("opens an app's install form by train and app, escaping both for the path", () => {
    expect(appInstallStep('community', 'jellyfin', 'Jellyfin', 'choose X')).toEqual({
      page: 'the install form under Apps > Discover Apps',
      path: '/ui/apps/available/community/jellyfin/install',
      item: 'the app "Jellyfin"',
      action: 'choose X',
    });
    expect(appInstallStep('a b', 'c/d', 'T', 'x').path).toBe('/ui/apps/available/a%20b/c%2Fd/install');
  });

  it('names a task entry by its label and id, by either alone, or as unidentified (truenas-mcp#83)', () => {
    expect(cronJobStep('backup', 3)).toMatchObject({
      path: '/ui/system/cron',
      item: 'the cron job "backup" (id 3)',
    });
    expect(cronJobStep('backup', null).item).toBe('the cron job "backup" (its id could not be read)');
    expect(cronJobStep(null, 3).item).toBe('the cron job with id 3 (it has no description)');
    expect(initShutdownStep(null, null)).toMatchObject({
      path: '/ui/system/initshutdown',
      item: 'an init/shutdown entry whose id and comment could not be read',
    });
  });

  it('reads as one sentence carrying the page, the path, the item and where the layout came from', () => {
    expect(webUiSentence(passwordStep('alice'))).toBe(
      'In the TrueNAS web UI, open Credentials > Users (/ui/credentials/users?username=alice) and, for the account ' +
        `"alice", ${passwordStep('alice').action} ${WEB_UI_SOURCE}.`,
    );
  });
});
