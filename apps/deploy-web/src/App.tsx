import { pageFor, backupScheduleRedirect, scheduledTaskRedirect, backupLinkRedirect, securitySectionRedirect } from "./routes";
import { LoginPage } from "./pages/Login";
import { RegisterPage } from "./pages/Register";
import { OAuthCallbackPage, OAuthRedirectPage } from "./pages/OAuthLogin";
import { ForgotPasswordPage } from "./pages/ForgotPassword";
import { ResetPasswordPage } from "./pages/ResetPassword";
import { ConfirmPasswordPage } from "./pages/ConfirmPassword";
import { NotPortedPage } from "./pages/NotPorted";
import { PasskeysConfirmPage } from "./pages/PasskeysConfirm";
import { VerifyEmailPage, EmailVerifyLinkPage } from "./pages/VerifyEmail";
import { TwoFactorChallengePage } from "./pages/TwoFactorChallenge";
import { lazy, Suspense, useEffect } from "react";

// Signed-in pages carry Coolify's whole layout; guest pages do not load it.
const TwoFactorRequiredPage = lazy(() => import("./pages/TwoFactorRequired").then((m) => ({ default: m.TwoFactorRequiredPage })));
const ProfilePage = lazy(() => import("./pages/Profile").then((m) => ({ default: m.ProfilePage })));
const AppearancePage = lazy(() => import("./pages/Appearance").then((m) => ({ default: m.AppearancePage })));
const ProjectsPage = lazy(() => import("./pages/Projects").then((m) => ({ default: m.ProjectsPage })));
const ProjectShowPage = lazy(() => import("./pages/ProjectShow").then((m) => ({ default: m.ProjectShowPage })));
const ProjectEditPage = lazy(() => import("./pages/ProjectEdit").then((m) => ({ default: m.ProjectEditPage })));
const EnvironmentResourcesPage = lazy(() => import("./pages/EnvironmentResources").then((m) => ({ default: m.EnvironmentResourcesPage })));
const EnvironmentCanvasPage = lazy(() => import("./pages/EnvironmentCanvas").then((m) => ({ default: m.EnvironmentCanvasPage })));
const DeployCanvasPage = lazy(() => import("./pages/DeployCanvas").then((m) => ({ default: m.DeployCanvasPage })));
// DP-98: the canvases that reuse the environment canvas's view.
const ProjectsCanvasPage = lazy(() => import("./pages/CanvasViews").then((m) => ({ default: m.ProjectsCanvasPage })));
const ProjectCanvasPage = lazy(() => import("./pages/CanvasViews").then((m) => ({ default: m.ProjectCanvasPage })));
const ServersCanvasPage = lazy(() => import("./pages/CanvasViews").then((m) => ({ default: m.ServersCanvasPage })));
const ServerCanvasPage = lazy(() => import("./pages/CanvasViews").then((m) => ({ default: m.ServerCanvasPage })));
const DashboardCanvasPage = lazy(() => import("./pages/CanvasViews").then((m) => ({ default: m.DashboardCanvasPage })));
const SharedVariablesCanvasPage = lazy(() => import("./pages/CanvasViews").then((m) => ({ default: m.SharedVariablesCanvasPage })));
const TagsCanvasPage = lazy(() => import("./pages/CanvasViews").then((m) => ({ default: m.TagsCanvasPage })));
const ResourceCreatePage = lazy(() => import("./pages/ResourceCreate").then((m) => ({ default: m.ResourceCreatePage })));
const ServiceShowPage = lazy(() => import("./pages/ServiceShow").then((m) => ({ default: m.ServiceShowPage })));
const ServicePartPage = lazy(() => import("./pages/ServicePart").then((m) => ({ default: m.ServicePartPage })));
const ServiceEnvironmentVariablesPage = lazy(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceEnvironmentVariablesPage })));
const ServiceStoragesPage = lazy(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceStoragesPage })));
const ServiceTagsPage = lazy(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceTagsPage })));
const ServiceDangerPage = lazy(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceDangerPage })));
const ApplicationGeneralPage = lazy(() => import("./pages/ApplicationGeneral").then((m) => ({ default: m.ApplicationGeneralPage })));
const ApplicationDomainsPage = lazy(() => import("./pages/ApplicationDomains").then((m) => ({ default: m.ApplicationDomainsPage })));
const ApplicationAdvancedPage = lazy(() => import("./pages/ApplicationAdvanced").then((m) => ({ default: m.ApplicationAdvancedPage })));
const ApplicationHealthcheckPage = lazy(() => import("./pages/ApplicationHealthcheck").then((m) => ({ default: m.ApplicationHealthcheckPage })));
const ApplicationResourceLimitsPage = lazy(() => import("./pages/ApplicationResourceLimits").then((m) => ({ default: m.ApplicationResourceLimitsPage })));
const ApplicationEnvironmentVariablesPage = lazy(() => import("./pages/ApplicationEnvironmentVariables").then((m) => ({ default: m.ApplicationEnvironmentVariablesPage })));
const ApplicationDeploymentsPage = lazy(() => import("./pages/ApplicationDeployments").then((m) => ({ default: m.ApplicationDeploymentsPage })));
const ApplicationDeploymentPage = lazy(() => import("./pages/ApplicationDeployment").then((m) => ({ default: m.ApplicationDeploymentPage })));
const ApplicationStoragesPage = lazy(() => import("./pages/ApplicationStorages").then((m) => ({ default: m.ApplicationStoragesPage })));
const ApplicationTagsPage = lazy(() => import("./pages/ApplicationTags").then((m) => ({ default: m.ApplicationTagsPage })));
const ApplicationResourceOperationsPage = lazy(() => import("./pages/ApplicationResourceOperations").then((m) => ({ default: m.ApplicationResourceOperationsPage })));
const DatabaseGeneralPage = lazy(() => import("./pages/DatabaseGeneral").then((m) => ({ default: m.DatabaseGeneralPage })));
const DatabaseEnvironmentVariablesPage = lazy(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseEnvironmentVariablesPage })));
const DatabaseStoragesPage = lazy(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseStoragesPage })));
const DatabaseTagsPage = lazy(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseTagsPage })));
const DatabaseResourceOperationsPage = lazy(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseResourceOperationsPage })));
const DatabaseResourceLimitsPage = lazy(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseResourceLimitsPage })));
const DatabaseWebhooksPage = lazy(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseWebhooksPage })));
const DatabaseDangerPage = lazy(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseDangerPage })));
const ApplicationDangerPage = lazy(() => import("./pages/ApplicationDanger").then((m) => ({ default: m.ApplicationDangerPage })));
const ApplicationSourcePage = lazy(() => import("./pages/ApplicationSource").then((m) => ({ default: m.ApplicationSourcePage })));
const ApplicationServersPage = lazy(() => import("./pages/ApplicationServers").then((m) => ({ default: m.ApplicationServersPage })));
const ApplicationWebhooksPage = lazy(() => import("./pages/ApplicationWebhooks").then((m) => ({ default: m.ApplicationWebhooksPage })));
const ApplicationScheduledTasksPage = lazy(() => import("./pages/ApplicationScheduledTasks").then((m) => ({ default: m.ApplicationScheduledTasksPage })));
const ApplicationRollbackPage = lazy(() => import("./pages/ApplicationRollback").then((m) => ({ default: m.ApplicationRollbackPage })));
const EnvironmentEditPage = lazy(() => import("./pages/EnvironmentEdit").then((m) => ({ default: m.EnvironmentEditPage })));
const PrivateKeysPage = lazy(() => import("./pages/PrivateKeys").then((m) => ({ default: m.PrivateKeysPage })));
const SourcesPage = lazy(() => import("./pages/Sources").then((m) => ({ default: m.SourcesPage })));
const GithubSourcePage = lazy(() => import("./pages/SourceGithub").then((m) => ({ default: m.GithubSourcePage })));
const GithubSetupCallbackPage = lazy(() => import("./pages/SourceGithub").then((m) => ({ default: m.GithubSetupCallbackPage })));
const CloudTokensPage = lazy(() => import("./pages/CloudTokens").then((m) => ({ default: m.CloudTokensPage })));
const CloudTokenShowPage = lazy(() => import("./pages/CloudTokenEditor").then((m) => ({ default: m.CloudTokenShowPage })));
const IntegrationTokensPage = lazy(() => import("./pages/IntegrationTokens").then((m) => ({ default: m.IntegrationTokensPage })));
const ApiTokensPage = lazy(() => import("./pages/ApiTokens").then((m) => ({ default: m.ApiTokensPage })));
const CloudInitScriptsPage = lazy(() => import("./pages/CloudInitScripts").then((m) => ({ default: m.CloudInitScriptsPage })));
const CloudInitScriptShowPage = lazy(() => import("./pages/CloudInitScriptEditor").then((m) => ({ default: m.CloudInitScriptShowPage })));
const ServerCloudTokenPage = lazy(() => import("./pages/ServerCloudToken").then((m) => ({ default: m.ServerCloudTokenPage })));
const ServerCaCertificatePage = lazy(() => import("./pages/ServerCaCertificate").then((m) => ({ default: m.ServerCaCertificatePage })));
const ServersPage = lazy(() => import("./pages/Servers").then((m) => ({ default: m.ServersPage })));
const ServerCreatePage = lazy(() => import("./pages/ServerCreate").then((m) => ({ default: m.ServerCreatePage })));
const ServerShowPage = lazy(() => import("./pages/ServerShow").then((m) => ({ default: m.ServerShowPage })));
const ServerPrivateKeyPage = lazy(() => import("./pages/ServerPrivateKey").then((m) => ({ default: m.ServerPrivateKeyPage })));
const ServerAdvancedPage = lazy(() => import("./pages/ServerAdvanced").then((m) => ({ default: m.ServerAdvancedPage })));
const ServerDockerCleanupPage = lazy(() => import("./pages/ServerDockerCleanup").then((m) => ({ default: m.ServerDockerCleanupPage })));
const ServerLogDrainsPage = lazy(() => import("./pages/ServerLogDrains").then((m) => ({ default: m.ServerLogDrainsPage })));
const ServerSwarmPage = lazy(() => import("./pages/ServerSwarm").then((m) => ({ default: m.ServerSwarmPage })));
const ServerGithubRunnersPage = lazy(() => import("./pages/ServerGithubRunners").then((m) => ({ default: m.ServerGithubRunnersPage })));
const ServerSentinelPage = lazy(() => import("./pages/ServerSentinel").then((m) => ({ default: m.ServerSentinelPage })));
const ServerDestinationsPage = lazy(() => import("./pages/ServerDestinations").then((m) => ({ default: m.ServerDestinationsPage })));
const ServerRegistriesPage = lazy(() => import("./pages/ServerRegistries").then((m) => ({ default: m.ServerRegistriesPage })));
// DP-96
const ServerProxyPage = lazy(() => import("./pages/ServerProxy").then((m) => ({ default: m.ServerProxyPage })));
const ServerSecurityPage = lazy(() => import("./pages/ServerSecurity").then((m) => ({ default: m.ServerSecurityPage })));
const ServerCloudflareTunnelPage = lazy(() => import("./pages/ServerCloudflareTunnel").then((m) => ({ default: m.ServerCloudflareTunnelPage })));
const RuntimeLogsPage = lazy(() => import("./pages/RuntimeLogs").then((m) => ({ default: m.RuntimeLogsPage })));
const ServerTerminalPage = lazy(() => import("./pages/Terminal").then((m) => ({ default: m.ServerTerminalPage })));
const ResourceTerminalPage = lazy(() => import("./pages/Terminal").then((m) => ({ default: m.ResourceTerminalPage })));
const GlobalTerminalPage = lazy(() => import("./pages/Terminal").then((m) => ({ default: m.GlobalTerminalPage })));
const ServerMetricsPage = lazy(() => import("./pages/ServerMetrics").then((m) => ({ default: m.ServerMetricsPage })));
const ResourceMetricsPage = lazy(() => import("./pages/ResourceMetrics").then((m) => ({ default: m.ResourceMetricsPage })));
const ServerSentinelLogsPage = lazy(() => import("./pages/ServerSentinelLogs").then((m) => ({ default: m.ServerSentinelLogsPage })));
const ServerTransferPage = lazy(() => import("./pages/ServerTransfer").then((m) => ({ default: m.ServerTransferPage })));
const ServerResourcesPage = lazy(() => import("./pages/ServerResources").then((m) => ({ default: m.ServerResourcesPage })));
const ServerImagesPage = lazy(() => import("./pages/ServerImages").then((m) => ({ default: m.ServerImagesPage })));
const RegistriesPage = lazy(() => import("./pages/Registries").then((m) => ({ default: m.RegistriesPage })));
const SharedVariablesPage = lazy(() => import("./pages/SharedVariables").then((m) => ({ default: m.SharedVariablesPage })));
const DestinationsPage = lazy(() => import("./pages/Destinations").then((m) => ({ default: m.DestinationsPage })));
const DestinationShowPage = lazy(() => import("./pages/DestinationShow").then((m) => ({ default: m.DestinationShowPage })));
const DestinationResourcesPage = lazy(() => import("./pages/DestinationResources").then((m) => ({ default: m.DestinationResourcesPage })));
const StoragesPage = lazy(() => import("./pages/Storages").then((m) => ({ default: m.StoragesPage })));
const StorageShowPage = lazy(() => import("./pages/Storages").then((m) => ({ default: m.StorageShowPage })));
const DatabaseBackupsPage = lazy(() => import("./pages/DatabaseBackups").then((m) => ({ default: m.DatabaseBackupsPage })));
const ServerDeletePage = lazy(() => import("./pages/ServerDelete").then((m) => ({ default: m.ServerDeletePage })));
const NotificationSettingsPage = lazy(() => import("./pages/NotificationSettings").then((m) => ({ default: m.NotificationSettingsPage })));
const TeamGeneralPage = lazy(() => import("./pages/Team").then((m) => ({ default: m.TeamGeneralPage })));
const TeamMembersPage = lazy(() => import("./pages/Team").then((m) => ({ default: m.TeamMembersPage })));
const InvitationPage = lazy(() => import("./pages/Team").then((m) => ({ default: m.InvitationPage })));
const TeamAuditLogPage = lazy(() => import("./pages/TeamAuditLog").then((m) => ({ default: m.TeamAuditLogPage })));
const TeamDangerPage = lazy(() => import("./pages/TeamDanger").then((m) => ({ default: m.TeamDangerPage })));
const BoardingPage = lazy(() => import("./pages/Boarding").then((m) => ({ default: m.BoardingPage })));
// The subscription pages (DP-82).
const SubscriptionPage = lazy(() => import("./pages/Subscription").then((m) => ({ default: m.SubscriptionPage })));
const SubscriptionNewPage = lazy(() => import("./pages/Subscription").then((m) => ({ default: m.SubscriptionNewPage })));
// The platform operator's pages (DP-79).
const SettingsGeneralPage = lazy(() => import("./pages/PlatformSettings").then((m) => ({ default: m.SettingsGeneralPage })));
const SettingsAdvancedPage = lazy(() => import("./pages/PlatformSettings").then((m) => ({ default: m.SettingsAdvancedPage })));
const SettingsUpdatesPage = lazy(() => import("./pages/PlatformSettingsMore").then((m) => ({ default: m.SettingsUpdatesPage })));
const SettingsBackupPage = lazy(() => import("./pages/PlatformSettingsMore").then((m) => ({ default: m.SettingsBackupPage })));
const SettingsEmailPage = lazy(() => import("./pages/PlatformSettingsMore").then((m) => ({ default: m.SettingsEmailPage })));
const SettingsOauthPage = lazy(() => import("./pages/PlatformSettingsMore").then((m) => ({ default: m.SettingsOauthPage })));
const AdminPage = lazy(() => import("./pages/PlatformAdmin").then((m) => ({ default: m.AdminPage })));
const TeamAdminViewPage = lazy(() => import("./pages/PlatformAdmin").then((m) => ({ default: m.TeamAdminViewPage })));
// DP-97: the remaining resource pages.
const ServiceScheduledTasksPage = lazy(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceScheduledTasksPage })));
const ServiceWebhooksPage = lazy(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceWebhooksPage })));
const ServiceResourceOperationsPage = lazy(() => import("./pages/ServiceSharedPages").then((m) => ({ default: m.ServiceResourceOperationsPage })));
const DatabaseHealthcheckPage = lazy(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseHealthcheckPage })));
const TagsPage = lazy(() => import("./pages/Tags").then((m) => ({ default: m.TagsPage })));
const DatabaseServersPage = lazy(() => import("./pages/DatabaseSharedPages").then((m) => ({ default: m.DatabaseServersPage })));
// DP-99: the storage backups of an application and a service, and an application's preview deployments.
const ApplicationBackupsPage = lazy(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ApplicationBackupsPage })));
const ApplicationBackupShowPage = lazy(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ApplicationBackupShowPage })));
const ServiceStorageBackupsPage = lazy(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ServiceStorageBackupsPage })));
const ServiceStorageBackupRedirectPage = lazy(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ServiceStorageBackupRedirectPage })));
const ServiceDatabaseBackupsRedirectPage = lazy(() => import("./pages/VolumeBackups").then((m) => ({ default: m.ServiceDatabaseBackupsRedirectPage })));
const ApplicationPreviewsPage = lazy(() => import("./pages/ApplicationPreviews").then((m) => ({ default: m.ApplicationPreviewsPage })));
// DP-100: the dashboard and an environment's Clone page.
const DashboardPage = lazy(() => import("./pages/Dashboard").then((m) => ({ default: m.DashboardPage })));
const EnvironmentClonePage = lazy(() => import("./pages/EnvironmentClone").then((m) => ({ default: m.EnvironmentClonePage })));
// DP-102: an application's Maintenance Mode and Swarm, a service's Domains and Maintenance Mode, and /select-team.
const ApplicationMaintenancePage = lazy(() => import("./pages/ConfigSubpages").then((m) => ({ default: m.ApplicationMaintenancePage })));
const ApplicationSwarmPage = lazy(() => import("./pages/ConfigSubpages").then((m) => ({ default: m.ApplicationSwarmPage })));
const ServiceMaintenancePage = lazy(() => import("./pages/ConfigSubpages").then((m) => ({ default: m.ServiceMaintenancePage })));
const ServiceDomainsPage = lazy(() => import("./pages/ServiceDomains").then((m) => ({ default: m.ServiceDomainsPage })));
const SelectTeamPage = lazy(() => import("./pages/ConfigSubpages").then((m) => ({ default: m.SelectTeamPage })));
// DP-103: a GitLab App's and a Gitea / Forgejo App's pages, and their OAuth redirects.
const OauthSourcePage = lazy(() => import("./pages/SourceOauth").then((m) => ({ default: m.OauthSourcePage })));
const OauthCallbackPage = lazy(() => import("./pages/SourceOauth").then((m) => ({ default: m.OauthCallbackPage })));
// DP-114: a resource's Security page and its SBOM downloads, and the team's Security page.
const ApplicationVulnerabilitiesPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.ApplicationVulnerabilitiesPage })));
const ApplicationSbomPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.ApplicationSbomPage })));
const ServiceVulnerabilitiesPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.ServiceVulnerabilitiesPage })));
const ServiceSbomPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.ServiceSbomPage })));
const DatabaseVulnerabilitiesPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.DatabaseVulnerabilitiesPage })));
const DatabaseSbomPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.DatabaseSbomPage })));
const FleetVulnerabilitiesPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.FleetVulnerabilitiesPage })));
const InstanceImageScanningPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.InstanceImageScanningPage })));
const TeamImageScanningPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.TeamImageScanningPage })));
const ServerImageScanningPage = lazy(() => import("./pages/ImageScan").then((m) => ({ default: m.ServerImageScanningPage })));
const ServerCreateCloudPage = lazy(() => import("./pages/ServerCreateCloud").then((m) => ({ default: m.ServerCreateCloudPage })));

