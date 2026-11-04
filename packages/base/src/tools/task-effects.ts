import { booleanOrNull, NONE_REPORTED, numberOrNull, textOrNull } from '@/tools/common';

/**
 * What a task does to data every time it runs, for the plans that enable,
 * reschedule or run one (truenas-mcp#71). Not a family: the switching and
 * scheduling tools in `tasks.ts` and the run tools in `tasks.ts` and
 * `replication.ts` all read through it, so the account of a task's deletions is
 * written once and every plan that re-arms the task states it in the same words.
 *
 * Every tool using it is `reversible`, because it triggers what an operator
 * configured rather than authoring a destruction of its own (see
 * `Destructiveness`). That field alone under-warns a host, so the deletion is
 * also the plan step's `caution`, which is what an approval card shows.
 *
 * A setting this module cannot read is stated as not established and gets a
 * caution saying so, never the harmless reading: an approver told nothing about
 * deletion reads the silence as "nothing is deleted".
 */

/** Which runs a sentence is about: the one being started, or every one the task will make. */
export type RunScope = 'this run' | 'each run';

/** What a plan says about the deletions, and the approval card's one line where there are any. */
export interface TaskEffect {
  /** Sentences for the step's `description`. */
  account: string;
  /** The step's `caution`; absent where the task, as read, deletes nothing. */
  caution?: string;
}

/** `this run` as the start of a sentence. */
function capitalised(scope: RunScope): string {
  return scope === 'this run' ? 'This run' : 'Each run';
}

/** A setting the task stores, quoted, or the stated absence of one. */
function storedValue(value: string | null): string {
  return value === null ? NONE_REPORTED : `"${value}"`;
}

/** Source and destination for a task whose `direction` is PUSH or PULL, in the approval card's words. */
function transferEnds(direction: string | null): { source: string; destination: string } {
  if (direction === 'PUSH') return { source: 'this system', destination: 'the remote end' };
  if (direction === 'PULL') return { source: 'the remote end', destination: 'this system' };
  return { source: 'the source', destination: 'the destination' };
}

/**
 * What each cloud sync transfer mode does to the data, in the plan's own words.
 *
 * `transfer_mode` is declared REQUIRED on the pinned cloud sync entity and it
 * decides whether a run deletes anything: `COPY` deletes nothing, `SYNC` makes
 * the destination match the source and so removes whatever is not at the
 * source, and `MOVE` removes the source once the copy has landed. A plan that
 * said "this copies data" for all three would hide a deletion behind the word
 * the tool's name uses.
 */
const TRANSFER_MODE_EFFECT: Record<string, string> = {
  COPY: 'new and changed files are copied to the destination, and nothing is deleted at either end.',
  SYNC:
    'the destination is made to match the source, so anything at the destination that is ' +
    'not at the source IS DELETED.',
  MOVE: 'files are copied to the destination and are then DELETED FROM THE SOURCE.',
};

/**
 * Which end is which, since every sentence above is written in terms of source
 * and destination. `cloudsync_tasks_list`'s own reading of `direction`,
 * restated rather than re-derived.
 */
const TRANSFER_ENDS =
  'On a PUSH this system is the source and the remote the destination; on a PULL it is the ' +
  'other way round.';

/** Where an end is, as a phrase: "on this system", "at the remote end". */
function at(end: string): string {
  return end === 'this system' ? `on ${end}` : `at ${end}`;
}

/** The card's line for a transfer that deletes whatever at the destination is not at the source. */
function mirrorCaution(direction: string | null): string {
  const { source, destination } = transferEnds(direction);
  return `Deletes files ${at(destination)} that are not ${at(source)}`;
}

/** The approval card's line for a cloud sync mode, or undefined for `COPY`. */
function transferModeCaution(mode: string, direction: string | null): string | undefined {
  if (mode === 'SYNC') return mirrorCaution(direction);
  if (mode === 'MOVE') {
    const { source, destination } = transferEnds(direction);
    return `Deletes files ${at(source)} once they are copied to ${destination}`;
  }
  return undefined;
}

