// freeploy-mcp-oauth MO2: /security/mcp-connections, the MCP clients the user connected by signing in (the consent
// page, pages/McpAuthorize.tsx): each with its team, abilities and last use, and Disconnect (which also revokes the
// API token the connection is backed by). The MCP server's address and how to connect a client are shown above.
import { useCallback, useEffect, useState } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { edgeBase, getJson, postJson } from "../lib/api";
import { ago } from "../lib/ago";
import { notify } from "../lib/toast";
import { CopyButton, Empty, ModalConfirmation, SettingsSection } from "../components/Coolify";
import { SecurityLayout } from "./SecurityLayout";

interface Connection {
  id: string;
  clientId: string;
  clientName: string;
  orgId: string;
  abilities: string[];
  tokenId: number;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
}

interface Org {
  id: string;
  name: string;
}

function McpConnectionsContent() {
  useSignedIn();
  const endpoint = `${edgeBase()}/mcp`;
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [orgs, setOrgs] = useState<Org[]>([]);

  const reload = useCallback(async () => {
    const r = await getJson<{ connections: Connection[] }>("/v1/mcp-oauth/connections");
    if (!r.data) {
      if (r.status !== 401) notify.error("Failed to load MCP connections.");
      setConnections([]);
      return;
    }
    setConnections(r.data.connections);
  }, []);
  useEffect(() => {
    void reload();
    void getJson<{ organizations: Org[] }>("/v1/organizations").then((r) => setOrgs(r.data?.organizations ?? []));
  }, [reload]);

  const teamName = (id: string) => orgs.find((o) => o.id === id)?.name ?? id;

  async function disconnect(c: Connection) {
    const r = await postJson<{ revoked: boolean }>(`/v1/mcp-oauth/connections/${c.id}`, {}, "DELETE");
    if (!r.ok) {
      notify.error(r.error.messages[0] ?? "Something went wrong.");
      return;
    }
    notify.success(`${c.clientName} disconnected.`);
    await reload();
  }

  return (
    <SecurityLayout>
      <SettingsSection title="MCP Connections" helper="AI tools you connected to Freeploy's MCP server by signing in.">
        <div className="mb-6 flex flex-col gap-2 rounded-lg border border-neutral-200 p-4 dark:border-white/[0.08]">
          <div className="text-[12px] font-semibold text-black dark:text-fg">MCP server</div>
          <div className="flex items-center gap-2">
            <code className="min-w-0 truncate rounded bg-neutral-100 px-2 py-1 text-[12px] dark:bg-white/[0.06]">{endpoint}</code>
            <CopyButton value={endpoint} />
          </div>
          <p className="text-[12px] text-neutral-600 dark:text-fg-dim">
            Add this address as a custom connector or remote MCP server in Claude, Claude Code, Cursor, VS Code or ChatGPT. The tool opens Freeploy in your browser; sign in, choose a team and
            what it may do, and select Allow. For example, in Claude Code: <code className="break-all">claude mcp add --transport http freeploy {endpoint}</code>
          </p>
          <p className="text-[12px] text-neutral-600 dark:text-fg-dim">
            The MCP server must be enabled for the instance (Settings → Advanced → API and MCP). An API token with the Authorization: Bearer header also works.
          </p>
        </div>
        {connections === null ? null : connections.length === 0 ? (
          <Empty title="No MCP connections" description="Connections appear here after you allow an AI tool to use Freeploy." />
        ) : (
          <div className="flex flex-col gap-2">
            {connections.map((c) => (
              <div key={c.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-neutral-200 p-3 dark:border-white/[0.08]">
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-black dark:text-fg">{c.clientName}</div>
                  <div className="text-[12px] text-neutral-600 dark:text-fg-dim">
                    Team {teamName(c.orgId)} · {c.abilities.join(", ")} · connected {ago(c.createdAt)} · {c.lastUsedAt ? `last used ${ago(c.lastUsedAt)}` : "never used"}
                  </div>
                </div>
                <ModalConfirmation
                  title="Disconnect"
                  buttonTitle="Disconnect"
                  actions={[`${c.clientName} will no longer be able to use Freeploy.`, "Its API token will be revoked."]}
                  confirmationText={c.clientName}
                  confirmationLabel="Please confirm the execution of the actions by entering the application name below"
                  shortConfirmationLabel="Application name"
                  onSubmit={() => disconnect(c)}
                />
              </div>
            ))}
          </div>
        )}
      </SettingsSection>
    </SecurityLayout>
  );
}

export function McpConnectionsPage() {
  return (
    <Layout title="Keys & Tokens" href="/security/mcp-connections" documentTitle="MCP Connections">
      <McpConnectionsContent />
    </Layout>
  );
}
