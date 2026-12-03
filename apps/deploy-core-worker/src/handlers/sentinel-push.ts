// Derived from coollabsio/coolify@91b7e3e:routes/api.php (POST /api/v1/sentinel/push, outside the authenticated
// groups) and app/Http/Controllers/Api/SentinelController.php (Apache-2.0), modified.
//
// DP-178: POST /v1/internal/sentinel/push — api-edge's public /api/v1/sentinel/push, handed over with the Authorization
// header and the body (servers/sentinel-push.ts does the rest). No actor: the token is the authentication. The server
// is found across orgs with asPlatformAdmin() — only its org and id — and everything after that, the token included,
// is read inside that org's withOrg(). The answers are Coolify's JSON bodies.
import type { Env } from "../env.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import {
  asPlatformAdmin,
  claimNotificationThrottle,
  findSentinelServer,
  findSentinelServerOrg,
  forgetServerStorageCheck,
  lastServerStorageCheck,
  listServerMonitoredResources,
  pullServerStorageHigh,
  putServerStorageCheck,
  recordSentinelPush,
  releaseNotificationThrottle,
  setServerProxyRunning,
  updateMonitoredResource,
  withOrg,
} from "@saas/db/deploy";
import { columnCipher } from "./cloud-tokens.js";
import { freeployContext, loadOrgChannelSettings, notifyOrg, runNotificationsInOrg } from "./notifications.js";
import { enabledChannels } from "../notifications/delivery.js";
import { buildNotification } from "../notifications/payloads.js";
import { HIGH_DISK_USAGE_NOTIFICATION, sentinelPush, type PushAnswer, type SentinelPushDeps } from "../servers/sentinel-push.js";
import { dispatchDatabaseProxyJob } from "../servers/database-proxy-check.js";

/** Server's morph class: the HighDiskUsage throttle's subject. */
const SERVER_MORPH_CLASS = "App\\Models\\Server";

export const SENTINEL_PUSH_INTERNAL_PATH = "/v1/internal/sentinel/push";

/** Sentinel's push body: its containers and their labels; a larger one is refused before it is read. */
export const SENTINEL_PUSH_MAX_BYTES = 8 * 1024 * 1024;

const json = (a: PushAnswer): Response => new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json", ...(a.headers ?? {}) } });

