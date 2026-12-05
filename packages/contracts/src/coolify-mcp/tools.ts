// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/RestActionTool.php, app/Mcp/Concerns/ChecksTokenAbilities.php,
// and laravel/mcp@v1.2.0:src/Server/{Tool,Primitive}.php, src/Server/Concerns/HasAnnotations.php,
// src/Server/Tools/Annotations/*.php (Apache-2.0 / MIT), modified.
//
// A Coolify MCP tool as tools/list describes it, and the rules that decide whether a token sees it. A definition is
// data plus pure functions of the token's facts, so api-edge (which lists every tool and runs the REST action tools)
// and deploy-core-worker (which runs the tools that read the deploy schema) describe a tool the same way.
import { inputSchema, schema, type JsonValue, type SchemaFactory, type SchemaType } from "./schema.js";

/** What a tool may ask of the token (Sanctum's personal access token in Coolify). */
export interface McpTokenFacts {
  abilities: readonly string[];
  /** ApiSensitiveData / ResolvesTeam::canReadSensitiveData(): root or read:sensitive, of a team admin or owner. */
  canReadSensitive: boolean;
  /** AccessResolver::coversWholeTeam(): Freeploy's tokens are always team-wide (identity-worker refuses others). */
  coversWholeTeam: boolean;
  /** GithubApp::query()->exists(): whether the instance has any GitHub App (list_github_repositories' and list_github_branches' shouldRegister()). */
  githubAppExists?: boolean;
}

/** PersonalAccessToken::can(): `*` or the ability itself. */
export const tokenHas = (t: McpTokenFacts, ability: string): boolean => t.abilities.includes("*") || t.abilities.includes(ability);
/** ChecksTokenAbilities::currentTokenCan() and ResolvesTeam::ensureAbility()'s test: root passes. */
export const tokenCan = (t: McpTokenFacts, ability: string): boolean => tokenHas(t, "root") || tokenHas(t, ability);

/** laravel/mcp's tool annotations (ToolAnnotation::key()), in the order the class declares its attributes. */
export type ToolAnnotationKey = "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint";

/** The inventory's kind: where the tool runs (design.md §2.2). */
export type McpToolKind = "native" | "rest_action" | "rest_bridge";

/** One action of a RestActionTool: a fixed /api/v1 route. */
export interface RestAction {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** One route, or one per `resource` argument. */
  path?: string;
  paths?: Record<string, string>;
  ability: string;
  confirm?: boolean;
  description: string;
}

export interface RestActionSpec {
  /** RestActionTool::actions() */
  actions: Record<string, RestAction>;
  /** RestActionTool::pathParams(): path parameters with descriptions. */
  pathParams: Record<string, string>;
  /** RestActionTool::dataDescription(); empty when the tool takes no body. */
  dataDescription?: string;
}

export interface McpToolDefinition {
  name: string;
  /** Primitive::title(): Str::headline(class_basename) unless the class sets one. */
  title: string;
  description: string;
  annotations: ReadonlyArray<readonly [ToolAnnotationKey, boolean]>;
  kind: McpToolKind;
  /** shouldRegister(); absent means always. */
  shouldRegister?(t: McpTokenFacts): boolean;
  /** Tool::schema() */
  schema?(s: SchemaFactory, t: McpTokenFacts): Record<string, SchemaType>;
  /** A RestActionTool's routes (kind rest_action). */
  rest?: RestActionSpec;
  /** A native tool's ensureAbility() at the top of handle(); absent means `read`. */
  ability?: string;
  /** Which worker runs a native tool: deploy-core-worker (absent), or identity-worker for the team's own rows. */
  worker?: "deploy" | "identity";
}

/** RestActionTool::availableActions(): the actions whose ability the token holds. */
export function availableActions(spec: RestActionSpec, t: McpTokenFacts): Record<string, RestAction> {
  return Object.fromEntries(Object.entries(spec.actions).filter(([, a]) => tokenCan(t, a.ability)));
}

/** RestActionTool::schema() */
export function restActionSchema(spec: RestActionSpec, s: SchemaFactory, t: McpTokenFacts): Record<string, SchemaType> {
  const available = availableActions(spec, t);
  const actionLines = Object.entries(available)
    .map(([name, a]) => `${name}: ${a.description}${a.confirm ? " (needs confirm=true)" : ""}`)
    .join("; ");
  const fields: Record<string, SchemaType> = {
    action: s.string().enum(Object.keys(available)).description(actionLines).required(),
  };
  const resources: string[] = [];
  for (const a of Object.values(available)) for (const r of Object.keys(a.paths ?? {})) if (!resources.includes(r)) resources.push(r);
  if (resources.length > 0) fields.resource = s.string().enum(resources).description(`Resource type for actions that support several (${resources.join(" | ")}).`);
  for (const [param, description] of Object.entries(spec.pathParams)) fields[param] = s.string().description(description);
  if ((spec.dataDescription ?? "") !== "") fields.data = s.object().description(spec.dataDescription!);
  if (Object.values(available).some((a) => a.confirm)) fields.confirm = s.boolean().description("Must be true for destructive actions.");
  return fields;
}

/** Primitive::eligibleForRegistration() */
export function eligible(def: McpToolDefinition, t: McpTokenFacts): boolean {
  if (def.rest) return Object.keys(availableActions(def.rest, t)).length > 0;
  return def.shouldRegister ? def.shouldRegister(t) : true;
}

/** Tool::annotations() as tools/list shows them: the title, then the class's attributes. */
export function toolAnnotations(def: McpToolDefinition): Record<string, JsonValue> {
  return { title: def.title, ...Object.fromEntries(def.annotations) };
}

/** Whether the tool's readOnlyHint is true (CoolifyHelp::visibleTools()'s read_only). */
export const isReadOnly = (def: McpToolDefinition): boolean => def.annotations.some(([k, v]) => k === "readOnlyHint" && v === true);

/** Tool::toArray(): one entry of tools/list. */
export function toolListEntry(def: McpToolDefinition, t: McpTokenFacts): Record<string, JsonValue> {
  const fields = def.rest ? restActionSchema(def.rest, schema, t) : (def.schema?.(schema, t) ?? {});
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema: inputSchema(fields),
    annotations: toolAnnotations(def),
  };
}

/** Str::headline(): "CoolifyHelp" → "Coolify Help". */
export function headline(className: string): string {
  return className
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
}