/** Whether `mode` is one {@link TRANSFER_MODE_EFFECT} accounts for; `Object.hasOwn`, not `in`, which walks the prototype (#101). */
function knownMode(mode: string | null): mode is string {
  return mode !== null && Object.hasOwn(TRANSFER_MODE_EFFECT, mode);
}

/**
 * The effect sentence for a transfer mode, or the statement that the effect was
 * not established. A mode this cannot read is said to be exactly that and NOT
 * defaulted to the harmless one.
 */
function transferModeSentence(mode: string | null, scope: RunScope): string {
  if (knownMode(mode)) return `Transfer mode ${mode}: ${TRANSFER_MODE_EFFECT[mode]} ${TRANSFER_ENDS}`;
  return (
    `Transfer mode ${storedValue(mode)}: whether ${scope} DELETES anything, at either end, is ` +
    "not established here — read the task's transfer mode before approving."
  );
}

/** A cloud sync task's transfer mode and what it deletes. */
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
 * An rsync task's delete option. `delete` makes rsync remove whatever at the
 * destination is not at the source; without it files there are still
 * overwritten where they differ, and nothing is removed.
 *
 * The remote end is not named: an SSH task can keep its host inside a keychain
 * credential this catalog does not read, so a host stated from the task alone
 * could be the wrong one (#97). `automated_tasks_list` reports what the task
 * itself records.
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
 * What a replication task's retention lets a run destroy at the destination,
 * and whether that was established.
 *
 * Every arm says "can", not "will": which snapshots go depends on what the
 * destination holds, which this does not read. A policy that could not be
 * read, or one this does not know, is stated as not established — never as
 * `NONE`, which is the one reading that costs data.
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

/**
 * The second way a run destroys data at the destination, separate from
 * retention: starting over where the two ends share no snapshot.
 */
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

/**
 * Where the replication account comes from, and what the plan does not do. One
 * text, so no later edit can keep the warnings and drop the statement of their
 * source.
 */
const REPLICATION_EFFECTS_SOURCE =
  'THAT ACCOUNT OF WHAT A RUN CAN DESTROY IS READ FROM THE TRUENAS IMPLEMENTATION and is not ' +
  'something this catalog can check. THIS PLAN DOES NOT SAY WHICH SNAPSHOTS WILL BE DESTROYED, ' +
  'and nothing here reads the destination to work it out.';

/** The approval card's line for a replication task, from the two ways a run destroys. */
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

/** A replication task's retention and from-scratch settings and what they destroy at the destination. */
export function replicationEffect(task: Record<string, unknown>, scope: RunScope): TaskEffect {
  const retention = replicationRetention(task, scope);
  const fromScratch = booleanOrNull(task['allow_from_scratch']);
  return {
    account: `${retention.sentence} ${fromScratchSentence(fromScratch)} ${REPLICATION_EFFECTS_SOURCE}`,
    caution: replicationCaution(retention.destroys, fromScratch, scope),
  };
}

/**
 * A periodic snapshot task's own retention. Every scheduled run ends in the
 * system-wide retention pass `snapshot_task_run` describes, which is where this
 * task's expired snapshots are destroyed.
 */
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

/**
 * A cloud backup task's `keep_last`: after each backup the task prunes its
 * repository down to that many snapshots (read from the TrueNAS implementation).
 */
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

/** Why a plan quotes no command or script path, and where a person finds it. */
function notRepeated(what: 'command' | 'script path'): string {
  return (
    `The ${what} is not repeated here, because it is whatever an operator typed and can ` +
    'contain a secret; the web UI shows it.'
  );
}

/**
 * What a cron job runs, without the command. The command is whatever the
 * operator typed and can hold a credential someone inlined, and a plan reaches
 * the approval dialog, the model and the transcript, so #121's rule stands: the
 * plan says a command runs, as which user, and that the web UI shows it.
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

/**
 * What an init/shutdown entry runs: its `command` where `type` is `COMMAND`,
 * the path in `script` where it is `SCRIPT`. Neither is quoted, for
 * {@link cronEffect}'s reason, and a script's contents are not read.
 */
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
