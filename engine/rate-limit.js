// Per-player request limits for the server functions (see the rate_limits migration).
// A player over the limit gets a "rate_limited" answer until the window turns over; nothing
// they sent is acted on.

export class RateLimitError extends Error {
  constructor(retryAfter) {
    super('Too many requests. Wait a moment and try again.');
    this.name = 'RateLimitError';
    this.code = 'rate_limited';
    this.retryAfter = retryAfter;
  }
}

const DEFAULTS = { raid_per_window: 240, admin_per_window: 300, daily_per_window: 120, endless_per_window: 40, window_seconds: 60 };

async function limits(db) {
  const { rows } = await db.query(`select value from scoring_config where key = 'limits'`);
  return { ...DEFAULTS, ...(rows[0]?.value || {}) };
}

// Removes counters whose window ended long ago (run by the nightly rarity job), so the table
// holds only recent callers. Returns how many were removed.
export async function pruneRateLimits(db, { olderThanSeconds = 3600 } = {}) {
  const { rows } = await db.query(
    `delete from rate_limits where window_start < now() - make_interval(secs => $1) returning 1`, [olderThanSeconds]);
  return rows.length;
}

// scope: 'raid', 'admin', 'daily' or 'endless'. Throws RateLimitError when the player is over the limit.
export async function checkRateLimit(db, scope, playerId) {
  const cfg = await limits(db);
  const max = Math.max(1, Math.trunc(Number(cfg[`${scope}_per_window`])) || DEFAULTS[`${scope}_per_window`] || 100);
  const windowSeconds = Math.min(3600, Math.max(1, Math.trunc(Number(cfg.window_seconds)) || 60));
  const { rows: [r] } = await db.query('select hit_rate_limit($1, $2) as hits', [`${scope}:${playerId}`, windowSeconds]);
  if (Number(r.hits) > max) {
    const now = Date.now() / 1000;
    throw new RateLimitError(Math.max(1, Math.ceil(windowSeconds - (now % windowSeconds))));
  }
}
