import { randomBytes } from 'node:crypto';
import { createTrueNasClient, type DefaultApiDirectory, type TrueNasApiClient } from '@truenas/api-client';
import { firstValueFrom, lastValueFrom } from 'rxjs';
import { apps, containers, looseApi, sshAccess } from './admin-apps';
import { iscsi, nvmeof } from './admin-block';
import { boot, bootEnvironments, poolDevices, replication } from './admin-disruptive';
import { alerts, certificates, cloudSync, enclosures, jobs } from './admin-system';
import { automatedTasks, scrubTasks, services, snapshotTasks } from './admin-tasks';
import { vms } from './admin-vm';
import type { TrueNasTarget } from './environment';
import { retryRateLimited } from './rate-limit';

/**
 * The suite's own connection to the system, through `@truenas/api-client`
 * rather than the server under test: it sets up and tears down what a
 * mutating spec writes, and checks the effect from outside the server.
 * Everything is found by name, so a teardown can remove what a create made
 * even when the create's answer was lost.
 */

export interface UserRow {
  id: number;
  username: string;
  full_name: string;
  /** The primary group's name. */
  group: string | null;
  /** The record ids of the groups beyond the primary one. */
  groups: number[];
  shell: string | null;
  smb: boolean | null;
  password_disabled: boolean | null;
  locked: boolean | null;
  builtin: boolean | null;
  immutable: boolean | null;
}

/** What lets a key log in over ssh and run anything as root without a password. */
export interface SshAccess {
  sshpubkey: string | null;
  sudo_commands_nopasswd: string[];
}

export interface GroupRow {
  id: number;
  gid: number;
  name: string;
  smb: boolean | null;
}

export interface SmbShareRow {
  id: number;
  name: string;
  path: string;
  comment: string | null;
  readonly: boolean | null;
  browsable: boolean | null;
  enabled: boolean | null;
}

export interface NfsShareRow {
  id: number;
  path: string;
  networks: string[];
  ro: boolean | null;
  enabled: boolean | null;
}

export interface DiskRow {
  name: string;
  serial: string;
}

/** One ZFS property of a dataset as the system reports it; `value` and `source` are null where not
 * reported, and `parsed` is passed through as it came. */
export interface PropertyRow {
  value: string | null;
  source: string | null;
  parsed: unknown;
}

/** A path's owner and group by name, null where unresolved, and its permission bits as three octal digits. */
export interface OwnershipRow {
  user: string | null;
  group: string | null;
  mode: string;
}

/** The five cron fields, as a task stores them. */
export interface CronSchedule {
  minute: string;
  hour: string;
  dom: string;
  month: string;
  dow: string;
}

export interface SnapshotTaskRow {
  id: number;
  dataset: string;
  enabled: boolean | null;
  lifetime_value: number | null;
  lifetime_unit: string | null;
  /** The cron fields and the daily window, as stored. */
  schedule: Record<string, unknown> | null;
}

export interface ScrubTaskRow {
  id: number;
  /** The pool's id, which is what a scrub task stores. */
  pool: number;
  enabled: boolean | null;
  threshold: number | null;
  description: string | null;
  schedule: Record<string, unknown> | null;
}

export interface CronJobRow {
  id: number;
  description: string;
  user: string | null;
  enabled: boolean | null;
  schedule: Record<string, unknown> | null;
}

/** A cloud sync, replication or rsync task's switch and schedule, as stored. */
export interface TaskRow {
  id: number;
  enabled: boolean | null;
  /** The cron fields, and for replication the daily window, as stored; null where it stores none. */
  schedule: Record<string, unknown> | null;
}

export interface InitScriptRow {
  id: number;
  comment: string;
  type: string | null;
  when: string | null;
  enabled: boolean | null;
}

export interface ServiceRow {
  service: string;
  state: string | null;
  /** Whether it starts at boot, the middleware's `enable`. */
  enable: boolean | null;
}

export interface AlertRow {
  uuid: string;
  klass: string | null;
  dismissed: boolean | null;
  /** True where dismissing the alert deletes it, so it cannot be restored. */
  oneShot: boolean | null;
}

export interface CertificateRow {
  id: number;
  name: string;
  /** Whether the entry holds a certificate signing request. */
  csr: boolean;
}

export interface JobRow {
  id: number;
  method: string | null;
  state: string | null;
}

