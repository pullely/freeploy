// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ValidateAndInstallServerJob.php ($timeout, $maxTries, the
// re-dispatch after an installation) (Apache-2.0), modified.
//
// The Cloudflare Workflow that installs the prerequisites and Docker Engine during a validation (DP-128; design §4.2:
// ValidateAndInstallServerJob becomes a Workflow). One instance per installation loop, started by the validation that
// found something missing (servers/connection-sql.ts, ServerSsh.installer); runInstallJob() (servers/install.ts) is
// the loop, each installation and each validation one step. Bound as SERVER_INSTALL_WORKFLOW (wrangler.template.jsonc,
// stage) with SSH_SESSION.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { INSTALL_TIMEOUT_SECONDS, runInstallJob } from "./install.js";
import { sqlInstallJobOps, type ServerInstallParams } from "./install-sql.js";

/** A step is not retried into a second run of its commands; an installation may run for INSTALL_TIMEOUT_SECONDS. */
const STEP = { retries: { limit: 0, delay: 1000 }, timeout: `${Math.ceil(INSTALL_TIMEOUT_SECONDS / 60) + 5} minutes` } as const;

export class ServerInstallWorkflow extends WorkflowEntrypoint<Env, ServerInstallParams> {
  async run(event: WorkflowEvent<ServerInstallParams>, step: WorkflowStep): Promise<void> {
    if (!this.env.PLATFORM_DB) throw new Error("The installation Workflow needs PLATFORM_DB.");
    const db = createSqlExecutor(this.env.PLATFORM_DB);
    try {
      const ops = sqlInstallJobOps(db, this.env, event.payload);
      await runInstallJob(
        {
          do: <T>(name: string, fn: () => Promise<T>) => step.do(name, STEP, fn as () => Promise<never>) as Promise<T>,
          sleep: (name, seconds) => step.sleep(name, seconds * 1000),
        },
        ops,
        event.payload,
      );
    } finally {
      await db.dispose();
    }
  }
}
