// The deploy bounded context's data access (DP2). Every query runs inside
// withOrg(): one transaction, as role deploy_app (which cannot bypass RLS),
// with deploy.org_id set for that transaction only. Row-level security on
// every deploy table (500_deploy_core) then confines the transaction to that
// org: a query that forgets an org filter still sees only its org's rows.
import type { SqlExecutor, TransactionalSqlExecutor } from "../hyperdrive/executor.js";
import { applyDeployAccess, deployAccessSetup } from "./access-grants.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TenancyError extends Error {}

/** Run fn in a transaction confined to one org by row-level security. */
export async function withOrg<T>(db: TransactionalSqlExecutor, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  if (!UUID_RE.test(orgId)) throw new TenancyError("withOrg needs an org uuid");
  // DP-259: the org id is a checked uuid (hex digits and hyphens only), so it is written into the statement: a
  // statement without parameters goes out pipelined behind BEGIN, where a parameter costs a round trip of its own.
  const setup = ["SET LOCAL ROLE deploy_app", `SELECT set_config('deploy.org_id', '${orgId}', true)`];
  // DP-264: within a request, the actor's access grants (access-grants.ts, migration 980's policies). Once the
  // request has resolved them, `deploy.access` is one more statement of the same flight; the first transaction of a
  // limited member's request resolves them first, inside the transaction (applyDeployAccess). Refusals (a scope of
  // another org, grants never read) are thrown here, before anything is sent.
  const access = deployAccessSetup(orgId);
  if (access.statement) setup.push(access.statement);
  const run = access.resolve ? async (tx: SqlExecutor) => (await applyDeployAccess(tx, orgId), fn(tx)) : fn;
  return inTransaction(db, setup, run, `org ${orgId}`);
}

export {
  runWithDeployAccess,
  currentDeployAccess,
  setDeployAccessGrants,
  resolveDeployAccess,
  deployAccessSetup,
  AccessGrantsError,
  ACCESS_RESOURCE_TABLES,
  type DeployAccessGrant,
  type DeployAccessScope,
  type DeployAccessVisibility,
} from "./access-grants.js";

/**
 * Run fn as the platform operator (DP12): sees every org. Only reachable from
 * routes that policy-worker has authorised as platform-admin.
 */
export async function asPlatformAdmin<T>(db: TransactionalSqlExecutor, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  return inTransaction(db, ["SET LOCAL ROLE deploy_app", "SELECT set_config('deploy.platform_admin', 'on', true)"], fn, "platform-admin");
}

/**
 * fn in one transaction after the setup statements: sent with BEGIN in one flight where the executor can
 * (DP-259, createSqlExecutor), else one by one before fn — never skipped (an executor that does not say it runs
 * them is not given them).
 */
async function inTransaction<T>(db: TransactionalSqlExecutor, setup: readonly string[], fn: (tx: SqlExecutor) => Promise<T>, tag: string): Promise<T> {
  if (db.supportsTransactionSetup === true) return db.transaction(fn, { setup, tag });
  return db.transaction(async (tx) => {
    for (const statement of setup) await tx.execute(statement);
    return fn(tx);
  });
}

export {
  listProjects,
  listProjectsWithCounts,
  findProjectByUuid,
  insertProject,
  updateProject,
  deleteProject,
  projectHasResources,
  type DeployProjectRow,
  type DeployProjectListRow,
  type NewProject,
  type ProjectChanges,
} from "./projects.js";
export {
  listEnvironments,
  findEnvironmentByUuid,
  insertEnvironment,
  updateEnvironment,
  deleteEnvironment,
  environmentNameExists,
  environmentHasResources,
  ENVIRONMENT_RESOURCE_TABLES,
  type DeployEnvironmentRow,
  type DeployEnvironmentListRow,
  type NewEnvironment,
  type EnvironmentChanges,
} from "./environments.js";

