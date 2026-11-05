import { booleanOrNull, NONE_REPORTED, numberOrNull, textOrNull } from '@/tools/common';

/**
 * What a task deletes each time it runs, for the plans that enable, reschedule
 * or run one, so every such plan states it in the same words.
 *
 * These tools are `reversible` (they trigger what an operator configured), which
 * under-warns a host, so the deletion is also the step's `caution`. A setting
 * that cannot be read is stated as not established, with a caution, never
 * given the harmless reading.
 */

/** The run being started, or every run the task will make. */
export type RunScope = 'this run' | 'each run';

export interface TaskEffect {
  /** Sentences for the step's `description`. */
  account: string;
  /** The step's `caution`; absent where the task, as read, deletes nothing. */
  caution?: string;
}

function capitalised(scope: RunScope): string {
  return scope === 'this run' ? 'This run' : 'Each run';
}

function storedValue(value: string | null): string {
  return value === null ? NONE_REPORTED : `"${value}"`;
}

function transferEnds(direction: string | null): { source: string; destination: string } {
  if (direction === 'PUSH') return { source: 'this system', destination: 'the remote end' };
  if (direction === 'PULL') return { source: 'the remote end', destination: 'this system' };
  return { source: 'the source', destination: 'the destination' };
}

const TRANSFER_MODE_EFFECT: Record<string, string> = {
  COPY: 'new and changed files are copied to the destination, and nothing is deleted at either end.',
  SYNC:
    'the destination is made to match the source, so anything at the destination that is ' +
    'not at the source IS DELETED.',
  MOVE: 'files are copied to the destination and are then DELETED FROM THE SOURCE.',
};

/** Must agree with `cloudsync_tasks_list`'s reading of `direction`. */
const TRANSFER_ENDS =
  'On a PUSH this system is the source and the remote the destination; on a PULL it is the ' +
  'other way round.';

function at(end: string): string {
  return end === 'this system' ? `on ${end}` : `at ${end}`;
}

function mirrorCaution(direction: string | null): string {
  const { source, destination } = transferEnds(direction);
  return `Deletes files ${at(destination)} that are not ${at(source)}`;
}

function transferModeCaution(mode: string, direction: string | null): string | undefined {
  if (mode === 'SYNC') return mirrorCaution(direction);
  if (mode === 'MOVE') {
    const { source, destination } = transferEnds(direction);
    return `Deletes files ${at(source)} once they are copied to ${destination}`;
  }
  return undefined;
}

/** `Object.hasOwn`, not `in`, which would accept `'constructor'`. */
function knownMode(mode: string | null): mode is string {
  return mode !== null && Object.hasOwn(TRANSFER_MODE_EFFECT, mode);
}

function transferModeSentence(mode: string | null, scope: RunScope): string {
  if (knownMode(mode)) return `Transfer mode ${mode}: ${TRANSFER_MODE_EFFECT[mode]} ${TRANSFER_ENDS}`;
  return (
    `Transfer mode ${storedValue(mode)}: whether ${scope} DELETES anything, at either end, is ` +
    "not established here — read the task's transfer mode before approving."
  );
}

export function cloudSyncEffect(task: Record<string, unknown>, scope: RunScope): TaskEffect {
  const mode = textOrNull(task['transfer_mode']);
  return {
    account: transferModeSentence(mode, scope),
    caution: knownMode(mode)
      ? transferModeCaution(mode, textOrNull(task['direction']))
      : `Whether ${scope} deletes files, at either end, is not established`,
  };
}

/**
 * The remote end is not named: an SSH task can keep its host in a keychain
 * credential this catalog does not read, so a host stated from the task alone
 * could be the wrong one.
 */
