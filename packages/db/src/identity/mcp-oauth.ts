// MCP OAuth (freeploy-mcp-oauth, migration 994): the clients MCP hosts register, the authorization codes a user
// approves, and the connections (grants) the codes become. A grant is backed by an API token row
// (identity.api_keys, migration 720) carrying its team and abilities; /mcp resolves a grant's access token to that row.
import type { SqlExecutor } from "../hyperdrive/executor.js";

export interface McpOauthClientRow {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date;
}

export interface McpOauthCodeRow {
  codeHash: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  userId: string;
  orgId: string;
  abilities: string[];
  expiresAt: Date;
  usedAt: Date | null;
  grantId: string | null;
}

export interface McpOauthGrantRow {
  id: string;
  apiKeyId: string;
  /** The backing API token's number (identity.api_keys.token_number). */
  tokenNumber: number;
  clientId: string;
  clientName: string;
  userId: string;
  orgId: string;
  abilities: string[];
  accessHash: string;
  accessExpiresAt: Date;
  refreshHash: string;
  previousRefreshHash: string | null;
  refreshExpiresAt: Date;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  /** Whether the backing API token is still active (a revoked token ends the connection). */
  tokenActive: boolean;
}

export interface NewMcpOauthGrant {
  id: string;
  apiKeyId: string;
  clientId: string;
  clientName: string;
  userId: string;
  orgId: string;
  accessHash: string;
  accessExpiresAt: Date;
  refreshHash: string;
  refreshExpiresAt: Date;
  createdAt: Date;
}

const toDate = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

function toStrings(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    if (v.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(v);
        return Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {
        return [];
      }
    }
    const inner = v.replace(/^\{|\}$/g, "");
    return inner === "" ? [] : inner.split(",").map((s) => s.replace(/^"|"$/g, ""));
  }
  return [];
}

const mapClient = (r: Record<string, unknown>): McpOauthClientRow => ({
  clientId: String(r.client_id),
  clientName: String(r.client_name),
  redirectUris: toStrings(r.redirect_uris),
  createdAt: toDate(r.created_at)!,
  lastUsedAt: toDate(r.last_used_at),
  expiresAt: toDate(r.expires_at)!,
});

const mapCode = (r: Record<string, unknown>): McpOauthCodeRow => ({
  codeHash: String(r.code_hash),
  clientId: String(r.client_id),
  clientName: String(r.client_name),
  redirectUri: String(r.redirect_uri),
  codeChallenge: String(r.code_challenge),
  userId: String(r.user_id),
  orgId: String(r.org_id),
  abilities: toStrings(r.abilities),
  expiresAt: toDate(r.expires_at)!,
  usedAt: toDate(r.used_at),
  grantId: r.grant_id === null || r.grant_id === undefined ? null : String(r.grant_id),
});

const GRANT_COLUMNS = `g.id, g.api_key_id, k.token_number, g.client_id, g.client_name, g.user_id, g.org_id, k.abilities, g.access_hash,
  g.access_expires_at, g.refresh_hash, g.previous_refresh_hash, g.refresh_expires_at, g.created_at, g.last_used_at, g.revoked_at,
  (k.status = 'active' AND k.revoked_at IS NULL) AS token_active`;
const GRANT_FROM = "identity.mcp_oauth_grants g JOIN identity.api_keys k ON k.id = g.api_key_id";

const mapGrant = (r: Record<string, unknown>): McpOauthGrantRow => ({
  id: String(r.id),
  apiKeyId: String(r.api_key_id),
  tokenNumber: Number(r.token_number),
  clientId: String(r.client_id),
  clientName: String(r.client_name),
  userId: String(r.user_id),
  orgId: String(r.org_id),
  abilities: toStrings(r.abilities),
  accessHash: String(r.access_hash),
  accessExpiresAt: toDate(r.access_expires_at)!,
  refreshHash: String(r.refresh_hash),
  previousRefreshHash: r.previous_refresh_hash === null || r.previous_refresh_hash === undefined ? null : String(r.previous_refresh_hash),
  refreshExpiresAt: toDate(r.refresh_expires_at)!,
  createdAt: toDate(r.created_at)!,
  lastUsedAt: toDate(r.last_used_at),
  revokedAt: toDate(r.revoked_at),
  tokenActive: r.token_active === true || r.token_active === "t",
});

