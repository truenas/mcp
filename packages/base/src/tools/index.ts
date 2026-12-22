import { ToolCatalog } from '@/catalog/catalog';
import {
  directoryServicesStatus,
  groupCreate,
  privilegesList,
  userCreate,
  userSetLocked,
  usersList,
  userUpdate,
} from '@/tools/accounts';
import { alertClassSet, alertsDismiss, alertSettings, alertsList, alertsRestore } from '@/tools/alerts';
import { appCatalogDetails } from '@/tools/app-catalog';
import { appConfig } from '@/tools/app-config';
import {
  appEngineStatus,
  appInstall,
  appLogs,
  appRollback,
  appsList,
  appsPoolSet,
  appStart,
  appStop,
  appsUpdateSummary,
  appUpgrade,
} from '@/tools/apps';
import {
  fcList,
  iscsiList,
  iscsiTargetCreate,
  iscsiTargetUpdate,
  nvmeofList,
  nvmeofSubsystemCreate,
  nvmeofSubsystemUpdate,
} from '@/tools/block';
import { bootEnvironmentActivate, bootPoolStatus } from '@/tools/boot';
import { certificateCsrCreate, certificatesList } from '@/tools/certificates';
import {
  containerList,
  containerRestart,
  containerStart,
  containerStop,
} from '@/tools/containers';
import { systemsConnectionStatus } from '@/tools/connection';
import { cloudCredentialsList } from '@/tools/credentials';
import { diskIdentify, disksList, disksTemperature } from '@/tools/disks';
import { fleetComplianceReport, fleetHealthRollup, haStatus } from '@/tools/fleet';
import { isoDownload, isoDownloadStatus } from '@/tools/iso';
import { networkConfig, networkInterfaces } from '@/tools/network';
import { nfsClients } from '@/tools/nfs';
import {
  poolCreate,
  poolDeviceSetOnline,
  poolResilverConfig,
  poolResilverStatus,
  poolScrubRun,
  poolScrubTaskCreate,
  poolScrubTasksList,
  poolScrubTaskUpdate,
  poolTopology,
  scrubHistory,
} from '@/tools/pools';
import { replicationRun, replicationStatus, replicationTopology } from '@/tools/replication';
import {
  reportingAppVmUsage,
  reportingDiskIo,
  reportingSpaceTrends,
  reportingUtilisation,
  systemHealthReport,
} from '@/tools/reporting';
import { securityConfig } from '@/tools/security';
import { smbClients } from '@/tools/smb';
import { serviceControl, serviceSetStartOnBoot, servicesStatus } from '@/tools/services';
import {
  nfsShareCreate,
  nfsShareUpdate,
  shareAccess,
  shareSetEnabled,
  sharesList,
  smbShareCreate,
  smbShareUpdate,
} from '@/tools/shares';
import {
  createSnapshot,
  snapshotClone,
  snapshotSetHold,
  snapshotsList,
} from '@/tools/snapshots';
import {
  datasetCreate,
  datasetPermissions,
  datasetRename,
  datasetSetPermissions,
  datasetSetProperty,
  datasetSetQuota,
  listDatasets,
  poolStatus,
  quotaReport,
  systemDatasetConfig,
} from '@/tools/storage';
import {
  auditConfig,
  auditLogQuery,
  rebootInfo,
  systemGeneralConfig,
  systemInfo,
  systemNtpStatus,
  systemReboot,
  systemUpdateApply,
  updateStatus,
  upsConfig,
} from '@/tools/system';
import {
  automatedTaskSetEnabled,
  automatedTasksList,
  cloudsyncRun,
  cloudsyncTasksList,
  jobAbort,
  scheduledTaskSetEnabled,
  scheduledTaskSetSchedule,
  snapshotTaskCreate,
  snapshotTaskRun,
  snapshotTasksList,
  tasksRecentRuns,
} from '@/tools/tasks';
import { vmConsoleRead, vmConsoleWrite } from '@/tools/vm-console';
import { vmDeviceAdd, vmDeviceDetach, vmDeviceUpdate } from '@/tools/vm-device-edit';
import { vmDeviceOrderSet } from '@/tools/vm-device-order';
import { vmGuestAddresses } from '@/tools/vm-guest-addresses';
import { vmMemory } from '@/tools/vm-memory';
import {
  vmClone,
  vmCreate,
  vmDevices,
  vmDiskImageImport,
  vmLogs,
  vmRestart,
  vmsList,
  vmStart,
  vmStop,
  vmUpdate,
} from '@/tools/vms';

