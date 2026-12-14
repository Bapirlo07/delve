// Rarity from real players.
//
// For each question, players are counted by the answer they actually gave:
//   - each player counts once per question: their first correct answer in the rolling window
//     (scoring_config 'rarity'.window_days). Repeating an answer, or cycling through many answers
//     in practice, cannot move the numbers
//   - spelling variants are already the same answer (submissions store the answer id)
//   - each answer's share is smoothed toward the share its provisional tier stands for
//     (tierShares: 15%, 5.5%, 1.7% and 0.5% at the default thresholds), as if
//     'rarity'.prior_strength more players had answered that way. The pull is the same however
//     many answers a question has, so with few players an answer nobody happened to give stays
//     near its provisional tier instead of jumping to Relic
//   - an answer added after the question was first played is judged only on the players who
//     answered once it existed (and those whose earlier answer was re-marked as it): the players
//     before it couldn't have scored it, so they don't make it look rarer than it is
//   - below 'rarity'.min_players the provisional tiers are kept as they are
// Tiers come from the smoothed share: at least 'tiers'.share_at_least[0] of players is Copper,
// then Silver, Gold, and anything rarer is Relic.
//
// Daily challenges and raid rounds lock their scoring before play, so everyone in them is scored
// against the same table, and raid rounds use the whole player population, never just the room.

const DEFAULT_TIERS = { points: [10, 30, 60, 100], share_at_least: [0.10, 0.03, 0.01], default_tier: 1 };
const DEFAULT_RARITY = { window_days: 90, min_players: 40, prior_strength: 25 };
const MAX_POINTS = 100;

export class RarityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RarityError';
    this.code = code;
  }
}

// window_days as a whole number of days, at least 1 (make_interval only takes integers).
const windowDaysOf = cfg => Math.max(1, Math.trunc(Number(cfg.window_days)) || 90);

async function config(q, key, defaults) {
  const { rows } = await q.query('select value from scoring_config where key = $1', [key]);
  return { ...defaults, ...(rows[0]?.value || {}) };
}

// Points per tier as configured, each capped at 100, so seven prompts never exceed 700 steps.
export function pointsTable(tiersCfg) {
  const pts = tiersCfg.points || DEFAULT_TIERS.points;
  return [0, 1, 2, 3].map(t => Math.min(MAX_POINTS, Math.max(0, Math.round(Number(pts[t]) || 0))));
}

export function tierForShare(share, thresholds) {
  const [copper, silver, gold] = thresholds;
  if (share >= copper) return 0;
  if (share >= silver) return 1;
  if (share >= gold) return 2;
  return 3;
}

const validTier = t => (Number.isInteger(t) && t >= 0 && t <= 3 ? t : null);

// The share of players each provisional tier stands for, from the tier thresholds: Copper half
// again above its threshold, Silver and Gold the middle of their ranges (geometric), Relic half
// of Gold's threshold. [0.10, 0.03, 0.01] gives 15%, 5.5%, 1.7% and 0.5%.
export function tierShares(thresholds) {
  const [copper, silver, gold] = thresholds.map(Number);
  return [copper * 1.5, Math.sqrt(copper * silver), Math.sqrt(silver * gold), gold / 2];
}

// Pure calculation, so it can be tested without a database.
// answers: [{ id, provisionalTier, exposed }], counts: Map(answerId -> players). exposed is how
// many of the players could have given that answer (all of them when left out): see
// playerCounts.
export function rarityFrom(answers, counts, rarityCfg, tiersCfg) {
  const r = { ...DEFAULT_RARITY, ...rarityCfg };
  const t = { ...DEFAULT_TIERS, ...tiersCfg };
  const fallback = validTier(t.default_tier) ?? 1;
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const priorTier = a => validTier(a.provisionalTier) ?? fallback;
  const expected = tierShares(t.share_at_least);
  const k = Math.max(0, Number(r.prior_strength) || 0);
  const observed = total >= r.min_players;
  const out = answers.map(a => {
    const players = counts.get(a.id) || 0;
    const share = total ? players / total : 0;
    const exposed = Number.isFinite(a.exposed) ? Math.max(players, Math.min(total, a.exposed)) : total;
    const smoothed = (players + k * expected[priorTier(a)]) / (exposed + k || 1);
    return {
      answerId: a.id,
      players,
      exposed,
      share,
      smoothedShare: smoothed,
      provisionalTier: priorTier(a),
      tier: observed ? tierForShare(smoothed, t.share_at_least) : priorTier(a),
    };
  });
  return { method: observed ? 'observed' : 'provisional', totalPlayers: total, answers: out };
}

