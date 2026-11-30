// Derived from coollabsio/coolify@91b7e3e:app/Models/Server.php (throttleValidation, refundValidationAttempt) and
// Laravel's Illuminate\Cache\RateLimiter (tooManyAttempts, hit, attempts, decrement, availableIn) (Apache-2.0 / MIT),
// modified.
//
// deploy.server_validation_limits (750, DP-127): the SSH validation rate limit's counters, one row per org and key.
// Laravel's fixed window: the first hit of a key starts its window (available_at = now + decay) and later hits count
// within it; once the window has ended the next hit starts a new one. Every function takes the transaction of
// withOrg(): row-level security confines it to that org.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

/** One counter: its key and its maximum (RateLimiter::tooManyAttempts) and window (hit's decay), in seconds. */
export interface ServerValidationLimit {
  key: string;
  maxAttempts: number;
  decaySeconds: number;
}

interface LimitRow extends SqlRow {
  key: string;
  attempts: number;
  available_at: string | Date;
}

const time = (v: string | Date): number => (v instanceof Date ? v.getTime() : new Date(v).getTime());

/**
 * RateLimiter::tooManyAttempts() for each limit, in order: the seconds until the first limit that is reached is
 * available again (RateLimiter::availableIn()), or null when none is.
 */
export async function serverValidationLimitReached(tx: SqlExecutor, limits: readonly ServerValidationLimit[], now: Date): Promise<number | null> {
  if (!limits.length) return null;
  const r = await tx.execute<LimitRow>(`SELECT "key", attempts, available_at FROM deploy.server_validation_limits WHERE "key" = ANY($1::text[])`, [limits.map((l) => l.key)]);
  const byKey = new Map(r.rows.map((row) => [row.key, row]));
  for (const limit of limits) {
    const row = byKey.get(limit.key);
    if (!row || time(row.available_at) <= now.getTime()) continue;
    if (Number(row.attempts) >= limit.maxAttempts) return Math.max(0, Math.ceil((time(row.available_at) - now.getTime()) / 1000));
  }
  return null;
}

/** RateLimiter::hit($key, $decay) for each limit: one attempt more, in the key's window or in a new one. */
export async function hitServerValidationLimits(tx: SqlExecutor, limits: readonly ServerValidationLimit[], now: Date): Promise<void> {
  for (const limit of limits) {
    await tx.execute(
      `INSERT INTO deploy.server_validation_limits (org_id, "key", attempts, available_at)
       VALUES (deploy.current_org(), $1, 1, $2::timestamptz + make_interval(secs => $3))
       ON CONFLICT (org_id, "key") DO UPDATE SET
         attempts = CASE WHEN deploy.server_validation_limits.available_at <= $2::timestamptz THEN 1 ELSE deploy.server_validation_limits.attempts + 1 END,
         available_at = CASE WHEN deploy.server_validation_limits.available_at <= $2::timestamptz THEN EXCLUDED.available_at ELSE deploy.server_validation_limits.available_at END`,
      [limit.key, now.toISOString(), limit.decaySeconds],
    );
  }
}

/** refundValidationAttempt(): RateLimiter::decrement() of each key that has attempts in its window. */
export async function refundServerValidationLimits(tx: SqlExecutor, keys: readonly string[], now: Date): Promise<void> {
  if (!keys.length) return;
  await tx.execute(`UPDATE deploy.server_validation_limits SET attempts = attempts - 1 WHERE "key" = ANY($1::text[]) AND attempts > 0 AND available_at > $2::timestamptz`, [keys, now.toISOString()]);
}
