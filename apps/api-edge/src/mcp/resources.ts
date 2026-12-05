// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Resources/{InfrastructureOverviewResource,ApplicationResource}.php
// and laravel/mcp@v1.2.0's Support/UriTemplate.php (Apache-2.0 and MIT), modified.
//
// CoolifyServer's resources: coolify://overview and coolify://application/{uuid} — ensureAbility('read') here, the rows
// in deploy-core-worker (native tools overview_resource and application_resource), then json_encode(JSON_PRETTY_PRINT)
// as the resource's text.
import { COOLIFY_APPLICATION_RESOURCE, COOLIFY_OVERVIEW_RESOURCE, phpPrettyJson, resourceListEntry, type McpResourceDefinition } from "@saas/contracts/coolify-mcp";
import type { McpServerResource } from "./protocol.js";
import { ensureAbility, type ToolCall } from "./tool-context.js";
import { runNative } from "./tools/native.js";

type Json = Record<string, unknown>;

/** A fixed (non-template) resource whose text is `read()`'s. */
function fixedResource(def: McpResourceDefinition, read: () => Promise<{ text: string } | { error: string }>): McpServerResource {
  const uri = def.uri ?? "";
  return {
    uri,
    uriTemplate: null,
    toArray: () => resourceListEntry(def) as Json,
    matches: (u) => u === uri,
    async handle(u) {
      const r = await read();
      if ("error" in r) return r;
      // Resource::toArray() content: Text::toResource()
      return { contents: [{ text: r.text, uri: u, mimeType: def.mimeType }] };
    },
  };
}

/** InfrastructureOverviewResource */
export function overviewResource(call: ToolCall): McpServerResource {
  return fixedResource(COOLIFY_OVERVIEW_RESOURCE, async () => {
    const denied = await ensureAbility(call, "read", COOLIFY_OVERVIEW_RESOURCE.name);
    if (denied) return { error: denied.text };
    const result = await runNative("overview_resource", "deploy", {}, call);
    if (!result.ok) return { error: result.error };
    return { text: phpPrettyJson(result.data) };
  });
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\#-]/g, "\\$&");

/** UriTemplate::match(): each {name} is one path segment ([^/]+); null when the uri does not fit. */
export function matchUriTemplate(template: string, uri: string): Record<string, string> | null {
  const names: string[] = [];
  const pattern = template
    .split(/(\{\w+\})/)
    .filter((part) => part !== "")
    .map((part) => {
      const variable = part.match(/^\{(\w+)\}$/);
      if (!variable) return escapeRegex(part);
      names.push(variable[1]!);
      return "([^/]+)";
    })
    .join("");
  // PCRE's $ (no D modifier) also matches before a final newline.
  const m = uri.match(new RegExp(`^${pattern}\n?$`));
  if (!m) return null;
  return Object.fromEntries(names.map((name, i) => [name, m[i + 1] ?? ""]));
}

/** ApplicationResource: a template resource (HasUriTemplate). */
export function applicationResource(call: ToolCall): McpServerResource {
  const def = COOLIFY_APPLICATION_RESOURCE;
  const template = def.uriTemplate ?? "";
  return {
    uri: template,
    uriTemplate: template,
    toArray: () => resourceListEntry(def) as Json,
    matches: (u) => matchUriTemplate(template, u) !== null,
    async handle(u) {
      const denied = await ensureAbility(call, "read", def.name);
      if (denied) return { error: denied.text };
      const uuid = matchUriTemplate(template, u)?.uuid;
      if (typeof uuid !== "string" || uuid === "") return { error: "uuid is required in resource URI." };
      const result = await runNative("application_resource", "deploy", { uuid }, call);
      if (!result.ok) return { error: result.error };
      return { contents: [{ text: phpPrettyJson(result.data), uri: u, mimeType: def.mimeType }] };
    },
  };
}

/** CoolifyServer::$resources */
export function edgeResources(call: ToolCall): McpServerResource[] {
  return [overviewResource(call), applicationResource(call)];
}
