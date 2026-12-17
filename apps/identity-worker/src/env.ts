export interface Env {
  PLATFORM_DB?: Hyperdrive;
  MEMBERSHIP_WORKER?: Fetcher;
  POLICY_WORKER?: Fetcher;
  NOTIFICATIONS_WORKER?: Fetcher;
  ENVIRONMENT: string;
  DEBUG_DELIVERY: string;
  // M0 / Solo profile switch. "true" auto-provisions one invisible personal
  // organization per user on first session (see ./solo-mode.ts); absent or any
  // other value keeps the baseline (no auto-org). Deploy-time var, not a secret.
  SOLO_MODE?: string;

  // --- OAuth sign-in (B1) ---
  // Non-secret vars live in wrangler.jsonc; secrets are set via
  // `wrangler secret put`. A provider is "enabled" only when its client
  // credentials AND the shared runtime config (state secret + redirect base)
  // are all present — otherwise the console shows no button and `start` 400s.

  /** GitHub OAuth App client id (non-secret config). */
  GITHUB_OAUTH_CLIENT_ID?: string;
  /** GitHub OAuth App client secret (secret). */
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  /** Google OAuth 2.0 client id (non-secret config). */
  GOOGLE_OAUTH_CLIENT_ID?: string;
  /** Google OAuth 2.0 client secret (secret). */
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  /** HMAC signing secret for the stateless OAuth `state` token (secret). */
  OAUTH_STATE_SECRET?: string;
  /** Public api-edge origin fronting this worker; used to build the provider
   *  redirect_uri (must match the OAuth app's registered callback). */
  OAUTH_REDIRECT_BASE_URL?: string;
  /** Comma-separated console origins allowed as post-login redirect targets. */
  OAUTH_ALLOWED_CONSOLE_ORIGINS?: string;
  /** The console (deploy-web) origin password-reset links point at. Never taken from a request. */
  DEPLOY_WEB_URL?: string;
  /**
   * Comma-separated further console origins that are passkey relying parties
   * too (the workers.dev host beside the custom domain), so a passkey made on
   * either keeps working there. Chosen only when the request's Origin is one
   * of them; DEPLOY_WEB_URL otherwise.
   */
  DEPLOY_WEB_ALT_URLS?: string;
  /** 32 bytes base64: seals 2FA secrets, recovery codes and sign-in challenges (DP3). */
  IDENTITY_ENCRYPTION_KEY?: string;
  /**
   * "true": an unverified account only reaches /verify (Coolify Cloud). Off
   * until the environment can deliver email (WAITING W5), or no new account
   * could ever get past /verify.
   */
  REQUIRE_EMAIL_VERIFICATION?: string;
  /**
   * Comma-separated operator address(es) emailed on every successful sign-in
   * (./login-alert.ts). Unset: no alert. An orun secret, not a var, so no
   * address is committed to this public repo.
   */
  LOGIN_ALERT_EMAIL?: string;
}
