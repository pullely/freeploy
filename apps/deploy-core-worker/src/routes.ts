// The paths router.ts matches before it loads a route family's handlers (DP-277). They lived in the handler modules;
// importing a path from one made that module, and everything it imports, part of every isolate's start-up. The
// handler modules re-export them from here.

/** Coolify's /api/v1, from api-edge once it has resolved the token (DP-70). */
export const API_V1_INTERNAL_RE = /^\/v1\/internal\/api-v1\/(org_[0-9a-f]{32})(\/.*)$/;
/** DP-340: api-edge's token denials of Coolify's /api/v1, written as the org's audit lines. */
export const API_V1_AUDIT_INTERNAL_RE = /^\/v1\/internal\/api-v1-audit\/(org_[0-9a-f]{32})$/;
/** The Git webhooks (DP-72), from api-edge's public /webhooks/source/*. */
export const GIT_WEBHOOK_INTERNAL_RE = /^\/v1\/internal\/webhooks\/source\/(github|gitlab|gitea|bitbucket)\/events(\/manual)?$/;
/** The Freeploy GitHub App's deliveries (DP-247). */
export const PLATFORM_WEBHOOK_INTERNAL_PATH = "/v1/internal/webhooks/platform/github";
/** Sentinel's push (DP-178). */
export const SENTINEL_PUSH_INTERNAL_PATH = "/v1/internal/sentinel/push";
/** The terminal's WebSocket (DP-192). */
export const TERMINAL_WS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/terminal\/ws\/?$/;
/** The global Terminal page (DP-236). */
export const TERMINAL_PAGE_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/terminal\/?$/;
/** The platform operator's pages (DP-79). */
export const PLATFORM_RE = /^\/v1\/platform(\/[^?]*)?$/;
/** The deploy canvas (DP-94). */
export const ORG_DEPLOY_CANVAS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/canvas((?:\/[^/]+){0,7})\/?$/;
/** The team's Tags page (DP-97). */
export const ORG_DEPLOY_TAGS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/tags((?:\/[^/]+){0,2})\/?$/;
/** The dashboard (DP-100). */
export const ORG_DEPLOY_DASHBOARD_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/dashboard((?:\/[^/]+){0,1})\/?$/;
/** The team's Analytics page (DP-323). */
export const ORG_DEPLOY_ANALYTICS_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/analytics\/?$/;
/** The console's password steps (DP-243). */
export const ORG_DEPLOY_PASSWORD_CONFIRMATION_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/password-confirmation\/?$/;
/** The team's Security page (DP-114). */
export const ORG_DEPLOY_VULNERABILITIES_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/vulnerabilities((?:\/[^/]+){0,1})\/?$/;
/** The team's Image Scanning settings (DP-116). */
export const ORG_DEPLOY_TEAM_IMAGE_SCANNING_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/team\/image-scanning\/?$/;
/** S3 storages. */
export const ORG_DEPLOY_STORAGES_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/storages((?:\/[^/]+){0,4})\/?$/;
/** An environment's pages below …/projects/{uuid}/environments/{env_uuid}/. */
export const ENVIRONMENT_RESOURCE_PAGES: readonly string[] = ["new", "resources", "canvas"];