// Distinct players per answer for one question, each player once (first correct answer).
// Only daily and raid answers count: the daily allows one answer per player per prompt, and a
// Raid player, who answers many times a round, counts only with their first correct answer;
// practice is unlimited and could be used to steer rarity. Only active answers count, so a switched-off
// answer's players don't inflate the total.
// Also how many of those players each answer was open to (exposure): all of them for an answer
// the question was written with, but for one added later only the players who answered once it
// existed, plus any whose earlier answer was re-marked as it (engine/review.js).
async function playerCounts(q, questionId, windowDays) {
  const { rows } = await q.query(
    `with firsts as (
       select distinct on (player_id) player_id, answer_id, submitted_at
         from player_submissions
        where question_id = $1 and outcome = 'correct' and answer_id is not null
          and context in ('daily', 'raid')
          and answer_id in (select id from accepted_answers where question_id = $1 and active)
          and submitted_at >= now() - make_interval(days => $2)
        order by player_id, submitted_at, id),
     answers as (
       select a.id, a.created_at, a.created_at <= q.created_at as original
         from accepted_answers a join questions q on q.id = a.question_id
        where a.question_id = $1 and a.active)
     select a.id as answer_id,
            (select count(*) from firsts f where f.answer_id = a.id)::int as n,
            (select count(*) from firsts f where a.original or f.answer_id = a.id or f.submitted_at >= a.created_at)::int as exposed
       from answers a`,
    [questionId, windowDays]);
  return {
    counts: new Map(rows.filter(r => r.n > 0).map(r => [Number(r.answer_id), r.n])),
    exposure: new Map(rows.map(r => [Number(r.answer_id), r.exposed])),
  };
}

export async function computeRarity(db, questionId) {
  const rarityCfg = await config(db, 'rarity', DEFAULT_RARITY);
  const tiersCfg = await config(db, 'tiers', DEFAULT_TIERS);
  const { rows } = await db.query(
    'select id, provisional_tier from accepted_answers where question_id = $1 and active order by id', [questionId]);
  const windowDays = windowDaysOf(rarityCfg);
  const { counts, exposure } = await playerCounts(db, questionId, windowDays);
  const answers = rows.map(r => ({ id: Number(r.id), provisionalTier: r.provisional_tier, exposed: exposure.get(Number(r.id)) }));
  return { questionId, windowDays, ...rarityFrom(answers, counts, rarityCfg, tiersCfg) };
}

// Computes rarity, keeps it as history (rarity_snapshots) and as current statistics
// (answer_statistics). Returns the computed result plus the snapshot id.
export async function snapshotRarity(db, questionId) {
  return db.transaction(tx => snapshotRarityTx(tx, questionId));
}

async function snapshotRarityTx(tx, questionId) {
  {
    const r = await computeRarity(tx, questionId);
    const distribution = Object.fromEntries(r.answers.map(a => [a.answerId, {
      players: a.players, share: round(a.share), smoothed: round(a.smoothedShare), tier: a.tier,
    }]));
    const { rows: [snap] } = await tx.query(
      `insert into rarity_snapshots (question_id, method, total_players, distribution) values ($1, $2, $3, $4) returning id`,
      [questionId, r.method, r.totalPlayers, JSON.stringify(distribution)]);
    for (const a of r.answers) {
      await tx.query(
        `insert into answer_statistics (question_id, answer_id, distinct_players, window_days, updated_at)
         values ($1, $2, $3, $4, now())
         on conflict (question_id, answer_id) do update set distinct_players = excluded.distinct_players,
           window_days = excluded.window_days, updated_at = now()`,
        [questionId, a.answerId, a.players, r.windowDays]);
    }
    // Statistics for answers no longer scored (switched off) are removed, not left frozen.
    await tx.query(
      `delete from answer_statistics where question_id = $1
         and answer_id not in (select id from accepted_answers where question_id = $1 and active)`, [questionId]);
    return { ...r, snapshotId: Number(snap.id) };
  }
}

