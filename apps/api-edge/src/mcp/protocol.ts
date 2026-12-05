// Derived from laravel/mcp@v1.2.0:src/Server.php, src/Server/Methods/*.php, src/Server/Methods/Concerns/*.php,
// src/Server/ToolInvoker.php, src/Server/ServerContext.php, src/Server/Pagination/CursorPaginator.php,
// src/Server/Transport/HttpTransport.php, src/Transport/{JsonRpcRequest,JsonRpcNotification,JsonRpcResponse}.php and
// src/Exceptions/JsonRpcException.php (MIT), modified.
//
// The JSON-RPC server Coolify's CoolifyServer extends: one message in, one HTTP answer out (stateless Streamable HTTP).
// Server::handle() parses and checks the message, validateProtocolMeta() checks a 2026-07-28 request's _meta, the
// method runs, send() wraps a result (resultType, cache hints, the server's info in _meta), and HttpTransport maps the
// reply to a status: no reply (a notification) 202, an error −32601 404, −32603 500, any other error 400, a result 200.
import {
  CACHEABLE_METHODS,
  INITIALIZE_SUPPORTED_VERSIONS,
  JSONRPC_ERROR,
  META_KEY,
  type ToolResponse,
} from "@saas/contracts/coolify-mcp";

type Json = unknown;
type Params = Record<string, unknown>;

/** JsonRpcException */
export class JsonRpcException extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly requestId: unknown = null,
    readonly data: Record<string, unknown> | null = null,
  ) {
    super(message);
  }
  /** toJsonRpcResponse(): the id only when it is a string or a number. */
  toResponse(): Record<string, unknown> {
    const id = typeof this.requestId === "string" || (typeof this.requestId === "number" && Number.isInteger(this.requestId)) ? this.requestId : null;
    return errorReply(id, this.code, this.message, this.data);
  }
}

/** JsonRpcResponse::error() */
function errorReply(id: unknown, code: number, message: string, data: Record<string, unknown> | null = null): Record<string, unknown> {
  const error: Record<string, unknown> = { code, message };
  if (data !== null) error.data = data;
  return { jsonrpc: "2.0", ...(id === null || id === undefined ? {} : { id }), error };
}

