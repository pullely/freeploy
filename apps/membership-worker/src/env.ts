export interface Env {
  PLATFORM_DB?: Hyperdrive;
  POLICY_WORKER?: Fetcher;
  BILLING_WORKER?: Fetcher;
  NOTIFICATIONS_WORKER?: Fetcher;
  /** The console's URL for the links of invitation emails (base_url(), DP-200); no email without it. */
  DEPLOY_CONSOLE_URL?: string;
  ENVIRONMENT: string;
  DEBUG_DELIVERY?: string;
}
