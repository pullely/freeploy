// The rows and the executor behind servers/install.ts (DP-128) and the Workflow's proxy steps (DP-129): what the installation Workflow reads and writes, one
// org's rows through row-level security. The installation runs for minutes, so it holds no transaction: each statement
// is its own transaction confined to the org (perStatement). The validation after it runs in one transaction, as a
// request's does.
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { appendServerValidationLogs, deleteSslCertificates, DEFAULT_STANDALONE_DESTINATION, findServerCaCertificate, findServerSwapSettings, insertDestination, insertSslCertificate, listServerDestinations, updateServerValidation, withOrg } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { newPublicId } from "../helpers/names.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { SSL_CERTIFICATE_COLUMN, SSL_PRIVATE_KEY_COLUMN } from "../ssl/ca-certificate.js";
import { perStatement, sqlServerSsh, type ProxyStarter } from "./connection-sql.js";
import { proxyJobOps, startProxyAfterValidation, type ProxyJobOps } from "./proxy.js";
import { proxyDepsOf, proxyFilesDepsOf, sqlProxyStore, sqlTraefikVersionStore } from "./proxy-sql.js";
import { afterProxyRunning, checkTraefikVersionForServer, type TraefikOutdated } from "./proxy-files.js";
import type { ServerProxyParams } from "./proxy-sql.js";
import type { ServerCheckParams } from "./status-check.js";
import { installFailureLog, installOnServer, validateAfterInstall, withoutLimiter, type InstallJob, type InstallJobOps, type InstallStore } from "./install.js";

/** One installation Workflow instance's parameters. */
export interface ServerInstallParams extends InstallJob {
  kind?: "install";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
}

/** What one instance of the server's Workflow runs: an installation loop, the proxy's start, stop or restart (DP-129), or the scheduled status check (DP-142). */
export type ServerWorkflowParams =
  | ServerInstallParams
  | ServerProxyParams
  | ServerCheckParams
  | import("./docker-cleanup.js").DockerCleanupParams
  | import("./cloud-validate-dispatch.js").CloudValidateParams
  | import("../ssl/regenerate-job.js").RegenerateSslCertParams
  | import("./delete-server-job.js").DeleteServerParams
  | import("../private-keys/rotate.js").RotateKeyParams
  | import("../image-scan/scan-jobs.js").ImageScanWorkflowParams
  | import("./sentinel-job.js").SentinelParams
  | import("./log-drain-job.js").LogDrainParams
  | import("./traefik-check-job.js").TraefikCheckParams
  | import("./sysbox-install-job.js").SysboxInstallParams
  | import("./github-runner-jobs.js").GithubRunnerJobParams
  | import("./github-runner-jobs.js").DeregisterParams
  | import("./github-runner-reconcile.js").ReconcileParams
  | import("./package-update-jobs.js").PackageJobParams
  | import("./cloudflared.js").CloudflaredParams;

/** An executor whose every statement is one transaction confined to the org (DP-290: it lives in connection-sql.ts). */
export { perStatement };

/** The installation's store over one org's rows. */
export function sqlInstallStore(tx: SqlExecutor, orgId: string, secret: string | undefined, serverId: string | number): InstallStore {
  return {
    hasCaCertificate: async () => (await findServerCaCertificate(tx, serverId)) !== null,
    storeCaCertificate: async (generated) => {
      const owner = { serverId, resourceType: null, resourceId: null };
      await deleteSslCertificates(tx, owner);
      await insertSslCertificate(tx, {
        ...owner,
        orgId,
        sslCertificate: await columnCipher(tx, orgId, secret, SSL_CERTIFICATE_COLUMN).encrypt(generated.sslCertificate),
        sslPrivateKey: await columnCipher(tx, orgId, secret, SSL_PRIVATE_KEY_COLUMN).encrypt(generated.sslPrivateKey),
        configurationDir: null,
        mountPath: null,
        commonName: generated.commonName,
        subjectAlternativeNames: generated.subjectAlternativeNames,
        validUntil: generated.validUntil,
        isCaCertificate: true,
      });
    },
    ensureDefaultDestination: async () => {
      if ((await listServerDestinations(tx, serverId)).some((d) => d.type === "standalone")) return;
      await insertDestination(tx, { type: "standalone", uuid: newPublicId(), ...DEFAULT_STANDALONE_DESTINATION, serverId, orgId });
    },
    appendLog: (text) => appendServerValidationLogs(tx, serverId, text),
    // DP-333: the server's opt-out and swap size.
    swapOptions: async () => ((s) => ({ onInstall: s.swapOnInstall, sizeMb: s.swapSizeMb }))(await findServerSwapSettings(tx, serverId)),
  };
}