/** JsonRpcResponse::result(): an empty result is an object. */
function resultReply(id: unknown, result: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

const isObject = (v: unknown): v is Params => typeof v === "object" && v !== null && !Array.isArray(v);
/** JsonRpcRequest::isObject(): a PHP array that is a map, or empty ([] and {} decode alike). */
const isPhpObject = (v: unknown): boolean => isObject(v) || (Array.isArray(v) && v.length === 0);
const asParams = (v: unknown): Params => (isObject(v) ? v : {});
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** JsonRpcRequest */
export interface JsonRpcRequest {
  id: string | number;
  method: string;
  params: Params;
}

/** JsonRpcRequest::meta() */
export function requestMeta(params: Params): Params | null {
  return isPhpObject(params._meta) ? asParams(params._meta) : null;
}

/** JsonRpcRequest::isLegacy(): neither protocol _meta key. */
export function isLegacy(params: Params): boolean {
  const meta = requestMeta(params) ?? {};
  return !(META_KEY.PROTOCOL_VERSION in meta) && !(META_KEY.CLIENT_CAPABILITIES in meta);
}

/** JsonRpcRequest::name(): the name a method carries (tools/call, prompts/get: name; resources/read: uri). */
export function requestName(method: string, params: Params): { required: boolean; value: string | null } {
  const key = method === "tools/call" || method === "prompts/get" ? "name" : method === "resources/read" ? "uri" : null;
  if (key === null) return { required: false, value: null };
  const value = params[key];
  return { required: true, value: typeof value === "string" ? value : null };
}

/** A tool as ServerContext::tools() holds it: eligible for this token, with its tools/list entry and its handler. */
export interface McpServerTool {
  name: string;
  toArray(): Json;
  handle(args: Params): Promise<ToolResponse>;
}

export interface McpServerPrompt {
  name: string;
  toArray(): Json;
  /** GetPrompt: { description, messages }. */
  handle(args: Params): Promise<{ description: string; messages: Json[] }>;
}

export interface McpServerResource {
  uri: string;
  /** A resource template's uriTemplate (coolify://application/{uuid}); null for a fixed resource. */
  uriTemplate: string | null;
  toArray(): Json;
  /** Whether `uri` names this resource (a template's match()). */
  matches(uri: string): boolean;
  /** ReadResource: the contents, or Response::error()'s message (a JSON-RPC internal error). */
  handle(uri: string): Promise<{ contents: Json[] } | { error: string }>;
}

/** ServerContext */
export interface McpServerContext {
  supportedProtocolVersions: readonly string[];
  capabilities: Params;
  serverInfo: { name: string; version: string };
  instructions: string;
  maxPaginationLength: number;
  defaultPaginationLength: number;
  tools: () => McpServerTool[];
  prompts: () => McpServerPrompt[];
  resources: () => McpServerResource[];
}

/** What HttpTransport::run() answers. */
export interface McpHttpAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** Laravel's validation messages for the list methods' rules (cursor: nullable|string, per_page: nullable|integer:strict|min:1). */
function validateListParams(request: JsonRpcRequest): void {
  const messages: string[] = [];
  const cursor = request.params.cursor;
  if (cursor !== undefined && cursor !== null && typeof cursor !== "string") messages.push("The cursor field must be a string.");
  const perPage = request.params.per_page;
  if (perPage !== undefined && perPage !== null) {
    if (!isInt(perPage)) messages.push("The per page field must be an integer.");
    if (typeof perPage === "number" && perPage < 1) messages.push("The per page field must be at least 1.");
  }
  if (messages.length > 0) throw new JsonRpcException(messages.join(" "), JSONRPC_ERROR.INVALID_PARAMS, request.id);
}

/** A `nullable|string` rule on one parameter. */
function validateNullableString(request: JsonRpcRequest, key: string, label: string): void {
  const v = request.params[key];
  if (v !== undefined && v !== null && typeof v !== "string") throw new JsonRpcException(`The ${label} field must be a string.`, JSONRPC_ERROR.INVALID_PARAMS, request.id);
}

/** PHP base64_decode($cursor, true): strict alphabet; false on anything else. */
function base64DecodeStrict(text: string): string | null {
  const stripped = text.replace(/[\s]/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(stripped)) return null;
  try {
    return atob(stripped);
  } catch {
    return null;
  }
}

/** CursorPaginator::paginate() */
function paginate<T>(items: T[], perPage: number, cursor: unknown, key: string): Record<string, unknown> {
  let start = 0;
  if (typeof cursor === "string") {
    const decoded = base64DecodeStrict(cursor);
    if (decoded !== null) {
      try {
        const data: unknown = JSON.parse(decoded);
        if (isObject(data) || Array.isArray(data)) {
          const offset = (data as Params).offset;
          start = Math.max(0, typeof offset === "number" ? Math.trunc(offset) : typeof offset === "string" ? Number.parseInt(offset, 10) || 0 : 0);
        }
      } catch {
        start = 0;
      }
    }
  }
  const page = items.slice(start, start + perPage);
  const out: Record<string, unknown> = { [key]: page };
  if (items.length > start + perPage) out.nextCursor = btoa(JSON.stringify({ offset: start + perPage }));
  return out;
}

/** ServerContext::perPage() */
const perPageOf = (ctx: McpServerContext, requested: unknown): number => Math.min(isInt(requested) ? requested : ctx.defaultPaginationLength, ctx.maxPaginationLength);

/** A method's answer: one reply, or several streamed as server-sent events (subscriptions/listen). */
type MethodAnswer = { reply: Record<string, unknown> } | { stream: Array<Record<string, unknown>> };

/** ToolInvoker: the tool's Response serialized; a throwing tool answers "An internal server error occurred.". */
async function callTool(tool: McpServerTool, args: Params): Promise<Record<string, unknown>> {
  let response: ToolResponse;
  try {
    response = await tool.handle(args);
  } catch (e) {
    console.error(JSON.stringify({ msg: "mcp tool failed", tool: tool.name, error: e instanceof Error ? e.message : String(e) }));
    response = { text: "An internal server error occurred.", isError: true };
  }
  return { content: [{ type: "text", text: response.text }], isError: response.isError };
}

/** Server::$methods */
async function runMethod(request: JsonRpcRequest, ctx: McpServerContext): Promise<MethodAnswer> {
  const { id, method, params } = request;
  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      return {
        reply: resultReply(id, {
          protocolVersion: typeof requested === "string" && INITIALIZE_SUPPORTED_VERSIONS.includes(requested) ? requested : INITIALIZE_SUPPORTED_VERSIONS[0]!,
          capabilities: ctx.capabilities,
          serverInfo: ctx.serverInfo,
          instructions: ctx.instructions,
        }),
      };
    }
    case "server/discover":
      return { reply: resultReply(id, { supportedVersions: [...ctx.supportedProtocolVersions], capabilities: ctx.capabilities, instructions: ctx.instructions }) };
    case "ping":
      return { reply: resultReply(id, {}) };
    case "tools/list":
      validateListParams(request);
      return { reply: resultReply(id, paginate(ctx.tools().map((t) => t.toArray()), perPageOf(ctx, params.per_page), params.cursor, "tools")) };
    case "prompts/list":
      validateListParams(request);
      return { reply: resultReply(id, paginate(ctx.prompts().map((p) => p.toArray()), perPageOf(ctx, params.per_page), params.cursor, "prompts")) };
    case "resources/list":
      validateListParams(request);
      return { reply: resultReply(id, paginate(ctx.resources().filter((r) => r.uriTemplate === null).map((r) => r.toArray()), perPageOf(ctx, params.per_page), params.cursor, "resources")) };
    case "resources/templates/list":
      validateListParams(request);
      return { reply: resultReply(id, paginate(ctx.resources().filter((r) => r.uriTemplate !== null).map((r) => r.toArray()), perPageOf(ctx, params.per_page), params.cursor, "resourceTemplates")) };
    case "tools/call": {
      validateNullableString(request, "name", "name");
      const name = params.name;
      if (name === undefined || name === null) throw new JsonRpcException("Missing [name] parameter.", JSONRPC_ERROR.INVALID_PARAMS, id);
      const tool = ctx.tools().find((t) => t.name === name);
      if (!tool) throw new JsonRpcException(`Tool [${String(name)}] not found.`, JSONRPC_ERROR.INVALID_PARAMS, id);
      return { reply: resultReply(id, await callTool(tool, arguments_(request))) };
    }
    case "prompts/get": {
      validateNullableString(request, "name", "name");
      const name = params.name;
      if (!name) throw new JsonRpcException("Missing [name] parameter.", JSONRPC_ERROR.INVALID_PARAMS, id);
      const prompt = ctx.prompts().find((p) => p.name === name);
      if (!prompt) throw new JsonRpcException(`Prompt [${String(name)}] not found.`, JSONRPC_ERROR.INVALID_PARAMS, id);
      let answer: { description: string; messages: Json[] };
      try {
        answer = await prompt.handle(arguments_(request));
      } catch (e) {
        if (e instanceof JsonRpcException) throw e;
        throw new JsonRpcException("An internal server error occurred.", JSONRPC_ERROR.INTERNAL_ERROR, id);
      }
      return { reply: resultReply(id, answer) };
    }
    case "resources/read": {
      validateNullableString(request, "uri", "uri");
      const uri = params.uri;
      if (!uri || typeof uri !== "string") throw new JsonRpcException("Missing [uri] parameter.", JSONRPC_ERROR.INVALID_PARAMS, id);
      const all = ctx.resources();
      const resource = all.find((r) => r.uriTemplate === null && r.uri === uri) ?? all.find((r) => r.uriTemplate !== null && (r.uriTemplate === uri || r.matches(uri)));
      if (!resource) throw new JsonRpcException(`Resource [${uri}] not found.`, JSONRPC_ERROR.INVALID_PARAMS, id);
      let answer: { contents: Json[] } | { error: string };
      try {
        answer = await resource.handle(uri);
      } catch (e) {
        if (e instanceof JsonRpcException) throw e;
        throw new JsonRpcException("An internal server error occurred.", JSONRPC_ERROR.INTERNAL_ERROR, id);
      }
      // InteractsWithResponses::toJsonRpcResponse(): a resource's error response is a JSON-RPC internal error.
      if ("error" in answer) throw new JsonRpcException(answer.error, JSONRPC_ERROR.INTERNAL_ERROR, id);
      return { reply: resultReply(id, answer) };
    }
    case "completion/complete":
      // CoolifyServer has no completions capability.
      throw new JsonRpcException("Server does not support completions capability.", JSONRPC_ERROR.METHOD_NOT_FOUND, id);
    case "subscriptions/listen":
      return {
        stream: [
          { jsonrpc: "2.0", method: "notifications/subscriptions/acknowledged", params: { _meta: { [META_KEY.SUBSCRIPTION_ID]: id }, notifications: {} } },
          resultReply(id, { _meta: { [META_KEY.SUBSCRIPTION_ID]: id } }),
        ],
      };
    default:
      throw new JsonRpcException(`The method [${method}] was not found.`, JSONRPC_ERROR.METHOD_NOT_FOUND, id);
  }
}