/** The default catalog: every tool this package ships. */
export function createDefaultCatalog(): ToolCatalog {
  const catalog = new ToolCatalog();
  catalog.register(systemInfo);
  catalog.register(updateStatus);
  catalog.register(rebootInfo);
  catalog.register(auditLogQuery);
  catalog.register(auditConfig);
  catalog.register(securityConfig);
  catalog.register(systemGeneralConfig);
  catalog.register(systemNtpStatus);
  catalog.register(upsConfig);
  catalog.register(poolStatus);
  catalog.register(poolTopology);
  catalog.register(scrubHistory);
  catalog.register(poolResilverConfig);
  catalog.register(poolResilverStatus);
  catalog.register(poolScrubTasksList);
  catalog.register(bootPoolStatus);
  catalog.register(listDatasets);
  catalog.register(quotaReport);
  catalog.register(datasetPermissions);
  catalog.register(systemDatasetConfig);
  catalog.register(disksList);
  catalog.register(disksTemperature);
  catalog.register(appsList);
  catalog.register(appEngineStatus);
  catalog.register(appsUpdateSummary);
  catalog.register(appLogs);
  catalog.register(appCatalogDetails);
  catalog.register(appConfig);
  catalog.register(vmsList);
  catalog.register(vmLogs);
  catalog.register(vmConsoleRead);
  catalog.register(vmDevices);
  catalog.register(vmMemory);
  catalog.register(vmGuestAddresses);
  catalog.register(isoDownloadStatus);
  catalog.register(containerList);
  catalog.register(alertsList);
  catalog.register(snapshotsList);
  catalog.register(replicationStatus);
  catalog.register(replicationTopology);
  catalog.register(snapshotTasksList);
  catalog.register(cloudsyncTasksList);
  catalog.register(automatedTasksList);
  catalog.register(tasksRecentRuns);
  catalog.register(sharesList);
  catalog.register(shareAccess);
  catalog.register(nfsClients);
  catalog.register(smbClients);
  catalog.register(iscsiList);
  catalog.register(nvmeofList);
  catalog.register(fcList);
  catalog.register(usersList);
  catalog.register(directoryServicesStatus);
  catalog.register(privilegesList);
  catalog.register(networkInterfaces);
  catalog.register(networkConfig);
  catalog.register(certificatesList);
  catalog.register(cloudCredentialsList);
  catalog.register(alertSettings);
  catalog.register(reportingUtilisation);
  catalog.register(reportingDiskIo);
  catalog.register(reportingSpaceTrends);
  catalog.register(reportingAppVmUsage);
  catalog.register(servicesStatus);
  catalog.register(haStatus);
  catalog.register(systemHealthReport);
  catalog.register(fleetComplianceReport);
  catalog.register(fleetHealthRollup);
  catalog.register(systemsConnectionStatus);
  catalog.register(createSnapshot);
  catalog.register(alertsDismiss);
  catalog.register(alertsRestore);
  catalog.register(scheduledTaskSetEnabled);
  catalog.register(scheduledTaskSetSchedule);
  catalog.register(cloudsyncRun);
  catalog.register(automatedTaskSetEnabled);
  catalog.register(snapshotClone);
  catalog.register(snapshotTaskRun);
  catalog.register(snapshotTaskCreate);
  catalog.register(replicationRun);
  catalog.register(snapshotSetHold);
  catalog.register(vmStart);
  catalog.register(vmStop);
  catalog.register(vmRestart);
  catalog.register(vmClone);
  catalog.register(serviceControl);
  catalog.register(serviceSetStartOnBoot);
  catalog.register(containerStart);
  catalog.register(containerStop);
  catalog.register(containerRestart);
  catalog.register(poolScrubTaskCreate);
  catalog.register(poolScrubTaskUpdate);
  catalog.register(poolScrubRun);
  catalog.register(shareSetEnabled);
  catalog.register(smbShareCreate);
  catalog.register(smbShareUpdate);
  catalog.register(nfsShareCreate);
  catalog.register(nfsShareUpdate);
  catalog.register(iscsiTargetCreate);
  catalog.register(iscsiTargetUpdate);
  catalog.register(nvmeofSubsystemCreate);
  catalog.register(nvmeofSubsystemUpdate);
  catalog.register(userCreate);
  catalog.register(userSetLocked);
  catalog.register(groupCreate);
  catalog.register(userUpdate);
  catalog.register(datasetSetQuota);
  catalog.register(poolDeviceSetOnline);
  catalog.register(datasetSetProperty);
  catalog.register(datasetCreate);
  catalog.register(datasetRename);
  catalog.register(datasetSetPermissions);
  catalog.register(diskIdentify);
  catalog.register(certificateCsrCreate);
  catalog.register(alertClassSet);
  catalog.register(appUpgrade);
  catalog.register(appRollback);
  catalog.register(appStart);
  catalog.register(appStop);
  catalog.register(appsPoolSet);
  catalog.register(appInstall);
  catalog.register(vmCreate);
  catalog.register(vmDiskImageImport);
  catalog.register(vmUpdate);
  catalog.register(vmDeviceOrderSet);
  catalog.register(vmDeviceAdd);
  catalog.register(vmDeviceUpdate);
  catalog.register(vmDeviceDetach);
  catalog.register(vmConsoleWrite);
  catalog.register(isoDownload);
  catalog.register(systemUpdateApply);
  catalog.register(bootEnvironmentActivate);
  catalog.register(systemReboot);
  catalog.register(jobAbort);
  catalog.register(poolCreate);
  return catalog;
}

