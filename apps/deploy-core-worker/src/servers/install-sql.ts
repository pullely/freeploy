// The rows and the executor behind servers/install.ts (DP-128): what the installation Workflow reads and writes, one
// org's rows through row-level security. The installation runs for minutes, so it holds no transaction: each statement
// is its own transaction confined to the org (perStatement). The validation after it runs in one transaction, as a
// request's does.
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { appendServerValidationLogs, deleteSslCertificates, DEFAULT_STANDALONE_DESTINATION, findServerCaCertificate, insertDestination, insertSslCertificate, listServerDestinations, updateServerValidation, withOrg } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { newPublicId } from "../helpers/names.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { SSL_CERTIFICATE_COLUMN, SSL_PRIVATE_KEY_COLUMN } from "../ssl/ca-certificate.js";
import { sqlServerSsh } from "./connection-sql.js";
import { installFailureLog, installOnServer, validateAfterInstall, withoutLimiter, type InstallJob, type InstallJobOps, type InstallStore } from "./install.js";

/** One installation Workflow instance's parameters. */
export interface ServerInstallParams extends InstallJob {
  /** The org's uuid. */
  orgId: string;
  serverId: string;
}

/** An executor whose every statement is one transaction confined to the org. */
export function perStatement(db: TransactionalSqlExecutor, orgId: string): SqlExecutor {
  return { execute: (sql, params) => withOrg(db, orgId, (tx) => tx.execute(sql, params)) } as SqlExecutor;
}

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
  };
}

/** What the installation Workflow runs in its steps, over the platform database and the server's SshSession. */
export function sqlInstallJobOps(db: TransactionalSqlExecutor, env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY">, params: ServerInstallParams): InstallJobOps {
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
    validate: (tries) =>
      withOrg(db, orgId, async (tx) => {
        const ssh = await sqlServerSsh(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, fetcherOf)(serverId);
        return ssh ? (await validateAfterInstall(ssh, flow, tries)).next : null;
      }),
    failed: (message) => withOrg(db, orgId, (tx) => updateServerValidation(tx, serverId, { validation_logs: installFailureLog(flow, message), is_validating: false })),
    finish: () => withOrg(db, orgId, (tx) => updateServerValidation(tx, serverId, { is_validating: false })),
  };
}
