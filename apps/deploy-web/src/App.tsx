import { pageFor, backupScheduleRedirect, scheduledTaskRedirect, backupLinkRedirect, securitySectionRedirect, type PageKey } from "./routes";
import { Fragment, Suspense, useEffect, useLayoutEffect, useState, useSyncExternalStore, useTransition, type ReactNode } from "react";
import { lazyPage, preloadElement } from "./lib/lazy-page";
import { LocationContext, redirect, router } from "./lib/nav";
import { createPortal } from "react-dom";
import { interceptClick, spaTarget, type Loc, type Navigation } from "./lib/router";
import { beginPage, pageLoading, prefetchPageData, subscribePageLoading, watchEdgeWrites } from "./lib/page-data";
import { ShellHost } from "./layout/ShellHost";

// DP-255: every page is its own chunk, loaded on first use and fetched ahead when a link to it is hovered; signed-in
// pages carry Coolify's whole layout, guest pages do not load it.
const LoginPage = lazyPage(() => import("./pages/Login").then((m) => ({ default: m.LoginPage })));
const RegisterPage = lazyPage(() => import("./pages/Register").then((m) => ({ default: m.RegisterPage })));
const OAuthRedirectPage = lazyPage(() => import("./pages/OAuthLogin").then((m) => ({ default: m.OAuthRedirectPage })));
const OAuthCallbackPage = lazyPage(() => import("./pages/OAuthLogin").then((m) => ({ default: m.OAuthCallbackPage })));
const ForgotPasswordPage = lazyPage(() => import("./pages/ForgotPassword").then((m) => ({ default: m.ForgotPasswordPage })));
const ResetPasswordPage = lazyPage(() => import("./pages/ResetPassword").then((m) => ({ default: m.ResetPasswordPage })));
const ConfirmPasswordPage = lazyPage(() => import("./pages/ConfirmPassword").then((m) => ({ default: m.ConfirmPasswordPage })));
const NotPortedPage = lazyPage(() => import("./pages/NotPorted").then((m) => ({ default: m.NotPortedPage })));
const PasskeysConfirmPage = lazyPage(() => import("./pages/PasskeysConfirm").then((m) => ({ default: m.PasskeysConfirmPage })));
const VerifyEmailPage = lazyPage(() => import("./pages/VerifyEmail").then((m) => ({ default: m.VerifyEmailPage })));
const EmailVerifyLinkPage = lazyPage(() => import("./pages/VerifyEmail").then((m) => ({ default: m.EmailVerifyLinkPage })));
const TwoFactorChallengePage = lazyPage(() => import("./pages/TwoFactorChallenge").then((m) => ({ default: m.TwoFactorChallengePage })));
const TwoFactorRequiredPage = lazyPage(() => import("./pages/TwoFactorRequired").then((m) => ({ default: m.TwoFactorRequiredPage })));
const ProfilePage = lazyPage(() => import("./pages/Profile").then((m) => ({ default: m.ProfilePage })));
const AppearancePage = lazyPage(() => import("./pages/Appearance").then((m) => ({ default: m.AppearancePage })));
const ProjectsPage = lazyPage(() => import("./pages/Projects").then((m) => ({ default: m.ProjectsPage })));
const ProjectShowPage = lazyPage(() => import("./pages/ProjectShow").then((m) => ({ default: m.ProjectShowPage })));
const ProjectEditPage = lazyPage(() => import("./pages/ProjectEdit").then((m) => ({ default: m.ProjectEditPage })));
const EnvironmentResourcesPage = lazyPage(() => import("./pages/EnvironmentResources").then((m) => ({ default: m.EnvironmentResourcesPage })));
const EnvironmentCanvasPage = lazyPage(() => import("./pages/EnvironmentCanvas").then((m) => ({ default: m.EnvironmentCanvasPage })));
const DeployCanvasPage = lazyPage(() => import("./pages/DeployCanvas").then((m) => ({ default: m.DeployCanvasPage })));
// DP-98: the canvases that reuse the environment canvas's view.
const ProjectsCanvasPage = lazyPage(() => import("./pages/CanvasViews").then((m) => ({ default: m.ProjectsCanvasPage })));
const ProjectCanvasPage = lazyPage(() => import("./pages/CanvasViews").then((m) => ({ default: m.ProjectCanvasPage })));
const ServersCanvasPage = lazyPage(() => import("./pages/CanvasViews").then((m) => ({ default: m.ServersCanvasPage })));
const ServerCanvasPage = lazyPage(() => import("./pages/CanvasViews").then((m) => ({ default: m.ServerCanvasPage })));
const DashboardCanvasPage = lazyPage(() => import("./pages/CanvasViews").then((m) => ({ default: m.DashboardCanvasPage })));
const SharedVariablesCanvasPage = lazyPage(() => import("./pages/CanvasViews").then((m) => ({ default: m.SharedVariablesCanvasPage })));
const TagsCanvasPage = lazyPage(() => import("./pages/CanvasViews").then((m) => ({ default: m.TagsCanvasPage })));
const ResourceCreatePage = lazyPage(() => import("./pages/ResourceCreate").then((m) => ({ default: m.ResourceCreatePage })));
const ServiceShowPage = lazyPage(() => import("./pages/ServiceShow").then((m) => ({ default: m.ServiceShowPage })));
const ServicePartPage = lazyPage(() => import("./pages/ServicePart").then((m) => ({ default: m.ServicePartPage })));
const ServiceEnvironmentVariablesPage = lazyPage(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceEnvironmentVariablesPage })));
const ServiceStoragesPage = lazyPage(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceStoragesPage })));
const ServiceTagsPage = lazyPage(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceTagsPage })));
const ServiceDangerPage = lazyPage(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceDangerPage })));
const ApplicationGeneralPage = lazyPage(() => import("./pages/ApplicationGeneral").then((m) => ({ default: m.ApplicationGeneralPage })));
const ApplicationDomainsPage = lazyPage(() => import("./pages/ApplicationDomains").then((m) => ({ default: m.ApplicationDomainsPage })));
const ApplicationAdvancedPage = lazyPage(() => import("./pages/ApplicationAdvanced").then((m) => ({ default: m.ApplicationAdvancedPage })));
const ApplicationHealthcheckPage = lazyPage(() => import("./pages/ApplicationHealthcheck").then((m) => ({ default: m.ApplicationHealthcheckPage })));
const ApplicationResourceLimitsPage = lazyPage(() => import("./pages/ApplicationResourceLimits").then((m) => ({ default: m.ApplicationResourceLimitsPage })));
const ApplicationEnvironmentVariablesPage = lazyPage(() => import("./pages/ApplicationEnvironmentVariables").then((m) => ({ default: m.ApplicationEnvironmentVariablesPage })));
const ApplicationDeploymentsPage = lazyPage(() => import("./pages/ApplicationDeployments").then((m) => ({ default: m.ApplicationDeploymentsPage })));
const ApplicationDeploymentPage = lazyPage(() => import("./pages/ApplicationDeployment").then((m) => ({ default: m.ApplicationDeploymentPage })));
const ApplicationStoragesPage = lazyPage(() => import("./pages/ApplicationStorages").then((m) => ({ default: m.ApplicationStoragesPage })));
const ApplicationTagsPage = lazyPage(() => import("./pages/ApplicationTags").then((m) => ({ default: m.ApplicationTagsPage })));
const ApplicationResourceOperationsPage = lazyPage(() => import("./pages/ApplicationResourceOperations").then((m) => ({ default: m.ApplicationResourceOperationsPage })));
const DatabaseGeneralPage = lazyPage(() => import("./pages/DatabaseGeneral").then((m) => ({ default: m.DatabaseGeneralPage })));
const DatabaseEnvironmentVariablesPage = lazyPage(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseEnvironmentVariablesPage })));
const DatabaseStoragesPage = lazyPage(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseStoragesPage })));
const DatabaseTagsPage = lazyPage(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseTagsPage })));
const DatabaseResourceOperationsPage = lazyPage(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseResourceOperationsPage })));
const DatabaseResourceLimitsPage = lazyPage(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseResourceLimitsPage })));
const DatabaseWebhooksPage = lazyPage(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseWebhooksPage })));
const DatabaseDangerPage = lazyPage(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseDangerPage })));
const ApplicationDangerPage = lazyPage(() => import("./pages/ApplicationDanger").then((m) => ({ default: m.ApplicationDangerPage })));
const ApplicationSourcePage = lazyPage(() => import("./pages/ApplicationSource").then((m) => ({ default: m.ApplicationSourcePage })));
const ApplicationServersPage = lazyPage(() => import("./pages/ApplicationServers").then((m) => ({ default: m.ApplicationServersPage })));
const ApplicationWebhooksPage = lazyPage(() => import("./pages/ApplicationWebhooks").then((m) => ({ default: m.ApplicationWebhooksPage })));
const ApplicationScheduledTasksPage = lazyPage(() => import("./pages/ApplicationScheduledTasks").then((m) => ({ default: m.ApplicationScheduledTasksPage })));
const ApplicationRollbackPage = lazyPage(() => import("./pages/ApplicationRollback").then((m) => ({ default: m.ApplicationRollbackPage })));
const EnvironmentEditPage = lazyPage(() => import("./pages/EnvironmentEdit").then((m) => ({ default: m.EnvironmentEditPage })));
const PrivateKeysPage = lazyPage(() => import("./pages/PrivateKeys").then((m) => ({ default: m.PrivateKeysPage })));
const SourcesPage = lazyPage(() => import("./pages/Sources").then((m) => ({ default: m.SourcesPage })));
const GithubSourcePage = lazyPage(() => import("./pages/SourceGithub").then((m) => ({ default: m.GithubSourcePage })));
const GithubSetupCallbackPage = lazyPage(() => import("./pages/SourceGithub").then((m) => ({ default: m.GithubSetupCallbackPage })));
const CloudTokensPage = lazyPage(() => import("./pages/CloudTokens").then((m) => ({ default: m.CloudTokensPage })));
const CloudTokenShowPage = lazyPage(() => import("./pages/CloudTokenEditor").then((m) => ({ default: m.CloudTokenShowPage })));
const IntegrationTokensPage = lazyPage(() => import("./pages/IntegrationTokens").then((m) => ({ default: m.IntegrationTokensPage })));
const ApiTokensPage = lazyPage(() => import("./pages/ApiTokens").then((m) => ({ default: m.ApiTokensPage })));
const McpConnectionsPage = lazyPage(() => import("./pages/McpConnections").then((m) => ({ default: m.McpConnectionsPage })));
const McpAuthorizePage = lazyPage(() => import("./pages/McpAuthorize").then((m) => ({ default: m.McpAuthorizePage })));
const CloudInitScriptsPage = lazyPage(() => import("./pages/CloudInitScripts").then((m) => ({ default: m.CloudInitScriptsPage })));
const CloudInitScriptShowPage = lazyPage(() => import("./pages/CloudInitScriptEditor").then((m) => ({ default: m.CloudInitScriptShowPage })));
const ServerCloudTokenPage = lazyPage(() => import("./pages/ServerCloudToken").then((m) => ({ default: m.ServerCloudTokenPage })));
const ServerCaCertificatePage = lazyPage(() => import("./pages/ServerCaCertificate").then((m) => ({ default: m.ServerCaCertificatePage })));
const ServersPage = lazyPage(() => import("./pages/Servers").then((m) => ({ default: m.ServersPage })));
const ServerCreatePage = lazyPage(() => import("./pages/ServerCreate").then((m) => ({ default: m.ServerCreatePage })));
const ServerShowPage = lazyPage(() => import("./pages/ServerShow").then((m) => ({ default: m.ServerShowPage })));
const ServerPrivateKeyPage = lazyPage(() => import("./pages/ServerPrivateKey").then((m) => ({ default: m.ServerPrivateKeyPage })));
const ServerAdvancedPage = lazyPage(() => import("./pages/ServerAdvanced").then((m) => ({ default: m.ServerAdvancedPage })));
const ServerDockerCleanupPage = lazyPage(() => import("./pages/ServerDockerCleanup").then((m) => ({ default: m.ServerDockerCleanupPage })));
const ServerLogDrainsPage = lazyPage(() => import("./pages/ServerLogDrains").then((m) => ({ default: m.ServerLogDrainsPage })));
const ServerSwarmPage = lazyPage(() => import("./pages/ServerSwarm").then((m) => ({ default: m.ServerSwarmPage })));
const ServerGithubRunnersPage = lazyPage(() => import("./pages/ServerGithubRunners").then((m) => ({ default: m.ServerGithubRunnersPage })));
const ServerSentinelPage = lazyPage(() => import("./pages/ServerSentinel").then((m) => ({ default: m.ServerSentinelPage })));
const ServerDestinationsPage = lazyPage(() => import("./pages/ServerDestinations").then((m) => ({ default: m.ServerDestinationsPage })));
const ServerRegistriesPage = lazyPage(() => import("./pages/ServerRegistries").then((m) => ({ default: m.ServerRegistriesPage })));
// DP-96
const ServerProxyPage = lazyPage(() => import("./pages/ServerProxy").then((m) => ({ default: m.ServerProxyPage })));
const ServerSecurityPage = lazyPage(() => import("./pages/ServerSecurity").then((m) => ({ default: m.ServerSecurityPage })));
const ServerCloudflareTunnelPage = lazyPage(() => import("./pages/ServerCloudflareTunnel").then((m) => ({ default: m.ServerCloudflareTunnelPage })));
const RuntimeLogsPage = lazyPage(() => import("./pages/RuntimeLogs").then((m) => ({ default: m.RuntimeLogsPage })));
const ServerTerminalPage = lazyPage(() => import("./pages/Terminal").then((m) => ({ default: m.ServerTerminalPage })));
const ResourceTerminalPage = lazyPage(() => import("./pages/Terminal").then((m) => ({ default: m.ResourceTerminalPage })));
const GlobalTerminalPage = lazyPage(() => import("./pages/Terminal").then((m) => ({ default: m.GlobalTerminalPage })));
const ContainerFilesPage = lazyPage(() => import("./pages/ContainerFiles").then((m) => ({ default: m.ContainerFilesPage })));
const ServerMetricsPage = lazyPage(() => import("./pages/ServerMetrics").then((m) => ({ default: m.ServerMetricsPage })));
const FleetMetricsPage = lazyPage(() => import("./pages/FleetMetrics").then((m) => ({ default: m.FleetMetricsPage })));
const ResourceMetricsPage = lazyPage(() => import("./pages/ResourceMetrics").then((m) => ({ default: m.ResourceMetricsPage })));
const TeamAnalyticsPage = lazyPage(() => import("./pages/Analytics").then((m) => ({ default: m.TeamAnalyticsPage })));
const ServerAnalyticsPage = lazyPage(() => import("./pages/Analytics").then((m) => ({ default: m.ServerAnalyticsPage })));
const ResourceAnalyticsPage = lazyPage(() => import("./pages/Analytics").then((m) => ({ default: m.ResourceAnalyticsPage })));
const ServerSentinelLogsPage = lazyPage(() => import("./pages/ServerSentinelLogs").then((m) => ({ default: m.ServerSentinelLogsPage })));
const ServerTransferPage = lazyPage(() => import("./pages/ServerTransfer").then((m) => ({ default: m.ServerTransferPage })));
const ServerResourcesPage = lazyPage(() => import("./pages/ServerResources").then((m) => ({ default: m.ServerResourcesPage })));
const ServerImagesPage = lazyPage(() => import("./pages/ServerImages").then((m) => ({ default: m.ServerImagesPage })));
const RegistriesPage = lazyPage(() => import("./pages/Registries").then((m) => ({ default: m.RegistriesPage })));
const SharedVariablesPage = lazyPage(() => import("./pages/SharedVariables").then((m) => ({ default: m.SharedVariablesPage })));
const DestinationsPage = lazyPage(() => import("./pages/Destinations").then((m) => ({ default: m.DestinationsPage })));
const DestinationShowPage = lazyPage(() => import("./pages/DestinationShow").then((m) => ({ default: m.DestinationShowPage })));
const DestinationResourcesPage = lazyPage(() => import("./pages/DestinationResources").then((m) => ({ default: m.DestinationResourcesPage })));
const StoragesPage = lazyPage(() => import("./pages/Storages").then((m) => ({ default: m.StoragesPage })));
const StorageShowPage = lazyPage(() => import("./pages/Storages").then((m) => ({ default: m.StorageShowPage })));
const DatabaseBackupsPage = lazyPage(() => import("./pages/DatabaseBackups").then((m) => ({ default: m.DatabaseBackupsPage })));
const ServerDeletePage = lazyPage(() => import("./pages/ServerDelete").then((m) => ({ default: m.ServerDeletePage })));
const NotificationSettingsPage = lazyPage(() => import("./pages/NotificationSettings").then((m) => ({ default: m.NotificationSettingsPage })));
const TeamGeneralPage = lazyPage(() => import("./pages/Team").then((m) => ({ default: m.TeamGeneralPage })));
const TeamMembersPage = lazyPage(() => import("./pages/Team").then((m) => ({ default: m.TeamMembersPage })));
const InvitationPage = lazyPage(() => import("./pages/Team").then((m) => ({ default: m.InvitationPage })));
const TeamAuditLogPage = lazyPage(() => import("./pages/TeamAuditLog").then((m) => ({ default: m.TeamAuditLogPage })));
const TeamDangerPage = lazyPage(() => import("./pages/TeamDanger").then((m) => ({ default: m.TeamDangerPage })));
const BoardingPage = lazyPage(() => import("./pages/Boarding").then((m) => ({ default: m.BoardingPage })));
// The subscription pages (DP-82).
const SubscriptionPage = lazyPage(() => import("./pages/Subscription").then((m) => ({ default: m.SubscriptionPage })));
const SubscriptionNewPage = lazyPage(() => import("./pages/Subscription").then((m) => ({ default: m.SubscriptionNewPage })));
// The platform operator's pages (DP-79).
const SettingsGeneralPage = lazyPage(() => import("./pages/PlatformSettings").then((m) => ({ default: m.SettingsGeneralPage })));
const SettingsAdvancedPage = lazyPage(() => import("./pages/PlatformSettings").then((m) => ({ default: m.SettingsAdvancedPage })));
const SettingsUpdatesPage = lazyPage(() => import("./pages/PlatformSettingsMore").then((m) => ({ default: m.SettingsUpdatesPage })));
const SettingsBackupPage = lazyPage(() => import("./pages/PlatformSettingsMore").then((m) => ({ default: m.SettingsBackupPage })));
const SettingsEmailPage = lazyPage(() => import("./pages/PlatformSettingsMore").then((m) => ({ default: m.SettingsEmailPage })));
const SettingsOauthPage = lazyPage(() => import("./pages/PlatformSettingsMore").then((m) => ({ default: m.SettingsOauthPage })));
const AdminPage = lazyPage(() => import("./pages/PlatformAdmin").then((m) => ({ default: m.AdminPage })));
const TeamAdminViewPage = lazyPage(() => import("./pages/PlatformAdmin").then((m) => ({ default: m.TeamAdminViewPage })));
// DP-97: the remaining resource pages.
const ServiceScheduledTasksPage = lazyPage(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceScheduledTasksPage })));
const ServiceWebhooksPage = lazyPage(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceWebhooksPage })));
const ServiceResourceOperationsPage = lazyPage(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceResourceOperationsPage })));
const DatabaseHealthcheckPage = lazyPage(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseHealthcheckPage })));
const TagsPage = lazyPage(() => import("./pages/Tags").then((m) => ({ default: m.TagsPage })));
const DatabaseServersPage = lazyPage(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseServersPage })));
// DP-99: the storage backups of an application and a service, and an application's preview deployments.
const ApplicationBackupsPage = lazyPage(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ApplicationBackupsPage })));
const ApplicationBackupShowPage = lazyPage(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ApplicationBackupShowPage })));
const ServiceStorageBackupsPage = lazyPage(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ServiceStorageBackupsPage })));
const ServiceStorageBackupRedirectPage = lazyPage(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ServiceStorageBackupRedirectPage })));
const ServiceDatabaseBackupsRedirectPage = lazyPage(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ServiceDatabaseBackupsRedirectPage })));
const ApplicationPreviewsPage = lazyPage(() => import("./pages/ApplicationPreviews").then((m) => ({ default: m.ApplicationPreviewsPage })));
// DP-100: the dashboard and an environment's Clone page.
const DashboardPage = lazyPage(() => import("./pages/Dashboard").then((m) => ({ default: m.DashboardPage })));
const EnvironmentClonePage = lazyPage(() => import("./pages/EnvironmentClone").then((m) => ({ default: m.EnvironmentClonePage })));
// DP-102: an application's Maintenance Mode and Swarm, a service's Domains and Maintenance Mode, and /select-team.
const ApplicationMaintenancePage = lazyPage(() => import("./pages/ConfigSubpages").then((m) => ({ default: m.ApplicationMaintenancePage })));
const ApplicationSwarmPage = lazyPage(() => import("./pages/ConfigSubpages").then((m) => ({ default: m.ApplicationSwarmPage })));
const ServiceMaintenancePage = lazyPage(() => import("./pages/ConfigSubpages").then((m) => ({ default: m.ServiceMaintenancePage })));
const ServiceDomainsPage = lazyPage(() => import("./pages/ServiceDomains").then((m) => ({ default: m.ServiceDomainsPage })));
const SelectTeamPage = lazyPage(() => import("./pages/ConfigSubpages").then((m) => ({ default: m.SelectTeamPage })));
// DP-103: a GitLab App's and a Gitea / Forgejo App's pages, and their OAuth redirects.
const OauthSourcePage = lazyPage(() => import("./pages/SourceOauth").then((m) => ({ default: m.OauthSourcePage })));
const OauthCallbackPage = lazyPage(() => import("./pages/SourceOauth").then((m) => ({ default: m.OauthCallbackPage })));
// DP-114: a resource's Security page and its SBOM downloads, and the team's Security page.
const ApplicationVulnerabilitiesPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.ApplicationVulnerabilitiesPage })));
const ApplicationSbomPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.ApplicationSbomPage })));
const ServiceVulnerabilitiesPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.ServiceVulnerabilitiesPage })));
const ServiceSbomPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.ServiceSbomPage })));
const DatabaseVulnerabilitiesPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.DatabaseVulnerabilitiesPage })));
const DatabaseSbomPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.DatabaseSbomPage })));
const FleetVulnerabilitiesPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.FleetVulnerabilitiesPage })));
const InstanceImageScanningPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.InstanceImageScanningPage })));
const TeamImageScanningPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.TeamImageScanningPage })));
const ServerImageScanningPage = lazyPage(() => import("./pages/ImageScan").then((m) => ({ default: m.ServerImageScanningPage })));
const ServerCreateCloudPage = lazyPage(() => import("./pages/ServerCreateCloud").then((m) => ({ default: m.ServerCreateCloudPage })));