export {
  alertClassSet,
  alertsDismiss,
  alertSettings,
  alertsList,
  alertsRestore,
  appCatalogDetails,
  appConfig,
  appEngineStatus,
  appInstall,
  appLogs,
  appRollback,
  appsList,
  appsPoolSet,
  appStart,
  appStop,
  appsUpdateSummary,
  appUpgrade,
  auditConfig,
  auditLogQuery,
  automatedTaskSetEnabled,
  automatedTasksList,
  bootEnvironmentActivate,
  bootPoolStatus,
  certificateCsrCreate,
  certificatesList,
  cloudCredentialsList,
  cloudsyncRun,
  cloudsyncTasksList,
  containerList,
  containerRestart,
  containerStart,
  containerStop,
  createSnapshot,
  datasetCreate,
  datasetPermissions,
  datasetRename,
  datasetSetPermissions,
  datasetSetProperty,
  datasetSetQuota,
  directoryServicesStatus,
  diskIdentify,
  disksList,
  disksTemperature,
  fcList,
  fleetComplianceReport,
  fleetHealthRollup,
  groupCreate,
  haStatus,
  iscsiList,
  iscsiTargetCreate,
  iscsiTargetUpdate,
  isoDownload,
  isoDownloadStatus,
  jobAbort,
  listDatasets,
  networkConfig,
  networkInterfaces,
  nfsClients,
  nfsShareCreate,
  nfsShareUpdate,
  nvmeofList,
  nvmeofSubsystemCreate,
  nvmeofSubsystemUpdate,
  poolCreate,
  poolDeviceSetOnline,
  poolResilverConfig,
  poolResilverStatus,
  poolScrubRun,
  poolScrubTaskCreate,
  poolScrubTasksList,
  poolScrubTaskUpdate,
  poolStatus,
  poolTopology,
  privilegesList,
  quotaReport,
  rebootInfo,
  replicationRun,
  replicationStatus,
  replicationTopology,
  reportingAppVmUsage,
  reportingDiskIo,
  reportingSpaceTrends,
  reportingUtilisation,
  scheduledTaskSetEnabled,
  scheduledTaskSetSchedule,
  scrubHistory,
  securityConfig,
  serviceControl,
  serviceSetStartOnBoot,
  servicesStatus,
  shareAccess,
  shareSetEnabled,
  sharesList,
  smbClients,
  smbShareCreate,
  smbShareUpdate,
  snapshotClone,
  snapshotSetHold,
  snapshotsList,
  snapshotTaskCreate,
  snapshotTaskRun,
  snapshotTasksList,
  systemDatasetConfig,
  systemGeneralConfig,
  systemHealthReport,
  systemInfo,
  systemNtpStatus,
  systemReboot,
  systemsConnectionStatus,
  systemUpdateApply,
  tasksRecentRuns,
  updateStatus,
  upsConfig,
  userCreate,
  userSetLocked,
  usersList,
  userUpdate,
  vmClone,
  vmConsoleRead,
  vmConsoleWrite,
  vmCreate,
  vmDeviceAdd,
  vmDeviceDetach,
  vmDeviceOrderSet,
  vmDevices,
  vmDeviceUpdate,
  vmDiskImageImport,
  vmGuestAddresses,
  vmLogs,
  vmMemory,
  vmRestart,
  vmsList,
  vmStart,
  vmStop,
  vmUpdate,
};
