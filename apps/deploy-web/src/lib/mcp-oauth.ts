// freeploy-mcp-oauth MO2: the consent page's rules (pages/McpAuthorize.tsx). The authorization request is read from
// /oauth/authorize's query (RFC 6749 4.1.1 with PKCE, RFC 7636); the answer goes back to the client's registered
// redirect URI with the code (or access_denied) and the client's state. A request the console cannot trust (no
// client, an unregistered redirect URI) is shown as an error and never redirected (RFC 6749 4.1.2.1).

export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string | null;
  responseType: string;
}

/** The request's parameters; a missing one is "" (state stays null when absent). */
export function parseAuthorizeRequest(search: string): AuthorizeRequest {
  const q = new URLSearchParams(search);
  return {
    clientId: q.get("client_id") ?? "",
    redirectUri: q.get("redirect_uri") ?? "",
    codeChallenge: q.get("code_challenge") ?? "",
    codeChallengeMethod: q.get("code_challenge_method") ?? "",
    state: q.get("state"),
    responseType: q.get("response_type") ?? "",
  };
}

/** A request that cannot be answered at the client's redirect URI: shown on the page instead. */
export function requestProblem(req: AuthorizeRequest): string | null {
  if (!req.clientId) return "The application did not say who it is (client_id is missing).";
  if (!req.redirectUri) return "The application did not say where to return (redirect_uri is missing).";
  return null;
}

/** An error the client is told about at its redirect URI (after its redirect URI is known to be registered). */
export function protocolProblem(req: AuthorizeRequest): { error: string; description: string } | null {
  if (req.responseType !== "code") return { error: "unsupported_response_type", description: "Only response_type=code is supported." };
  if (req.codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(req.codeChallenge)) return { error: "invalid_request", description: "PKCE with code_challenge_method=S256 is required." };
  return null;
}

/** The client's redirect URI with the answer's parameters added (its own query kept). */
export function redirectWith(redirectUri: string, params: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== null) url.searchParams.set(k, v);
  return url.toString();
}

/** The abilities a connection may be given: an API token's, read first (the default). */
export const CONNECTION_ABILITIES: Array<{ value: string; label: string; helper: string; can: "canUseRootPermissions" | "canUseWritePermissions" | "canUseDeployPermissions" | "canUseSensitivePermissions" | "canUseDeletePermissions" | null }> = [
  { value: "read", label: "Read", helper: "Read non-sensitive resource data.", can: null },
  { value: "write", label: "Write", helper: "Create and update resources.", can: "canUseWritePermissions" },
  { value: "deploy", label: "Deploy", helper: "Deploy, start, stop, and restart resources.", can: "canUseDeployPermissions" },
  { value: "delete", label: "Delete", helper: "Delete resources and their settings.", can: "canUseDeletePermissions" },
  { value: "read:sensitive", label: "Read sensitive data", helper: "Include secrets, logs, passwords, and Compose content.", can: "canUseSensitivePermissions" },
  { value: "root", label: "Root", helper: "Full access to every API operation.", can: "canUseRootPermissions" },
];

/** A friendly date for the connections list. */
export function shortDate(iso: string | null): string {
  return iso ? iso.slice(0, 10) : "Never";
}

/** Where the answer goes, as the consent page shows it: the redirect URI's origin, or the whole URI for an app scheme. */
export function returnTarget(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    return url.origin === "null" ? `${url.protocol}//${url.host}` : url.origin;
  } catch {
    return redirectUri;
  }
}
