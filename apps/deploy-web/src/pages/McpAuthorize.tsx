// freeploy-mcp-oauth MO2: /oauth/authorize, the MCP authorization endpoint (api-edge's metadata names it). An MCP
// client (Claude, Claude Code, Cursor, VS Code, ChatGPT) sends the browser here; the signed-in user picks a team and
// the connection's abilities, and Allow sends the browser back to the client with a one-time code (exchanged at
// api.<domain>/oauth/token). A signed-out visitor signs in first and comes back here (lib/return-to.ts). A request
// whose client or redirect URI is not registered is shown as an error and never redirected.
import { useEffect, useState } from "react";
import { clearSession, fetchJson, postJson, sessionToken } from "../lib/api";
import { redirect } from "../lib/nav";
import { rememberReturnTo } from "../lib/return-to";
import { CONNECTION_ABILITIES, parseAuthorizeRequest, returnTarget, protocolProblem, redirectWith, requestProblem } from "../lib/mcp-oauth";
import { togglePermission } from "./ApiTokens";
import { Checkbox, Listbox } from "../components/Coolify";

interface Org {
  id: string;
  name: string;
}

interface Permissions {
  canUseRootPermissions: boolean;
  canUseWritePermissions: boolean;
  canUseDeployPermissions: boolean;
  canUseSensitivePermissions: boolean;
  canUseDeletePermissions: boolean;
}

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; clientName: string; verifiedHost: string | null; email: string; orgs: Org[] };

const NO_PERMISSIONS: Permissions = { canUseRootPermissions: false, canUseWritePermissions: false, canUseDeployPermissions: false, canUseSensitivePermissions: false, canUseDeletePermissions: false };

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="h-full bg-neutral-50 dark:bg-base">
      <section className="auth-shell application-settings-form">
        <div className="auth-shell-content">
          <div className="auth-card">{children}</div>
        </div>
      </section>
    </main>
  );
}

