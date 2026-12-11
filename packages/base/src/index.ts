/**
 * @truenas/mcp-base — shared core for TrueNAS MCP. Adapters inject
 * credentials, confirmation UX and audit sinks through the exported interfaces.
 */

// ── Injected interfaces ──────────────────────────────────────────────────────
export {
  Role,
  roleSatisfies,
  fullAccessRoleMapper,
  noopAuditSink,
  consoleAuditSink,
} from '@/interfaces';
export type {
  SystemSpec,
  CredentialProvider,
  RoleMapper,
  AuditEvent,
  AuditSink,
  ContentByteReader,
  ContentFetchResponse,
  ContentFetcher,
  FileContentReader,
  FileTail,
  FileTransferPhase,
  FileTransferFailure,
  FileTransferRequest,
  FileTransferStatus,
  FileTransferer,
  ConsoleSocketHandlers,
  ConsoleSocket,
  ConsoleSocketOpener,
  ConsoleCapture,
  ConsoleSession,
  VmConsoleAttacher,
  KeptConsoles,
  KeptOutput,
  KeptState,
} from '@/interfaces';

// ── Catalog ──────────────────────────────────────────────────────────────────
export { ToolCatalog, RESERVED_ARGS } from '@/catalog/catalog';
export type { AdvertisedTool } from '@/catalog/catalog';
export type {
  Tool,
  ReadOnlyTool,
  MutatingTool,
  JobTask,
  ToolContext,
  SystemHandle,
  PlanStep,
  Destructiveness,
} from '@/catalog/tool';

// ── Registry ─────────────────────────────────────────────────────────────────
export {
  SystemRegistry,
  assertValidSystemName,
  connectSystems,
  connectAvailableSystems,
  defaultClientFactory,
} from '@/registry/system-registry';
export { hostProblem } from '@/registry/connect-failure';
export type {
  SystemSelector,
  ClientFactory,
  ContentReaderFactory,
  FileTransfererFactory,
  ConsoleFactory,
  SystemTarget,
  UnavailableSystem,
  ResolvedSystem,
  Reconnect,
} from '@/registry/system-registry';

// ── Bounded file content ─────────────────────────────────────────────────────
export { createDownloadContentReader, FileContentError } from '@/content/file-content';
export type {
  DownloadContentReaderOptions,
  FileContentFailure,
} from '@/content/file-content';

// ── VM serial consoles ───────────────────────────────────────────────────────
export { createShellConsole, SerialConsoleError } from '@/console/serial-console';
export { keepConsoles } from '@/console/console-keeper';
export type { ShellConsoleOptions, SerialConsoleFailure } from '@/console/serial-console';

// ── Execution ────────────────────────────────────────────────────────────────
export { ToolExecutor } from '@/execution/executor';
export type {
  Plan,
  ExecutionOutcome,
  ExecuteOptions,
  JobTaskState,
  ToolExecutorOptions,
} from '@/execution/executor';
export { jobTaskId, parseJobTaskId } from '@/execution/job-tasks';
export type { JobTaskRef } from '@/execution/job-tasks';
export { fanOut, succeeded } from '@/execution/fanout';
export type { SystemResult } from '@/execution/fanout';
export {
  ConfirmationService,
  ConfirmationError,
  planKey,
  stableStringify,
} from '@/execution/confirmation';
export type { ConfirmationGate, ConfirmationServiceOptions } from '@/execution/confirmation';

// ── Tools ────────────────────────────────────────────────────────────────────
export {
  createDefaultCatalog,
  systemInfo,
  updateStatus,
  rebootInfo,
  auditLogQuery,
  auditConfig,
  securityConfig,
  systemGeneralConfig,
  systemNtpStatus,
  upsConfig,
  poolStatus,
  poolTopology,
  scrubHistory,
  poolResilverConfig,
  poolResilverStatus,
  poolScrubTasksList,
  bootPoolStatus,
  listDatasets,
  quotaReport,
  datasetSetQuota,
  datasetSetProperty,
  datasetCreate,
  datasetRename,
  datasetPermissions,
  datasetSetPermissions,
  systemDatasetConfig,
  diskIdentify,
  disksList,
  disksTemperature,
  appsList,
  appEngineStatus,
  appsUpdateSummary,
  appLogs,
  appCatalogDetails,
  appConfig,
  appUpgrade,
  appRollback,
  appStart,
  appStop,
  appsPoolSet,
  appInstall,
  vmsList,
  vmLogs,
  vmConsoleRead,
  vmDevices,
  vmMemory,
  vmGuestAddresses,
  containerList,
  alertsList,
  alertSettings,
  snapshotsList,
  replicationStatus,
  replicationTopology,
  snapshotTasksList,
  cloudsyncTasksList,
  automatedTasksList,
  tasksRecentRuns,
  sharesList,
  shareAccess,
  shareSetEnabled,
  smbShareCreate,
  smbShareUpdate,
  nfsShareCreate,
  nfsShareUpdate,
  nfsClients,
  smbClients,
  iscsiList,
  iscsiTargetCreate,
  iscsiTargetUpdate,
  nvmeofList,
  nvmeofSubsystemCreate,
  nvmeofSubsystemUpdate,
  fcList,
  usersList,
  userCreate,
  userSetLocked,
  groupCreate,
  userUpdate,
  directoryServicesStatus,
  privilegesList,
  networkInterfaces,
  networkConfig,
  certificatesList,
  certificateCsrCreate,
  cloudCredentialsList,
  reportingUtilisation,
  reportingDiskIo,
  reportingSpaceTrends,
  reportingAppVmUsage,
  servicesStatus,
  haStatus,
  systemHealthReport,
  fleetComplianceReport,
  fleetHealthRollup,
  systemsConnectionStatus,
  createSnapshot,
  alertsDismiss,
  alertsRestore,
  alertClassSet,
  scheduledTaskSetEnabled,
  scheduledTaskSetSchedule,
  cloudsyncRun,
  automatedTaskSetEnabled,
  snapshotClone,
  snapshotTaskRun,
  snapshotTaskCreate,
  replicationRun,
  snapshotSetHold,
  vmStart,
  vmStop,
  vmRestart,
  vmClone,
  vmCreate,
  vmDiskImageImport,
  vmUpdate,
  vmDeviceOrderSet,
  vmConsoleWrite,
  isoDownload,
  isoDownloadStatus,
  systemUpdateApply,
  bootEnvironmentActivate,
  systemReboot,
  jobAbort,
  serviceControl,
  serviceSetStartOnBoot,
  containerStart,
  containerStop,
  containerRestart,
  poolScrubTaskCreate,
  poolScrubTaskUpdate,
  poolScrubRun,
  poolDeviceSetOnline,
  poolCreate,
} from '@/tools/index';
