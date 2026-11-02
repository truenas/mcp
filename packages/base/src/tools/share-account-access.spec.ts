import { describe, expect, it, vi } from 'vitest';
import { of, throwError } from 'rxjs';
import { SystemHandle, ToolContext } from '@/catalog/tool';
import { shareAccess } from '@/tools/index';
import { smbAccessStep, webUiSentence } from '@/tools/web-ui';

/**
 * `share_access` with an `account` named (#32): one account's read and write,
 * weighed through every layer in front of the share. Driven through the tool's
 * handler over a fake system, so the layers are read by the same mapping a
 * caller gets.
 */
describe('share_access — one account', () => {
  /** A SystemHandle answering every `query` and `call` from one canned map, or failing. */
  const fakeSystem = (
    rows: Partial<Record<string, unknown>>,
    failures: Partial<Record<string, unknown>>,
  ): ToolContext => {
    const answer = (method: string) =>
      method in failures ? throwError(() => failures[method]) : of(rows[method]);
    const api = { query: vi.fn(answer), call: vi.fn(answer) };
    return { system: { name: 'nas', client: { api } } as unknown as SystemHandle };
  };

  const smbShare = (over: Record<string, unknown> = {}) => ({
    id: 3,
    name: 'media',
    path: '/mnt/tank/media',
    enabled: true,
    comment: '',
    readonly: false,
    options: { hostsallow: [], hostsdeny: [] },
    ...over,
  });

  const nfsExport = (over: Record<string, unknown> = {}) => ({
    id: 7,
    path: '/mnt/tank/backups',
    enabled: true,
    comment: '',
    ro: false,
    hosts: [],
    networks: [],
    mapall_user: null,
    mapall_group: null,
    maproot_user: null,
    maproot_group: null,
    ...over,
  });

  /** The account asked about: a primary group of its own, and builtin_users besides. */
  const user = (over: Record<string, unknown> = {}) => ({
    id: 5,
    uid: 1001,
    username: 'alice',
    sid: 'S-1-5-21-1-1001',
    smb: true,
    locked: false,
    group: { id: 40 },
    groups: [41],
    ...over,
  });

  /**
   * Every group on the system. The fake answers with all of them whatever the
   * filter, so a test passing here is also one where the filter did not apply.
   */
  const groups = [
    { id: 40, gid: 1001, name: 'alice', sid: 'S-1-5-21-1-2001' },
    { id: 41, gid: 545, name: 'builtin_users', sid: 'S-1-5-32-545' },
    { id: 42, gid: 3000, name: 'staff', sid: 'S-1-5-21-1-3000' },
  ];

  const ace = (over: Record<string, unknown> = {}) => ({
    tag: 'GROUP',
    id: 3000,
    who: 'staff',
    type: 'ALLOW',
    perms: { BASIC: 'MODIFY' },
    flags: { BASIC: 'INHERIT' },
    ...over,
  });

  const ownerAce = ace({ tag: 'owner@', id: -1, who: null, perms: { BASIC: 'FULL_CONTROL' } });

  const aclOf = (entries: unknown[], over: Record<string, unknown> = {}) => ({
    path: '/mnt/tank/media',
    user: 'root',
    uid: 0,
    group: 'wheel',
    gid: 0,
    acltype: 'NFS4',
    trivial: false,
    acl: entries,
    ...over,
  });

  const posixAce = (tag: string, perms: string, over: Record<string, unknown> = {}) => ({
    tag,
    id: -1,
    who: null,
    perms: { READ: perms.includes('r'), WRITE: perms.includes('w'), EXECUTE: perms.includes('x') },
    default: false,
    ...over,
  });

  const posixOf = (entries: unknown[], over: Record<string, unknown> = {}) =>
    aclOf(entries, { acltype: 'POSIX1E', ...over });

  const shareAce = (over: Record<string, unknown> = {}) => ({
    ae_who_str: 'everyone',
    ae_who_id: null,
    ae_who_sid: 'S-1-1-0',
    ae_type: 'ALLOWED',
    ae_perm: 'FULL',
    ...over,
  });

  const run = async (
    rows: Partial<Record<string, unknown>> = {},
    failures: Partial<Record<string, unknown>> = {},
    args: Record<string, unknown> = { share: 'media', account: 'alice' },
  ): Promise<Record<string, unknown>> => {
    const ctx = fakeSystem(
      {
        ['sharing.smb.query']: [smbShare()],
        ['sharing.nfs.query']: [nfsExport()],
        ['filesystem.getacl']: aclOf([ownerAce, ace()]),
        ['sharing.smb.getacl']: { share_name: 'media', share_acl: [shareAce()] },
        ['user.query']: [user()],
        ['group.query']: groups,
        ...rows,
      },
      failures,
    );
    return (await shareAccess.handler(ctx, args)) as Record<string, unknown>;
  };

  interface Answer {
    allowed: boolean | null;
    reasons: string[];
  }
  interface Account {
    username: string;
    uid: number | null;
    groups: { name: string | null; gid: number }[] | null;
    access: string;
    read: Answer;
    write: Answer;
  }

  const accountOf = async (
    rows: Partial<Record<string, unknown>> = {},
    failures: Partial<Record<string, unknown>> = {},
    args?: Record<string, unknown>,
  ): Promise<Account> => (await run(rows, failures, args))['account'] as Account;

  /** The account's answer for one filesystem ACL, everything else as default. */
  const underAcl = (acl: unknown, account: Record<string, unknown> = {}) =>
    accountOf({ ['filesystem.getacl']: acl, ['user.query']: [user(account)] });

  /** The account's answer for one share-level ACL, everything else as default. */
  const underShareAcl = (entries: unknown[], account: Record<string, unknown> = {}) =>
    accountOf({
      ['sharing.smb.getacl']: { share_name: 'media', share_acl: entries },
      ['filesystem.getacl']: aclOf([ace({ tag: 'everyone@', id: -1, who: null })]),
      ['user.query']: [user(account)],
    });

  describe('the account and its groups', () => {
    it('answers NONE for an account in no group the share admits, naming why', async () => {
      // The onboarding case the ticket reports: the share is set up for staff,
      // the new account is not in staff, and the only answer that helps is no.
      expect(await accountOf()).toEqual({
        username: 'alice',
        uid: 1001,
        groups: [
          { name: 'alice', gid: 1001 },
          { name: 'builtin_users', gid: 545 },
        ],
        access: 'NONE',
        read: {
          allowed: false,
          reasons: ['no entry of the filesystem ACL allows it to this account or to a group it is in'],
        },
        write: {
          allowed: false,
          reasons: ['no entry of the filesystem ACL allows it to this account or to a group it is in'],
        },
      });
    });

    it('answers READ_WRITE through a group, naming the group entry and the share entry', async () => {
      const account = await accountOf({ ['user.query']: [user({ groups: [41, 42] })] });
      expect(account.access).toBe('READ_WRITE');
      expect(account.read.reasons).toEqual([
        'share ACL entry 1 (everyone: ALLOWED FULL) allows it',
        'filesystem ACL entry 2 (GROUP staff: ALLOW MODIFY) allows it',
      ]);
      expect(account.groups).toContainEqual({ name: 'staff', gid: 3000 });
    });

    it('counts the primary group once, whether or not it is listed among the others', async () => {
      const account = await accountOf({ ['user.query']: [user({ group: { id: 42 }, groups: [42] })] });
      expect(account.groups).toEqual([{ name: 'staff', gid: 3000 }]);
      expect(account.access).toBe('READ_WRITE');
    });

    it('is not reported unless an account is named', async () => {
      expect((await run({}, {}, { share: 'media' }))['account']).toBeNull();
    });

    it('refuses an account argument that is not a username', async () => {
      await expect(run({}, {}, { share: 'media', account: 42 })).rejects.toThrow(
        'account must be the username',
      );
    });

    it('is an error for an account the system does not list, even if the filter did not apply', async () => {
      // A filter the middleware ignored answers with every account; the first
      // row of that is someone else, and must not be weighed as alice.
      await expect(
        run({ ['user.query']: [user({ username: 'bob' }), 'unreadable'] }),
      ).rejects.toThrow('the system lists no account named "alice"');
      await expect(run({ ['user.query']: 'not a list' })).rejects.toThrow('no account named');
    });

    it('answers UNKNOWN beside the share where the account could not be read', async () => {
      const result = await run({}, { ['user.query']: new Error('connection lost') });
      expect(result['acl']).not.toBeNull();
      expect(result['account']).toEqual({
        username: 'alice',
        uid: null,
        groups: null,
        access: 'UNKNOWN',
        read: { allowed: null, reasons: ['the account could not be read: connection lost'] },
        write: { allowed: null, reasons: ['the account could not be read: connection lost'] },
      });
    });

    it("still lets the share's own refusal decide where the account could not be read", async () => {
      const failed = { ['user.query']: new Error('connection lost') };
      const disabled = await accountOf({ ['sharing.smb.query']: [smbShare({ enabled: false })] }, failed);
      expect(disabled.access).toBe('NONE');
      expect(disabled.read).toEqual({ allowed: false, reasons: ['the share is disabled (enabled false)'] });
      expect(disabled.write).toEqual({ allowed: false, reasons: ['the share is disabled (enabled false)'] });
      const ro = await accountOf({ ['sharing.smb.query']: [smbShare({ readonly: true })] }, failed);
      expect(ro.access).toBe('UNKNOWN');
      expect(ro.read).toEqual({ allowed: null, reasons: ['the account could not be read: connection lost'] });
      expect(ro.write).toEqual({ allowed: false, reasons: ['the share is served read-only'] });
    });

    it('reads memberships whole or not at all', async () => {
      for (const over of [{ group: null }, { groups: [41, 'x'] }, { groups: undefined }]) {
        const account = await accountOf({ ['user.query']: [user(over)] });
        expect(account.groups).toBeNull();
      }
      const missing = await accountOf({ ['group.query']: groups.slice(1) });
      expect(missing.groups).toBeNull();
      const noGid = await accountOf({ ['group.query']: [{ ...groups[0], gid: null }, groups[1]] });
      expect(noGid.groups).toBeNull();
      const notList = await accountOf({ ['group.query']: 'nothing' });
      expect(notList.groups).toBeNull();
    });

    it('cannot tell a group entry apart where the memberships could not be read', async () => {
      const account = await accountOf({}, { ['group.query']: new Error('busy') });
      expect(account.groups).toBeNull();
      expect(account.access).toBe('UNKNOWN');
      expect(account.read.reasons[0]).toContain('filesystem ACL entry 2 (GROUP staff');
    });
  });

  describe('the gates before any ACL', () => {
    it('refuses everything on a disabled share, and cannot settle a switch it could not read', async () => {
      const disabled = await accountOf({ ['sharing.smb.query']: [smbShare({ enabled: false })] });
      expect(disabled.access).toBe('NONE');
      expect(disabled.read.reasons).toEqual(['the share is disabled (enabled false)']);
      const unread = await accountOf({ ['sharing.smb.query']: [smbShare({ enabled: undefined })] });
      expect(unread.access).toBe('NONE');
      const granted = await accountOf({
        ['sharing.smb.query']: [smbShare({ enabled: undefined })],
        ['user.query']: [user({ groups: [42] })],
      });
      expect(granted.access).toBe('UNKNOWN');
      expect(granted.read.reasons).toEqual([
        'the system reported no value for whether the share is enabled',
      ]);
    });

    it('refuses an account SMB will not authenticate, whatever the ACLs grant', async () => {
      const off = await accountOf({ ['user.query']: [user({ smb: false, groups: [42] })] });
      expect(off.access).toBe('NONE');
      expect(off.read.reasons).toEqual([
        'account "alice" is not allowed to use SMB (its smb flag is false). ' +
          webUiSentence(smbAccessStep('alice')),
      ]);
      // Where a person turns it on, with no password asked for (truenas-mcp#38).
      expect(off.read.reasons[0]).toContain('(/ui/credentials/users?username=alice)');
      const locked = await accountOf({ ['user.query']: [user({ locked: true, groups: [42] })] });
      expect(locked.read.reasons).toEqual(['account "alice" is locked']);
      const unread = await accountOf({ ['user.query']: [user({ smb: undefined, locked: undefined, groups: [42] })] });
      expect(unread.access).toBe('UNKNOWN');
      expect(unread.read.reasons).toHaveLength(2);
    });

    it('caps write on a read-only share, and leaves it unsettled where the switch was not read', async () => {
      const ro = await accountOf({
        ['sharing.smb.query']: [smbShare({ readonly: true })],
        ['user.query']: [user({ groups: [42] })],
      });
      expect(ro.access).toBe('READ');
      expect(ro.write.reasons).toEqual(['the share is served read-only']);
      const unread = await accountOf({
        ['sharing.smb.query']: [smbShare({ readonly: undefined })],
        ['user.query']: [user({ groups: [42] })],
      });
      expect(unread.access).toBe('UNKNOWN');
      expect(unread.read.allowed).toBe(true);
    });
  });

  describe('an NFS export', () => {
    const nfsArgs = { share: '/mnt/tank/backups', account: 'alice' };

    it('weighs the filesystem ACL alone for a request carrying the account ids', async () => {
      const account = await accountOf({ ['user.query']: [user({ groups: [42], smb: false })] }, {}, nfsArgs);
      // No share-level ACL and no SMB flag: neither is an NFS layer.
      expect(account.access).toBe('READ_WRITE');
      expect(account.read.reasons).toEqual(['filesystem ACL entry 2 (GROUP staff: ALLOW MODIFY) allows it']);
    });

    it('names the account a mapping replaces this one with, rather than weighing this one', async () => {
      for (const over of [{ mapall_user: 'nobody' }, { mapall_group: 'nogroup' }]) {
        const account = await accountOf({ ['sharing.nfs.query']: [nfsExport(over)] }, {}, nfsArgs);
        expect(account.access).toBe('UNKNOWN');
        expect(account.read.reasons[0]).toMatch(/maps every request to "no(body|group)"/);
      }
    });

    it('does not weigh root, whose requests root squashing decides, mapped or not', async () => {
      // Owned by root with owner@ FULL_CONTROL: weighed as root this would be
      // READ_WRITE, and a squashed request gets nothing of the kind.
      const owned = { ['filesystem.getacl']: aclOf([ownerAce]) };
      for (const exported of [nfsExport(), nfsExport({ maproot_user: 'nobody' })]) {
        const root = await accountOf(
          { ...owned, ['sharing.nfs.query']: [exported], ['user.query']: [user({ uid: 0 })] },
          {},
          nfsArgs,
        );
        expect(root.access).toBe('UNKNOWN');
        expect(root.read.reasons).toEqual([
          "this account is root, and what root's requests arrive as over NFS depends on root squashing, which is not weighed here",
        ]);
      }
      const unread = await accountOf({ ['user.query']: [user({ uid: null })] }, {}, nfsArgs);
      expect(unread.read.reasons[0]).toContain("uid could not be read");
      const other = await accountOf(
        { ['sharing.nfs.query']: [nfsExport({ maproot_group: 'nogroup' })], ['user.query']: [user({ groups: [42] })] },
        {},
        nfsArgs,
      );
      expect(other.access).toBe('READ_WRITE');
    });
  });

  describe('the SMB share-level ACL', () => {
    it('lets the first entry naming the account and the right decide, as Samba walks it', async () => {
      const deny = shareAce({ ae_who_str: 'staff', ae_who_id: { id_type: 'GROUP', id: 545 }, ae_type: 'DENIED' });
      const denied = await underShareAcl([deny, shareAce()]);
      expect(denied.access).toBe('NONE');
      expect(denied.read.reasons).toEqual(['share ACL entry 1 (staff: DENIED FULL) denies it']);
      // An allow that already granted the right is not taken back by a deny after it.
      const allowed = await underShareAcl([shareAce(), deny]);
      expect(allowed.access).toBe('READ_WRITE');
      expect(allowed.read.reasons).toContain('share ACL entry 1 (everyone: ALLOWED FULL) allows it');
    });

    it('grants only read on a READ entry, and matches a user entry by uid', async () => {
      const account = await underShareAcl([
        shareAce({ ae_who_str: 'alice', ae_who_id: { id_type: 'USER', id: 1001 }, ae_perm: 'READ' }),
        shareAce({ ae_who_str: 'bob', ae_who_id: { id_type: 'USER', id: 1002 }, ae_perm: 'FULL' }),
      ]);
      expect(account.access).toBe('READ');
      expect(account.write.reasons).toEqual([
        'no entry of the share-level ACL allows it to this account or to a group it is in',
      ]);
    });

    it('matches an entry named only by SID against the account and its groups', async () => {
      for (const sid of ['S-1-5-21-1-1001', 'S-1-5-32-545']) {
        const account = await underShareAcl([shareAce({ ae_who_str: null, ae_who_sid: sid })]);
        expect(account.access).toBe('READ_WRITE');
      }
    });

    it('cannot settle an entry it cannot place, where that entry could change the answer', async () => {
      const foreign = await underShareAcl([shareAce({ ae_who_str: 'DOMAIN\\users', ae_who_sid: 'S-1-5-21-9-513' })]);
      expect(foreign.access).toBe('UNKNOWN');
      expect(foreign.read.reasons[0]).toContain('may allow it');
      const nameless = await underShareAcl([shareAce({ ae_who_str: null, ae_who_sid: null })]);
      expect(nameless.access).toBe('UNKNOWN');
      expect(nameless.read.reasons[0]).toContain('share ACL entry 1 (an unnamed principal: ALLOWED FULL)');
      // Beside an entry that grants it outright, the unplaced allow changes nothing.
      const settled = await underShareAcl([shareAce({ ae_who_str: null, ae_who_sid: null }), shareAce()]);
      expect(settled.access).toBe('READ_WRITE');
    });

    it('treats an entry whose kind or permission could not be read as a possible deny', async () => {
      const custom = await underShareAcl([shareAce({ ae_type: 'DENIED', ae_perm: 'CUSTOM' }), shareAce()]);
      expect(custom.access).toBe('UNKNOWN');
      expect(custom.read.reasons[0]).toContain('may deny it');
      // After an entry that grants it outright, the unplaced deny is never reached.
      const after = await underShareAcl([shareAce(), shareAce({ ae_type: 'DENIED', ae_perm: 'CUSTOM' })]);
      expect(after.access).toBe('READ_WRITE');
      // With nothing else allowing it, the answer is no whether the deny applies or not.
      const alone = await underShareAcl([shareAce({ ae_type: 'DENIED', ae_perm: 'CUSTOM' })]);
      expect(alone.access).toBe('NONE');
      const kindless = await underShareAcl([shareAce({ ae_type: 'MAYBE' })]);
      expect(kindless.read.reasons[0]).toContain('may decide it');
      const unplaced = await underShareAcl([shareAce({ ae_type: 'MAYBE', ae_who_str: null, ae_who_sid: null }), shareAce()]);
      expect(unplaced.access).toBe('UNKNOWN');
      expect(unplaced.read.reasons[0]).toContain('may decide it');
      const unread = await underShareAcl([shareAce({ ae_type: 'MAYBE', ae_who_id: { id_type: 'USER', id: 7 } }), shareAce()]);
      // An entry naming someone else cannot deny this account, however it reads.
      expect(unread.access).toBe('READ_WRITE');
    });

    it('refuses on an empty share ACL and cannot settle an unread one', async () => {
      expect((await underShareAcl([])).access).toBe('NONE');
      const unread = await accountOf({
        ['sharing.smb.getacl']: { share_name: 'media' },
        ['user.query']: [user({ groups: [42] })],
      });
      expect(unread.read.reasons).toContain(
        'the share-level ACL could not be read: the system reported no share-level ACL, so what it allows is not known here',
      );
    });

    it('cannot tell a user entry apart where the account reported no uid', async () => {
      const account = await underShareAcl(
        [shareAce({ ae_who_str: 'alice', ae_who_id: { id_type: 'USER', id: 1001 } })],
        { uid: null },
      );
      expect(account.uid).toBeNull();
      expect(account.access).toBe('UNKNOWN');
    });
  });

  describe('an NFS4 filesystem ACL', () => {
    const asMember = { groups: [41, 42] };

    it('lets the first entry naming the account and the right decide', async () => {
      const denied = await underAcl(aclOf([ace({ type: 'DENY', perms: { WRITE_DATA: true } }), ace()]), asMember);
      expect(denied.access).toBe('READ');
      expect(denied.write.reasons).toEqual([
        'filesystem ACL entry 1 (GROUP staff: DENY WRITE_DATA) denies it',
      ]);
    });

    it('reads individual permission names and refuses a preset that grants no data access', async () => {
      const named = await underAcl(aclOf([ace({ perms: { READ_DATA: true, WRITE_DATA: false } })]), asMember);
      expect(named.access).toBe('READ');
      const traverse = await underAcl(aclOf([ace({ perms: { BASIC: 'TRAVERSE' } })]), asMember);
      expect(traverse.access).toBe('NONE');
    });

    it('skips an inherit-only entry, which grants nothing on the path', async () => {
      const account = await underAcl(
        aclOf([ace({ flags: { INHERIT_ONLY: true } }), ace({ tag: 'everyone@', id: -1, who: null, perms: { BASIC: 'READ' } })]),
        asMember,
      );
      expect(account.access).toBe('READ');
      expect(account.read.reasons[1]).toBe('filesystem ACL entry 2 (everyone@: ALLOW READ) allows it');
    });

    it('stops at an entry that might decide and could not be weighed', async () => {
      for (const over of [{ flags: { INHERIT_ONLY: 'yes' } }, { type: 'AUDIT' }, { perms: { BASIC: 'SOMETHING_NEW' } }, { tag: 'mystery' }]) {
        const account = await underAcl(aclOf([ace(over), ace()]), asMember);
        expect(account.access).toBe('UNKNOWN');
        expect(account.read.reasons[0]).toContain('may decide it');
      }
    });

    it('matches owner@ and group@ against the path owner', async () => {
      const owner = await underAcl(aclOf([ownerAce], { uid: 1001, user: 'alice' }));
      expect(owner.read.reasons[1]).toBe('filesystem ACL entry 1 (owner@ alice: ALLOW FULL_CONTROL) allows it');
      const group = await underAcl(aclOf([ace({ tag: 'group@', id: -1, who: null })], { gid: 545, group: 'builtin_users' }));
      expect(group.access).toBe('READ_WRITE');
      expect(group.read.reasons[1]).toContain('group@ builtin_users');
    });

    it('matches a USER entry by uid', async () => {
      const account = await underAcl(aclOf([ace({ tag: 'USER', id: 1001, who: 'alice', perms: { BASIC: 'READ' } })]));
      expect(account.access).toBe('READ');
      expect(account.read.reasons[1]).toBe('filesystem ACL entry 1 (USER alice: ALLOW READ) allows it');
    });

    it('names an entry it could not read as such', async () => {
      const account = await underAcl(aclOf(['garbage']), asMember);
      expect(account.read.reasons[0]).toBe(
        'filesystem ACL entry 1 (unreadable tag: unreadable permissions) may decide it, and could not be weighed for this account',
      );
    });
  });

  describe('a filesystem ACL that cannot be weighed', () => {
    it('says why for an unread ACL, a disabled one, unread entries and an unnamed type', async () => {
      const unread = await accountOf({}, { ['filesystem.getacl']: new Error('no such path') });
      expect(unread.read.reasons).toContain('the filesystem ACL could not be read: no such path');
      const disabled = await underAcl(aclOf([], { acltype: 'DISABLED' }));
      expect(disabled.read.reasons).toContain(
        'ACLs are switched off on the path, and the Unix mode bits that then decide are not read here',
      );
      const entries = await underAcl(aclOf('nope' as unknown as unknown[]));
      expect(entries.read.reasons).toContain("the filesystem ACL's entries could not be read");
      const untyped = await underAcl(aclOf([ace()], { acltype: null }));
      expect(untyped.read.reasons).toContain(
        "the system named no ACL type the filesystem ACL's entries can be weighed in",
      );
    });

    it('cannot weigh an external share, which has no path here', async () => {
      const account = await accountOf({ ['sharing.smb.query']: [smbShare({ path: 'EXTERNAL' })] });
      expect(account.access).toBe('UNKNOWN');
      expect(account.read.reasons[0]).toContain('redirects clients to another server');
    });
  });

  describe('a POSIX filesystem ACL', () => {
    const base = [posixAce('USER_OBJ', 'rwx'), posixAce('GROUP_OBJ', 'rx'), posixAce('OTHER', '')];

    it("gives the owner the owner's entry", async () => {
      const account = await underAcl(posixOf(base, { uid: 1001, user: 'alice' }));
      expect(account.access).toBe('READ_WRITE');
      expect(account.read.reasons[1]).toBe('filesystem ACL entry 1 (USER_OBJ alice: READ, WRITE, EXECUTE) allows it');
      const missing = await underAcl(posixOf(base.slice(1), { uid: 1001 }));
      expect(missing.read.reasons).toContain('the account owns the path and the ACL carries no USER_OBJ entry');
    });

    it('caps a named user entry by the MASK, and says so', async () => {
      const account = await underAcl(
        posixOf([...base, posixAce('USER', 'rw', { id: 1001, who: 'alice' }), posixAce('MASK', 'r')]),
      );
      expect(account.access).toBe('READ');
      expect(account.write.reasons).toEqual([
        'filesystem ACL entry 4 (USER alice: READ, WRITE) does not allow it, after the MASK entry',
      ]);
      const unreadMask = await underAcl(
        posixOf([...base, posixAce('USER', 'rw', { id: 1001, who: 'alice' }), posixAce('MASK', 'r', { perms: 'x' })]),
      );
      expect(unreadMask.read.reasons[0]).toContain('could not be weighed for this account');
    });

    it('cannot tell a USER entry that names no uid from this account', async () => {
      const account = await underAcl(posixOf([...base, posixAce('USER', 'rw', { id: null, who: null })]));
      expect(account.read.reasons).toContain(
        'a USER entry of the filesystem ACL names no uid, so whether it is this account cannot be told',
      );
    });

    it('grants through any matching group entry and does not fall through to OTHER', async () => {
      const granted = await underAcl(posixOf([...base, posixAce('GROUP', 'rw', { id: 545, who: 'builtin_users' })]));
      expect(granted.access).toBe('READ_WRITE');
      const owning = await underAcl(posixOf(base, { gid: 545 }));
      expect(owning.access).toBe('READ');
      const blocked = await underAcl(
        posixOf([posixAce('USER_OBJ', 'rwx'), posixAce('GROUP_OBJ', '', { id: -1 }), posixAce('OTHER', 'rwx')], { gid: 1001 }),
      );
      expect(blocked.access).toBe('NONE');
      expect(blocked.read.reasons[0]).toBe('filesystem ACL entry 2 (GROUP_OBJ wheel: nothing) does not allow it');
    });

    it('answers from OTHER for an account no entry names', async () => {
      const account = await underAcl(posixOf([posixAce('USER_OBJ', 'rwx'), posixAce('GROUP_OBJ', 'r'), posixAce('OTHER', 'r')]));
      expect(account.access).toBe('READ');
      const none = await underAcl(posixOf(base.slice(0, 2)));
      expect(none.read.reasons).toContain('the filesystem ACL carries no OTHER entry for an account it does not name');
    });

    it('cannot settle a group entry it cannot place, or an owner it cannot read', async () => {
      const unplaced = await underAcl(posixOf([...base, posixAce('GROUP', 'rw', { id: null })]));
      expect(unplaced.read.reasons[0]).toContain('an entry names no gid');
      const ownerless = await underAcl(posixOf(base, { uid: null }));
      expect(ownerless.read.reasons).toContain("the path's owner or the account's uid could not be read");
      const unweighed = await underAcl(posixOf([...base, posixAce('GROUP', 'rw', { id: 545, perms: 'x' })]));
      expect(unweighed.access).toBe('UNKNOWN');
    });

    it('ignores a default entry and cannot settle one it cannot tell from a default', async () => {
      const ignored = await underAcl(posixOf([...base, posixAce('GROUP', 'rw', { id: 545, default: true })]));
      expect(ignored.access).toBe('NONE');
      const unread = await underAcl(posixOf([...base, posixAce('GROUP', 'rw', { id: 545, default: 'maybe' })]));
      expect(unread.read.reasons).toContain('an entry of the filesystem ACL could not be told apart from a default entry');
    });

    it("names an entry by its position in the result's own list, default entries included", async () => {
      const result = await run({
        ['filesystem.getacl']: posixOf([posixAce('GROUP', 'rw', { id: 545, default: true }), ...base], { uid: 1001, user: 'alice' }),
      });
      const account = result['account'] as Account;
      expect(account.read.reasons[1]).toBe('filesystem ACL entry 2 (USER_OBJ alice: READ, WRITE, EXECUTE) allows it');
      const entries = (result['acl'] as { entries: { tag: string | null }[] }).entries;
      expect(entries[1].tag).toBe('USER_OBJ');
    });

    it('cannot settle anything beside an entry whose tag it cannot read', async () => {
      // The unreadable entry might be the MASK capping this account at read, or
      // the account's own entry refusing it; skipping it would answer READ_WRITE.
      for (const tag of [null, 'SOMETHING_NEW']) {
        const account = await underAcl(
          posixOf([...base, posixAce('USER', 'rw', { id: 1001, who: 'alice' }), posixAce('MASK', 'r', { tag })]),
        );
        expect(account.access).toBe('UNKNOWN');
        expect(account.write.reasons[0]).toContain('filesystem ACL entry 5');
        expect(account.write.reasons[0]).toContain('may decide it');
      }
    });

    it('reports write without read as WRITE_ONLY', async () => {
      const account = await underAcl(posixOf([posixAce('USER_OBJ', 'w')], { uid: 1001 }));
      expect(account.access).toBe('WRITE_ONLY');
    });
  });
});