export function McpAuthorizePage() {
  const [req] = useState(() => parseAuthorizeRequest(window.location.search));
  const [state, setState] = useState<State>({ kind: "loading" });
  const [orgId, setOrgId] = useState("");
  const [permissions, setPermissions] = useState<Permissions>(NO_PERMISSIONS);
  const [abilities, setAbilities] = useState<string[]>(["read"]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const problem = requestProblem(req);
    if (problem) {
      setState({ kind: "error", message: problem });
      return;
    }
    const signIn = () => {
      clearSession();
      rememberReturnTo(window.location.pathname + window.location.search);
      redirect("/login");
    };
    if (!sessionToken()) return signIn();
    void (async () => {
      const client = await fetchJson<{ clientName: string; redirectUriValid: boolean; verifiedHost?: string | null }>(`/v1/mcp-oauth/clients/${encodeURIComponent(req.clientId)}?redirect_uri=${encodeURIComponent(req.redirectUri)}`);
      if (client.status === 401) return signIn();
      if (!client.data) {
        setState({ kind: "error", message: client.status === 404 ? "This application is not registered with Freeploy. Connect it again from the application." : "The application could not be checked. Try again." });
        return;
      }
      if (!client.data.redirectUriValid) {
        setState({ kind: "error", message: "The application asked to return to an address it did not register. For your safety, nothing was sent to it." });
        return;
      }
      // The client's redirect URI is registered: protocol errors go back to it (RFC 6749 4.1.2.1).
      const bad = protocolProblem(req);
      if (bad) {
        window.location.assign(redirectWith(req.redirectUri, { error: bad.error, error_description: bad.description, state: req.state }));
        return;
      }
      const [session, orgs] = await Promise.all([fetchJson<{ user: { email: string; lastOrgSlug?: string | null } }>("/v1/auth/session"), fetchJson<{ organizations: Array<Org & { slug: string }> }>("/v1/organizations")]);
      if (session.status === 401) return signIn();
      const list = orgs.data?.organizations ?? [];
      if (!session.data || list.length === 0) {
        setState({ kind: "error", message: list.length === 0 && session.data ? "You are not a member of any team." : "Your account could not be loaded. Try again." });
        return;
      }
      const current = list.find((o) => o.slug === session.data!.user.lastOrgSlug) ?? list[0]!;
      setOrgId(current.id);
      setState({ kind: "ready", clientName: client.data.clientName, verifiedHost: client.data.verifiedHost ?? null, email: session.data.user.email, orgs: list.map(({ id, name }) => ({ id, name })) });
    })();
  }, [req]);

  // The team's role decides which abilities may be given (the API Tokens page's canUse* flags).
  useEffect(() => {
    if (!orgId) return;
    setPermissions(NO_PERMISSIONS);
    setAbilities(["read"]);
    void fetchJson<Permissions>(`/v1/organizations/${orgId}/api-tokens`).then((r) => setPermissions(r.data ?? NO_PERMISSIONS));
  }, [orgId]);

  if (state.kind === "loading") {
    return (
      <Shell>
        <div className="auth-card-body">
          <p className="text-sm text-neutral-600 dark:text-fg-dim">Loading…</p>
        </div>
      </Shell>
    );
  }
  if (state.kind === "error") {
    return (
      <Shell>
        <div className="auth-card-heading">
          <h1>Freeploy</h1>
          <p>This connection request cannot be completed.</p>
        </div>
        <div className="auth-card-body">
          <div className="rounded-md border border-error/30 bg-error/10 p-3 text-sm text-error" role="alert">
            {state.message}
          </div>
          <a className="button mt-4 w-full justify-center" href="/">
            Go to dashboard
          </a>
        </div>
      </Shell>
    );
  }

  const isRoot = abilities.includes("root");
  async function allow() {
    setBusy(true);
    setError(null);
    const r = await postJson<{ code: string }>("/v1/mcp-oauth/authorize", { clientId: req.clientId, redirectUri: req.redirectUri, codeChallenge: req.codeChallenge, codeChallengeMethod: "S256", orgId, abilities });
    if (!r.ok) {
      setBusy(false);
      if (r.error.status === 401) {
        clearSession();
        rememberReturnTo(window.location.pathname + window.location.search);
        redirect("/login");
        return;
      }
      setError(r.error.messages[0] ?? "The connection could not be made.");
      return;
    }
    window.location.assign(redirectWith(req.redirectUri, { code: r.data.code, state: req.state }));
  }
  function deny() {
    window.location.assign(redirectWith(req.redirectUri, { error: "access_denied", error_description: "The user denied the request.", state: req.state }));
  }

  return (
    <Shell>
      <div className="auth-card-heading">
        <h1>Connect {state.clientName}</h1>
        <p>
          <strong>{state.clientName}</strong> wants to use Freeploy&apos;s MCP server as <strong>{state.email}</strong>.
        </p>
      </div>
      <div className="auth-card-body">
        <div className="flex flex-col gap-4">
          {state.verifiedHost ? (
            <div className="rounded-md border border-neutral-200 bg-neutral-100 p-3 text-xs text-neutral-600 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-fg-dim">
              Published by <strong>{state.verifiedHost}</strong>. It will return to <strong className="break-words">{returnTarget(req.redirectUri)}</strong>. Only allow it if you started this connection.
            </div>
          ) : (
            <div className="rounded-md border border-warning/30 bg-warning/10 p-3 text-xs text-warning">
              Unverified application. It named itself &ldquo;{state.clientName}&rdquo; and will return to <strong className="break-words">{returnTarget(req.redirectUri)}</strong>. Only allow it if you started this connection.
            </div>
          )}
          {error ? (
            <div className="rounded-md border border-error/30 bg-error/10 p-3 text-sm text-error" role="alert">
              {error}
            </div>
          ) : null}
          <Listbox id="mcp-team" label="Team" options={state.orgs.map((o) => ({ value: o.id, label: o.name }))} value={orgId} onChange={setOrgId} />
          <div>
            <h4 className="mb-1 text-[12px] font-semibold text-black dark:text-fg">It will be able to</h4>
            {CONNECTION_ABILITIES.map((a) => (
              <Checkbox
                key={a.value}
                id={`mcp-ability-${a.value.replace(":", "-")}`}
                label={a.label}
                helper={a.helper}
                fullWidth
                checked={abilities.includes(a.value)}
                disabled={(a.value !== "root" && isRoot) || (a.can !== null && !permissions[a.can])}
                onChange={(checked) => {
                  const r = togglePermission(abilities, a.value, checked, permissions);
                  if (r.error) setError(r.error);
                  setAbilities(r.permissions);
                }}
              />
            ))}
            <p className="mt-1 text-xs text-neutral-500 dark:text-fg-dim">You can disconnect it at any time under Keys &amp; Tokens → MCP Connections.</p>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" className="button w-full min-w-0 justify-center" onClick={deny} disabled={busy}>
              Deny
            </button>
            <button type="button" className="button button-highlighted w-full min-w-0 justify-center" onClick={() => void allow()} disabled={busy || !orgId}>
              Allow
            </button>
          </div>
        </div>
      </div>
    </Shell>
  );
}