/** routes/web.php: security.private-key.show is redirect()->route('security.private-key.index'). */
function RedirectTo({ path }: { path: string }) {
  useEffect(() => redirect(path), [path]);
  return null;
}

/** The page routes.ts names for a path (DP-255: a function of the location, not of window.location). */
function routeElement(page: PageKey, pathname: string): ReactNode {
  switch (page) {
    case "login":
      return <LoginPage />;
    // freeploy-mcp-oauth MO2: an MCP client's authorization request.
    case "oauth.authorize":
      return <McpAuthorizePage />;
    // DP-122: sign in with GitHub or Google.
    case "auth.redirect":
      return <OAuthRedirectPage />;
    case "auth.callback":
      return <OAuthCallbackPage />;
    case "register":
      return <RegisterPage />;
    case "forgot-password":
      return <ForgotPasswordPage />;
    case "reset-password":
      return <ResetPasswordPage />;
    case "two-factor.required":
      return (
          <TwoFactorRequiredPage />
      );
    case "profile.passkeys.confirm":
      return <PasskeysConfirmPage />;
    case "verify.email":
      return <VerifyEmailPage />;
    case "verify.verify":
      return <EmailVerifyLinkPage />;
    case "password.confirm":
      return <ConfirmPasswordPage />;
    case "two-factor.login":
      return <TwoFactorChallengePage />;
    case "profile":
      return (
          <ProfilePage />
      );
    case "profile.appearance":
      return (
          <AppearancePage />
      );
    case "project.index":
      return (
          <ProjectsPage />
      );
    case "project.show":
      return (
          <ProjectShowPage />
      );
    case "project.edit":
      return (
          <ProjectEditPage />
      );
    case "project.resource.index":
      return (
          <EnvironmentResourcesPage />
      );
    case "project.environment.canvas":
      return (
          <EnvironmentCanvasPage />
      );
    case "deploy-canvas":
      return (
          <DeployCanvasPage />
      );
    case "project.canvas.index":
      return (
          <ProjectsCanvasPage />
      );
    case "project.canvas":
      return (
          <ProjectCanvasPage />
      );
    case "server.canvas.index":
      return (
          <ServersCanvasPage />
      );
    case "server.canvas":
      return (
          <ServerCanvasPage />
      );
    case "dashboard.canvas":
      return (
          <DashboardCanvasPage />
      );
    case "shared-variables.team.canvas":
    case "shared-variables.project.canvas":
    case "shared-variables.environment.canvas":
    case "shared-variables.server.canvas":
      return (
          <SharedVariablesCanvasPage />
      );
    case "tags.canvas":
      return (
          <TagsCanvasPage />
      );
    case "project.environment.edit":
      return (
          <EnvironmentEditPage />
      );
    case "project.resource.create":
      return (
          <ResourceCreatePage />
      );
    case "project.application.configuration":
      return (
          <ApplicationGeneralPage />
      );
    case "project.application.domains":
      return (
          <ApplicationDomainsPage />
      );
    case "project.application.advanced":
      return (
          <ApplicationAdvancedPage />
      );
    case "project.application.healthcheck":
      return (
          <ApplicationHealthcheckPage />
      );
    case "project.application.resource-limits":
      return (
          <ApplicationResourceLimitsPage />
      );
    case "project.application.environment-variables":
      return (
          <ApplicationEnvironmentVariablesPage />
      );
    case "project.application.persistent-storage":
      return (
          <ApplicationStoragesPage />
      );
    case "project.application.tags":
      return (
          <ApplicationTagsPage />
      );
    case "project.application.resource-operations":
      return (
          <ApplicationResourceOperationsPage />
      );
    case "project.application.danger":
      return (
          <ApplicationDangerPage />
      );
    case "project.application.source":
      return (
          <ApplicationSourcePage />
      );
    case "project.application.servers":
      return (
          <ApplicationServersPage />
      );
    case "project.application.webhooks":
      return (
          <ApplicationWebhooksPage />
      );
    case "project.application.scheduled-tasks":
      return (
          <ApplicationScheduledTasksPage />
      );
    case "project.application.rollback":
      return (
          <ApplicationRollbackPage />
      );
    case "project.database.configuration":
      return (
          <DatabaseGeneralPage />
      );
    case "project.database.environment-variables":
      return (
          <DatabaseEnvironmentVariablesPage />
      );
    case "project.database.persistent-storage":
      return (
          <DatabaseStoragesPage />
      );
    case "project.database.tags":
      return (
          <DatabaseTagsPage />
      );
    case "project.database.resource-operations":
      return (
          <DatabaseResourceOperationsPage />
      );
    case "project.database.resource-limits":
      return (
          <DatabaseResourceLimitsPage />
      );
    case "project.database.webhooks":
      return (
          <DatabaseWebhooksPage />
      );
    case "project.database.danger":
      return (
          <DatabaseDangerPage />
      );
    case "project.application.deployment.index":
      return (
          <ApplicationDeploymentsPage />
      );
    case "project.application.deployment.show":
      return (
          <ApplicationDeploymentPage />
      );
    case "project.service.configuration":
      return (
          <ServiceShowPage />
      );
    case "project.service.index":
      return (
          <ServicePartPage />
      );
    case "project.service.environment-variables":
      return (
          <ServiceEnvironmentVariablesPage />
      );
    case "project.service.storages":
      return (
          <ServiceStoragesPage />
      );
    case "project.service.tags":
      return (
          <ServiceTagsPage />
      );
    case "project.service.danger":
      return (
          <ServiceDangerPage />
      );
    case "source.all":
      return (
          <SourcesPage />
      );
    case "source.github.show":
      return (
          <GithubSourcePage tab="general" />
      );
    case "source.github.permissions":
      return (
          <GithubSourcePage tab="permissions" />
      );
    case "source.github.resources":
      return (
          <GithubSourcePage tab="resources" />
      );
    case "source.github.danger":
      return (
          <GithubSourcePage tab="danger" />
      );
    case "source.github.redirect":
      return (
          <GithubSetupCallbackPage kind="redirect" />
      );
    case "source.github.install":
      return (
          <GithubSetupCallbackPage kind="install" />
      );
    case "security.private-key.index":
      return (
          <PrivateKeysPage />
      );
    case "security.private-key.show":
      return <RedirectTo path="/security/private-key" />;
    case "security.cloud-tokens":
      return (
          <CloudTokensPage />
      );
    case "security.cloud-tokens.show":
      return (
          <CloudTokenShowPage />
      );
    case "security.integration-tokens":
      return (
          <IntegrationTokensPage />
      );
    case "security.api-tokens":
      return (
          <ApiTokensPage />
      );
    case "security.mcp-connections":
      return <McpConnectionsPage />;
    case "security.cloud-init-scripts":
      return (
          <CloudInitScriptsPage />
      );
    case "security.cloud-init-scripts.show":
      return (
          <CloudInitScriptShowPage />
      );
    case "server.cloud-provider-token":
      return (
          <ServerCloudTokenPage />
      );
    case "server.ca-certificate":
      return (
          <ServerCaCertificatePage />
      );
    case "server.index":
      return (
          <ServersPage />
      );
    case "server.create":
    case "server.create.manual":
      return (
          <ServerCreatePage manual={pageFor(pathname) === "server.create.manual"} />
      );
    case "server.show":
      return (
          <ServerShowPage />
      );
    case "server.private-key":
      return (
          <ServerPrivateKeyPage />
      );
    case "server.advanced":
      return (
          <ServerAdvancedPage />
      );
    case "server.docker-cleanup":
      return (
          <ServerDockerCleanupPage />
      );
    case "server.log-drains":
      return (
          <ServerLogDrainsPage />
      );
    case "server.swarm":
      return (
          <ServerSwarmPage />
      );
    case "server.github-runners":
      return (
          <ServerGithubRunnersPage />
      );
    case "server.sentinel":
      return (
          <ServerSentinelPage />
      );
    case "server.delete":
      return (
          <ServerDeletePage />
      );
    case "server.destinations":
      return (
          <ServerDestinationsPage />
      );
    case "server.registries":
      return (
          <ServerRegistriesPage />
      );
    // DP-96
    case "server.proxy":
    case "server.proxy.dynamic-confs":
    case "server.proxy.certificates":
    case "server.proxy.logs": {
      const proxyPages = { "server.proxy": "configuration", "server.proxy.dynamic-confs": "dynamic-confs", "server.proxy.certificates": "certificates", "server.proxy.logs": "logs" } as const;
      return (
          <ServerProxyPage page={proxyPages[pageFor(pathname) as keyof typeof proxyPages]} />
      );
    }
    case "server.security":
    case "server.security.patches":
      return (
          <ServerSecurityPage page={pageFor(pathname) === "server.security.patches" ? "patches" : "overview"} />
      );
    case "server.cloudflare-tunnel":
      return (
          <ServerCloudflareTunnelPage />
      );
    case "server.sentinel.logs":
      return (
          <ServerSentinelLogsPage />
      );
    case "server.transfer":
      return (
          <ServerTransferPage />
      );
    case "server.resources":
      return (
          <ServerResourcesPage />
      );
    case "server.docker-images":
      return (
          <ServerImagesPage />
      );
    case "shared-variables.index":
    case "shared-variables.team.index":
    case "shared-variables.project.index":
    case "shared-variables.project.show":
    case "shared-variables.environment.index":
    case "shared-variables.environment.show":
    case "shared-variables.server.index":
    case "shared-variables.server.show":
      return (
          <SharedVariablesPage page={pageFor(pathname)} />
      );
    case "registries.index":
      return (
          <RegistriesPage />
      );
    case "destination.index":
      return (
          <DestinationsPage />
      );
    case "destination.show":
    case "destination.danger":
      return (
          <DestinationShowPage danger={pageFor(pathname) === "destination.danger"} />
      );
    case "destination.resources":
      return (
          <DestinationResourcesPage />
      );
    case "storage.index":
      return (
          <StoragesPage />
      );
    case "storage.show":
    case "storage.resources":
    case "storage.danger":
      return (
          <StorageShowPage tab={({ "storage.show": "general", "storage.resources": "resources", "storage.danger": "danger" } as const)[pageFor(pathname) as "storage.show"]} />
      );
    case "project.database.backup.index":
      return (
          <DatabaseBackupsPage />
      );
    case "project.database.backup.show":
      return <RedirectTo path={backupScheduleRedirect(pathname)} />;
    case "notifications.email":
    case "notifications.discord":
    case "notifications.telegram":
    case "notifications.slack":
    case "notifications.pushover":
    case "notifications.webhook":
      return (
          <NotificationSettingsPage channel={pageFor(pathname).slice("notifications.".length) as "email"} />
      );
    case "team.index":
      return (
          <TeamGeneralPage />
      );
    case "team.member.index":
      return (
          <TeamMembersPage />
      );
    case "team.invitation.show":
      return (
          <InvitationPage />
      );
    case "team.audit-log":
      return (
          <TeamAuditLogPage />
      );
    case "team.danger-zone":
      return (
          <TeamDangerPage />
      );
    case "onboarding":
      return (
          <BoardingPage />
      );
    case "subscription.show":
      return (
          <SubscriptionPage />
      );
    case "subscription.index":
      return (
          <SubscriptionNewPage />
      );
    case "settings.index":
      return (
          <SettingsGeneralPage />
      );
    case "settings.advanced":
      return (
          <SettingsAdvancedPage />
      );
    // DP-101: the platform's Updates, Backup, Email and Authentication.
    case "settings.updates":
      return (
          <SettingsUpdatesPage />
      );
    case "settings.backup":
      return (
          <SettingsBackupPage />
      );
    case "settings.email":
      return (
          <SettingsEmailPage />
      );
    case "settings.oauth":
    case "settings.oauth.provider":
      return (
          <SettingsOauthPage provider={pathname.replace(/\/+$/, "").split("/")[3] ?? null} />
      );
    case "admin.index":
      return (
          <AdminPage />
      );
    case "team.admin-view":
      return (
          <TeamAdminViewPage />
      );
    // DP-97: the remaining resource pages.
    case "project.service.scheduled-tasks.show":
      return (
          <ServiceScheduledTasksPage />
      );
    case "project.service.scheduled-tasks":
    case "project.application.scheduled-tasks.task":
      return <RedirectTo path={scheduledTaskRedirect(pathname)} />;
    case "project.service.webhooks":
      return (
          <ServiceWebhooksPage />
      );
    case "project.service.resource-operations":
      return (
          <ServiceResourceOperationsPage />
      );
    case "project.service.index.advanced":
      return (
          <ServicePartPage />
      );
    case "project.database.healthcheck":
      return (
          <DatabaseHealthcheckPage />
      );
    case "project.database.servers":
      return (
          <DatabaseServersPage />
      );
    case "tags.show":
      return (
          <TagsPage />
      );
    // DP-99: the storage backups and the preview deployments.
    case "project.application.backup.index":
      return (
          <ApplicationBackupsPage />
      );
    case "project.application.backup.show":
      return (
          <ApplicationBackupShowPage />
      );
    case "project.application.backup.redirect":
    case "project.service.import-backup.redirect":
      return <RedirectTo path={backupLinkRedirect(pathname)} />;
    case "project.service.volume-backups.index":
      return (
          <ServiceStorageBackupsPage />
      );
    case "project.service.volume-backups.show":
      return (
          <ServiceStorageBackupRedirectPage />
      );
    case "project.service.database.backups":
      return (
          <ServiceDatabaseBackupsRedirectPage />
      );
    case "project.application.preview-deployments":
      return (
          <ApplicationPreviewsPage />
      );
    // DP-100: the dashboard (/dashboard is Coolify's catch-all, which sends a signed-in user home), and Clone.
    case "dashboard":
      return (
          <DashboardPage />
      );
    case "dashboard.fallback":
      return <RedirectTo path="/" />;
    case "project.clone-me":
      return (
          <EnvironmentClonePage />
      );
    // DP-102: the configuration sub-pages and /select-team.
    case "project.application.maintenance":
      return (
          <ApplicationMaintenancePage />
      );
    case "project.application.swarm":
      return (
          <ApplicationSwarmPage />
      );
    case "project.service.domains":
      return (
          <ServiceDomainsPage />
      );
    case "project.service.maintenance":
      return (
          <ServiceMaintenancePage />
      );
    case "team.select":
      return (
          <SelectTeamPage />
      );
    // DP-103: the GitLab and Gitea sources.
    case "source.gitlab.show":
      return (
          <OauthSourcePage kind="gitlab" />
      );
    case "source.gitea.show":
      return (
          <OauthSourcePage kind="gitea" />
      );
    case "source.gitlab.redirect":
      return (
          <OauthCallbackPage kind="gitlab" />
      );
    case "source.gitea.redirect":
      return (
          <OauthCallbackPage kind="gitea" />
      );
    // DP-172: the runtime Logs pages.
    case "project.application.logs":
      return (
          <RuntimeLogsPage kind="application" />
      );
    case "project.database.logs":
      return (
          <RuntimeLogsPage kind="database" />
      );
    case "project.service.logs":
      return (
          <RuntimeLogsPage kind="service" />
      );
    // DP-212: the Metrics pages.
    case "server.metrics":
      return (
          <ServerMetricsPage />
      );
    // DP-310: the team's Metrics page.
    case "metrics":
      return (
          <FleetMetricsPage />
      );
    case "project.application.metrics":
      return (
          <ResourceMetricsPage kind="application" />
      );
    case "project.database.metrics":
      return (
          <ResourceMetricsPage kind="database" />
      );
    // DP-334: the Analytics pages.
    case "analytics":
      return (
          <TeamAnalyticsPage />
      );
    case "server.analytics":
      return (
          <ServerAnalyticsPage />
      );
    case "project.application.analytics":
      return (
          <ResourceAnalyticsPage kind="application" />
      );
    case "project.service.analytics":
      return (
          <ResourceAnalyticsPage kind="service" />
      );
    // DP-193: the Terminal pages.
    case "server.command":
      return (
          <ServerTerminalPage />
      );
    case "project.application.command":
      return (
          <ResourceTerminalPage kind="application" />
      );
    case "project.database.command":
      return (
          <ResourceTerminalPage kind="database" />
      );
    case "project.service.command":
      return (
          <ResourceTerminalPage kind="service" />
      );
    // DP-336: the Files pages.
    case "project.application.files":
      return (
          <ContainerFilesPage kind="application" />
      );
    case "project.database.files":
      return (
          <ContainerFilesPage kind="database" />
      );
    case "project.service.files":
      return (
          <ContainerFilesPage kind="service" />
      );
    // DP-236: the global Terminal page.
    case "terminal":
      return (
          <GlobalTerminalPage />
      );
    // DP-114: the Security pages.
    case "project.application.vulnerabilities":
      return (
          <ApplicationVulnerabilitiesPage />
      );
    case "project.application.vulnerabilities.sbom":
      return (
          <ApplicationSbomPage />
      );
    case "project.service.vulnerabilities":
      return (
          <ServiceVulnerabilitiesPage />
      );
    case "project.service.vulnerabilities.sbom":
      return (
          <ServiceSbomPage />
      );
    case "project.database.vulnerabilities":
      return (
          <DatabaseVulnerabilitiesPage />
      );
    case "project.database.vulnerabilities.sbom":
      return (
          <DatabaseSbomPage />
      );
    case "vulnerabilities":
      return (
          <FleetVulnerabilitiesPage />
      );
    // DP-116: the image scanning settings.
    case "settings.image-scanning":
      return (
          <InstanceImageScanningPage />
      );
    case "team.image-scanning":
      return (
          <TeamImageScanningPage />
      );
    case "server.security.vulnerabilities":
      return (
          <ServerImageScanningPage />
      );
    case "server.security.image-scanning":
      // routes/web.php: redirect(route('server.security.vulnerabilities', …)).
      return <RedirectTo path={pathname.replace(/\/security\/image-scanning\/?$/, "/security/vulnerabilities")} />;
    // DP-118
    case "server.create.type":
    case "server.create.token":
      return (
          <ServerCreateCloudPage />
      );
    case "server.security.terminal-access":
    case "server.security.host-key":
      // routes/web.php: redirect(route('server.security', …).'#'.$section).
      return <RedirectTo path={securitySectionRedirect(pathname)} />;
    default:
      return <NotPortedPage />;
  }
}