export function rsyncEffect(task: Record<string, unknown>, scope: RunScope): TaskEffect {
  const ends =
    'On a PUSH this system\'s path is the source and the remote end the destination; on a PULL ' +
    'it is the other way round, and `automated_tasks_list` reports the remote end the task records.';
  const deletes = booleanOrNull(task['delete']);
  if (deletes === null) {
    return {
      account:
        `Whether its delete option is on could not be read, so whether ${scope} DELETES files at ` +
        `the destination that are not at the source is NOT established. ${ends}`,
      caution: `Whether ${scope} deletes files at the destination is not established`,
    };
  }
  if (!deletes) {
    return {
      account:
        `Its delete option is off: ${scope} deletes nothing at the destination, and overwrites ` +
        `files there that differ from the source. ${ends}`,
    };
  }
  return {
    account:
      `Its delete option is ON: ${scope} DELETES anything at the destination that is not at the ` +
      `source. ${ends}`,
    caution: mirrorCaution(textOrNull(task['direction'])),
  };
}

/**
 * Every arm says "can", not "will": which snapshots go depends on what the
 * destination holds, which is not read.
 */
function replicationRetention(
  task: Record<string, unknown>,
  scope: RunScope,
): { sentence: string; destroys: boolean | null } {
  const policy = textOrNull(task['retention_policy']);
  switch (policy) {
    case 'SOURCE':
      return {
        sentence:
          'Its retention policy is `SOURCE`: snapshots at the destination that no longer exist ' +
          `at the source CAN BE DESTROYED by ${scope}.`,
        destroys: true,
      };
    case 'CUSTOM': {
      const value = numberOrNull(task['lifetime_value']);
      const unit = textOrNull(task['lifetime_unit']);
      const lifetime =
        value === null || unit === null
          ? 'with a lifetime this tool could not read: snapshots at the destination CAN BE ' +
            `DESTROYED by ${scope}, and how old they must be is not established here.`
          : `${value} ${unit}: snapshots at the destination older than that CAN BE DESTROYED ` +
            `by ${scope}.`;
      return {
        sentence:
          `Its retention policy is \`CUSTOM\`, ${lifetime} Any per-schedule lifetimes the task ` +
          'also records are not read here.',
        destroys: true,
      };
    }
    case 'NONE':
      return {
        sentence: `Its retention policy is \`NONE\`, so ${scope} applies no retention at the destination.`,
        destroys: false,
      };
    default:
      return {
        sentence:
          `${
            policy === null
              ? 'Its retention policy could not be read'
              : `Its retention policy is \`${policy}\`, which this tool does not recognise`
          }, so whether ${scope} destroys snapshots at the destination is NOT established — ` +
          'which is not the same as it destroying none.',
        destroys: null,
      };
  }
}

function fromScratchSentence(allowed: boolean | null): string {
  if (allowed === null) {
    return (
      'Whether it may replicate from scratch — destroying every snapshot at the destination ' +
      'where none is in common with the source — could not be read, so that is NOT ruled out.'
    );
  }
  return allowed
    ? 'It ALLOWS REPLICATION FROM SCRATCH: where the destination holds snapshots but none in ' +
        'common with the source, the run DESTROYS EVERY SNAPSHOT AT THE DESTINATION and sends ' +
        'the data again in full.'
    : 'It does not allow replication from scratch, so it does not destroy the destination\'s ' +
        'snapshots to start over.';
}

/** One text, so an edit cannot keep the warnings and drop the statement of their source. */
const REPLICATION_EFFECTS_SOURCE =
  'THAT ACCOUNT OF WHAT A RUN CAN DESTROY IS READ FROM THE TRUENAS IMPLEMENTATION and is not ' +
  'something this catalog can check. THIS PLAN DOES NOT SAY WHICH SNAPSHOTS WILL BE DESTROYED, ' +
  'and nothing here reads the destination to work it out.';

function replicationCaution(
  destroys: boolean | null,
  fromScratch: boolean | null,
  scope: RunScope,
): string | undefined {
  if (fromScratch === true) {
    return 'Can destroy every snapshot at the destination where it shares none with the source';
  }
  if (destroys === true) return 'Can destroy snapshots at the destination under its retention policy';
  if (destroys === null || fromScratch === null) {
    return `Whether ${scope} destroys snapshots at the destination is not established`;
  }
  return undefined;
}

export function replicationEffect(task: Record<string, unknown>, scope: RunScope): TaskEffect {
  const retention = replicationRetention(task, scope);
  const fromScratch = booleanOrNull(task['allow_from_scratch']);
  return {
    account: `${retention.sentence} ${fromScratchSentence(fromScratch)} ${REPLICATION_EFFECTS_SOURCE}`,
    caution: replicationCaution(retention.destroys, fromScratch, scope),
  };
}

/** This task's expired snapshots are destroyed by the system-wide retention pass that ends every run. */
export function periodicSnapshotEffect(task: Record<string, unknown>, scope: RunScope): TaskEffect {
  const value = numberOrNull(task['lifetime_value']);
  const unit = textOrNull(task['lifetime_unit']);
  const pass = `${capitalised(scope)} ends in the system-wide retention pass \`snapshot_task_run\` describes.`;
  if (value === null || unit === null) {
    return {
      account:
        "Its retention could not be read here, so how long its snapshots are kept before they ARE " +
        `DESTROYED is NOT established. ${pass}`,
      caution: 'How long its snapshots are kept before they are destroyed is not established',
    };
  }
  return {
    account: `Its retention is ${value} ${unit}: its snapshots ARE DESTROYED once they are that old. ${pass}`,
    caution: `Destroys its snapshots once they are older than ${value} ${unit}`,
  };
}

/** After each backup the task prunes its repository to `keep_last` snapshots (read from the TrueNAS source). */
export function cloudBackupEffect(task: Record<string, unknown>, scope: RunScope): TaskEffect {
  const keep = numberOrNull(task['keep_last']);
  if (keep === null) {
    return {
      account:
        'How many backups it keeps could not be read, so whether ' +
        `${scope} DELETES older backups from the remote repository is NOT established.`,
      caution: `Whether ${scope} deletes older backups from the remote repository is not established`,
    };
  }
  return {
    account:
      `It keeps the newest ${keep} backups: ${scope} DELETES older ones from the remote ` +
      'repository (read from the TrueNAS implementation).',
    caution: `Deletes backups in the remote repository beyond the newest ${keep}`,
  };
}

function notRepeated(what: 'command' | 'script path'): string {
  return (
    `The ${what} is not repeated here, because it is whatever an operator typed and can ` +
    'contain a secret; the web UI shows it.'
  );
}

/**
 * The command is never quoted: operator-typed text can hold an inlined
 * credential, and a plan reaches the model and the transcript.
 */
export function cronEffect(row: Record<string, unknown>, scope: RunScope): TaskEffect {
  const user = storedValue(textOrNull(row['user']));
  const caution = `Runs an operator's command as user ${user}, which can change or delete anything that user can`;
  if (textOrNull(row['command']) === null) {
    return {
      account: `The command it runs as user ${user} could not be read, so what ${scope} changes or deletes is NOT established.`,
      caution,
    };
  }
  return {
    account:
      `It runs an operator's command as user ${user}; whatever that command changes or deletes, ` +
      `${scope} changes or deletes, and this catalog does not read what it does. ${notRepeated('command')}`,
    caution,
  };
}

/** Neither the command nor the script path is quoted, for {@link cronEffect}'s reason. */
export function initShutdownEffect(row: Record<string, unknown>, scope: RunScope): TaskEffect {
  const type = textOrNull(row['type']);
  const field = type === 'COMMAND' ? 'command' : type === 'SCRIPT' ? 'script' : null;
  const caution = "Runs an operator's command or script, which can change or delete data";
  if (field === null || textOrNull(row[field]) === null) {
    return {
      account:
        `What it runs could not be read (type ${storedValue(type)}), so what ${scope} changes or ` +
        'deletes is NOT established.',
      caution,
    };
  }
  const runs =
    field === 'command'
      ? `It runs an operator's command; whatever that changes or deletes, ${scope} changes or ` +
        `deletes, and this catalog does not read what it does. ${notRepeated('command')}`
      : `It runs an operator's script; whatever that changes or deletes, ${scope} changes or ` +
        `deletes, and this catalog does not read its contents. ${notRepeated('script path')}`;
  return { account: runs, caution };
}
