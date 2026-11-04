import { describe, expect, it } from 'vitest';
import {
  cloudBackupEffect,
  cloudSyncEffect,
  cronEffect,
  initShutdownEffect,
  periodicSnapshotEffect,
  replicationEffect,
  rsyncEffect,
} from '@/tools/task-effects';

/**
 * The readings every plan that enables, reschedules or runs a task shares
 * (truenas-mcp#71). The tools' own specs cover the ordinary case of each; these
 * cover the settings that could not be read, and which way each warns.
 */

describe('cloudSyncEffect', () => {
  it('warns of nothing for COPY, which deletes nothing', () => {
    const effect = cloudSyncEffect({ transfer_mode: 'COPY', direction: 'PUSH' }, 'this run');
    expect(effect.account).toContain('nothing is deleted at either end');
    expect(effect.caution).toBeUndefined();
  });

  it('names which end a SYNC deletes at, by direction', () => {
    expect(cloudSyncEffect({ transfer_mode: 'SYNC', direction: 'PULL' }, 'each run').caution).toBe(
      'Deletes files on this system that are not at the remote end',
    );
    expect(cloudSyncEffect({ transfer_mode: 'SYNC' }, 'each run').caution).toBe(
      'Deletes files at the destination that are not at the source',
    );
  });

  it('names which end a MOVE deletes at, by direction', () => {
    expect(cloudSyncEffect({ transfer_mode: 'MOVE', direction: 'PUSH' }, 'this run').caution).toBe(
      'Deletes files on this system once they are copied to the remote end',
    );
  });

  it('states a mode it cannot read, or does not know, as not established and warns of it', () => {
    for (const mode of [undefined, '', 'constructor', 'MIRROR']) {
      const effect = cloudSyncEffect({ transfer_mode: mode }, 'each run');
      expect(effect.account).toContain('whether each run DELETES anything, at either end, is not established');
      expect(effect.caution).toBe('Whether each run deletes files, at either end, is not established');
    }
    expect(cloudSyncEffect({}, 'this run').account).toContain('Transfer mode (the system reported none)');
  });
});

describe('rsyncEffect', () => {
  it('says the delete option is off, and that files are still overwritten, with no caution', () => {
    const effect = rsyncEffect({ delete: false, direction: 'PUSH' }, 'each run');
    expect(effect.account).toContain('Its delete option is off: each run deletes nothing at the destination');
    expect(effect.account).toContain('overwrites files there that differ from the source');
    expect(effect.caution).toBeUndefined();
  });

  it('names the end a delete removes from on a PULL', () => {
    expect(rsyncEffect({ delete: true, direction: 'PULL' }, 'each run').caution).toBe(
      'Deletes files on this system that are not at the remote end',
    );
  });

  it('states an unreadable delete option as not established and warns of it', () => {
    const effect = rsyncEffect({ delete: 'yes' }, 'each run');
    expect(effect.account).toContain('Whether its delete option is on could not be read');
    expect(effect.caution).toBe('Whether each run deletes files at the destination is not established');
  });
});

describe('replicationEffect', () => {
  it('warns of nothing for NONE retention without from-scratch', () => {
    const effect = replicationEffect({ retention_policy: 'NONE', allow_from_scratch: false }, 'this run');
    expect(effect.account).toContain('so this run applies no retention at the destination');
    expect(effect.account).toContain('does not allow replication from scratch');
    expect(effect.caution).toBeUndefined();
  });

  it('states a CUSTOM lifetime, or that it could not be read', () => {
    const read = replicationEffect(
      { retention_policy: 'CUSTOM', lifetime_value: 2, lifetime_unit: 'WEEK', allow_from_scratch: false },
      'each run',
    );
    expect(read.account).toContain('2 WEEK: snapshots at the destination older than that CAN BE DESTROYED by each run');
    expect(read.caution).toBe('Can destroy snapshots at the destination under its retention policy');
    const unread = replicationEffect({ retention_policy: 'CUSTOM', allow_from_scratch: false }, 'each run');
    expect(unread.account).toContain('with a lifetime this tool could not read');
  });

  it('states a policy it cannot read, or does not know, as not established and warns of it', () => {
    for (const policy of [null, 'KEEP_ALL']) {
      const effect = replicationEffect({ retention_policy: policy, allow_from_scratch: false }, 'each run');
      expect(effect.account).toContain('whether each run destroys snapshots at the destination is NOT established');
      expect(effect.caution).toBe('Whether each run destroys snapshots at the destination is not established');
    }
  });

  it('does not rule out from-scratch where it could not be read', () => {
    const effect = replicationEffect({ retention_policy: 'NONE' }, 'this run');
    expect(effect.account).toContain('could not be read, so that is NOT ruled out');
    expect(effect.caution).toBe('Whether this run destroys snapshots at the destination is not established');
  });

  it('states where the account comes from', () => {
    expect(replicationEffect({}, 'this run').account).toContain('READ FROM THE TRUENAS IMPLEMENTATION');
  });
});

describe('periodicSnapshotEffect', () => {
  it('states a retention it cannot read as not established and warns of it', () => {
    const effect = periodicSnapshotEffect({ lifetime_value: 2 }, 'each run');
    expect(effect.account).toContain('Its retention could not be read here');
    expect(effect.account).toContain('Each run ends in the system-wide retention pass');
    expect(effect.caution).toBe('How long its snapshots are kept before they are destroyed is not established');
  });

  it('starts its sentence about the retention pass in the scope it was given', () => {
    expect(periodicSnapshotEffect({}, 'this run').account).toContain('This run ends in');
  });
});

describe('cloudBackupEffect', () => {
  it('states a keep_last it cannot read as not established and warns of it', () => {
    const effect = cloudBackupEffect({ keep_last: '7' }, 'each run');
    expect(effect.account).toContain('How many backups it keeps could not be read');
    expect(effect.caution).toBe('Whether each run deletes older backups from the remote repository is not established');
  });
});

describe('cronEffect', () => {
  it('says the command was not read rather than leaving it out', () => {
    const effect = cronEffect({ command: '', user: null }, 'each run');
    expect(effect.account).toContain(
      'The command it runs as user (the system reported none) could not be read',
    );
    expect(effect.caution).toContain('Runs an operator\'s command as user (the system reported none)');
  });

  it('never quotes the command, which can hold an inlined secret (#121)', () => {
    const effect = cronEffect({ command: 'curl -u admin:hunter2 x', user: 'root' }, 'each run');
    expect(JSON.stringify(effect)).not.toContain('hunter2');
    expect(effect.account).toContain('The command is not repeated here');
    expect(effect.account).toContain('the web UI shows it');
  });
});

describe('initShutdownEffect', () => {
  it('quotes neither the command nor the script path, whichever type the entry is (#121)', () => {
    const both = { command: 'echo hunter2', script: '/mnt/tank/hi.sh' };
    for (const type of ['COMMAND', 'SCRIPT']) {
      const text = JSON.stringify(initShutdownEffect({ ...both, type }, 'each run'));
      expect(text).not.toContain('hunter2');
      expect(text).not.toContain('hi.sh');
    }
  });

  it('says what it runs was not read where the field its type names is empty', () => {
    const effect = initShutdownEffect({ type: 'SCRIPT', command: 'echo hi', script: null }, 'each run');
    expect(effect.account).toContain('What it runs could not be read (type "SCRIPT")');
  });
});