// ---------------------------------------------------------------- DP-255: the single-page app

/** What is on screen: its location, and a number that changes when the page does (the page's key). */
interface View {
  loc: Loc;
  page: number;
  nav: Navigation | null;
}

/** How long the current page stays while the next one's chunk and remembered data load (then it swaps anyway). */
const PREPARE_MS = 800;
/** How long a navigation keeps trying to restore a scroll position or reach a fragment while the page renders. */
const SCROLL_SETTLE_MS = 1500;

const scrollPositions = new Map<string, number>();

/** Fetch ahead what a page needs: its chunk, and the data it loaded the last time it was opened. */
function prepare(loc: Loc): Promise<unknown> {
  return Promise.all([preloadElement(routeElement(pageFor(loc.pathname), loc.pathname)), prefetchPageData(loc.pathname + loc.search)]);
}

const intents = new Map<string, number>();
function prefetchLink(href: string): void {
  const to = spaTarget(href, window.location);
  if (to === null) return;
  const now = Date.now();
  if (now - (intents.get(to) ?? 0) < 2000) return;
  intents.set(to, now);
  const u = new URL(to, window.location.href);
  void prepare({ pathname: u.pathname, search: u.search, hash: u.hash }).catch(() => undefined);
}

function anchorOf(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest("a[href]") : null;
}