/** An enclosure slot that lists a disk, as `enclosure2.query` reports it. */
export interface DiskSlotRow {
  disk: string;
  enclosureId: string;
  slot: number;
  /** `supports_identify_light`, null where not reported. */
  supportsIdentify: boolean | null;
  /** `drive_bay_light_status`: `ON`, `OFF`, or null where not reported. */
  light: string | null;
}

export interface IscsiTargetRow {
  id: number;
  name: string;
  alias: string | null;
  mode: string | null;
  /** Each portal group as stored; null where the list was not one. */
  groups: Record<string, unknown>[] | null;
  auth_networks: string[] | null;
}

export interface NvmeofSubsystemRow {
  id: number;
  name: string;
  subnqn: string | null;
  allow_any_host: boolean | null;
}

/** A virtual machine on the `vm` stack, as `vm.query` stores it. */
export interface VmRow {
  id: number;
  name: string;
  /** The middleware's own state word, as `vms_list` reports it. */
  state: string | null;
  /** The process running the machine; a restarted one has a new one. */
  pid: number | null;
  /** Virtual sockets, as stored; `vms_list` reports their product with cores and threads. */
  vcpus: number | null;
  cores: number | null;
  threads: number | null;
  /** MiB, as stored. */
  memory: number | null;
  cpuMode: string | null;
  cpuModel: string | null;
  autostart: boolean | null;
}

/** A device of a machine on the `vm` stack, as `vm.device.query` stores it. */
export interface VmDeviceRow {
  id: number;
  dtype: string | null;
  order: number | null;
  path: string | null;
}

/** An installed application, as `app.query` reports it. */
export interface AppRow {
  name: string;
  /** The middleware's own state word, as `apps_list` reports it. */
  state: string | null;
  version: string | null;
}

/** A container as `container.query` (TrueNAS 27 and later) stores it. */
export interface ContainerRow {
  id: number;
  name: string;
  state: string | null;
  /** The process running the container; a restarted one has a new one. */
  pid: number | null;
}

/** A boot environment, as `boot.environment.query` lists it; `name` is its `id`. */
export interface BootEnvironmentRow {
  name: string;
  /** The one running now. */
  active: boolean | null;
  /** The one marked for the next boot. */
  activated: boolean | null;
}

/** A device in a pool's topology, found by its disk. */
export interface PoolDeviceRow {
  disk: string;
  guid: string;
  status: string | null;
}

/** The reads capabilities.ts works a system's capabilities out from. Each
 * answers as the middleware did; judging the answer is capabilities.ts's. */
export interface CapabilityReads {
  /** `vm.virtualization_details`. */
  virtualizationDetails(): Promise<unknown>;
  /** `failover.licensed`. */
  failoverLicensed(): Promise<unknown>;
  /** `nvmet.global.config`; rejects where the system has no such method. */
  nvmetGlobalConfig(): Promise<unknown>;
  /** `app.image.dockerhub_rate_limit`, which the system answers by asking Docker Hub. */
  dockerHubRateLimit(): Promise<unknown>;
  /** `container.query`; rejects where the system has no such method, as before TrueNAS 27. */
  containerQuery(): Promise<unknown>;
}

