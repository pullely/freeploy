// Two-factor state (550_identity_two_factor) and the session's password
// confirmation time. Values arrive already encrypted by the identity worker.
import type { SqlExecutor } from "../hyperdrive/executor.js";

export interface TwoFactorRow {
  secret: string;
  recoveryCodes: string;
  confirmedAt: Date | null;
}

/** A session's password confirmation facts (DP-243). */
export interface PasswordConfirmationState {
  /** Neither revoked nor expired. */
  active: boolean;
  /** User::requiresPasswordConfirmation(): the user has a password and no OAuth identity. */
  required: boolean;
  /** hasRecentPasswordConfirmation(): the session confirmed the password within the timeout. */
  confirmed: boolean;
}

export function createTwoFactorStore(db: SqlExecutor) {
  return {
    async get(userId: string): Promise<TwoFactorRow | null> {
      const r = await db.execute<{ secret: string; recovery_codes: string; confirmed_at: Date | null }>(
        "SELECT secret, recovery_codes, confirmed_at FROM identity.two_factor WHERE user_id = $1",
        [userId],
      );
      const row = r.rows[0];
      return row ? { secret: row.secret, recoveryCodes: row.recovery_codes, confirmedAt: row.confirmed_at } : null;
    },
    /** EnableTwoFactorAuthentication: a new secret and codes, unconfirmed. */
    async enable(userId: string, secret: string, recoveryCodes: string): Promise<void> {
      await db.execute(
        "INSERT INTO identity.two_factor (user_id, secret, recovery_codes, confirmed_at) VALUES ($1, $2, $3, NULL) ON CONFLICT (user_id) DO UPDATE SET secret = EXCLUDED.secret, recovery_codes = EXCLUDED.recovery_codes, confirmed_at = NULL, updated_at = now()",
        [userId, secret, recoveryCodes],
      );
    },
    /** Accept a code's step only if it is newer than the last one used (atomic). */
    async useStep(userId: string, step: number): Promise<boolean> {
      const r = await db.execute<{ user_id: string }>(
        "UPDATE identity.two_factor SET last_used_step = $2, updated_at = now() WHERE user_id = $1 AND (last_used_step IS NULL OR last_used_step < $2) RETURNING user_id",
        [userId, step],
      );
      return r.rows.length === 1;
    },
    async confirm(userId: string): Promise<void> {
      await db.execute("UPDATE identity.two_factor SET confirmed_at = now(), updated_at = now() WHERE user_id = $1", [userId]);
    },
    async setRecoveryCodes(userId: string, recoveryCodes: string): Promise<void> {
      await db.execute("UPDATE identity.two_factor SET recovery_codes = $2, updated_at = now() WHERE user_id = $1", [userId, recoveryCodes]);
    },
    async disable(userId: string): Promise<void> {
      await db.execute("DELETE FROM identity.two_factor WHERE user_id = $1", [userId]);
    },
    /** Fortify's password.confirm: when this session last confirmed the password. */
    async passwordConfirmedAt(sessionId: string): Promise<Date | null> {
      const r = await db.execute<{ at: Date | null }>("SELECT password_confirmed_at AS at FROM identity.sessions WHERE id = $1", [sessionId]);
      return r.rows[0]?.at ?? null;
    },
    async confirmPassword(sessionId: string): Promise<void> {
      await db.execute("UPDATE identity.sessions SET password_confirmed_at = now() WHERE id = $1", [sessionId]);
    },
    /**
     * DP-243: what Coolify's shouldSkipPasswordConfirmation() knows of the session's user, for another worker: whether
     * the session is live, User::requiresPasswordConfirmation() (a password and no OAuth identity) and
     * hasRecentPasswordConfirmation() (confirmed less than `timeoutSeconds` ago). Never the hash. null: no such session.
     */
    async passwordConfirmationState(sessionId: string, timeoutSeconds: number): Promise<PasswordConfirmationState | null> {
      const r = await db.execute<{ active: boolean; confirmed: boolean; has_password: boolean; has_sso: boolean }>(
        `SELECT (s.revoked_at IS NULL AND s.expires_at > now()) AS active,
                (s.password_confirmed_at IS NOT NULL AND now() - s.password_confirmed_at < $2::int * interval '1 second') AS confirmed,
                EXISTS (SELECT 1 FROM identity.password_credentials p WHERE p.user_id = s.user_id AND p.password_hash <> '') AS has_password,
                EXISTS (SELECT 1 FROM identity.auth_identities a WHERE a.user_id = s.user_id AND a.provider <> 'email') AS has_sso
           FROM identity.sessions s WHERE s.id = $1`,
        [sessionId, timeoutSeconds],
      );
      const row = r.rows[0];
      if (!row) return null;
      return { active: row.active === true, required: row.has_password === true && row.has_sso !== true, confirmed: row.confirmed === true };
    },
  };
}