const KNOWN_METHODS = new Set([
  "tools/list", "tools/call", "resources/list", "resources/read", "resources/templates/list", "prompts/list", "prompts/get",
  "completion/complete", "server/discover", "initialize", "ping", "subscriptions/listen",
]);

/** JsonRpcRequest::toRequest(): the tool's arguments, which must be an object when present. */
function arguments_(request: JsonRpcRequest): Params {
  if (!("arguments" in request.params)) return {};
  const args = request.params.arguments;
  if (!isPhpObject(args)) throw new JsonRpcException("Invalid params: The [arguments] member must be an object.", JSONRPC_ERROR.INVALID_PARAMS, request.id);
  return asParams(args);
}

/** Server::validateProtocolMeta() */
function validateProtocolMeta(request: JsonRpcRequest, ctx: McpServerContext): void {
  const meta = requestMeta(request.params) ?? {};
  const version = meta[META_KEY.PROTOCOL_VERSION];
  if (typeof version !== "string") throw new JsonRpcException(`Invalid params: The request [_meta] is missing the required [${META_KEY.PROTOCOL_VERSION}] member.`, JSONRPC_ERROR.INVALID_PARAMS, request.id);
  if (!isPhpObject(meta[META_KEY.CLIENT_CAPABILITIES])) {
    throw new JsonRpcException(`Invalid params: The request [_meta] is missing the required [${META_KEY.CLIENT_CAPABILITIES}] member.`, JSONRPC_ERROR.INVALID_PARAMS, request.id);
  }
  if (!ctx.supportedProtocolVersions.includes(version)) {
    throw new JsonRpcException("Unsupported protocol version", JSONRPC_ERROR.UNSUPPORTED_PROTOCOL_VERSION, request.id, { supported: [...ctx.supportedProtocolVersions], requested: version });
  }
}