export function createMcpOauthStore(db: SqlExecutor) {
  return {
    async createClient(c: { clientId: string; clientName: string; redirectUris: string[]; createdAt: Date; expiresAt: Date }): Promise<McpOauthClientRow> {
      const r = await db.execute<Record<string, unknown>>(
        `INSERT INTO identity.mcp_oauth_clients (client_id, client_name, redirect_uris, created_at, expires_at)
         VALUES ($1, $2, $3::jsonb, $4, $5) RETURNING *`,
        [c.clientId, c.clientName, JSON.stringify(c.redirectUris), c.createdAt.toISOString(), c.expiresAt.toISOString()],
      );
      return mapClient(r.rows[0]!);
    },

    async findClient(clientId: string): Promise<McpOauthClientRow | null> {
      const r = await db.execute<Record<string, unknown>>("SELECT * FROM identity.mcp_oauth_clients WHERE client_id = $1", [clientId]);
      return r.rows[0] ? mapClient(r.rows[0]) : null;
    },

    /** A successful token redemption keeps the client alive for another TTL. */
    async touchClient(clientId: string, at: Date, expiresAt: Date): Promise<void> {
      await db.execute("UPDATE identity.mcp_oauth_clients SET last_used_at = $2, expires_at = $3 WHERE client_id = $1", [clientId, at.toISOString(), expiresAt.toISOString()]);
    },

    /** Removes up to `limit` expired clients and expired codes (run on registration). */
    async collectExpired(at: Date, limit: number): Promise<void> {
      await db.execute(
        "DELETE FROM identity.mcp_oauth_clients WHERE client_id IN (SELECT client_id FROM identity.mcp_oauth_clients WHERE expires_at < $1 LIMIT $2)",
        [at.toISOString(), limit],
      );
      await db.execute(
        "DELETE FROM identity.mcp_oauth_codes WHERE code_hash IN (SELECT code_hash FROM identity.mcp_oauth_codes WHERE expires_at < $1 LIMIT $2)",
        [new Date(at.getTime() - 86_400_000).toISOString(), limit],
      );
    },

    async createCode(c: Omit<McpOauthCodeRow, "usedAt" | "grantId">): Promise<void> {
      await db.execute(
        `INSERT INTO identity.mcp_oauth_codes (code_hash, client_id, client_name, redirect_uri, code_challenge, user_id, org_id, abilities, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9)`,
        [c.codeHash, c.clientId, c.clientName, c.redirectUri, c.codeChallenge, c.userId, c.orgId, c.abilities, c.expiresAt.toISOString()],
      );
    },

    /** The code, locked for this transaction. */
    async findCode(codeHash: string): Promise<McpOauthCodeRow | null> {
      const r = await db.execute<Record<string, unknown>>("SELECT * FROM identity.mcp_oauth_codes WHERE code_hash = $1 FOR UPDATE", [codeHash]);
      return r.rows[0] ? mapCode(r.rows[0]) : null;
    },

    async markCodeUsed(codeHash: string, at: Date, grantId: string | null): Promise<void> {
      await db.execute("UPDATE identity.mcp_oauth_codes SET used_at = $2, grant_id = $3 WHERE code_hash = $1", [codeHash, at.toISOString(), grantId]);
    },

    async createGrant(g: NewMcpOauthGrant): Promise<void> {
      await db.execute(
        `INSERT INTO identity.mcp_oauth_grants (id, api_key_id, client_id, client_name, user_id, org_id, access_hash, access_expires_at,
           refresh_hash, refresh_expires_at, created_at, last_used_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
        [g.id, g.apiKeyId, g.clientId, g.clientName, g.userId, g.orgId, g.accessHash, g.accessExpiresAt.toISOString(), g.refreshHash, g.refreshExpiresAt.toISOString(), g.createdAt.toISOString()],
      );
    },

    async findGrantByAccess(accessHash: string): Promise<McpOauthGrantRow | null> {
      const r = await db.execute<Record<string, unknown>>(`SELECT ${GRANT_COLUMNS} FROM ${GRANT_FROM} WHERE g.access_hash = $1`, [accessHash]);
      return r.rows[0] ? mapGrant(r.rows[0]) : null;
    },

    /** The grant whose current or previous refresh token this is, locked for this transaction. */
    async findGrantByRefresh(refreshHash: string): Promise<{ grant: McpOauthGrantRow; current: boolean } | null> {
      const r = await db.execute<Record<string, unknown>>(
        `SELECT ${GRANT_COLUMNS} FROM ${GRANT_FROM} WHERE g.refresh_hash = $1 OR g.previous_refresh_hash = $1 FOR UPDATE OF g`,
        [refreshHash],
      );
      const row = r.rows[0];
      if (!row) return null;
      const grant = mapGrant(row);
      return { grant, current: grant.refreshHash === refreshHash };
    },

    async rotateGrant(id: string, t: { accessHash: string; accessExpiresAt: Date; refreshHash: string; previousRefreshHash: string; refreshExpiresAt: Date; at: Date }): Promise<void> {
      await db.execute(
        `UPDATE identity.mcp_oauth_grants SET access_hash = $2, access_expires_at = $3, refresh_hash = $4, previous_refresh_hash = $5,
           refresh_expires_at = $6, last_used_at = $7 WHERE id = $1`,
        [id, t.accessHash, t.accessExpiresAt.toISOString(), t.refreshHash, t.previousRefreshHash, t.refreshExpiresAt.toISOString(), t.at.toISOString()],
      );
    },

    async touchGrant(id: string, at: Date): Promise<void> {
      await db.execute("UPDATE identity.mcp_oauth_grants SET last_used_at = $2 WHERE id = $1", [id, at.toISOString()]);
    },

    /** Revokes a grant and its backing API token. `userId` limits it to the user's own (null: any, for replay). */
    async revokeGrant(id: string, userId: string | null, at: Date): Promise<McpOauthGrantRow | null> {
      const r = await db.execute<Record<string, unknown>>(
        `UPDATE identity.mcp_oauth_grants SET revoked_at = $3 WHERE id = $1 AND ($2::uuid IS NULL OR user_id = $2::uuid) AND revoked_at IS NULL RETURNING id`,
        [id, userId, at.toISOString()],
      );
      if (!r.rows[0]) return null;
      await db.execute(
        `UPDATE identity.api_keys SET status = 'revoked', revoked_at = $2, updated_at = $2
         WHERE id = (SELECT api_key_id FROM identity.mcp_oauth_grants WHERE id = $1) AND status = 'active'`,
        [id, at.toISOString()],
      );
      const g = await db.execute<Record<string, unknown>>(`SELECT ${GRANT_COLUMNS} FROM ${GRANT_FROM} WHERE g.id = $1`, [id]);
      return g.rows[0] ? mapGrant(g.rows[0]) : null;
    },

    /** The user's live connections, newest first. */
    async listGrants(userId: string, at: Date): Promise<McpOauthGrantRow[]> {
      const r = await db.execute<Record<string, unknown>>(
        `SELECT ${GRANT_COLUMNS} FROM ${GRANT_FROM}
         WHERE g.user_id = $1 AND g.revoked_at IS NULL AND g.refresh_expires_at > $2 AND k.status = 'active'
         ORDER BY g.created_at DESC`,
        [userId, at.toISOString()],
      );
      return r.rows.map(mapGrant);
    },
  };
}

export type McpOauthStore = ReturnType<typeof createMcpOauthStore>;