export interface Admin extends CapabilityReads {
  /**
   * Disks that are in no pool, not the boot pool's, listed as unused with no
   * exported pool on them, and reporting a serial, by name; a disk with any of
   * those unread is left out, and a read that fails throws.
   */
  unusedDisks(): Promise<DiskRow[]>;
  poolExists(name: string): Promise<boolean>;
  /** The names of the disks the system reports in the pool. */
  poolDisks(name: string): Promise<string[]>;
  /** Exports the pool with `destroy`, erasing it and its datasets, if it exists. */
  destroyPool(name: string): Promise<void>;
  /** Creates a filesystem dataset by its full name. */
  createDataset(name: string): Promise<void>;
  /** Destroys the dataset with its children and snapshots, if it exists. */
  destroyDataset(name: string): Promise<void>;
  datasetExists(name: string): Promise<boolean>;
  /** The dataset's type (`FILESYSTEM`, `VOLUME`), or null where it does not exist. */
  datasetType(name: string): Promise<string | null>;
  /** A ZFS property by its ZFS name, or null where the dataset does not exist or reports no such property. */
  datasetProperty(name: string, property: string): Promise<PropertyRow | null>;
  /** The dataset's `comments`, or null where it does not exist or stores none. */
  datasetComments(name: string): Promise<string | null>;
  /** Who owns the dataset's mountpoint and its permission bits, or null where it does not exist or names no path. */
  datasetOwnership(name: string): Promise<OwnershipRow | null>;
  /** The size `filesystem.stat` reports for a path, or null where nothing is there. */
  fileSize(path: string): Promise<number | null>;
  /** The full names (`dataset@snap`) of the dataset's own snapshots. */
  snapshotsOf(dataset: string): Promise<string[]>;
  /** Takes a snapshot `dataset@name`. */
  createSnapshot(dataset: string, name: string): Promise<void>;
  /** The snapshot's hold tags, every one; null where the snapshot does not exist. */
  snapshotHolds(snapshot: string): Promise<string[] | null>;
  /** Removes every hold tag on the snapshot, if it exists and holds any. */
  releaseSnapshot(snapshot: string): Promise<void>;
  /** Creates a local group with no members and returns its id. */
  createGroup(name: string): Promise<number>;
  group(name: string): Promise<GroupRow | null>;
  /** Deletes the local group, if it exists. */
  deleteGroup(name: string): Promise<void>;
  /**
   * Creates a local account with SMB access and a random password nobody
   * keeps, in a new primary group of the same name: TrueNAS refuses an SMB
   * share until such an account exists.
   */
  createSmbUser(username: string): Promise<void>;
  /**
   * Creates a local account with a random password nobody keeps and no SMB
   * access, in a new primary group of the same name, and returns its id.
   */
  createUser(username: string): Promise<number>;
  user(username: string): Promise<UserRow | null>;
  /** Deletes the local account, not its primary group, if it exists. */
  deleteUser(username: string): Promise<void>;
  /** Shares the path over SMB under the name, with the system's defaults, and returns its id. */
  createSmbShare(name: string, path: string): Promise<number>;
  smbShare(name: string): Promise<SmbShareRow | null>;
  deleteSmbShare(name: string): Promise<void>;
  /** Exports the path over NFS to the networks only, and returns its id. */
  createNfsShare(path: string, networks: string[], ro: boolean): Promise<number>;
  /** Every NFS export of exactly this path. */
  nfsShares(path: string): Promise<NfsShareRow[]>;
  deleteNfsShares(path: string): Promise<void>;
  /** Creates an enabled periodic snapshot task for the dataset, over the whole day, and returns its id. */
  createSnapshotTask(
    dataset: string,
    retention: { lifetime_value: number; lifetime_unit: 'HOUR' | 'DAY' | 'WEEK' | 'MONTH' | 'YEAR' },
    schedule: CronSchedule,
  ): Promise<number>;
  /** The periodic snapshot tasks of exactly this dataset. */
  snapshotTasks(dataset: string): Promise<SnapshotTaskRow[]>;
  deleteSnapshotTasks(dataset: string): Promise<void>;
  /** The pool's id, or null where no pool has the name. */
  poolId(name: string): Promise<number | null>;
  /** The scrub tasks of the pool with this id. */
  scrubTasks(pool: number): Promise<ScrubTaskRow[]>;
  /** Creates a scrub task with the row's pool, schedule, threshold, enabled and description; a
   * null among them is left out, so the system's default applies to it. */
  createScrubTask(task: Omit<ScrubTaskRow, 'id'>): Promise<number>;
  deleteScrubTask(id: number): Promise<void>;
  /** Whether a scrub of the pool is under way: `SCANNING`, `PAUSED`, or null for none. */
  scrubUnderWay(pool: string): Promise<'SCANNING' | 'PAUSED' | null>;
  /** Stops the pool's scrub and waits for the job. */
  stopScrub(pool: string): Promise<void>;
  /** Creates a disabled cron job running `true` as root, under the description, and returns its id. */
  createCronJob(description: string, schedule: CronSchedule): Promise<number>;
  cronJob(description: string): Promise<CronJobRow | null>;
  deleteCronJob(description: string): Promise<void>;
  /**
   * Creates a disabled rsync task that would push `path` to a module on
   * 127.0.0.1 as root, deleting nothing, under the description, and returns
   * its id. It is never run.
   */
  createRsyncTask(description: string, path: string, schedule: CronSchedule): Promise<number>;
  rsyncTask(description: string): Promise<TaskRow | null>;
  deleteRsyncTask(description: string): Promise<void>;
  /** Creates a disabled POSTINIT command running `true`, under the comment, and returns its id. */
  createInitScript(comment: string): Promise<number>;
  initScript(comment: string): Promise<InitScriptRow | null>;
  deleteInitScript(comment: string): Promise<void>;
  service(name: string): Promise<ServiceRow | null>;
  /** Starts or stops the service and waits for the job. */
  controlService(verb: 'START' | 'STOP', name: string): Promise<void>;
  setServiceEnable(name: string, enable: boolean): Promise<void>;
  /** Every alert `alert.list` reports. */
  alerts(): Promise<AlertRow[]>;
  setAlertDismissed(uuid: string, dismissed: boolean): Promise<void>;
  /** The stored per-class alert settings, as `alertclasses.config` holds them. */
  alertClasses(): Promise<Record<string, unknown>>;
  /** Writes the whole per-class map back. */
  setAlertClasses(classes: Record<string, unknown>): Promise<void>;
  certificate(name: string): Promise<CertificateRow | null>;
  /** Deletes the certificate or signing request and waits for the job, if it exists. */
  deleteCertificate(name: string): Promise<void>;
  /** Creates an HTTP cloud credential for the URL and returns its id. */
  createHttpCredential(name: string, url: string): Promise<number>;
  cloudCredentialId(name: string): Promise<number | null>;
  deleteCloudCredential(name: string): Promise<void>;
  /** Creates a cloud sync task that copies the credential's root into the
   * path, after the pre-script, and returns its id. */
  createCloudSync(description: string, credentials: number, path: string, preScript: string): Promise<number>;
  cloudSyncId(description: string): Promise<number | null>;
  cloudSyncTask(description: string): Promise<TaskRow | null>;
  deleteCloudSync(description: string): Promise<void>;
  /** Starts the cloud sync task and returns its job's id. */
  runCloudSync(id: number): Promise<number>;
  /** The names of the entries directly in the directory. */
  fileNames(path: string): Promise<string[]>;
  /** Every enclosure slot whose device is a disk. */
  diskSlots(): Promise<DiskSlotRow[]>;
  /** Sets the slot's locate light on or off. */
  setIdentifyLight(slot: Pick<DiskSlotRow, 'enclosureId' | 'slot'>, on: boolean): Promise<void>;
  job(id: number): Promise<JobRow | null>;
  /** Aborts the job where it has not ended, and waits up to 30 seconds for it to end. */
  abortJob(id: number): Promise<void>;
  /**
   * The id of the system's first iSCSI portal; where it has none, creates one
   * listening on every IPv4 address, under the comment, and returns its id.
   */
  iscsiPortal(comment: string): Promise<number>;
  iscsiPortalId(comment: string): Promise<number | null>;
  deleteIscsiPortal(comment: string): Promise<void>;
  /**
   * Creates an iSCSI target published through the portal to any initiator
   * without CHAP, from no network in particular, and returns its id.
   */
  createIscsiTarget(name: string, portal: number): Promise<number>;
  iscsiTarget(name: string): Promise<IscsiTargetRow | null>;
  /** Deletes the target, with `force`, if it exists; its extents are kept. */
  deleteIscsiTarget(name: string): Promise<void>;
  /** Creates an NVMe-oF subsystem with no namespace, on no port, and returns its id. */
  createNvmeofSubsystem(name: string, allowAnyHost: boolean): Promise<number>;
  nvmeofSubsystem(name: string): Promise<NvmeofSubsystemRow | null>;
  deleteNvmeofSubsystem(name: string): Promise<void>;
  /** The name of the system's network interface whose name sorts first. */
  nicInterface(): Promise<string>;
  /**
   * Creates a stopped VM with one vCPU, 256 MiB, no display and no NIC, and
   * one disk on a new 16 MiB zvol, and returns its id.
   */
  createVm(name: string, zvol: string): Promise<number>;
  vm(name: string): Promise<VmRow | null>;
  /** Starts the stopped VM, without overcommitting memory. */
  startVm(id: number): Promise<void>;
  /** The `path` of each `DISK` device of the VM with this id. */
  vmDiskPaths(id: number): Promise<string[]>;
  /** Every device of the VM with this id. */
  vmDevices(id: number): Promise<VmDeviceRow[]>;
  /** Deletes the VM, stopping it and destroying its zvols, if it exists. */
  deleteVm(name: string): Promise<void>;
  /** Creates a zvol of `volsize` bytes. */
  createVolume(name: string, volsize: number): Promise<void>;
  /** Runs `vm.device.convert` from `source` to `destination` and waits for the job. */
  convertDisk(source: string, destination: string): Promise<void>;
  /** The pool `docker.config` names for applications, or null where none is chosen. */
  appsPool(): Promise<string | null>;
  /**
   * Chooses the applications' pool, or clears it with null, and waits for the
   * job; with a pool, also for the app engine to read RUNNING.
   */
  setAppsPool(pool: string | null): Promise<void>;
  /** Reads `docker.status` until it is RUNNING, and throws after three minutes. */
  waitForEngine(): Promise<void>;
  /**
   * Runs `catalog.sync` and waits for the job. While the middleware refuses it
   * with EBUSY, a sync already running, it tries again for up to five minutes.
   */
  syncCatalog(): Promise<void>;
  /** The first train the catalog lists the app in, and its healthy, supported versions there, newest first. */
  catalogApp(name: string): Promise<{ train: string; versions: string[] }>;
  app(name: string): Promise<AppRow | null>;
  /** Installs a catalog app with its form's defaults and waits for the job. */
  installApp(name: string, catalogApp: string, train: string, version: string): Promise<void>;
  /** Reads the app until it is in `state`, and throws after `ms`. */
  waitForApp(name: string, state: string, ms: number): Promise<AppRow>;
  /** Deletes the app with its images and volumes, if it exists. */
  deleteApp(name: string): Promise<void>;
  /** The app's stored settings as `app.config` answers them, secrets included: never log them. */
  appConfig(name: string): Promise<Record<string, unknown>>;
  /** The installed version's form questions from `app.query`'s `version_details`, or null where it sent none. */
  appForm(name: string): Promise<unknown[] | null>;
  /** Runs `app.update` with `values`, which replace the stored top-level groups they name, and waits for the job. */
  updateApp(name: string, values: Record<string, unknown>): Promise<void>;
  /** The local account's ssh public key and password-less sudo commands. */
  sshAccess(username: string): Promise<SshAccess>;
  /** Sets the local account's ssh public key and password-less sudo commands. */
  setSshAccess(username: string, access: SshAccess): Promise<void>;
  /** Creates a container from the image registry's first image in the pool, and returns its id. */
  createContainer(name: string, pool: string): Promise<number>;
  container(name: string): Promise<ContainerRow | null>;
  /** Starts the stopped container. */
  startContainer(id: number): Promise<void>;
  /** Forces the container off and waits for the job. */
  stopContainer(id: number): Promise<void>;
  /** Deletes the container, with `force`, if it exists. */
  deleteContainer(name: string): Promise<void>;
  bootEnvironments(): Promise<BootEnvironmentRow[]>;
  /** Clones the boot environment `source` as `target`. */
  cloneBootEnvironment(source: string, target: string): Promise<void>;
  /** Marks the boot environment for the next boot. */
  activateBootEnvironment(name: string): Promise<void>;
  /** Destroys the boot environment, if it exists; one marked for the next boot cannot be. */
  destroyBootEnvironment(name: string): Promise<void>;
  /**
   * Creates an enabled, unscheduled PUSH replication task over transport
   * `LOCAL`, from `source` alone to `target`, of the snapshots named by
   * `schema`, keeping every snapshot at the target, and returns its id.
   */
  createLocalReplication(name: string, source: string, target: string, schema: string): Promise<number>;
  /**
   * Makes the replication task run automatically, on `schedule`: TrueNAS
   * refuses a schedule on a task that is not `auto`, and an `auto` PUSH task
   * with no periodic snapshot task needs one.
   */
  scheduleReplication(id: number, schedule: Record<string, string>): Promise<void>;
  replicationId(name: string): Promise<number | null>;
  replicationTask(name: string): Promise<TaskRow | null>;
  deleteReplication(name: string): Promise<void>;
  /** The device of the pool whose disk is `disk`, or null where the pool lists none. */
  poolDevice(pool: string, disk: string): Promise<PoolDeviceRow | null>;
  /** Brings the device online or takes it offline, naming it by its GUID. */
  setPoolDeviceOnline(pool: string, disk: string, online: boolean): Promise<void>;
  /** When the system booted, in epoch milliseconds, from its uptime. */
  bootedAt(): Promise<number>;
  close(): void;
}