function settle(step: () => boolean): void {
  const until = Date.now() + SCROLL_SETTLE_MS;
  const tick = () => {
    if (step() || Date.now() > until) return;
    requestAnimationFrame(tick);
  };
  tick();
}

function scrollTo(y: number): boolean {
  window.scrollTo(0, y);
  return Math.abs(window.scrollY - y) < 2;
}

function scrollToFragment(hash: string): boolean {
  let id = hash.slice(1);
  try {
    id = decodeURIComponent(id);
  } catch {
    /* keep it as written */
  }
  const el = id ? document.getElementById(id) : null;
  if (!el) return false;
  el.scrollIntoView();
  return true;
}

/** A slim bar at the top while the next page (or a page's first data) is on its way; nothing for a quick one. */
function ProgressBar({ active }: { active: boolean }) {
  const [shown, setShown] = useState(false);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (active) {
      setDone(false);
      const t = setTimeout(() => setShown(true), 120);
      return () => clearTimeout(t);
    }
    if (!shown) return;
    setDone(true);
    const t = setTimeout(() => (setShown(false), setDone(false)), 250);
    return () => clearTimeout(t);
  }, [active, shown]);
  return (
    <div
      role="progressbar"
      aria-hidden={!shown}
      aria-label="Loading page"
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        height: 2,
        zIndex: 10001,
        pointerEvents: "none",
        background: "var(--color-coollabs, #6b16ed)",
        width: !shown ? "0%" : done ? "100%" : "85%",
        opacity: shown && !done ? 1 : 0,
        transition: !shown ? "none" : done ? "width 150ms ease-out, opacity 250ms ease-in 100ms" : "width 6s cubic-bezier(0.1, 0.6, 0.2, 1)",
      }}
    />
  );
}