/** DP-209: TraefikVersionOutdated for one server of the org (Team::notify()). */
export type TraefikNotifier = (orgId: string, server: { uuid: string; name: string; outdatedInfo: TraefikOutdated }) => Promise<void>;

/** What the installation Workflow runs in its steps, over the platform database and the server's SshSession. */
export function sqlInstallJobOps(db: TransactionalSqlExecutor, env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY">, params: ServerInstallParams, notifyTraefik?: TraefikNotifier): InstallJobOps {
  const { orgId, serverId, flow } = params;
  const namespace = env.SSH_SESSION;
  if (!namespace) throw new Error("The installation Workflow needs SSH_SESSION.");
  const fetcherOf = (uuid: string) => sessionFetch(namespace, uuid);
  return {
    install: async (step) => {
      const tx = perStatement(db, orgId);
      const ssh = await sqlServerSsh(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, fetcherOf)(serverId);
      if (!ssh) throw new Error("The server is gone.");
      await installOnServer({ ssh: withoutLimiter(ssh), store: sqlInstallStore(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, serverId) }, step);
    },
    // DP-290: the validation's statements commit one by one; no transaction is held while it runs commands on the
    // server, so what it saved is kept even when a command hangs or the step is cut short.
    validate: async (tries) => {
      const tx = perStatement(db, orgId);
      // StartProxy::dispatch() after a validation that passed: this instance's proxy steps (runInstallJob).
      let proxyDispatched = false;
      const startProxy: ProxyStarter = async (ssh, server) => {
        await startProxyAfterValidation({ ssh, store: sqlProxyStore(tx, server.id) }, async () => {
          proxyDispatched = true;
        });
      };
      const ssh = await sqlServerSsh(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, fetcherOf, undefined, startProxy)(serverId);
      if (!ssh) return null;
      const { next } = await validateAfterInstall(ssh, flow, tries);
      return next ?? (proxyDispatched ? "proxy" : null);
    },
    proxy: sqlProxyJobOps(db, env, { kind: "proxy", orgId, serverId, action: "start" }, notifyTraefik),
    failed: (message) => withOrg(db, orgId, (tx) => updateServerValidation(tx, serverId, { validation_logs: installFailureLog(flow, message), is_validating: false })),
    finish: () => withOrg(db, orgId, (tx) => updateServerValidation(tx, serverId, { is_validating: false })),
  };
}

/**
 * What the Workflow's proxy steps run (DP-129), each over fresh rows of the org, statement by statement. DP-209: once
 * the proxy runs, ProxyStatusChanged's files, and CheckTraefikVersionForServerJob (its notification by `notifyTraefik`).
 */
/** DP-233: ContainerRestarted to the org's channels (`status_change`). */
export type ContainerRestartedNotifier = (orgId: string, name: string, server: { uuid: string; name: string }) => Promise<void>;

export function sqlProxyJobOps(
  db: TransactionalSqlExecutor,
  env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY">,
  params: ServerProxyParams,
  notifyTraefik?: TraefikNotifier,
  notifyRestarted?: ContainerRestartedNotifier,
): ProxyJobOps {
  const { orgId, serverId } = params;
  const namespace = env.SSH_SESSION;
  if (!namespace) throw new Error("The proxy Workflow needs SSH_SESSION.");
  return proxyJobOps(
    () => {
      const tx = perStatement(db, orgId);
      return proxyDepsOf(sqlServerSsh(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, (uuid) => sessionFetch(namespace, uuid))(serverId), tx, serverId);
    },
    {
      afterRunning: (deps) => afterProxyRunning(proxyFilesDepsOf(deps, perStatement(db, orgId), serverId)),
      traefikVersion: (deps) => checkTraefikVersionForServer(deps, sqlTraefikVersionStore(perStatement(db, orgId), serverId), (server) => notifyTraefik?.(orgId, server) ?? Promise.resolve()),
      ...(notifyRestarted
        ? {
            restarted: async () => {
              const r = await perStatement(db, orgId).execute<{ uuid: string; name: string }>("SELECT uuid, name FROM deploy.servers WHERE id = $1", [serverId]);
              const server = r.rows[0];
              if (server) await notifyRestarted(orgId, "coolify-proxy", { uuid: server.uuid, name: server.name });
            },
          }
        : {}),
    },
  );
}
