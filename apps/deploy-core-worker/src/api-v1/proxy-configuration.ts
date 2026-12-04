// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Api/ServerProxyController.php (saveConfiguration),
// app/Actions/Proxy/SaveProxyConfiguration.php (handle) and bootstrap/helpers/shared.php (isBase64Encoded) (Apache-2.0),
// modified.
//
// Coolify's PUT /servers/{uuid}/proxy/configuration (DP-90): the deploy permission, validateIncomingRequest(), the
// validator, the server, the update policy, a base64 configuration decoded (UTF-8 only), a functional server, then
// SaveProxyConfiguration: ProxyPortParser's checks of the traefik and caddy services' published ports and the proxy's
// container_name (servers/proxy-ports.ts), and the
// configuration's hash and text saved into the server's proxy. Coolify then writes the file on the server over SSH:
// with the SSH executor (DP-129) Freeploy does too (servers/proxy.ts); without it it answers 501 there, after the
// save, as Coolify stored it first.
import { coolifyJson, obj, type CoolifyAnswer } from "@saas/contracts/coolify-api";
import { md5 } from "../helpers/docker.js";
import { encodeLabels, isBase64Encoded } from "../labels/custom-labels.js";
import { decodeBase64Utf8 } from "./application-create.js";
import { policyDenied } from "./cloud-provider-tokens.js";
import { hasDeployAbility, message, unavailable, type ApiV1Context } from "./context.js";
import { extraFields, readApiBody, validationFailed, type Errors } from "./request.js";
import { validateRules } from "./rules.js";
import { findServer, functional, isSwarm, proxyOf, proxyPayload, saveServer } from "./server-settings.js";
import { rowValue } from "./models.js";
import { saveProxyConfiguration as saveProxyFile } from "../servers/proxy.js";
import { sqlProxyDeps } from "../servers/proxy-sql.js";
import { containerNameError, proxyPortsError } from "../servers/proxy-ports.js";

export { containerNameError, proxyHostAddressesByPort, proxyPortsError, ProxyPortsInvalid, publishesOnlyUncheckedPorts } from "../servers/proxy-ports.js";

export const PROXY_CONFIGURATION_API_MESSAGES = {
  /** RequiresDeployAbility, with the controller's reason. */
  needsDeploy: "Missing required permissions: deploy. Freeploy applies the proxy configuration on the server, so it needs a token with the deploy permission.",
  /** Freeploy: instant_remote_process() writing the file on the server needs the SSH executor. */
  writeUnavailable: "Writing the proxy configuration on the server is not available yet: it needs the SSH executor. The configuration is saved.",
} as const;

/** A ValidationException of the action: Laravel's JSON, the first message as the message. */
const validationException = (text: string): CoolifyAnswer => coolifyJson(obj({ message: text, errors: obj({ configuration: [text] }) }), 422);

// ── the route ───────────────────────────────────────────────────────────────

export async function saveProxyConfiguration(c: ApiV1Context, uuid: string): Promise<CoolifyAnswer> {
  if (!hasDeployAbility(c)) return message(PROXY_CONFIGURATION_API_MESSAGES.needsDeploy, 403);
  const body = await readApiBody(c.request);
  if (body.incomingError) return body.incomingError;
  const all = body.all;
  const errors: Errors = [];
  await validateRules(errors, all, [["configuration", ["required", "string"]]]);
  extraFields(errors, all, ["configuration"]);
  if (errors.length) return validationFailed(errors);
  return c.sql(c.env, c.orgId, async (tx) => {
    const f = await findServer(tx, uuid);
    if (!f) return message("Server not found.", 404);
    // $this->authorize('update', $server): a team admin's.
    if (!(await c.allows(true))) return policyDenied();
    let configuration = all.configuration as string;
    if (isBase64Encoded(configuration)) {
      const decoded = decodeBase64Utf8(configuration);
      if (decoded === null) return coolifyJson(obj({ message: "Validation failed.", errors: obj({ configuration: ["The configuration should be valid base64-encoded UTF-8 text."] }) }), 422);
      configuration = decoded;
    }
    // filled(trim($configuration))
    if (configuration.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "") === "") {
      return coolifyJson(obj({ message: "Validation failed.", errors: obj({ configuration: ["The configuration field is required."] }) }), 422);
    }
    if (!functional(f)) return message("Server is not functional.", 400);
    // SaveProxyConfiguration::handle()
    const portsError = proxyPortsError(configuration);
    if (portsError !== null) return validationException(portsError);
    if (!isSwarm(f)) {
      const nameError = containerNameError(configuration);
      if (nameError !== null) return validationException(nameError);
    }
    // DP-129: with the SSH executor, SaveProxyConfiguration as Coolify runs it — the hash and text stored, then the
    // file written on the server (with a backup of the previous one).
    const deps = c.env.SSH_SESSION ? await sqlProxyDeps(tx, c.orgId, c.env, rowValue(f.server, "id") as string | number) : null;
    const server = deps ? await deps.store.load() : null;
    if (deps && server) {
      await saveProxyFile(deps, server, configuration);
      const fresh = (await findServer(tx, uuid))!;
      const payload = proxyPayload(c, fresh);
      payload.entries.push(["message", "Proxy configuration saved."]);
      return coolifyJson(payload);
    }
    const proxy = proxyOf(f);
    proxy.last_saved_settings = md5(encodeLabels(configuration));
    proxy.last_saved_proxy_configuration = configuration;
    await saveServer(tx, f, { proxy });
    // instant_remote_process(): the file written on the server (with a backup of the previous one).
    return unavailable(PROXY_CONFIGURATION_API_MESSAGES.writeUnavailable);
  });
}