/** Server::send(): a result to a request gets resultType, its cache hints and the server's info in its _meta. */
function envelope(reply: Record<string, unknown>, request: JsonRpcRequest, ctx: McpServerContext): Record<string, unknown> {
  if (!("result" in reply)) return reply;
  const result: Params = { ...asParams(reply.result) };
  result._meta = { ...asParams(result._meta), [META_KEY.SERVER_INFO]: ctx.serverInfo };
  // resolveCacheHints(): Cacheable's default (ttlMs 0, private) on the cacheable methods, unless the request carries
  // inputResponses or requestState.
  const hints = CACHEABLE_METHODS.includes(request.method) && request.params.inputResponses == null && request.params.requestState == null ? { ttlMs: 0, cacheScope: "private" } : {};
  return { ...reply, result: { resultType: "complete", ...hints, ...result } };
}

/** HttpTransport::statusCode() */
function statusOf(reply: Record<string, unknown> | null): number {
  if (reply === null) return 202;
  const error = reply.error;
  if (!isObject(error)) return 200;
  return error.code === JSONRPC_ERROR.METHOD_NOT_FOUND ? 404 : error.code === JSONRPC_ERROR.INTERNAL_ERROR ? 500 : 400;
}

/**
 * JsonRpcResponse::toJson(): json_encode(…, JSON_UNESCAPED_UNICODE) — slashes escaped as PHP escapes them. A `/` can
 * only stand inside a JSON string, where `\/` is the same character.
 */