export { loadKek, orgDek, encryptField, decryptField, isEncrypted, CryptoError, type OrgDek } from "./crypto.js";
export { ENCRYPTED_COLUMNS, isEncryptedColumn } from "./encrypted-columns.js";
export { DEPLOY_UNIQUE_INDEXES, SHARED_VARIABLE_UNIQUE_INDEXES, violatedUniqueIndex, refusingDuplicates, type DeployUniqueIndex } from "./unique-indexes.js";
export {
  listPrivateKeys,
  findPrivateKeyByUuid,
  insertPrivateKey,
  updatePrivateKey,
  deletePrivateKey,
  privateKeyFingerprintExists,
  privateKeyIsInUse,
  privateKeyUsages,
  PRIVATE_KEY_USAGE_TYPES,
  type DeployPrivateKeyRow,
  type DeployPrivateKeyWithSecretRow,
  type DeployPrivateKeyListRow,
  type NewPrivateKey,
  type PrivateKeyChanges,
  type PrivateKeyUsageType,
  type PrivateKeyUsageRow,
  type PrivateKeyUsages,
} from "./private-keys.js";
export {
  listServers,
  findServerByUuid,
  insertServer,
  updateServer,
  updateServerRole,
  forgetSshHostKey,
  setServerPrivateKey,
  deleteServer,
  serverSshEndpointInUse,
  otherBuildServerExists,
  trustServerSshHostKey,
  listServerPrivateKeys,
  findServerSshState,
  updateServerSshSettings,
  pinServerSshHostKey,
  setServerSshHostKeyPending,
  updateServerValidation,
  appendServerValidationLogs,
  mergeServerMetadata,
  listMetricsServers,
  type DeployServerSshStateRow,
  type ServerSshSettingsChanges,
  type DeployServerListRow,
  type DeployServerRow,
  type DeployServerPrivateKeyRow,
  type NewServer,
  type ServerChanges,
  type ServerSettingsChanges,
} from "./servers.js";
export {
  findServerSettings,
  updateServerSettings,
  orgUsesSwarm,
  SERVER_SETTINGS_PAGE_COLUMNS,
  type DeployServerSettingsRow,
  type ServerSettingsPageColumn,
  type ServerSettingsPageChanges,
} from "./server-settings.js";
export {
  disableTransferredServerSettings,
  findTransferServer,
  lockTransferServer,
  parkServerDnsRecords,
  releaseServerGithubRunners,
  saveServerMetadata,
  type DeployTransferServerRow,
} from "./server-transfer.js";
export {
  findImageScanResource,
  listImageScanDeployments,
  listImageScanIgnores,
  listImageScanPolicies,
  listImageScanResources,
  listImageScans,
  listImageScanServers,
  listImageScanVariables,
  listLatestFinishedCommits,
  saveImageScanSummary,
  type ImageScanApplicationRow,
  type ImageScanDatabaseRow,
  type ImageScanDeploymentRow,
  type ImageScanIgnoreRow,
  type ImageScanPolicyRow,
  type ImageScanResources,
  type ImageScanServerRow,
  type ImageScanServicePartRow,
  type ImageScanServiceRow,
  type ImageScanStoredRow,
} from "./image-scans.js";
export {
  listUsableServers,
  listUsableServerDestinations,
  listServerDestinations,
  findDestinationByUuid,
  destinationNetworkExists,
  insertDestination,
  updateDestinationName,
  deleteDestination,
  deleteServerDestinations,
  destinationIsAttached,
  listDestinationResources,
  DESTINATION_TYPES,
  DESTINATION_MORPH_CLASS,
  DEFAULT_STANDALONE_DESTINATION,
  type DestinationType,
  type DeployDestinationRow,
  type DeployUsableServerRow,
  type DeployDestinationResourceRow,
  type NewDestination,
} from "./destinations.js";
export {
  listCloudProviderTokens,
  findCloudProviderTokenByUuid,
  findCloudProviderTokenById,
  insertCloudProviderToken,
  updateCloudProviderToken,
  deleteCloudProviderToken,
  cloudProviderTokenServerCount,
  findServerCloud,
  setServerCloudProviderToken,
  type DeployCloudProviderTokenRow,
  type DeployCloudProviderTokenWithSecretRow,
  type NewCloudProviderToken,
  type CloudProviderTokenChanges,
  type DeployServerCloudRow,
} from "./cloud-tokens.js";
export {
  listCloudInitScripts,
  findCloudInitScriptByUuid,
  insertCloudInitScript,
  updateCloudInitScript,
  deleteCloudInitScript,
  type DeployCloudInitScriptRow,
  type DeployCloudInitScriptWithSecretRow,
  type NewCloudInitScript,
  type CloudInitScriptChanges,
} from "./cloud-init-scripts.js";
export {
  listRegistryServers,
  listServerImageUsers,
  listBuildServerApplications,
  type DeployRegistryServerRow,
  type DeployRegistryUserRow,
} from "./registries.js";
export {
  findServerCaCertificate,
  deleteSslCertificates,
  insertSslCertificate,
  updateSslCertificateContent,
  listSslCertificatesToRegenerate,
  type SslCertificateToRegenerateRow,
  type DeploySslCertificateRow,
  type DeploySslCertificateWithSecretRow,
  type NewSslCertificate,
  type SslCertificateOwner,
} from "./ssl-certificates.js";
export {
  findApplicationLabelSource,
  updateApplicationLabels,
  updateApplicationLabelSettings,
  APPLICATION_LABEL_COLUMNS,
  APPLICATION_LABEL_SETTING_COLUMNS,
  type DeployApplicationLabelRow,
  type ApplicationLabelColumn,
  type ApplicationLabelChanges,
  type ApplicationLabelSettingColumn,
  type ApplicationLabelSettingChanges,
} from "./application-labels.js";
export {
  findApplicationByUuid,
  listEnvironmentApplications,
  listOrgApplications,
  insertDockerImageApplication,
  updateApplicationGeneral,
  listApplicationDomains,
  listResourceServers,
  APPLICATION_WEBHOOK_SECRET_COLUMNS,
  APPLICATION_GENERAL_COLUMNS,
  type DeployApplicationRow,
  type DeployApplicationDomainsRow,
  type DeployResourceServerRow,
  type NewDockerImageApplication,
  type ApplicationWebhookSecretColumn,
  type ApplicationGeneralColumn,
  type ApplicationGeneralChanges,
} from "./applications.js";
export {
  listSharedVariables,
  findSharedVariableById,
  findSharedVariableByKey,
  insertSharedVariable,
  updateSharedVariable,
  deleteSharedVariable,
  deleteSharedVariablesExcept,
  listSharedVariablesOverview,
  listSharedVariableProjects,
  listSharedVariableEnvironments,
  findSharedVariableEnvironment,
  listSharedVariableServers,
  SHARED_VARIABLE_SCOPES,
  type SharedVariableScope,
  type SharedVariableOwner,
  type DeploySharedVariableRow,
  type DeploySharedVariableWithSecretRow,
  type NewSharedVariable,
  type SharedVariableChanges,
  type DeploySharedVariableOverviewRow,
  type DeploySharedVariableProjectRow,
  type DeploySharedVariableEnvironmentRow,
  type DeploySharedVariableServerRow,
} from "./shared-variables.js";
export {
  findApplicationConfiguration,
  updateApplicationConfiguration,
  updateApplicationSettings,
  listServerApplicationContainerNames,
  APPLICATION_CONFIGURATION_COLUMNS,
  APPLICATION_SETTINGS_PAGE_COLUMNS,
  type DeployApplicationConfigurationRow,
  type DeployApplicationContainerNamesRow,
  type ApplicationConfigurationColumn,
  type ApplicationConfigurationChanges,
  type ApplicationSettingsPageColumn,
  type ApplicationSettingsChanges,
} from "./application-settings.js";
export {
  findEnvironmentVariableResource,
  updateEnvironmentVariableSettings,
  listEnvironmentVariables,
  findEnvironmentVariableByUuid,
  findEnvironmentVariablesByKey,
  maxEnvironmentVariableOrder,
  insertEnvironmentVariable,
  updateEnvironmentVariable,
  deleteEnvironmentVariables,
  findSharedVariableForReference,
  listSharedVariableKeys,
  ENVIRONMENT_VARIABLE_MORPH_CLASS,
  ENVIRONMENT_VARIABLE_SETTING_COLUMNS,
  ENVIRONMENT_VARIABLE_COLUMNS,
  databaseEnvironmentVariableResourceType,
  environmentVariableSettingColumns,
  type EnvironmentVariableResourceType,
  type DatabaseEnvironmentVariableResourceType,
  type DeployEnvironmentVariableResourceRow,
  type DeployEnvironmentVariableRow,
  type NewEnvironmentVariable,
  type EnvironmentVariableColumn,
  type EnvironmentVariableChanges,
  type EnvironmentVariableSettingColumn,
  type EnvironmentVariableSettingChanges,
  type SharedVariableRefScope,
  type DeploySharedVariableReferenceRow,
} from "./environment-variables.js";
export {
  APPLICATION_MORPH_CLASS,
  PUBLIC_GITHUB_SOURCE,
  APPLICATION_BUILD_COLUMNS,
  APPLICATION_BUILD_SETTING_COLUMNS,
  insertBuiltApplication,
  findApplicationBuild,
  updateApplicationBuild,
  findOtherApplicationBuildingImage,
  deleteApplicationServiceVariables,
  clearApplicationFileStoragesBasedOnGit,
  type NewApplicationVariable,
  type NewBuiltApplication,
  type DeployApplicationBuildRow,
  type ApplicationBuildColumn,
  type ApplicationBuildChanges,
  type ApplicationBuildSettingColumn,
  type ApplicationBuildSettingChanges,
} from "./application-create.js";
export {
  listPersistentVolumes,
  findPersistentVolume,
  insertPersistentVolume,
  updatePersistentVolume,
  deletePersistentVolume,
  listFileVolumes,
  findFileVolume,
  insertFileVolume,
  updateFileVolume,
  deleteFileVolume,
  PERSISTENT_VOLUME_MORPH_CLASS,
  FILE_VOLUME_MORPH_CLASS,
  PERSISTENT_VOLUME_COLUMNS,
  FILE_VOLUME_COLUMNS,
  type StorageOwner,
  type DeployPersistentVolumeRow,
  type DeployFileVolumeRow,
  type NewPersistentVolume,
  type NewFileVolume,
  type PersistentVolumeChanges,
  type FileVolumeChanges,
} from "./storages.js";
export {
  listTags,
  listResourceTags,
  findTagByName,
  findTagById,
  insertTag,
  resourceHasTag,
  attachTag,
  detachTag,
  detachAllTags,
  copyResourceTags,
  listTagsWithDates,
  findTagByUuid,
  listResourceTagsInPivotOrder,
  renameTag,
  deleteTag,
  type DeployTagApiRow,
  type DeployTagRow,
  type Taggable,
} from "./tags.js";
// DP-97: the team's Tags page.
export {
  listTagsWithCounts,
  listTagApplications,
  listTagServices,
  listActiveDeployments,
  type DeployTagCountRow,
  type DeployTaggedResourceRow,
  type DeployActiveDeploymentRow,
} from "./tag-pages.js";
export {
  listOperationEnvironments,
  listOperationServers,
  listOperationDestinations,
  findOperationEnvironment,
  moveApplication,
  replicateApplication,
  replicateApplicationSettings,
  listApplicationScheduledTaskIds,
  replicateScheduledTask,
  replicatePersistentVolume,
  replicateFileVolume,
  listApplicationEnvironmentVariableIds,
  replicateEnvironmentVariable,
  type DeployOperationEnvironmentRow,
  type DeployOperationServerRow,
  type DeployOperationDestinationRow,
  type DeployOperationEnvironmentTarget,
  type ApplicationReplica,
  // DP-64: a standalone database's Resource Operations and Resource Limits.
  moveDatabase,
  moveService,
  replicateDatabase,
  listDatabaseEnvironmentVariableIds,
  replicateDatabaseEnvironmentVariable,
  listDatabaseBackupScheduleIds,
  replicateDatabaseBackupSchedule,
  findDatabaseLimits,
  updateDatabaseLimits,
  DATABASE_LIMIT_COLUMNS,
  // DP-97: a standalone database's Healthcheck page.
  findDatabaseHealth,
  updateDatabaseHealth,
  DATABASE_HEALTH_COLUMNS,
  type DeployDatabaseHealthRow,
  type DatabaseHealthChanges,
  type DatabaseReplica,
  // DP-108: clone_service()
  replicateService,
  listServiceScheduledTaskIds,
  replicateServiceScheduledTask,
  listServiceEnvironmentVariableIds,
  replicateServiceEnvironmentVariable,
  cloneServiceSecretManagerLink,
  listServiceDatabaseBackupScheduleIds,
  replicateServiceDatabaseBackupSchedule,
  type ServiceReplica,
  type DeployDatabaseLimitsRow,
  type DatabaseLimitChanges,
} from "./resource-operations.js";
export {
  applicationHasDeployments,
  deleteApplication,
  softDeleteApplication,
  cancelActiveApplicationDeployments,
  cancelActivePullRequestDeployments,
  listApplicationVolumesForDeletion,
  type CancelledDeploymentRow,
  type ApplicationVolumeForDeletion,
} from "./application-delete.js";
// DP-136: the rows the Compose parser of an application reads and writes.
export {
  findApplicationComposeRow,
  updateApplicationComposeColumns,
  listApplicationComposeVariables,
  updateApplicationComposeVariable,
  insertApplicationComposeVariable,
  listApplicationComposeVolumes,
  updateApplicationComposeVolume,
  insertApplicationComposeVolume,
  deleteApplicationComposeVolumesByName,
  listApplicationComposeFiles,
  updateApplicationComposeFile,
  insertApplicationComposeFile,
  deleteApplicationComposeFiles,
  type DeployApplicationComposeRow,
  type ApplicationComposeChanges,
  type DeployApplicationComposeVariableRow,
  type ApplicationComposeVariableChanges,
  type NewApplicationComposeVariable,
  type DeployApplicationComposeVolumeRow,
  type DeployApplicationComposeFileRow,
  type ApplicationComposeFileValues,
} from "./application-compose.js";
// DP-58: an application's Git Source, Servers, Webhooks, Scheduled Tasks and Rollback pages.
export {
  findApplicationSource,
  updateApplicationSource,
  listDeployKeys,
  findDeployKey,
  listGitSources,
  findGitSource,
  gitSourceKind,
  gitSourceTable,
  GIT_SOURCE_MORPH_CLASS,
  GIT_SOURCE_KINDS,
  APPLICATION_SOURCE_COLUMNS,
  WEBHOOK_SECRET_COLUMN,
  type GitSourceKind,
  type DeployApplicationSourceRow,
  type DeployGitSourceRow,
  type ApplicationSourceColumn,
  type ApplicationSourceChanges,
} from "./application-source.js";
export {
  listAdditionalDestinations,
  listServerNetworks,
  findDestinationServer,
  findServerNetwork,
  additionalDestinationExists,
  attachAdditionalDestination,
  detachAdditionalDestination,
  promoteAdditionalDestination,
  deleteAdditionalDestinations,
  type DeployServerNetworkRow,
  type DeployAdditionalDestinationRow,
  type DeployDestinationServerRow,
} from "./additional-destinations.js";
export {
  listScheduledTasks,
  findScheduledTask,
  insertScheduledTask,
  updateScheduledTask,
  deleteScheduledTask,
  listScheduledTaskExecutions,
  SCHEDULED_TASK_COLUMNS,
  type ScheduledTaskOwner,
  type DeployScheduledTaskRow,
  type DeployScheduledTaskExecutionRow,
  type NewScheduledTask,
  type ScheduledTaskColumn,
  type ScheduledTaskChanges,
} from "./scheduled-tasks.js";
export { findApplicationRollback, updateApplicationImagesToKeep, type DeployApplicationRollbackRow } from "./application-rollback.js";
export {
  DATABASE_ENGINES,
  DATABASE_TABLES,
  DATABASE_GENERAL_COLUMNS,
  DATABASE_API_COLUMNS,
  databaseOwner,
  writableDatabaseColumns,
  findDatabaseEngineByUuid,
  findDatabaseByUuid,
  listEnvironmentDatabases,
  listOrgDatabases,
  insertDatabase,
  updateDatabase,
  findDatabaseVariable,
  insertDatabaseVariable,
  updateDatabaseVariableValue,
  findDatabaseCertificateValidUntil,
  deleteDatabase,
  listSqliteConnectedVolumes,
  listComposeApplications,
  listDatabaseVolumeNames,
  type DeploySqliteConnectedVolumeRow,
  type DeployComposeApplicationRow,
  type DatabaseEngine,
  type DatabaseTable,
  type DatabaseColumnValue,
  type DeployDatabaseRow,
  type NewDatabase,
  type NewDatabaseVolume,
  type DeployDatabaseVariableRow,
  type NewDatabaseVariable,
} from "./databases.js";
export {
  enqueueDeployment,
  nextQueuable,
  activeBuildsOnServer,
  startQueuedDeployment,
  startNextQueuedDeployments,
  failUnattendedDeployment,
  markDeploymentInProgress,
  markDeployStarted,
  setDeploymentFinishedAt,
  updateDeploymentStatus,
  deploymentStatus,
  appendDeploymentLog,
  appendDeploymentLogs,
  decodeDeploymentLogs,
  findDeploymentByUuid,
  findDeploymentForJob,
  findRunningDeploymentUrl,
  listDeployments,
  deploymentFilterOptions,
  findDeploymentApplicationByUuid,
  findDeploymentApplicationById,
  listApplicationPersistentStorages,
  listApplicationFileStorages,
  updateApplicationDeploymentState,
  rememberServerDockerVersion,
  setApplicationDebugEnabled,
  findServerSshConnection,
  DEPLOYMENT_STATUS,
  FINAL_DEPLOYMENT_STATUSES,
  type DeploymentStatus,
  type DeployDeploymentRow,
  type DeployDeploymentWithLogsRow,
  type DeployDeploymentListRow,
  type NewDeployment,
  type EnqueueResult,
  type DeploymentLogEntry,
  type NewDeploymentLogEntry,
  type PendingDeploymentLogEntry,
  type DeploymentListOptions,
  type DeploymentFilterOptions,
  type DeployDeploymentApplicationRow,
  type DeployPersistentStorageRow,
  type DeployFileStorageRow,
  type ApplicationDeploymentState,
  type DeployServerSshRow,
} from "./deployments.js";
// DP-59: services — the row a one-click service starts as and what its Compose file is parsed into.
export {
  insertParsedService,
  findServiceByUuid,
  listEnvironmentServices,
  listServiceApplications,
  listServiceDatabases,
  findServiceServer,
  SERVICE_MORPH_CLASS,
  SERVICE_PART_MORPH_CLASS,
  type ServicePartKind,
  type NewParsedService,
  type NewServiceApplication,
  type NewServiceDatabase,
  type NewServiceVariable,
  type NewServicePersistentVolume,
  type NewServiceFileVolume,
  type DeployServiceRow,
  type DeployServicePartRow,
  type DeployServiceServerRow,
} from "./services.js";
export {
  findDeploymentBuild,
  setDeploymentCommit,
  setDeploymentCommitMessage,
  reuseDeploymentCommitMessage,
  findPullRequestDeploymentCommit,
  updateApplicationHealthcheck,
  mergeApplicationGitSshKnownHosts,
  findDeploymentUuidsAmong,
  type DeployDeploymentBuildRow,
  type ApplicationHealthcheckChanges,
} from "./deployment-builds.js";
export {
  findDatabaseForOperation,
  listDatabaseStartVariables,
  markDatabaseStarted,
  setDatabaseStatus,
  touchDatabaseLastOnline,
  resetDatabaseRestartCounters,
  findDatabaseCertificate,
  deleteDatabaseCertificates,
  deleteFileVolumesByMountPath,
  insertCertificateFileVolume,
  type DeployDatabaseOperationRow,
  type DeployDatabaseStartVariableRow,
  type DeployDatabaseCertificateRow,
  type NewCertificateFileVolume,
} from "./database-operations.js";
export {
  listS3Storages,
  findS3StorageByUuid,
  findS3StorageById,
  insertS3Storage,
  updateS3Storage,
  setS3StorageUsable,
  setS3StorageSftpHostKey,
  storageTestServerId,
  listSftpLoginKeys,
  findSftpLoginKey,
  type SftpLoginKeyRow,
  teamFileDownloadStorage,
  teamFileDownloadStorageUuid,
  setTeamFileDownloadStorage,
  type FileDownloadStorageRow,
  updateS3StorageColumns,
  type S3StorageColumnChanges,
  s3StorageBackupCount,
  syncScheduleS3Storages,
  deleteS3Storage,
  listS3StorageDatabaseBackups,
  databaseBackupStorageIds,
  disableDatabaseBackupS3,
  STANDALONE_DATABASES_SQL,
  type DeployS3StorageRow,
  type DeployS3StorageWithSecretRow,
  type S3StorageFields,
  type NewS3Storage,
  type DeployStorageBackupRow,
} from "./s3-storages.js";
export {
  listDatabaseBackups,
  findDatabaseBackup,
  insertDatabaseBackup,
  updateDatabaseBackup,
  setDatabaseBackupEnabled,
  availableBackupS3Storages,
  databaseBackupStorages,
  listDatabaseBackupExecutions,
  databaseBackupFiles,
  deleteDatabaseBackup,
  deleteDatabaseBackupExecution,
  databaseBackupExecutionLiveS3Copies,
  setDatabaseBackupPrimaryStorage,
  serverTimezone,
  type DeployDatabaseBackupRow,
  type DeployDatabaseBackupListRow,
  type NewDatabaseBackup,
  type DatabaseBackupChanges,
  type DeployDatabaseBackupExecutionRow,
} from "./database-backups.js";
export {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  NOTIFICATION_SETTINGS_COLUMNS,
  notificationSettingsTable,
  findNotificationSettings,
  ensureNotificationSettings,
  updateNotificationSettings,
  recordNotificationDeliveryFailure,
  recordNotificationDeliverySuccess,
  disableNotificationChannel,
  type NotificationChannel,
  type NotificationEvent,
  type DeployNotificationSettingsRow,
} from "./notification-settings.js";
// DP-66: a service's configuration — its rows loaded for the parser and written back, a part's page, deleting a service.
export {
  findServiceConfiguration,
  listServiceParts,
  findServicePartByUuid,
  listServiceVariables,
  listServicePartVolumes,
  listServicePartFiles,
  updateServiceRow,
  insertServicePart,
  insertServiceVariable,
  insertServicePartStorage,
  deleteServiceVariables,
  deleteServicePartFiles,
  serviceHasRun,
  serviceWasEverStarted,
  setServicePartStatus,
  resetServiceApplicationsRestartLimit,
  deleteService,
  deleteServicePart,
  listDomainOwners,
  listEnvironmentServiceResources,
  listEnvironmentServiceCanvasRows,
  listOrgServiceCanvasRows,
  type DeployEnvironmentServiceRow,
  type DeployEnvironmentServiceCanvasRow,
  type DeployOrgServiceCanvasRow,
  type DeployServiceConfigurationRow,
  type DeployServicePartFullRow,
  type DeployServiceVariableRow,
  type DeployServicePartVolumeRow,
  type DeployServicePartFileRow,
  type ServiceWritable,
  type ServiceRowChanges,
} from "./service-configuration.js";
export { apiRows, apiValue, databasePublicPortTaken, type ApiRow, type ApiTable } from "./api-v1.js";
// DP-72: Git sources — GitHub Apps, the Sources page, what the Git webhooks read and write, previews.
export * from "./git-sources.js";
export * from "./platform-github-sources.js";
// DP-103: GitLab and Gitea sources
export * from "./git-oauth-sources.js";
// DP-79: the platform settings (Coolify's instance settings, row 0 of deploy.instance_settings), for asPlatformAdmin().
export * from "./platform-settings.js";
// DP-101: the platform's Updates, Email and Authentication settings (more of row 0, and deploy.oauth_settings).
export * from "./platform-settings-more.js";
// DP-87: the /api/v1 application create's writes, column by column.
export * from "./api-applications.js";
// DP-92: the environment canvas's stored layout (card positions, visual-only resource links).
export * from "./canvas.js";
// DP-98: the projects, servers, dashboard, shared variable and tag canvases.
export * from "./canvas-views.js";
// DP-99: the console's volume backup pages of an application and a service.
export * from "./volume-backup-pages.js";
// DP-99: the console's Preview Deployments page.
export * from "./preview-pages.js";
// DP-100: the dashboard at / and the environment clone's project name check.
export * from "./dashboard.js";
// DP-102: an application's Swarm and Maintenance Mode pages, a service's Maintenance Mode and Domains pages.
export * from "./config-subpages.js";
// DP-104: integration tokens (Cloudflare, Doppler, Infisical, Vault) and the DNS zones of a Cloudflare token.
export * from "./integration-tokens.js";
// DP-106: a resource's secret manager source
export * from "./secret-manager-links.js";
// DP-105: managed DNS records, their references, and what the DNS API reads around them.
export * from "./managed-dns.js";
// DP-114: the console's Security pages — ignores, stored package lists, an application's image overrides and scan
// settings, an application's policy row, the team page's environments and servers.
export * from "./image-scan-pages.js";
// DP-116: the image scanning settings — the instance-wide policy (the nil UUID's row, migration 740), a team's row and
// its team-wide ignores, the orgs that hold scans, a server's host scan.
export * from "./image-scan-settings.js";
// DP-127: the SSH validation rate limit's counters (migration 750).
export * from "./server-validation-limits.js";
export * from "./private-key-rotations.js";
// DP-142: the scheduled status check — the servers to check, their resources, status changes, notification throttles.
export * from "./monitoring.js";
// DP-145: a database backup's runs — the schedules the cron finds due, the executions, their S3 replicas, the retention.
export * from "./database-backup-runs.js";
export * from "./missing-backups.js";
export * from "./database-operation-cache.js";
export * from "./volume-backup-runs.js";
// DP-146: a server's Docker cleanup — the servers the cron finds due, the applications and deployments it reads, the executions.
export * from "./docker-cleanup.js";
// DP-191: a scheduled task's runs — the tasks the cron finds due, the execution, the failure streak, the stuck executions.
export * from "./scheduled-task-runs.js";
// DP-156: build servers — the ones a deployment can build on, the least busy one, the deployment's reservation.
export * from "./build-servers.js";
// DP-181: an image scan's writes — the scanner's cache entries and the per-server lease (migration 790), SBOM and scan rows.
export * from "./image-scan-run.js";
// DP-215: the version check's candidates and daily limit, the scan notifications' state rows.
export * from "./image-scan-notifications.js";
// DP-219: the image scan gate of an application deployment — its result, "Deploy anyway", the blocked images, reused scans.
export * from "./image-scan-gate.js";
// DP-178: Sentinel — the push endpoint's server lookup across orgs, the heartbeat, the token, the metrics settings.
export * from "./sentinel.js";
export * from "./server-swap.js";
// DP-179: StartLogDrain — a server's log drain columns, its services' networks, the enabled flags.
export * from "./log-drains.js";
// DP-201: SyncGithubDeploymentJob — the deployment's lock, what a sync reads, the GitHub Deployment's id and state.
export * from "./github-deployments.js";
// DP-202: NotifyResourceStoppedJob::expectStop() — a stop Freeploy starts itself, and the status check's read of it.
export * from "./resource-stop-expectations.js";
// DP-207: a deployment to an additional server — the server and network it runs on, and the cache entries of a deployment to several servers.
export * from "./multi-server-deployments.js";
// DP-216: ImageRescanJob — the servers the cron rescans, the owners' previews, retention, unused SBOMs, ended ignores.
export * from "./image-rescan.js";
// DP-217: ScanHostPackages — a server's host package scan written.
export * from "./server-host-scans.js";
export * from "./server-patch-check.js";
export * from "./image-update.js";
// DP-218: ImageScanDigestJob — the digest's states, ending ignores, failing servers, the orgs the cron digests.
export * from "./image-scan-digest.js";
