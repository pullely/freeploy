// freeploy-mcp-oauth MO2: where sign-in returns to. A page a signed-out visitor needs a session for (the MCP consent
// page) keeps its path and query for the tab; /login, the passkey, two-factor and provider sign-ins finish there
// instead of at the dashboard. Only a same-origin path is kept: never another origin ("//host", "/\\host", "https:").
const RETURN_KEY = "freeploy.returnTo";

/** A same-origin path (with its query), or null. */
export function safeReturnTo(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

/** Keep `path` (the page's path and query) for after sign-in. */
export function rememberReturnTo(path: string): void {
  const safe = safeReturnTo(path);
  if (!safe) return;
  try {
    sessionStorage.setItem(RETURN_KEY, safe);
  } catch {
    /* storage blocked: sign-in goes to the dashboard */
  }
}

/** Where a finished sign-in goes: the kept path (once), else the dashboard. */
export function takeReturnTo(): string {
  try {
    const kept = safeReturnTo(sessionStorage.getItem(RETURN_KEY));
    sessionStorage.removeItem(RETURN_KEY);
    return kept ?? "/";
  } catch {
    return "/";
  }
}