/** routes/web.php: security.private-key.show is redirect()->route('security.private-key.index'). */
function RedirectTo({ path }: { path: string }) {
  useEffect(() => window.location.replace(path), [path]);
  return null;
}

export function App() {
  switch (pageFor(window.location.pathname)) {
    case "login":
      return <LoginPage />;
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
        <Suspense fallback={null}>
          <TwoFactorRequiredPage />
        </Suspense>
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
        <Suspense fallback={null}>
          <ProfilePage />
        </Suspense>
      );
    case "profile.appearance":
      return (
        <Suspense fallback={null}>
          <AppearancePage />
        </Suspense>
      );
    case "project.index":
      return (
        <Suspense fallback={null}>
          <ProjectsPage />
        </Suspense>
      );
    case "project.show":
      return (
        <Suspense fallback={null}>
          <ProjectShowPage />
        </Suspense>
      );
    case "project.edit":
      return (
        <Suspense fallback={null}>
          <ProjectEditPage />
        </Suspense>
      );
    case "project.resource.index":
      return (
        <Suspense fallback={null}>
          <EnvironmentResourcesPage />
        </Suspense>
      );
    case "project.environment.canvas":
      return (
        <Suspense fallback={null}>
          <EnvironmentCanvasPage />
        </Suspense>
      );
    case "deploy-canvas":
      return (
        <Suspense fallback={null}>
          <DeployCanvasPage />
        </Suspense>
      );
    case "project.canvas.index":
      return (
        <Suspense fallback={null}>
          <ProjectsCanvasPage />
        </Suspense>
      );
    case "project.canvas":
      return (
        <Suspense fallback={null}>
          <ProjectCanvasPage />
        </Suspense>
      );
    case "server.canvas.index":
      return (
        <Suspense fallback={null}>
          <ServersCanvasPage />
        </Suspense>
      );
    case "server.canvas":
      return (
        <Suspense fallback={null}>
          <ServerCanvasPage />
        </Suspense>
      );
    case "dashboard.canvas":
      return (
        <Suspense fallback={null}>
          <DashboardCanvasPage />
        </Suspense>
      );
    case "shared-variables.team.canvas":
    case "shared-variables.project.canvas":
    case "shared-variables.environment.canvas":
    case "shared-variables.server.canvas":
      return (
        <Suspense fallback={null}>
          <SharedVariablesCanvasPage />
        </Suspense>
      );
    case "tags.canvas":
      return (
        <Suspense fallback={null}>
          <TagsCanvasPage />
        </Suspense>
      );
    case "project.environment.edit":
      return (
        <Suspense fallback={null}>
          <EnvironmentEditPage />
        </Suspense>
      );
    case "project.resource.create":
      return (
        <Suspense fallback={null}>
          <ResourceCreatePage />
        </Suspense>
      );
    case "project.application.configuration":
      return (
        <Suspense fallback={null}>
          <ApplicationGeneralPage />
        </Suspense>
      );
    case "project.application.domains":
      return (
        <Suspense fallback={null}>
          <ApplicationDomainsPage />
        </Suspense>
      );
    case "project.application.advanced":
      return (
        <Suspense fallback={null}>
          <ApplicationAdvancedPage />
        </Suspense>
      );
    case "project.application.healthcheck":
      return (
        <Suspense fallback={null}>
          <ApplicationHealthcheckPage />
        </Suspense>
      );
    case "project.application.resource-limits":
      return (
        <Suspense fallback={null}>
          <ApplicationResourceLimitsPage />
        </Suspense>
      );
    case "project.application.environment-variables":
      return (
        <Suspense fallback={null}>
          <ApplicationEnvironmentVariablesPage />
        </Suspense>
      );
    case "project.application.persistent-storage":
      return (
        <Suspense fallback={null}>
          <ApplicationStoragesPage />
        </Suspense>
      );
    case "project.application.tags":
      return (
        <Suspense fallback={null}>
          <ApplicationTagsPage />
        </Suspense>
      );
    case "project.application.resource-operations":
      return (
        <Suspense fallback={null}>
          <ApplicationResourceOperationsPage />
        </Suspense>
      );
    case "project.application.danger":
      return (
        <Suspense fallback={null}>
          <ApplicationDangerPage />
        </Suspense>
      );
    case "project.application.source":
      return (
        <Suspense fallback={null}>
          <ApplicationSourcePage />
        </Suspense>
      );
    case "project.application.servers":
      return (
        <Suspense fallback={null}>
          <ApplicationServersPage />
        </Suspense>
      );
    case "project.application.webhooks":
      return (
        <Suspense fallback={null}>
          <ApplicationWebhooksPage />
        </Suspense>
      );
    case "project.application.scheduled-tasks":
      return (
        <Suspense fallback={null}>
          <ApplicationScheduledTasksPage />
        </Suspense>
      );
    case "project.application.rollback":
      return (
        <Suspense fallback={null}>
          <ApplicationRollbackPage />
        </Suspense>
      );
    case "project.database.configuration":
      return (
        <Suspense fallback={null}>
          <DatabaseGeneralPage />
        </Suspense>
      );
    case "project.database.environment-variables":
      return (
        <Suspense fallback={null}>
          <DatabaseEnvironmentVariablesPage />
        </Suspense>
      );
    case "project.database.persistent-storage":
      return (
        <Suspense fallback={null}>
          <DatabaseStoragesPage />
        </Suspense>
      );
    case "project.database.tags":
      return (
        <Suspense fallback={null}>
          <DatabaseTagsPage />
        </Suspense>
      );
    case "project.database.resource-operations":
      return (
        <Suspense fallback={null}>
          <DatabaseResourceOperationsPage />
        </Suspense>
      );
    case "project.database.resource-limits":
      return (
        <Suspense fallback={null}>
          <DatabaseResourceLimitsPage />
        </Suspense>
      );
    case "project.database.webhooks":
      return (
        <Suspense fallback={null}>
          <DatabaseWebhooksPage />
        </Suspense>
      );
    case "project.database.danger":
      return (
        <Suspense fallback={null}>
          <DatabaseDangerPage />
        </Suspense>
      );
    case "project.application.deployment.index":
      return (
        <Suspense fallback={null}>
          <ApplicationDeploymentsPage />
        </Suspense>
      );
    case "project.application.deployment.show":
      return (
        <Suspense fallback={null}>
          <ApplicationDeploymentPage />
        </Suspense>
      );
    case "project.service.configuration":
      return (
        <Suspense fallback={null}>
          <ServiceShowPage />
        </Suspense>
      );
    case "project.service.index":
      return (
        <Suspense fallback={null}>
          <ServicePartPage />
        </Suspense>
      );
    case "project.service.environment-variables":
      return (
        <Suspense fallback={null}>
          <ServiceEnvironmentVariablesPage />
        </Suspense>
      );
    case "project.service.storages":
      return (
        <Suspense fallback={null}>
          <ServiceStoragesPage />
        </Suspense>
      );
    case "project.service.tags":
      return (
        <Suspense fallback={null}>
          <ServiceTagsPage />
        </Suspense>
      );
    case "project.service.danger":
      return (
        <Suspense fallback={null}>
          <ServiceDangerPage />
        </Suspense>
      );
    case "source.all":
      return (
        <Suspense fallback={null}>
          <SourcesPage />
        </Suspense>
      );
    case "source.github.show":
      return (
        <Suspense fallback={null}>
          <GithubSourcePage tab="general" />
        </Suspense>
      );
    case "source.github.permissions":
      return (
        <Suspense fallback={null}>
          <GithubSourcePage tab="permissions" />
        </Suspense>
      );
    case "source.github.resources":
      return (
        <Suspense fallback={null}>
          <GithubSourcePage tab="resources" />
        </Suspense>
      );
    case "source.github.danger":
      return (
        <Suspense fallback={null}>
          <GithubSourcePage tab="danger" />
        </Suspense>
      );
    case "source.github.redirect":
      return (
        <Suspense fallback={null}>
          <GithubSetupCallbackPage kind="redirect" />
        </Suspense>
      );
    case "source.github.install":
      return (
        <Suspense fallback={null}>
          <GithubSetupCallbackPage kind="install" />
        </Suspense>
      );
    case "security.private-key.index":
      return (
        <Suspense fallback={null}>
          <PrivateKeysPage />
        </Suspense>
      );
    case "security.private-key.show":
      return <RedirectTo path="/security/private-key" />;
    case "security.cloud-tokens":
      return (
        <Suspense fallback={null}>
          <CloudTokensPage />
        </Suspense>
      );
    case "security.cloud-tokens.show":
      return (
        <Suspense fallback={null}>
          <CloudTokenShowPage />
        </Suspense>
      );
    case "security.integration-tokens":
      return (
        <Suspense fallback={null}>
          <IntegrationTokensPage />
        </Suspense>
      );
    case "security.api-tokens":
      return (
        <Suspense fallback={null}>
          <ApiTokensPage />
        </Suspense>
      );
    case "security.cloud-init-scripts":
      return (
        <Suspense fallback={null}>
          <CloudInitScriptsPage />
        </Suspense>
      );
    case "security.cloud-init-scripts.show":
      return (
        <Suspense fallback={null}>
          <CloudInitScriptShowPage />
        </Suspense>
      );
    case "server.cloud-provider-token":
      return (
        <Suspense fallback={null}>
          <ServerCloudTokenPage />
        </Suspense>
      );
    case "server.ca-certificate":
      return (
        <Suspense fallback={null}>
          <ServerCaCertificatePage />
        </Suspense>
      );
    case "server.index":
      return (
        <Suspense fallback={null}>
          <ServersPage />
        </Suspense>
      );
    case "server.create":
    case "server.create.manual":
      return (
        <Suspense fallback={null}>
          <ServerCreatePage manual={pageFor(window.location.pathname) === "server.create.manual"} />
        </Suspense>
      );
    case "server.show":
      return (
        <Suspense fallback={null}>
          <ServerShowPage />
        </Suspense>
      );
    case "server.private-key":
      return (
        <Suspense fallback={null}>
          <ServerPrivateKeyPage />
        </Suspense>
      );
    case "server.advanced":
      return (
        <Suspense fallback={null}>
          <ServerAdvancedPage />
        </Suspense>
      );
    case "server.docker-cleanup":
      return (
        <Suspense fallback={null}>
          <ServerDockerCleanupPage />
        </Suspense>
      );
    case "server.log-drains":
      return (
        <Suspense fallback={null}>
          <ServerLogDrainsPage />
        </Suspense>
      );
    case "server.swarm":
      return (
        <Suspense fallback={null}>
          <ServerSwarmPage />
        </Suspense>
      );
    case "server.github-runners":
      return (
        <Suspense fallback={null}>
          <ServerGithubRunnersPage />
        </Suspense>
      );
    case "server.sentinel":
      return (
        <Suspense fallback={null}>
          <ServerSentinelPage />
        </Suspense>
      );
    case "server.delete":
      return (
        <Suspense fallback={null}>
          <ServerDeletePage />
        </Suspense>
      );
    case "server.destinations":
      return (
        <Suspense fallback={null}>
          <ServerDestinationsPage />
        </Suspense>
      );
    case "server.registries":
      return (
        <Suspense fallback={null}>
          <ServerRegistriesPage />
        </Suspense>
      );
    // DP-96
    case "server.proxy":
    case "server.proxy.dynamic-confs":
    case "server.proxy.certificates":
    case "server.proxy.logs": {
      const proxyPages = { "server.proxy": "configuration", "server.proxy.dynamic-confs": "dynamic-confs", "server.proxy.certificates": "certificates", "server.proxy.logs": "logs" } as const;
      return (
        <Suspense fallback={null}>
          <ServerProxyPage page={proxyPages[pageFor(window.location.pathname) as keyof typeof proxyPages]} />
        </Suspense>
      );
    }
    case "server.security":
    case "server.security.patches":
      return (
        <Suspense fallback={null}>
          <ServerSecurityPage page={pageFor(window.location.pathname) === "server.security.patches" ? "patches" : "overview"} />
        </Suspense>
      );
    case "server.cloudflare-tunnel":
      return (
        <Suspense fallback={null}>
          <ServerCloudflareTunnelPage />
        </Suspense>
      );
    case "server.sentinel.logs":
      return (
        <Suspense fallback={null}>
          <ServerSentinelLogsPage />
        </Suspense>
      );
    case "server.transfer":
      return (
        <Suspense fallback={null}>
          <ServerTransferPage />
        </Suspense>
      );
    case "server.resources":
      return (
        <Suspense fallback={null}>
          <ServerResourcesPage />
        </Suspense>
      );
    case "server.docker-images":
      return (
        <Suspense fallback={null}>
          <ServerImagesPage />
        </Suspense>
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
        <Suspense fallback={null}>
          <SharedVariablesPage page={pageFor(window.location.pathname)} />
        </Suspense>
      );
    case "registries.index":
      return (
        <Suspense fallback={null}>
          <RegistriesPage />
        </Suspense>
      );
    case "destination.index":
      return (
        <Suspense fallback={null}>
          <DestinationsPage />
        </Suspense>
      );
    case "destination.show":
    case "destination.danger":
      return (
        <Suspense fallback={null}>
          <DestinationShowPage danger={pageFor(window.location.pathname) === "destination.danger"} />
        </Suspense>
      );
    case "destination.resources":
      return (
        <Suspense fallback={null}>
          <DestinationResourcesPage />
        </Suspense>
      );
    case "storage.index":
      return (
        <Suspense fallback={null}>
          <StoragesPage />
        </Suspense>
      );
    case "storage.show":
    case "storage.resources":
    case "storage.danger":
      return (
        <Suspense fallback={null}>
          <StorageShowPage tab={({ "storage.show": "general", "storage.resources": "resources", "storage.danger": "danger" } as const)[pageFor(window.location.pathname) as "storage.show"]} />
        </Suspense>
      );
    case "project.database.backup.index":
      return (
        <Suspense fallback={null}>
          <DatabaseBackupsPage />
        </Suspense>
      );
    case "project.database.backup.show":
      return <RedirectTo path={backupScheduleRedirect(window.location.pathname)} />;
    case "notifications.email":
    case "notifications.discord":
    case "notifications.telegram":
    case "notifications.slack":
    case "notifications.pushover":
    case "notifications.webhook":
      return (
        <Suspense fallback={null}>
          <NotificationSettingsPage channel={pageFor(window.location.pathname).slice("notifications.".length) as "email"} />
        </Suspense>
      );
    case "team.index":
      return (
        <Suspense fallback={null}>
          <TeamGeneralPage />
        </Suspense>
      );
    case "team.member.index":
      return (
        <Suspense fallback={null}>
          <TeamMembersPage />
        </Suspense>
      );
    case "team.invitation.show":
      return (
        <Suspense fallback={null}>
          <InvitationPage />
        </Suspense>
      );
    case "team.audit-log":
      return (
        <Suspense fallback={null}>
          <TeamAuditLogPage />
        </Suspense>
      );
    case "team.danger-zone":
      return (
        <Suspense fallback={null}>
          <TeamDangerPage />
        </Suspense>
      );
    case "onboarding":
      return (
        <Suspense fallback={null}>
          <BoardingPage />
        </Suspense>
      );
    case "subscription.show":
      return (
        <Suspense fallback={null}>
          <SubscriptionPage />
        </Suspense>
      );
    case "subscription.index":
      return (
        <Suspense fallback={null}>
          <SubscriptionNewPage />
        </Suspense>
      );
    case "settings.index":
      return (
        <Suspense fallback={null}>
          <SettingsGeneralPage />
        </Suspense>
      );
    case "settings.advanced":
      return (
        <Suspense fallback={null}>
          <SettingsAdvancedPage />
        </Suspense>
      );
    // DP-101: the platform's Updates, Backup, Email and Authentication.
    case "settings.updates":
      return (
        <Suspense fallback={null}>
          <SettingsUpdatesPage />
        </Suspense>
      );
    case "settings.backup":
      return (
        <Suspense fallback={null}>
          <SettingsBackupPage />
        </Suspense>
      );
    case "settings.email":
      return (
        <Suspense fallback={null}>
          <SettingsEmailPage />
        </Suspense>
      );
    case "settings.oauth":
    case "settings.oauth.provider":
      return (
        <Suspense fallback={null}>
          <SettingsOauthPage provider={window.location.pathname.replace(/\/+$/, "").split("/")[3] ?? null} />
        </Suspense>
      );
    case "admin.index":
      return (
        <Suspense fallback={null}>
          <AdminPage />
        </Suspense>
      );
    case "team.admin-view":
      return (
        <Suspense fallback={null}>
          <TeamAdminViewPage />
        </Suspense>
      );
    // DP-97: the remaining resource pages.
    case "project.service.scheduled-tasks.show":
      return (
        <Suspense fallback={null}>
          <ServiceScheduledTasksPage />
        </Suspense>
      );
    case "project.service.scheduled-tasks":
    case "project.application.scheduled-tasks.task":
      return <RedirectTo path={scheduledTaskRedirect(window.location.pathname)} />;
    case "project.service.webhooks":
      return (
        <Suspense fallback={null}>
          <ServiceWebhooksPage />
        </Suspense>
      );
    case "project.service.resource-operations":
      return (
        <Suspense fallback={null}>
          <ServiceResourceOperationsPage />
        </Suspense>
      );
    case "project.service.index.advanced":
      return (
        <Suspense fallback={null}>
          <ServicePartPage />
        </Suspense>
      );
    case "project.database.healthcheck":
      return (
        <Suspense fallback={null}>
          <DatabaseHealthcheckPage />
        </Suspense>
      );
    case "project.database.servers":
      return (
        <Suspense fallback={null}>
          <DatabaseServersPage />
        </Suspense>
      );
    case "tags.show":
      return (
        <Suspense fallback={null}>
          <TagsPage />
        </Suspense>
      );
    // DP-99: the storage backups and the preview deployments.
    case "project.application.backup.index":
      return (
        <Suspense fallback={null}>
          <ApplicationBackupsPage />
        </Suspense>
      );
    case "project.application.backup.show":
      return (
        <Suspense fallback={null}>
          <ApplicationBackupShowPage />
        </Suspense>
      );
    case "project.application.backup.redirect":
    case "project.service.import-backup.redirect":
      return <RedirectTo path={backupLinkRedirect(window.location.pathname)} />;
    case "project.service.volume-backups.index":
      return (
        <Suspense fallback={null}>
          <ServiceStorageBackupsPage />
        </Suspense>
      );
    case "project.service.volume-backups.show":
      return (
        <Suspense fallback={null}>
          <ServiceStorageBackupRedirectPage />
        </Suspense>
      );
    case "project.service.database.backups":
      return (
        <Suspense fallback={null}>
          <ServiceDatabaseBackupsRedirectPage />
        </Suspense>
      );
    case "project.application.preview-deployments":
      return (
        <Suspense fallback={null}>
          <ApplicationPreviewsPage />
        </Suspense>
      );
    // DP-100: the dashboard (/dashboard is Coolify's catch-all, which sends a signed-in user home), and Clone.
    case "dashboard":
      return (
        <Suspense fallback={null}>
          <DashboardPage />
        </Suspense>
      );
    case "dashboard.fallback":
      return <RedirectTo path="/" />;
    case "project.clone-me":
      return (
        <Suspense fallback={null}>
          <EnvironmentClonePage />
        </Suspense>
      );
    // DP-102: the configuration sub-pages and /select-team.
    case "project.application.maintenance":
      return (
        <Suspense fallback={null}>
          <ApplicationMaintenancePage />
        </Suspense>
      );
    case "project.application.swarm":
      return (
        <Suspense fallback={null}>
          <ApplicationSwarmPage />
        </Suspense>
      );
    case "project.service.domains":
      return (
        <Suspense fallback={null}>
          <ServiceDomainsPage />
        </Suspense>
      );
    case "project.service.maintenance":
      return (
        <Suspense fallback={null}>
          <ServiceMaintenancePage />
        </Suspense>
      );
    case "team.select":
      return (
        <Suspense fallback={null}>
          <SelectTeamPage />
        </Suspense>
      );
    // DP-103: the GitLab and Gitea sources.
    case "source.gitlab.show":
      return (
        <Suspense fallback={null}>
          <OauthSourcePage kind="gitlab" />
        </Suspense>
      );
    case "source.gitea.show":
      return (
        <Suspense fallback={null}>
          <OauthSourcePage kind="gitea" />
        </Suspense>
      );
    case "source.gitlab.redirect":
      return (
        <Suspense fallback={null}>
          <OauthCallbackPage kind="gitlab" />
        </Suspense>
      );
    case "source.gitea.redirect":
      return (
        <Suspense fallback={null}>
          <OauthCallbackPage kind="gitea" />
        </Suspense>
      );
    // DP-172: the runtime Logs pages.
    case "project.application.logs":
      return (
        <Suspense fallback={null}>
          <RuntimeLogsPage kind="application" />
        </Suspense>
      );
    case "project.database.logs":
      return (
        <Suspense fallback={null}>
          <RuntimeLogsPage kind="database" />
        </Suspense>
      );
    case "project.service.logs":
      return (
        <Suspense fallback={null}>
          <RuntimeLogsPage kind="service" />
        </Suspense>
      );
    // DP-212: the Metrics pages.
    case "server.metrics":
      return (
        <Suspense fallback={null}>
          <ServerMetricsPage />
        </Suspense>
      );
    case "project.application.metrics":
      return (
        <Suspense fallback={null}>
          <ResourceMetricsPage kind="application" />
        </Suspense>
      );
    case "project.database.metrics":
      return (
        <Suspense fallback={null}>
          <ResourceMetricsPage kind="database" />
        </Suspense>
      );
    // DP-193: the Terminal pages.
    case "server.command":
      return (
        <Suspense fallback={null}>
          <ServerTerminalPage />
        </Suspense>
      );
    case "project.application.command":
      return (
        <Suspense fallback={null}>
          <ResourceTerminalPage kind="application" />
        </Suspense>
      );
    case "project.database.command":
      return (
        <Suspense fallback={null}>
          <ResourceTerminalPage kind="database" />
        </Suspense>
      );
    case "project.service.command":
      return (
        <Suspense fallback={null}>
          <ResourceTerminalPage kind="service" />
        </Suspense>
      );
    // DP-236: the global Terminal page.
    case "terminal":
      return (
        <Suspense fallback={null}>
          <GlobalTerminalPage />
        </Suspense>
      );
    // DP-114: the Security pages.
    case "project.application.vulnerabilities":
      return (
        <Suspense fallback={null}>
          <ApplicationVulnerabilitiesPage />
        </Suspense>
      );
    case "project.application.vulnerabilities.sbom":
      return (
        <Suspense fallback={null}>
          <ApplicationSbomPage />
        </Suspense>
      );
    case "project.service.vulnerabilities":
      return (
        <Suspense fallback={null}>
          <ServiceVulnerabilitiesPage />
        </Suspense>
      );
    case "project.service.vulnerabilities.sbom":
      return (
        <Suspense fallback={null}>
          <ServiceSbomPage />
        </Suspense>
      );
    case "project.database.vulnerabilities":
      return (
        <Suspense fallback={null}>
          <DatabaseVulnerabilitiesPage />
        </Suspense>
      );
    case "project.database.vulnerabilities.sbom":
      return (
        <Suspense fallback={null}>
          <DatabaseSbomPage />
        </Suspense>
      );
    case "vulnerabilities":
      return (
        <Suspense fallback={null}>
          <FleetVulnerabilitiesPage />
        </Suspense>
      );
    // DP-116: the image scanning settings.
    case "settings.image-scanning":
      return (
        <Suspense fallback={null}>
          <InstanceImageScanningPage />
        </Suspense>
      );
    case "team.image-scanning":
      return (
        <Suspense fallback={null}>
          <TeamImageScanningPage />
        </Suspense>
      );
    case "server.security.vulnerabilities":
      return (
        <Suspense fallback={null}>
          <ServerImageScanningPage />
        </Suspense>
      );
    case "server.security.image-scanning":
      // routes/web.php: redirect(route('server.security.vulnerabilities', …)).
      return <RedirectTo path={window.location.pathname.replace(/\/security\/image-scanning\/?$/, "/security/vulnerabilities")} />;
    // DP-118
    case "server.create.type":
    case "server.create.token":
      return (
        <Suspense fallback={null}>
          <ServerCreateCloudPage />
        </Suspense>
      );
    case "server.security.terminal-access":
    case "server.security.host-key":
      // routes/web.php: redirect(route('server.security', …).'#'.$section).
      return <RedirectTo path={securitySectionRedirect(window.location.pathname)} />;
    default:
      return <NotPortedPage />;
  }
}