type Client = TrueNasApiClient<DefaultApiDirectory>;

/** Signs in with the target's API key, waiting out the login rate limit
 * (rate-limit.ts). Fails fast on an unreachable host, which the client would
 * otherwise retry forever. */
export async function connectAdmin(target: TrueNasTarget): Promise<Admin> {
  try {
    await fetch(`https://${target.host}/api/versions`, { signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    throw new Error(`cannot reach https://${target.host}/api/versions: ${String(cause)}`);
  }
  const client = await retryRateLimited(() => signIn(target));
  return {
    ...pools(client),
    ...datasets(client),
    ...snapshots(client),
    ...accounts(client),
    ...shares(client),
    ...snapshotTasks(client),
    ...scrubTasks(client),
    ...automatedTasks(client),
    ...services(client),
    ...alerts(client),
    ...certificates(client),
    ...cloudSync(client),
    ...jobs(client),
    ...enclosures(client),
    ...iscsi(client),
    ...nvmeof(client),
    ...vms(client),
    ...apps(client),
    ...containers(client),
    ...sshAccess(client),
    ...bootEnvironments(client),
    ...replication(client),
    ...poolDevices(client),
    ...boot(client),
    ...capabilityReads(client),
    close: () => client.close(),
  };
}

/** One connection and login; the client is closed when the login fails. */
async function signIn(target: TrueNasTarget): Promise<Client> {
  const client = await createTrueNasClient<DefaultApiDirectory>({
    uuid: 'tier4-admin',
    hostnames: [target.host],
    enabled: true,
    systemName: 'tier4-admin',
  });
  try {
    const login = await firstValueFrom(
      client.authenticator.loginWithApiKey({ username: target.username, key: target.apiKey }),
    );
    if (String(login.response_type) !== 'SUCCESS') {
      throw new Error(`authentication failed (${login.response_type})`);
    }
  } catch (error) {
    client.close();
    throw error;
  }
  return client;
}

/**
 * Connects, runs `use`, and closes, for the main process (global setup and
 * teardown): a self-signed target needs NODE_TLS_REJECT_UNAUTHORIZED, which
 * is restored afterwards. A spec's own hooks set it in their worker.
 */
export async function withAdmin<T>(target: TrueNasTarget, use: (admin: Admin) => Promise<T>): Promise<T> {
  const tlsBefore = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  if (target.allowSelfSigned) {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
  }
  try {
    const admin = await connectAdmin(target);
    try {
      return await use(admin);
    } finally {
      admin.close();
    }
  } finally {
    if (tlsBefore === undefined) {
      delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    } else {
      process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = tlsBefore;
    }
  }
}

// Every lookup below is matched on the response: an unrecognised filter is
// dropped, not refused.

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected a list, got ${typeof value}`);
  }
  return value.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null);
}

function pools(client: Client): Pick<Admin, 'unusedDisks' | 'poolExists' | 'poolDisks' | 'destroyPool'> {
  const disks = async (): Promise<Record<string, unknown>[]> =>
    records(await firstValueFrom(client.api.query('disk.query', [], { extra: { pools: true } })));
  const poolRow = async (name: string): Promise<{ id: number } | null> => {
    const rows = await firstValueFrom(client.api.query('pool.query', [['name', '=', name]]));
    return rows.find((row) => row.name === name) ?? null;
  };
  return {
    async unusedDisks() {
      const [rows, boot, details] = await Promise.all([
        disks(),
        firstValueFrom(client.api.call('boot.get_disks', [])),
        firstValueFrom(client.api.call('disk.details', [{ type: 'UNUSED' }])),
      ]);
      // `exported_zpool` is null on a disk carrying no exported pool; a row
      // without the field is not taken as free.
      const unused = new Set(
        records(details)
          .filter((row) => Object.hasOwn(row, 'exported_zpool') && row['exported_zpool'] === null)
          .map((row) => row['name']),
      );
      return rows
        .filter((row) => Object.hasOwn(row, 'pool') && row['pool'] === null)
        .filter((row) => typeof row['name'] === 'string' && !boot.includes(row['name']) && unused.has(row['name']))
        .filter((row) => typeof row['serial'] === 'string' && row['serial'] !== '')
        .map((row) => ({ name: row['name'] as string, serial: row['serial'] as string }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    poolExists: async (name) => (await poolRow(name)) !== null,
    async poolDisks(name) {
      return (await disks())
        .filter((row) => row['pool'] === name && typeof row['name'] === 'string')
        .map((row) => row['name'] as string);
    },
    async destroyPool(name) {
      const row = await poolRow(name);
      if (row !== null) {
        await lastValueFrom(
          client.api.job('pool.export', [row.id, { cascade: true, destroy: true, restart_services: false }]),
        );
      }
    },
  };
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function datasets(client: Client): Pick<
  Admin,
  | 'createDataset'
  | 'destroyDataset'
  | 'datasetExists'
  | 'datasetType'
  | 'datasetProperty'
  | 'datasetComments'
  | 'datasetOwnership'
  | 'fileSize'
> {
  const datasetRow = async (name: string): Promise<Record<string, unknown> | null> => {
    const rows = await firstValueFrom(
      client.api.query('pool.dataset.query', [['id', '=', name]], { extra: { retrieve_children: false } }),
    );
    return (rows.find((row) => row.id === name) as Record<string, unknown> | undefined) ?? null;
  };
  const datasetExists = async (name: string): Promise<boolean> => (await datasetRow(name)) !== null;
  return {
    async createDataset(name) {
      await firstValueFrom(client.api.call('pool.dataset.create', [{ name, type: 'FILESYSTEM' }]));
    },
    async destroyDataset(name) {
      if (await datasetExists(name)) {
        await firstValueFrom(client.api.call('pool.dataset.delete', [name, { recursive: true }]));
      }
    },
    datasetExists,
    async datasetType(name) {
      const row = await datasetRow(name);
      return row === null ? null : String(row['type'] ?? null);
    },
    async datasetProperty(name, property) {
      const rows = await firstValueFrom(
        client.api.query('pool.dataset.query', [['id', '=', name]], {
          extra: { retrieve_children: false, properties: [property] },
        }),
      );
      const row = rows.find((candidate) => candidate.id === name) as Record<string, unknown> | undefined;
      const held = row?.[property];
      if (typeof held !== 'object' || held === null) {
        return null;
      }
      const { value, source, parsed } = held as Record<string, unknown>;
      return { value: text(value), source: text(source), parsed };
    },
    async datasetComments(name) {
      // A user property, not a ZFS one, so the whole row is read rather than naming it in `properties`.
      // The client's types put it on the row on v25.10 and under `user_properties` from v27.
      const row = await datasetRow(name);
      const nested = row?.['user_properties'];
      const comments =
        row?.['comments'] ??
        (typeof nested === 'object' && nested !== null ? (nested as Record<string, unknown>)['comments'] : null);
      return typeof comments === 'object' && comments !== null
        ? text((comments as Record<string, unknown>)['value'])
        : text(comments);
    },
    async datasetOwnership(name) {
      const mountpoint = (await datasetRow(name))?.['mountpoint'];
      if (typeof mountpoint !== 'string' || !mountpoint.startsWith('/')) {
        return null;
      }
      const stat = await firstValueFrom(client.api.call('filesystem.stat', [mountpoint]));
      return { user: text(stat.user), group: text(stat.group), mode: (stat.mode & 0o777).toString(8).padStart(3, '0') };
    },
    async fileSize(path) {
      try {
        return (await firstValueFrom(client.api.call('filesystem.stat', [path]))).size;
      } catch (error) {
        if ((error as { errname?: unknown }).errname === 'ENOENT') {
          return null;
        }
        throw error;
      }
    },
  };
}

function snapshots(client: Client): Pick<
  Admin,
  'snapshotsOf' | 'createSnapshot' | 'snapshotHolds' | 'releaseSnapshot'
> {
  const snapshotHolds = async (snapshot: string): Promise<string[] | null> => {
    const rows = await firstValueFrom(
      client.api.query('pool.snapshot.query', [['name', '=', snapshot]], { extra: { holds: true } }),
    );
    const row = rows.find((candidate) => candidate.name === snapshot);
    if (row === undefined) {
      return null;
    }
    const holds: unknown = row.holds;
    if (typeof holds !== 'object' || holds === null) {
      throw new Error(`${snapshot} reports no readable holds: ${JSON.stringify(holds)}`);
    }
    return Object.keys(holds).sort();
  };
  return {
    async snapshotsOf(dataset) {
      const rows = await firstValueFrom(client.api.query('pool.snapshot.query', [['dataset', '=', dataset]]));
      return rows
        .map((row) => row.name)
        .filter((name): name is string => typeof name === 'string' && name.startsWith(`${dataset}@`));
    },
    async createSnapshot(dataset, name) {
      await firstValueFrom(client.api.call('pool.snapshot.create', [{ dataset, name }]));
    },
    snapshotHolds,
    async releaseSnapshot(snapshot) {
      const holds = await snapshotHolds(snapshot);
      if (holds !== null && holds.length > 0) {
        await firstValueFrom(client.api.call('pool.snapshot.release', [snapshot, { recursive: false }]));
      }
    },
  };
}

function accounts(client: Client): Pick<
  Admin,
  'createGroup' | 'group' | 'deleteGroup' | 'createSmbUser' | 'createUser' | 'user' | 'deleteUser'
> {
  const group = async (name: string): Promise<GroupRow | null> => {
    const rows = await firstValueFrom(client.api.query('group.query', [['name', '=', name]]));
    const row = rows.find((candidate) => candidate.name === name && candidate.local === true);
    return row === undefined ? null : { id: row.id, gid: row.gid, name: row.name, smb: row.smb ?? null };
  };
  const user = async (username: string): Promise<UserRow | null> => {
    const rows = await firstValueFrom(client.api.query('user.query', [['username', '=', username]]));
    const row = rows.find((candidate) => candidate.username === username && candidate.local === true);
    if (row === undefined) {
      return null;
    }
    const primary = (row.group as { bsdgrp_group?: unknown } | null)?.bsdgrp_group;
    return {
      id: row.id,
      username: row.username,
      full_name: row.full_name,
      group: typeof primary === 'string' ? primary : null,
      groups: row.groups ?? [],
      shell: row.shell ?? null,
      smb: row.smb ?? null,
      password_disabled: row.password_disabled ?? null,
      locked: row.locked ?? null,
      builtin: row.builtin ?? null,
      immutable: row.immutable ?? null,
    };
  };
  return {
    async createGroup(name) {
      return firstValueFrom(client.api.call('group.create', [{ name, smb: false }]));
    },
    group,
    async deleteGroup(name) {
      const row = await group(name);
      if (row !== null) {
        await firstValueFrom(client.api.call('group.delete', [row.id]));
      }
    },
    async createSmbUser(username) {
      await firstValueFrom(
        client.api.call('user.create', [
          {
            username,
            full_name: username,
            group_create: true,
            smb: true,
            password: randomBytes(24).toString('base64url'),
          },
        ]),
      );
    },
    async createUser(username) {
      const created = await firstValueFrom(
        client.api.call('user.create', [
          {
            username,
            full_name: username,
            group_create: true,
            smb: false,
            password: randomBytes(24).toString('base64url'),
          },
        ]),
      );
      return created.id;
    },
    user,
    async deleteUser(username) {
      const row = await user(username);
      if (row !== null) {
        await firstValueFrom(client.api.call('user.delete', [row.id, { delete_group: false }]));
      }
    },
  };
}

function capabilityReads(client: Client): CapabilityReads {
  return {
    virtualizationDetails: () => firstValueFrom(client.api.call('vm.virtualization_details', [])),
    failoverLicensed: () => firstValueFrom(client.api.call('failover.licensed', [])),
    nvmetGlobalConfig: () => firstValueFrom(client.api.call('nvmet.global.config', [])),
    dockerHubRateLimit: () => firstValueFrom(client.api.call('app.image.dockerhub_rate_limit', [])),
    containerQuery: () => firstValueFrom(looseApi(client).call('container.query', [])),
  };
}

function shares(client: Client): Pick<
  Admin,
  'createSmbShare' | 'smbShare' | 'deleteSmbShare' | 'createNfsShare' | 'nfsShares' | 'deleteNfsShares'
> {
  const smbShare = async (name: string): Promise<SmbShareRow | null> => {
    const rows = await firstValueFrom(client.api.query('sharing.smb.query', [['name', '=', name]]));
    const row = rows.find((candidate) => candidate.name === name);
    return row === undefined
      ? null
      : {
          id: row.id,
          name: row.name,
          path: row.path,
          comment: row.comment ?? null,
          readonly: row.readonly ?? null,
          browsable: row.browsable ?? null,
          enabled: row.enabled ?? null,
        };
  };
  const nfsShares = async (path: string): Promise<NfsShareRow[]> => {
    const rows = await firstValueFrom(client.api.query('sharing.nfs.query', [['path', '=', path]]));
    return rows.filter((row) => row.path === path).map((row) => ({
      id: row.id,
      path: row.path,
      networks: row.networks ?? [],
      ro: row.ro ?? null,
      enabled: row.enabled ?? null,
    }));
  };
  return {
    async createSmbShare(name, path) {
      return (await firstValueFrom(client.api.call('sharing.smb.create', [{ name, path }]))).id;
    },
    smbShare,
    async deleteSmbShare(name) {
      const row = await smbShare(name);
      if (row !== null) {
        await firstValueFrom(client.api.call('sharing.smb.delete', [row.id]));
      }
    },
    async createNfsShare(path, networks, ro) {
      return (await firstValueFrom(client.api.call('sharing.nfs.create', [{ path, networks, ro }]))).id;
    },
    nfsShares,
    async deleteNfsShares(path) {
      for (const row of await nfsShares(path)) {
        await firstValueFrom(client.api.call('sharing.nfs.delete', [row.id]));
      }
    },
  };
}
