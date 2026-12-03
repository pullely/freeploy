// DP-243: a session's password confirmation facts, for deploy-core-worker's reveal and destructive confirmations
// (Coolify's shouldSkipPasswordConfirmation(): requiresPasswordConfirmation() and hasRecentPasswordConfirmation()).
import { PGlite } from "@electric-sql/pglite";
import { manifest } from "@saas/db";
import { createTwoFactorStore } from "@saas/db/identity";
import { executor, migrationSql } from "./deploy-schema.js";

const USER = "00000000-0000-4000-8000-000000000001";
const SESSION = "00000000-0000-4000-8000-000000000002";
const TIMEOUT = 10800;

async function identityDatabase(): Promise<PGlite> {
  const db = new PGlite();
  for (const m of manifest.migrations.filter((x) => x.context === "identity")) await db.exec(migrationSql(m.id));
  await db.query(`INSERT INTO identity.users (id, email, email_lower, display_name, status, created_at, updated_at) VALUES ($1, 'a@b.c', 'a@b.c', 'A', 'active', now(), now())`, [USER]);
  await db.query(`INSERT INTO identity.sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, 'h', now() + interval '1 day')`, [SESSION, USER]);
  return db;
}

describe("identity passwordConfirmationState (DP-243)", () => {
  let db: PGlite;
  beforeEach(async () => {
    db = await identityDatabase();
  });
  afterEach(async () => {
    await db.close();
  });
  const state = () => createTwoFactorStore(executor(db)).passwordConfirmationState(SESSION, TIMEOUT);

  it("a user with a password must confirm it; a confirmation lasts the timeout", async () => {
    await db.query(`INSERT INTO identity.password_credentials (user_id, password_hash) VALUES ($1, 'pbkdf2-sha256$1$s$h')`, [USER]);
    expect(await state()).toEqual({ active: true, required: true, confirmed: false });
    await createTwoFactorStore(executor(db)).confirmPassword(SESSION);
    expect(await state()).toEqual({ active: true, required: true, confirmed: true });
    await db.query(`UPDATE identity.sessions SET password_confirmed_at = now() - interval '3 hours 1 second' WHERE id = $1`, [SESSION]);
    expect(await state()).toEqual({ active: true, required: true, confirmed: false });
    await db.query(`UPDATE identity.sessions SET password_confirmed_at = now() - interval '2 hours 59 minutes' WHERE id = $1`, [SESSION]);
    expect((await state())!.confirmed).toBe(true);
  });

  it("a user without a password, or with an OAuth identity, has nothing to confirm (requiresPasswordConfirmation())", async () => {
    await db.query(`INSERT INTO identity.auth_identities (id, user_id, provider, subject) VALUES ('00000000-0000-4000-8000-000000000003', $1, 'email', 'a@b.c')`, [USER]);
    expect(await state()).toEqual({ active: true, required: false, confirmed: false });
    await db.query(`INSERT INTO identity.password_credentials (user_id, password_hash) VALUES ($1, 'pbkdf2-sha256$1$s$h')`, [USER]);
    expect((await state())!.required).toBe(true);
    await db.query(`INSERT INTO identity.auth_identities (id, user_id, provider, subject) VALUES ('00000000-0000-4000-8000-000000000004', $1, 'github', '42')`, [USER]);
    expect((await state())!.required).toBe(false);
  });

  it("a revoked or expired session is not active; an unknown one is null", async () => {
    await db.query(`UPDATE identity.sessions SET revoked_at = now() WHERE id = $1`, [SESSION]);
    expect((await state())!.active).toBe(false);
    await db.query(`UPDATE identity.sessions SET revoked_at = NULL, expires_at = now() - interval '1 second' WHERE id = $1`, [SESSION]);
    expect((await state())!.active).toBe(false);
    expect(await createTwoFactorStore(executor(db)).passwordConfirmationState("00000000-0000-4000-8000-0000000000ff", TIMEOUT)).toBeNull();
  });
});