export const rpcJson = (value: unknown): string => JSON.stringify(value).replace(/\//g, "\\/");

const json = (reply: Record<string, unknown> | null): McpHttpAnswer => ({
  status: statusOf(reply),
  headers: { "content-type": "application/json" },
  body: reply === null ? "" : rpcJson(reply),
});

/** Server::handle() through HttpTransport::run(): the raw body in, the HTTP answer out. */
export async function handleMcpMessage(raw: string, ctx: McpServerContext): Promise<McpHttpAnswer> {
  let requestId: unknown = null;
  try {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      throw new JsonRpcException("Parse error: Invalid JSON was received by the server.", JSONRPC_ERROR.PARSE_ERROR);
    }
    // PHP's json_decode: a scalar is not an array; a non-empty list is not an object.
    if (!(isObject(message) || Array.isArray(message)) || (Array.isArray(message) && message.length > 0)) {
      throw new JsonRpcException("Invalid Request: The request must be a JSON object.", JSONRPC_ERROR.INVALID_REQUEST);
    }
    const body = asParams(message);
    if (!("id" in body)) {
      // JsonRpcNotification::from(): checked, then nothing is answered.
      if (body.jsonrpc !== "2.0") throw new JsonRpcException('Invalid Request: Invalid JSON-RPC version. Must be "2.0".', JSONRPC_ERROR.INVALID_REQUEST);
      if (typeof body.method !== "string") throw new JsonRpcException('Invalid Request: Invalid or missing "method". Must be a string.', JSONRPC_ERROR.INVALID_REQUEST);
      if ("params" in body && !isPhpObject(body.params)) throw new JsonRpcException("Invalid params: The [params] member must be an object.", JSONRPC_ERROR.INVALID_PARAMS);
      return json(null);
    }
    // JsonRpcRequest::from()
    const rawId = body.id;
    if (!(typeof rawId === "string" || isInt(rawId))) throw new JsonRpcException("Invalid Request: The [id] member must be a string, number.", JSONRPC_ERROR.INVALID_REQUEST, rawId);
    if (body.jsonrpc !== "2.0") throw new JsonRpcException("Invalid Request: The [jsonrpc] member must be exactly [2.0].", JSONRPC_ERROR.INVALID_REQUEST, rawId);
    if (typeof body.method !== "string") throw new JsonRpcException("Invalid Request: The [method] member is required and must be a string.", JSONRPC_ERROR.INVALID_REQUEST, rawId);
    if ("params" in body && !isPhpObject(body.params)) throw new JsonRpcException("Invalid params: The [params] member must be an object.", JSONRPC_ERROR.INVALID_PARAMS, rawId);
    const request: JsonRpcRequest = { id: rawId, method: body.method, params: asParams(body.params) };
    requestId = request.id;

    if (!isLegacy(request.params)) validateProtocolMeta(request, ctx);
    if (!KNOWN_METHODS.has(request.method)) throw new JsonRpcException(`The method [${request.method}] was not found.`, JSONRPC_ERROR.METHOD_NOT_FOUND, request.id);
    // Server::runMethodHandle() binds JsonRpcRequest::toRequest() before every method: its arguments must be an object.
    arguments_(request);
    const answer = await runMethod(request, ctx);
    if ("stream" in answer) {
      // HttpTransport::stream(): each message as a server-sent event.
      return {
        status: 200,
        headers: { "content-type": "text/event-stream", "x-accel-buffering": "no" },
        body: answer.stream.map((m) => `data: ${rpcJson(envelope(m, request, ctx))}\n\n`).join(""),
      };
    }
    return json(envelope(answer.reply, request, ctx));
  } catch (e) {
    if (e instanceof JsonRpcException) return json(e.toResponse());
    console.error(JSON.stringify({ msg: "mcp request failed", error: e instanceof Error ? e.message : String(e) }));
    return json(errorReply(typeof requestId === "string" || isInt(requestId) ? requestId : null, JSONRPC_ERROR.INTERNAL_ERROR, "Something went wrong while processing the request."));
  }
}