/** The push's database and Workflow access. */
export function sqlSentinelPushDeps(env: Env): SentinelPushDeps {
  const hyperdrive = env.PLATFORM_DB!;
  const workflow = env.SERVER_INSTALL_WORKFLOW;
  return {
    secret: env.DEPLOY_ENCRYPTION_KEY,
    findServerOrg: async (uuid) => {
      const db = createSqlExecutor(hyperdrive);
      try {
        return await asPlatformAdmin(db, (admin) => findSentinelServerOrg(admin, uuid));
      } finally {
        await db.dispose();
      }
    },
    inOrg: async (orgId, fn) => {
      const db = createSqlExecutor(hyperdrive);
      try {
        return await withOrg(db, orgId, (tx) =>
          fn({
            server: (id) => findSentinelServer(tx, id),
            decryptToken: async (stored) => {
              try {
                return await columnCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, "server_settings.sentinel_token").decrypt(stored);
              } catch {
                return null;
              }
            },
            recordPush: (id, live) => recordSentinelPush(tx, id, live),
            resources: (id) => listServerMonitoredResources(tx, id),
            update: async (u) => void (await updateMonitoredResource(tx, u.resource.kind, u.resource.table, u.resource.id, u.changes)),
            // DP-233
            storageCheck: {
              last: (id) => lastServerStorageCheck(tx, id),
              put: (id, percentage) => putServerStorageCheck(tx, orgId, id, percentage),
              forget: (id) => forgetServerStorageCheck(tx, id),
              pullHigh: (id) => pullServerStorageHigh(tx, id),
              releaseThrottle: async (id) => void (await releaseNotificationThrottle(tx, { type: SERVER_MORPH_CLASS, id }, HIGH_DISK_USAGE_NOTIFICATION)),
            },
            setProxyRunning: (id) => setServerProxyRunning(tx, id),
          }),
        );
      } finally {
        await db.dispose();
      }
    },
    // DP-228: updateSentinelIfOutdated() — CheckAndStartSentinelJob as the server's "sentinel" restart, at most once an
    // hour: the Workflow instance id is the claim (Coolify's Cache::add), a second create of it fails.
    ...(workflow && env.SSH_SESSION
      ? {
          updateOutdated: async (orgId: string, server: { id: string; uuid: string }) => {
            try {
              await workflow.create({ id: `sentinel-update-${server.uuid}-${Math.floor(Date.now() / 3_600_000).toString(36)}`, params: { kind: "sentinel", orgId, serverId: server.id, action: "restart" } });
            } catch {
              // Already asked for this hour.
            }
          },
        }
      : {}),
    // DP-233: ServerStorageCheckJob — HighDiskUsage to the org's `server_disk_usage` channels over the threshold, at most
    // once per server_disk_usage_notification_interval_hours (its NotificationThrottle), in the push's own request.
    storageCheckJob: async (orgId, server, percentage) => {
      const threshold = Number(server.server_disk_usage_notification_threshold ?? 80);
      if (!(percentage > threshold)) return;
      if ((await enabledChannels(await runNotificationsInOrg(env, orgId, ({ store }) => loadOrgChannelSettings(store)), "server_disk_usage")).length === 0) return;
      const subject = { type: SERVER_MORPH_CLASS, id: server.id };
      const interval = Math.max(1, Number(server.server_disk_usage_notification_interval_hours ?? 24) || 24) * 60;
      const inOrgTx = async <T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> => {
        const db = createSqlExecutor(hyperdrive);
        try {
          return await withOrg(db, orgId, fn);
        } finally {
          await db.dispose();
        }
      };
      if (!(await inOrgTx((tx) => claimNotificationThrottle(tx, orgId, subject, HIGH_DISK_USAGE_NOTIFICATION, interval)))) return;
      try {
        // HighDiskUsage's int $disk_usage: PHP's int cast of the float it is given.
        await notifyOrg(env, orgId, buildNotification(freeployContext(env), { class: "HighDiskUsage", input: { server: { uuid: server.uuid, name: server.name }, disk_usage: Math.trunc(percentage), server_disk_usage_notification_threshold: threshold } }));
      } catch (e) {
        await inOrgTx((tx) => releaseNotificationThrottle(tx, subject, HIGH_DISK_USAGE_NOTIFICATION));
        throw e;
      }
    },
    ...(workflow && env.SSH_SESSION
      ? {
          // DP-233: updateProxyStatus()'s CheckProxy and StartProxy, at most once a minute per server.
          startProxy: async (orgId: string, server: { id: string; uuid: string }) => {
            try {
              await workflow.create({ id: `proxy-push-${server.uuid}-${Math.floor(Date.now() / 60_000).toString(36)}`, params: { kind: "proxy", orgId, serverId: server.id, action: "check-start" } });
            } catch {
              // Already asked this minute.
            }
          },
          // DP-233: StartLogDrain::dispatch() — a missing drain at most once a minute, an outdated one once in ten
          // minutes (claimOutdatedRefresh(): the Workflow instance id is the claim).
          startLogDrain: async (orgId: string, server: { id: string; uuid: string }, refresh: boolean) => {
            const id = refresh ? `log-drain-refresh-${server.uuid}-${Math.floor(Date.now() / 600_000).toString(36)}` : `log-drain-start-${server.uuid}-${Math.floor(Date.now() / 60_000).toString(36)}`;
            try {
              await workflow.create({ id, params: { kind: "log-drain", orgId, serverId: server.id, action: "start" } });
            } catch {
              // Claimed already.
            }
          },
          containerRestarted: async (orgId: string, name: string, server: { uuid: string; name: string }) =>
            void (await notifyOrg(env, orgId, buildNotification(freeployContext(env), { class: "ContainerRestarted", input: { name, server, url: null } }))),
        }
      : {}),
    // DP-233: the TCP proxies' jobs on the deployment Workflow (DP-208's dispatchDatabaseProxyJob()).
    ...(env.DEPLOYMENT_WORKFLOW && env.SSH_SESSION ? { databaseProxy: (orgId: string, action: { job: "proxy-start" | "proxy-stop"; uuid: string; refresh: boolean }) => dispatchDatabaseProxyJob(env.DEPLOYMENT_WORKFLOW, orgId, action) } : {}),
    // NotifyResourceStoppedJob: a "check" instance that only confirms (status-check.ts), once per server and minute.
    ...(workflow && env.SSH_SESSION
      ? {
          confirmStopped: async (orgId: string, server: { id: string; uuid: string }, stopped: Array<{ kind: "application" | "database" | "service_application" | "service_database" | "preview"; id: string }>) => {
            try {
              await workflow.create({ id: `server-stopped-${server.uuid}-${Math.floor(Date.now() / 60_000).toString(36)}`, params: { kind: "check", orgId, serverId: server.id, stopped } });
            } catch {
              // One confirmation already queued this minute.
            }
          },
        }
      : {}),
  };
}

/** SentinelController::push() */
export async function handleSentinelPush(request: Request, env: Env, deps?: SentinelPushDeps): Promise<Response> {
  if (request.method !== "POST") return json({ status: 404, body: { message: "Not found.", docs: "https://coolify.io/docs" } });
  if (!deps && !env.PLATFORM_DB) return json({ status: 503, body: { message: "Service Unavailable" } });
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > SENTINEL_PUSH_MAX_BYTES) return json({ status: 413, body: { message: "Payload too large." } });
  let body: unknown = {};
  const text = await request.text();
  if (text.length > SENTINEL_PUSH_MAX_BYTES) return json({ status: 413, body: { message: "Payload too large." } });
  if (text.trim() !== "") {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = {};
    }
  }
  try {
    return json(await sentinelPush(deps ?? sqlSentinelPushDeps(env), request.headers.get("authorization"), body, request.headers.get("x-sentinel-version")));
  } catch {
    return json({ status: 500, body: { message: "Server Error" } });
  }
}
