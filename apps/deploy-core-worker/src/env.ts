export interface Env {
  PLATFORM_DB?: Hyperdrive;
  MEMBERSHIP_WORKER?: Fetcher;
  POLICY_WORKER?: Fetcher;
  /**
   * DP-152: notifications-worker, the hosted email service of a team's email notifications
   * (use_instance_email_settings: Cloudflare Email from Freeploy's sending domain). Bound on stage and prod.
   */
  NOTIFICATIONS_WORKER?: Fetcher;
  /** DP-235: identity-worker, for the terminal's session check (GET /v1/internal/sessions/{ses_…}). Stage and prod. */
  IDENTITY_WORKER?: Fetcher;
  /**
   * DP-246: integrations-worker — the org's connections to the Freeploy GitHub App and their installation tokens
   * (/v1/internal/organizations/{org}/github/…). Stage and prod.
   */
  INTEGRATIONS_WORKER?: Fetcher;
  /** Platform KEK (base64, 32 bytes) wrapping each org's data key. A Worker secret. */
  DEPLOY_ENCRYPTION_KEY?: string;
  /** One SshSession (Container-backed Durable Object) per server; stage and prod (DP4, DP-133). */
  SSH_SESSION?: DurableObjectNamespace<import("./ssh-session.js").SshSession>;
  /**
   * The Workflow that runs a deployment (deployments/workflow.ts, DP-131): one instance per deployment that starts.
   * Bound on stage and prod with SSH_SESSION; without both, Deploy answers 501 in the API (the console's Deploy needs
   * SSH_SESSION, and fails the deployment it queued when this is missing). DP-134: it also runs an application's stop
   * and the server side of its delete (an "application job", deployments/application-jobs.ts).
   */
  DEPLOYMENT_WORKFLOW?: {
    create(options: {
      id: string;
      params:
        | { orgId: string; deploymentUuid: string }
        | import("./deployments/application-jobs.js").ApplicationJobParams
        | import("./deployments/resource-jobs.js").ResourceJobParams
        | import("./deployments/preview-jobs.js").PreviewJobParams
        | import("./databases/backup-job.js").BackupJobParams
        | import("./databases/imports.js").ImportJobParams
        | import("./deployments/volume-clone-plan.js").VolumeCloneJobParams
        // DP-191: a scheduled task's run (ScheduledTaskJob).
        | import("./applications/scheduled-task-job.js").ScheduledTaskJobParams
        // DP-220: a volume backup (VolumeBackupJob) and the recovery of an interrupted one (VolumeBackupRecoveryJob).
        | import("./volume-backups/job.js").VolumeBackupJobParams
        | import("./volume-backups/job.js").VolumeBackupRecoveryJobParams;
    }): Promise<unknown>;
    /** DP-148: an instance by id — a database import's status is its Workflow instance's. */
    get?(id: string): Promise<{ status(): Promise<{ status: string; output?: unknown; error?: unknown }> }>;
  };
  /**
   * The Workflow that installs the prerequisites and Docker Engine during a validation (servers/install-workflow.ts,
   * DP-128), and starts, stops and restarts its proxy (a "proxy" instance, DP-129). Bound on stage and prod with SSH_SESSION;
   * without it the installation and the proxy's start, stop and restart answer 501.
   */
  SERVER_INSTALL_WORKFLOW?: {
    create(options: { id: string; params: import("./servers/install-sql.js").ServerWorkflowParams }): Promise<unknown>;
    /** DP-269: an instance's status (the Sysbox installation's activity monitor). */
    get?(id: string): Promise<{ status(): Promise<{ status: string; output?: unknown; error?: unknown }> }>;
  };
  /** The console's URL for links in notifications (base_url()); https://app.freeploy.io when unset (DP-67). */
  DEPLOY_CONSOLE_URL?: string;
  /** The most servers one team may have (servers/limit.ts): 20 when unset, "0" or "unlimited" for none. */
  SERVER_LIMIT?: string;
  ENVIRONMENT: string;
}