// Background job: refresh every playable question that has had correct answers in the window.
export async function refreshRarity(db, { log = () => {} } = {}) {
  const rarityCfg = await config(db, 'rarity', DEFAULT_RARITY);
  // Also a question with an observed snapshot whose answers have since left the window, so
  // endless delves stop scoring it by players long gone and go back to its provisional tiers.
  const { rows } = await db.query(
    `select distinct q.id from questions q join player_submissions s on s.question_id = q.id
      where q.status in ('approved', 'published') and s.outcome = 'correct'
        and s.context in ('daily', 'raid')
        and s.submitted_at >= now() - make_interval(days => $1)
     union
     select q.id from questions q
      where q.status in ('approved', 'published')
        and (select method from rarity_snapshots r where r.question_id = q.id order by computed_at desc, id desc limit 1) = 'observed'`,
    [windowDaysOf(rarityCfg)]);
  const done = [];
  for (const { id } of rows) {
    const r = await snapshotRarity(db, id);
    done.push({ questionId: id, method: r.method, totalPlayers: r.totalPlayers });
    log(`${id}: ${r.method}, ${r.totalPlayers} players`);
  }
  return done;
}

// The frozen scoring table stored with a daily prompt or raid round.
async function scoringTable(tx, questionId) {
  const r = await snapshotRarityTx(tx, questionId);
  const tiersCfg = await config(tx, 'tiers', DEFAULT_TIERS);
  return {
    method: r.method,
    snapshot_id: r.snapshotId,
    total_players: r.totalPlayers,
    points: pointsTable(tiersCfg),
    tiers: Object.fromEntries(r.answers.map(a => [String(a.answerId), a.tier])),
  };
}

// Freezes the scoring of every prompt in a daily challenge. Done before the day starts; once
// locked it never changes, so every player that day is scored the same way.
export async function lockDailyScoring(db, challengeId) {
  return db.transaction(async tx => {
    const { rows: [c] } = await tx.query('select id, status from daily_challenges where id = $1 for update', [challengeId]);
    if (!c) throw new RarityError('not_found', `Daily challenge ${challengeId} not found`);
    if (c.status !== 'scheduled') return { locked: false, alreadyLocked: true };
    const { rows: prompts } = await tx.query(
      'select position, question_id from daily_challenge_questions where challenge_id = $1 order by position', [challengeId]);
    if (!prompts.length) throw new RarityError('empty', 'This daily challenge has no questions');
    for (const p of prompts) {
      const table = await scoringTable(tx, p.question_id);
      await tx.query('update daily_challenge_questions set scoring = $3 where challenge_id = $1 and position = $2',
        [challengeId, p.position, JSON.stringify(table)]);
    }
    await tx.query(`update daily_challenges set status = 'locked', locked_at = now() where id = $1`, [challengeId]);
    return { locked: true, prompts: prompts.length };
  });
}

// Freezes the scoring of a raid round from the whole player population, not the room's answers.
export async function lockRaidRoundScoring(db, roundId) {
  return db.transaction(tx => lockRaidRoundScoringTx(tx, roundId));
}

// The same, inside a transaction the caller already holds (the Raid engine opens a round and
// locks its scoring in one step, so no answer can arrive before the table exists).
export async function lockRaidRoundScoringTx(tx, roundId) {
  const { rows: [r] } = await tx.query('select id, question_id, scoring from raid_rounds where id = $1 for update', [roundId]);
  if (!r) throw new RarityError('not_found', `Raid round ${roundId} not found`);
  if (r.scoring && r.scoring.tiers) return { locked: false, alreadyLocked: true };
  const table = await scoringTable(tx, r.question_id);
  await tx.query('update raid_rounds set scoring = $2 where id = $1', [roundId, JSON.stringify(table)]);
  return { locked: true };
}

// Scoring for a submission: the locked table for daily prompts and raid rounds (required), and
// the latest snapshot for practice (provisional tiers when there is none yet).
export async function scoringFor(q, { context, questionId, challengeId, raidRoundId }) {
  if (context === 'daily') {
    const { rows: [r] } = await q.query('select scoring from daily_challenge_questions where challenge_id = $1 and question_id = $2', [challengeId, questionId]);
    return r?.scoring?.tiers ? r.scoring : null;
  }
  if (context === 'raid') {
    const { rows: [r] } = await q.query('select scoring from raid_rounds where id = $1', [raidRoundId]);
    return r?.scoring?.tiers ? r.scoring : null;
  }
  const { rows: [s] } = await q.query(
    'select distribution from rarity_snapshots where question_id = $1 order by computed_at desc, id desc limit 1', [questionId]);
  if (!s) return null;
  return { tiers: Object.fromEntries(Object.entries(s.distribution).map(([id, d]) => [id, d.tier])) };
}

const round = x => Math.round(x * 10000) / 10000;
