/**
 * Where in the TrueNAS web UI a person does a step that needs a secret, or sees
 * text this catalog will not return because it can hold one. Internal; not a
 * family. Pages, paths and query parameters were read from the web UI's source
 * on `master` and the `/ui/` prefix from the middleware's `nginx.conf.mako`,
 * not checked against a live system. Nothing here handles the secret itself.
 */

/** One step a person does in the web UI, and where. */
export interface WebUiStep {
  /** The page as its menu names it, e.g. "Credentials > Users". */
  page: string;
  /** The path on the system that opens the page, selecting the item where the page can. */
  path: string;
  item: string;
  action: string;
}

export const WEB_UI_SOURCE =
  "(the page and path are read from TrueNAS's current source; an earlier TrueNAS release may lay them out " +
  'differently)';

const USERS_PAGE = 'Credentials > Users';
/** The web UI's own routes start at `/`; the system serves it under `/ui/`. */
const USERS_PATH = '/ui/credentials/users';

/** By username (which the users page selects on), by record id, or unknown. */
export type AccountRef = string | { id: number } | null;

function accountItem(account: AccountRef): Pick<WebUiStep, 'path' | 'item'> {
  if (account === null) return { path: USERS_PATH, item: 'the account, selected in the list' };
  if (typeof account === 'string') {
    return { path: `${USERS_PATH}?username=${encodeURIComponent(account)}`, item: `the account "${account}"` };
  }
  return {
    path: USERS_PATH,
    item:
      `the account with id ${account.id} (adding "?username=" and the username \`users_list\` reports for it ` +
      'to the path selects it)',
  };
}

const SET_PASSWORD = 'set a password under Authentication ("Password", or "Change Password" on an existing account)';

export function passwordStep(account: AccountRef): WebUiStep {
  return {
    page: USERS_PAGE,
    ...accountItem(account),
    action: `edit it and ${SET_PASSWORD}, or add a key under "SSH Public Keys", then save`,
  };
}

export function smbAccessStep(account: AccountRef): WebUiStep {
  return {
    page: USERS_PAGE,
    ...accountItem(account),
    action: `edit it, ${SET_PASSWORD} and tick "SMB Access" under Allow Access, then save`,
  };
}

/** The install form, for a secret or field `app_install` does not fill. Route from `apps.routes.ts`. */
export function appInstallStep(train: string, app: string, title: string, action: string): WebUiStep {
  return {
    page: 'the install form under Apps > Discover Apps',
    path: `/ui/apps/available/${encodeURIComponent(train)}/${encodeURIComponent(app)}/install`,
    item: `the app "${title}"`,
    action,
  };
}

/** The ACL editor. Route and `path` parameter from `datasets.routes.ts`, `dataset-acl-editor.component.ts`. */
export function folderAclStep(path: string, action: string): WebUiStep {
  return {
    page: 'Datasets > Edit ACL',
    path: `/ui/datasets/acl/edit?path=${encodeURIComponent(path)}`,
    item: `the folder "${path}"`,
    action,
  };
}

/**
 * For a folder whose ACLs are off. That editor's route is keyed by dataset,
 * which a folder's path does not name, so the step opens the datasets page.
 */
export function folderPermissionsStep(path: string, action: string): WebUiStep {
  return {
    page: 'Datasets, then the Permissions card of the dataset holding the folder, and Edit',
    path: '/ui/datasets',
    item: `the folder "${path}"`,
    action,
  };
}

/** The task pages select nothing by query parameter, so the label is how a person finds the row. */
function taskItem(
  noun: string,
  article: 'a' | 'an',
  labelName: string,
  label: string | null,
  id: number | null,
): string {
  if (label !== null) {
    return `the ${noun} "${label}" (${id === null ? 'its id could not be read' : `id ${id}`})`;
  }
  if (id !== null) return `the ${noun} with id ${id} (it has no ${labelName})`;
  return `${article} ${noun} whose id and ${labelName} could not be read`;
}

/** A cron job's command, withheld because it can hold an inlined secret. From `cron-list.component.ts`. */
export function cronJobStep(description: string | null, id: number | null): WebUiStep {
  return {
    page: 'System > Advanced Settings > Cron Jobs',
    path: '/ui/system/cron',
    item: taskItem('cron job', 'a', 'description', description, id),
    action: 'find it in the list and open Edit, which shows the command it runs',
  };
}

/** The same for an init/shutdown entry, from `init-shutdown-list.component.ts`. */
export function initShutdownStep(comment: string | null, id: number | null): WebUiStep {
  return {
    page: 'System > Advanced Settings > Init/Shutdown Scripts',
    path: '/ui/system/initshutdown',
    item: taskItem('init/shutdown entry', 'an', 'comment', comment, id),
    action: 'find it in the list and open Edit, which shows the command or script path it runs',
  };
}

/**
 * A replication task's "Run Automatically" (`auto`), which TrueNAS requires
 * before it takes a schedule. From `data-protection.routes.ts` and the form's
 * `schedule-section.component.html`.
 */
export function replicationAutoStep(name: string | null, id: number | null): WebUiStep {
  return {
    page: 'Data Protection > Replication Tasks',
    path: '/ui/data-protection/replication',
    item: taskItem('replication task', 'a', 'name', name, id),
    action: 'find it in the list, open Edit and tick "Run Automatically" under Replication Schedule, then save',
  };
}

/**
 * The UPS shutdown command. This page and path were NOT read from the web UI's
 * source, so do not pass this step to `webUiSentence`, whose wording says so.
 */
export function upsStep(): WebUiStep {
  return {
    page: 'System > Services',
    path: '/ui/system/services',
    item: 'the UPS service',
    action: 'open the edit action on its row, which shows the shutdown command',
  };
}

export function webUiSentence(step: WebUiStep): string {
  return `In the TrueNAS web UI, open ${step.page} (${step.path}) and, for ${step.item}, ${step.action} ${WEB_UI_SOURCE}.`;
}
