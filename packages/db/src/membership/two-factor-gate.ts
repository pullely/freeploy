// Derived from coollabsio/coolify@91b7e3e:app/Http/Middleware/RequireTeamTwoFactor.php (Apache-2.0), modified.
//
// DP-265: what RequireTeamTwoFactor reads for one request — the team's is_two_factor_required (migration 840), whether
// the user is an active member of it, and whether the user confirmed two-factor authentication (identity.two_factor,
// read only, as the member list reads it) — in one query.
import type { SqlExecutor } from "../hyperdrive/executor.js";
import { uuidFromPublicId } from "../ids/index.js";

export interface TwoFactorGateFacts {
  required: boolean;
  member: boolean;
  confirmed: boolean;
}

/** Null when the org does not exist. `subjectId` is the user's `usr_` id. */
export async function findTwoFactorGate(db: SqlExecutor, orgId: string, subjectId: string): Promise<TwoFactorGateFacts | null> {
  const userId = uuidFromPublicId(subjectId, "usr");
  const r = await db.execute<{ required: boolean; member: boolean; confirmed: boolean }>(
    `SELECT o.is_two_factor_required AS required,
            EXISTS (SELECT 1 FROM membership.organization_members m WHERE m.org_id = o.id AND m.subject_id = $2 AND m.status = 'active') AS member,
            EXISTS (SELECT 1 FROM identity.two_factor tf WHERE tf.user_id = $3::uuid AND tf.confirmed_at IS NOT NULL) AS confirmed
       FROM membership.organizations o WHERE o.id = $1`,
    [orgId, subjectId, userId],
  );
  const row = r.rows[0];
  return row ? { required: row.required === true, member: row.member === true, confirmed: row.confirmed === true } : null;
}