/** While a page's chunk loads on a cold start: the bar, and nothing else (outside the page's place, which the shell watches). */
function ColdStart() {
  return createPortal(<ProgressBar active />, document.body);
}

export function App() {
  const r = router();
  const [view, setView] = useState<View>(() => ({ loc: r.current(), page: 0, nav: null }));
  const [isPending, startTransition] = useTransition();
  const [preparing, setPreparing] = useState(false);
  const loading = useSyncExternalStore(subscribePageLoading, pageLoading);

  useEffect(() => {
    watchEdgeWrites();
    if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
    let seq = 0;
    const unsubscribe = r.subscribe((nav) => {
      const id = ++seq;
      if (!nav.remount) {
        setView((v) => ({ ...v, loc: nav.loc, nav }));
        return;
      }
      // The page on screen stays (and the bar shows) until the next one's chunk and remembered data are here.
      setPreparing(true);
      void Promise.race([prepare(nav.loc).catch(() => undefined), new Promise((ok) => setTimeout(ok, PREPARE_MS))]).then(() => {
        if (id !== seq) return;
        startTransition(() => setView((v) => ({ loc: nav.loc, page: v.page + 1, nav })));
      });
    });
    // Coolify's wire:navigate: a same-origin link opens its page here; the browser follows the others.
    const onClick = (e: MouseEvent) => {
      const a = anchorOf(e.target);
      if (!a) return;
      const to = interceptClick(e, { href: a.getAttribute("href"), target: a.getAttribute("target") ?? "", download: a.hasAttribute("download"), rel: a.getAttribute("rel") ?? "", fullLoad: a.hasAttribute("data-full-load") }, window.location);
      if (to === null) return;
      e.preventDefault();
      r.navigate(to);
    };
    const onIntent = (e: Event) => {
      const href = anchorOf(e.target)?.getAttribute("href");
      if (href) prefetchLink(href);
    };
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        scrollPositions.set(r.entry(), window.scrollY);
      });
    };
    document.addEventListener("click", onClick);
    document.addEventListener("pointerover", onIntent, { passive: true });
    document.addEventListener("focusin", onIntent);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      unsubscribe();
      document.removeEventListener("click", onClick);
      document.removeEventListener("pointerover", onIntent);
      document.removeEventListener("focusin", onIntent);
      window.removeEventListener("scroll", onScroll);
    };
  }, [r]);

  // A new page: its first requests are its first load (the cache may answer them, and they are remembered).
  useLayoutEffect(() => {
    beginPage(view.loc.pathname + view.loc.search);
    setPreparing(false);
  }, [view.page]);

  // Scroll and focus as a full load would: the top (or the fragment) for a new page, the old position on back/forward.
  useLayoutEffect(() => {
    const nav = view.nav;
    if (!nav || nav.kind === "page") return;
    if (nav.kind === "pop") {
      if (!nav.remount) return; // a fragment: the browser scrolled
      const y = scrollPositions.get(nav.entry) ?? 0;
      settle(() => scrollTo(y));
    } else if (nav.loc.hash) settle(() => scrollToFragment(nav.loc.hash));
    else if (nav.remount) window.scrollTo(0, 0);
    if (nav.remount) {
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected || active.closest("a")) document.querySelector<HTMLElement>("[data-route-focus]")?.focus({ preventScroll: true });
    }
  }, [view.nav]);

  return (
    <LocationContext.Provider value={view.loc}>
      <ProgressBar active={preparing || isPending || loading} />
      <ShellHost>
        <Suspense fallback={<ColdStart />}>
          <Fragment key={view.page}>{routeElement(pageFor(view.loc.pathname), view.loc.pathname)}</Fragment>
        </Suspense>
      </ShellHost>
    </LocationContext.Provider>
  );
}
