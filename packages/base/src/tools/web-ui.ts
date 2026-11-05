/**
 * Where in the TrueNAS web UI a person does a step this catalog will not do
 * because it needs a password or other secret (truenas-mcp#38), or sees text
 * this catalog will not return because it can hold one (truenas-mcp#83). Not a family
 * and not exported from `src/index.ts`, like `common.ts`.
 *
 * A step names the page, the path that opens it and the item on it, so an
 * assistant that can link into the web UI goes straight there. The page and
 * the `username` query parameter were read from the web UI's source on
 * `master` (`credentials.routes.ts`, `all-users.component.ts`), and the `/ui/`
 * prefix from the middleware's nginx configuration (`nginx.conf.mako`), not checked
 * against a live system, and an earlier release may lay them out differently.
 * Nothing here takes, asks for or returns the secret itself.
 */

/** One step a person does in the web UI, and where. */
export interface WebUiStep {
  /** The page as its menu names it, e.g. "Credentials > Users". */
  page: string;
  /** The path on the system that opens the page, selecting the item where the page can. */
  path: string;
  /** The account or item the step is about, as this catalog names it. */
  item: string;
  /** What the person does there. */
  action: string;
}

/** Why a page and path may not match the system, said once wherever a step is. */
export const WEB_UI_SOURCE =
  "(the page and path are read from TrueNAS's current source; an earlier TrueNAS release may lay them out " +
  'differently)';

const USERS_PAGE = 'Credentials > Users';
/** The web UI is served under `/ui/`, so a route's path on the system carries that prefix. */
const USERS_PATH = '/ui/credentials/users';

/**
 * An account as a step names it: by username, which the users page selects on,
 * or by record id where that is all a refusal has, or not at all.
 */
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

/** Setting an account's password, or giving it an SSH public key instead. */
export function passwordStep(account: AccountRef): WebUiStep {
  return {
    page: USERS_PAGE,
    ...accountItem(account),
    action: `edit it and ${SET_PASSWORD}, or add a key under "SSH Public Keys", then save`,
  };
}

/** Setting an account's password and turning its SMB access on, the step SMB needs. */
export function smbAccessStep(account: AccountRef): WebUiStep {
  return {
    page: USERS_PAGE,
    ...accountItem(account),
    action: `edit it, ${SET_PASSWORD} and tick "SMB Access" under Allow Access, then save`,
  };
}

/**
 * Installing a catalog app through the web UI's install form, the step where
 * the form needs a secret or a field `app_install` does not fill
 * (truenas-mcp#40). The route was read from the web UI's `apps.routes.ts` on
 * `master`; `title` is the catalog's name for the app.
 */
export function appInstallStep(train: string, app: string, title: string, action: string): WebUiStep {
  return {
    page: 'the install form under Apps > Discover Apps',
    path: `/ui/apps/available/${encodeURIComponent(train)}/${encodeURIComponent(app)}/install`,
    item: `the app "${title}"`,
    action,
  };
}

/**
 * Giving an account access to a folder in the web UI's ACL editor, the step
 * `app_install` names where it will not grant access itself (truenas-mcp#52).
 * The route and its `path` query parameter were read from the web UI's
 * `datasets.routes.ts` and `dataset-acl-editor.component.ts` on `master`.
 */
export function folderAclStep(path: string, action: string): WebUiStep {
  return {
    page: 'Datasets > Edit ACL',
    path: `/ui/datasets/acl/edit?path=${encodeURIComponent(path)}`,
    item: `the folder "${path}"`,
    action,
  };
}

/**
 * The same where the folder's ACLs are switched off, so its Unix permissions
 * decide. That editor's route is keyed by dataset, which a folder's path does
 * not name, so the step opens the datasets page and names the card.
 */
export function folderPermissionsStep(path: string, action: string): WebUiStep {
  return {
    page: 'Datasets, then the Permissions card of the dataset holding the folder, and Edit',
    path: '/ui/datasets',
    item: `the folder "${path}"`,
    action,
  };
}

/**
 * An entry as a step names it: by its label and id, by whichever of the two
 * could be read, or as unidentified. The task pages select nothing by query
 * parameter, so the label is what a person finds the row by.
 */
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

/**
 * Seeing a cron job's command, which `automated_tasks_list` does not return
 * because it can hold an inlined secret (truenas-mcp#83). The route and the
 * list's command column were read from the web UI's `system.routes.ts` and
 * `cron-list.component.ts` on `master`.
 */
export function cronJobStep(description: string | null, id: number | null): WebUiStep {
  return {
    page: 'System > Advanced Settings > Cron Jobs',
    path: '/ui/system/cron',
    item: taskItem('cron job', 'a', 'description', description, id),
    action: 'find it in the list and open Edit, which shows the command it runs',
  };
}

/**
 * The same for an init/shutdown entry's command or script path, from
 * `system.routes.ts` and `init-shutdown-list.component.ts` on `master`.
 */
export function initShutdownStep(comment: string | null, id: number | null): WebUiStep {
  return {
    page: 'System > Advanced Settings > Init/Shutdown Scripts',
    path: '/ui/system/initshutdown',
    item: taskItem('init/shutdown entry', 'an', 'comment', comment, id),
    action: 'find it in the list and open Edit, which shows the command or script path it runs',
  };
}

/**
 * Seeing the UPS shutdown command, which `ups_config` does not return because
 * it can hold an inlined secret (truenas-mcp#89). Unlike the steps above, the
 * page and path were NOT read from the web UI's source, so `ups_config`'s
 * description marks them unconfirmed and this step is not for `webUiSentence`,
 * whose wording says they were.
 */
export function upsStep(): WebUiStep {
  return {
    page: 'System > Services',
    path: '/ui/system/services',
    item: 'the UPS service',
    action: 'open the edit action on its row, which shows the shutdown command',
  };
}

/** A step as one sentence, for a plan or an error. */
export function webUiSentence(step: WebUiStep): string {
  return `In the TrueNAS web UI, open ${step.page} (${step.path}) and, for ${step.item}, ${step.action} ${WEB_UI_SOURCE}.`;
}
