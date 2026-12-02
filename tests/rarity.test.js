import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion, getQuestion } from '../engine/question-bank.js';
import { submitAnswer, ValidationError } from '../engine/validate.js';
import {
  rarityFrom, tierForShare, pointsTable, computeRarity, snapshotRarity, refreshRarity,
  lockDailyScoring, lockRaidRoundScoring,
} from '../engine/rarity.js';

const CFG = { window_days: 90, min_players: 40, prior_strength: 25, prior_weights: [8, 3, 1, 0.3] };
const TIERS = { points: [10, 30, 60, 100], share_at_least: [0.10, 0.03, 0.01], default_tier: 1 };

// A chess-opening question with 12 answers, all provisionally Silver.
const OPENINGS = ['Sicilian Defence', 'French Defence', 'Ruy Lopez', 'Italian Game', 'Caro-Kann Defence', "Queen's Gambit",
  'English Opening', 'Pirc Defence', 'Dutch Defence', 'Scandinavian Defence', 'Réti Opening', 'Alekhine Defence'];

async function setup() {
  const db = await createTestDb();
  const q = await createQuestion(db, { text: 'Name a chess opening', category: 'general-knowledge', answers: OPENINGS.map(o => ({ canonical: o, provisionalTier: 1 })) });
  await setStatus(db, q.id, 'reviewing');
  await approveQuestion(db, q.id);
  const answers = Object.fromEntries((await getQuestion(db, q.id)).answers.map(a => [a.canonical, Number(a.id)]));
  return { db, questionId: q.id, answers };
}

// Each inserted answer gets its own past daily challenge, so one player can answer many times
// (as across many days) without tripping the one-answer-per-prompt rule.
let dayCounter = 0;
async function insertDaily(s, playerId, name, { daysAgo = 1, minutesAgo = 0, context = 'daily' } = {}) {
  let challenge = null;
  if (context === 'daily') {
    const { rows: [c] } = await s.db.query(`insert into daily_challenges (day) values (date '1990-01-01' + $1::int) returning id`, [dayCounter++]);
    challenge = c.id;
  }
  await s.db.query(
    `insert into player_submissions (question_id, player_id, context, challenge_id, raw_text, normalized, answer_id, outcome, tier, points, submitted_at)
     values ($1, $2, $3, $4, $5, $5, $6, 'correct', 1, 30, now() - make_interval(days => $7, mins => $8))`,
    [s.questionId, playerId, context, challenge, name, s.answers[name], daysAgo, minutesAgo]);
}

// Inserts correct daily answers: [answer name, number of distinct players].
async function played(s, plan, { daysAgo = 1, playerIds = null, context = 'daily' } = {}) {
  let i = 0;
  for (const [name, n] of plan) {
    for (let k = 0; k < n; k++) await insertDaily(s, playerIds ? playerIds[i++] : crypto.randomUUID(), name, { daysAgo, context });
  }
}
const tierOf = (r, s, name) => r.answers.find(a => a.answerId === s.answers[name]).tier;

Deno.test('tiers follow the share of players at the configured thresholds', () => {
  assertEquals([0.32, 0.10, 0.08, 0.03, 0.02, 0.01, 0.009, 0].map(x => tierForShare(x, TIERS.share_at_least)), [0, 0, 1, 1, 2, 2, 3, 3]);
  assertEquals(tierForShare(0.2, [0.25, 0.1, 0.05]), 1);
});

Deno.test('points per tier are capped at 100, so seven prompts never pass 700 steps', () => {
  assertEquals(pointsTable({ points: [10, 30, 60, 100] }), [10, 30, 60, 100]);
  assertEquals(pointsTable({ points: [10, 30, 60, 250] }), [10, 30, 60, 100]);
  assertEquals(pointsTable({ points: [-5, 'x', 60.4] }), [0, 0, 60, 0]);
  assert(pointsTable({ points: [500, 500, 500, 500] }).reduce((a, b) => a + b) * 7 / 4 <= 700);
});

Deno.test('common, uncommon, rare and legendary answers from real players', async () => {
  const s = await setup();
  // 400 players, shaped like the spec's example: 32%, 18%, 8% ... 1% and below.
  await played(s, [
    ['Sicilian Defence', 128], ['French Defence', 72], ['Ruy Lopez', 32], ['Italian Game', 60], ["Queen's Gambit", 48],
    ['Caro-Kann Defence', 24], ['English Opening', 16], ['Pirc Defence', 8], ['Dutch Defence', 6], ['Réti Opening', 4],
    ['Scandinavian Defence', 2],
  ]);
  const r = await computeRarity(s.db, s.questionId);
  assertEquals([r.method, r.totalPlayers], ['observed', 400]);
  assertEquals(tierOf(r, s, 'Sicilian Defence'), 0);
  assertEquals(tierOf(r, s, 'Caro-Kann Defence'), 1);
  assertEquals(tierOf(r, s, 'Pirc Defence'), 2);
  // Exactly 1% of players (4 of 400) is still Gold; below that is Relic.
  assertEquals(tierOf(r, s, 'Réti Opening'), 2);
  assertEquals(tierOf(r, s, 'Scandinavian Defence'), 3);
  assertEquals(tierOf(r, s, 'Alekhine Defence'), 3);
});

Deno.test('with too few players the provisional tiers stand', async () => {
  const s = await setup();
  await played(s, [['Sicilian Defence', 5]]);
  const r = await computeRarity(s.db, s.questionId);
  assertEquals([r.method, r.totalPlayers], ['provisional', 5]);
  assert(r.answers.every(a => a.tier === 1));
});

Deno.test('a question nobody has answered yet keeps its provisional tiers', async () => {
  const s = await setup();
  const r = await computeRarity(s.db, s.questionId);
  assertEquals([r.method, r.totalPlayers], ['provisional', 0]);
  assert(r.answers.every(a => a.players === 0 && a.tier === 1));
});

Deno.test('smoothing keeps a small sample from swinging tiers', () => {
  const answers = [{ id: 1, provisionalTier: 0 }, { id: 2, provisionalTier: 3 }, ...Array.from({ length: 20 }, (_, i) => ({ id: 10 + i, provisionalTier: 2 }))];
  // 40 players, all of whom happen to pick the obscure answer 2.
  const r = rarityFrom(answers, new Map([[2, 40]]), CFG, TIERS);
  assertEquals(r.method, 'observed');
  // Answer 2 is now common, but the expected-common answer 1 isn't pushed straight to Relic.
  assertEquals(r.answers.find(a => a.answerId === 2).tier, 0);
  assert(r.answers.find(a => a.answerId === 1).tier <= 1);
  // The same split with no smoothing would make answer 1 a Relic.
  const raw = rarityFrom(answers, new Map([[2, 40]]), { ...CFG, prior_strength: 0 }, TIERS);
  assertEquals(raw.answers.find(a => a.answerId === 1).tier, 3);
});

Deno.test('one player repeating an answer counts once', async () => {
  const s = await setup();
  const cheat = crypto.randomUUID();
  await played(s, [['Alekhine Defence', 200]], { playerIds: Array(200).fill(cheat) });
  await played(s, [['Sicilian Defence', 60]]);
  const r = await computeRarity(s.db, s.questionId);
  assertEquals(r.totalPlayers, 61);
  assertEquals(r.answers.find(a => a.answerId === s.answers['Alekhine Defence']).players, 1);
});

Deno.test('one player cycling through many answers counts only for the first', async () => {
  const s = await setup();
  const cheat = crypto.randomUUID();
  for (const [i, name] of OPENINGS.entries()) await insertDaily(s, cheat, name, { daysAgo: 0, minutesAgo: 100 - i });
  const r = await computeRarity(s.db, s.questionId);
  assertEquals(r.totalPlayers, 1);
  assertEquals(r.answers.filter(a => a.players > 0).map(a => a.answerId), [s.answers['Sicilian Defence']]);
});

Deno.test('only answers inside the rolling window count', async () => {
  const s = await setup();
  await played(s, [['Sicilian Defence', 50]], { daysAgo: 200 });
  await played(s, [['French Defence', 45]], { daysAgo: 10 });
  const r = await computeRarity(s.db, s.questionId);
  assertEquals(r.totalPlayers, 45);
  assertEquals(r.answers.find(a => a.answerId === s.answers['Sicilian Defence']).players, 0);
});

Deno.test('thresholds and sample size are configurable', async () => {
  const s = await setup();
  await played(s, [['Sicilian Defence', 10], ['French Defence', 10]]);
  assertEquals((await computeRarity(s.db, s.questionId)).method, 'provisional');
  await s.db.query(`update scoring_config set value = value || '{"min_players": 10}' where key = 'rarity'`);
  assertEquals((await computeRarity(s.db, s.questionId)).method, 'observed');
});

Deno.test('snapshots keep history and current statistics', async () => {
  const s = await setup();
  await played(s, [['Sicilian Defence', 50]]);
  const a = await snapshotRarity(s.db, s.questionId);
  await played(s, [['French Defence', 30]]);
  const b = await snapshotRarity(s.db, s.questionId);
  const { rows: snaps } = await s.db.query('select total_players from rarity_snapshots where question_id = $1 order by id', [s.questionId]);
  assertEquals(snaps.map(x => x.total_players), [50, 80]);
  assert(b.snapshotId > a.snapshotId);
  const { rows: [stat] } = await s.db.query('select distinct_players from answer_statistics where answer_id = $1', [s.answers['French Defence']]);
  assertEquals(stat.distinct_players, 30);
});

Deno.test('the refresh job covers every playable question with recent answers', async () => {
  const s = await setup();
  await played(s, [['Sicilian Defence', 3]]);
  const done = await refreshRarity(s.db);
  assertEquals(done.map(d => d.questionId), [s.questionId]);
});

async function todaysChallenge(s) {
  const { rows: [c] } = await s.db.query(`insert into daily_challenges (day) values ((now() at time zone 'utc')::date) returning id`);
  await s.db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, s.questionId]);
  return Number(c.id);
}

Deno.test('daily scoring is locked before play and never changes afterwards', async () => {
  const s = await setup();
  await played(s, [['Sicilian Defence', 100], ['Réti Opening', 1]]);
  const challengeId = await todaysChallenge(s);
  assertEquals((await lockDailyScoring(s.db, challengeId)).locked, true);
  assertEquals((await lockDailyScoring(s.db, challengeId)).alreadyLocked, true);
  const daily = raw => submitAnswer(s.db, { questionId: s.questionId, playerId: crypto.randomUUID(), context: 'daily', challengeId, raw });
  const before = await daily('Réti Opening');
  // Everyone suddenly plays Réti, and points per tier are changed mid-day.
  await played(s, [['Réti Opening', 300]]);
  await snapshotRarity(s.db, s.questionId);
  await s.db.query(`update scoring_config set value = value || '{"points": [1, 2, 3, 4]}' where key = 'tiers'`);
  const after = await daily('reti opening');
  assertEquals([after.tier, after.points], [before.tier, before.points]);
  assertEquals([before.tier, before.points], [2, 60]);
});

Deno.test('daily answers are refused until scoring is locked', async () => {
  const s = await setup();
  const challengeId = await todaysChallenge(s);
  await assertRejects(
    () => submitAnswer(s.db, { questionId: s.questionId, playerId: crypto.randomUUID(), context: 'daily', challengeId, raw: 'Ruy Lopez' }),
    ValidationError, 'not been locked');
});

Deno.test('raid rounds score against the whole population, not the room', async () => {
  const s = await setup();
  // Across all players, Sicilian is common and Alekhine rare.
  await played(s, [['Sicilian Defence', 90], ['French Defence', 10]]);
  const host = crypto.randomUUID(), other = crypto.randomUUID();
  const { rows: [room] } = await s.db.query(`insert into raid_rooms (code, host_id, status) values ('RAID', $1, 'playing') returning id`, [host]);
  for (const p of [host, other]) await s.db.query(`insert into raid_participants (room_id, player_id, display_name) values ($1, $2, 'R')`, [room.id, p]);
  const { rows: [round] } = await s.db.query(
    `insert into raid_rounds (room_id, position, question_id, scoring, started_at, ends_at) values ($1, 1, $2, '{}', now(), now() + interval '25 seconds') returning id`,
    [room.id, s.questionId]);
  await lockRaidRoundScoring(s.db, Number(round.id));
  const { rows: [{ scoring }] } = await s.db.query('select scoring from raid_rounds where id = $1', [round.id]);
  const popTier = scoring.tiers[String(s.answers['Alekhine Defence'])];
  assertEquals(scoring.tiers[String(s.answers['Sicilian Defence'])], 0);
  assert(popTier >= 2, 'nobody in the population gave Alekhine, so it is rare');
  // Both raiders give Alekhine: in this room it's what everyone said, yet it scores its population tier.
  const a = await submitAnswer(s.db, { questionId: s.questionId, playerId: host, context: 'raid', raidRoundId: Number(round.id), raw: 'Alekhine Defence' });
  const b = await submitAnswer(s.db, { questionId: s.questionId, playerId: other, context: 'raid', raidRoundId: Number(round.id), raw: 'Alekhine Defence' });
  assertEquals([a.tier, b.tier], [popTier, popTier]);
});

Deno.test('practice uses the latest rarity snapshot', async () => {
  const s = await setup();
  await played(s, [['Sicilian Defence', 100]]);
  await snapshotRarity(s.db, s.questionId);
  const r = await submitAnswer(s.db, { questionId: s.questionId, playerId: crypto.randomUUID(), context: 'practice', raw: 'Sicilian Defence' });
  assertEquals([r.tier, r.points], [0, 10]);
});

Deno.test('practice answers never move rarity', async () => {
  const s = await setup();
  await played(s, [['Alekhine Defence', 60]], { context: 'practice' });
  await played(s, [['Sicilian Defence', 45]]);
  const r = await computeRarity(s.db, s.questionId);
  assertEquals(r.totalPlayers, 45);
  assertEquals(tierOf(r, s, 'Alekhine Defence') >= 2, true);
});

Deno.test('players of a switched-off answer don\'t count toward the total, and its statistics are removed', async () => {
  const s = await setup();
  await played(s, [['Sicilian Defence', 30], ['French Defence', 9], ['Ruy Lopez', 31]]);
  await snapshotRarity(s.db, s.questionId);
  await s.db.query('update accepted_answers set active = false where id = $1', [s.answers['Sicilian Defence']]);
  const r = await snapshotRarity(s.db, s.questionId);
  assertEquals(r.totalPlayers, 40);
  const { rows } = await s.db.query('select answer_id from answer_statistics where question_id = $1 and answer_id = $2', [s.questionId, s.answers['Sicilian Defence']]);
  assertEquals(rows, []);
});

Deno.test('a caller cannot replace the locked scoring of a daily prompt', async () => {
  const s = await setup();
  const challengeId = await todaysChallenge(s);
  await lockDailyScoring(s.db, challengeId);
  const tiers = Object.fromEntries(Object.values(s.answers).map(id => [String(id), 3]));
  const r = await submitAnswer(s.db, { questionId: s.questionId, playerId: crypto.randomUUID(), context: 'daily', challengeId, raw: 'Sicilian Defence' }, { scoring: { tiers, points: [100, 100, 100, 100] } });
  assertEquals([r.tier, r.points], [1, 30]);
});

Deno.test('a fractional rarity window is rounded instead of breaking queries', async () => {
  const s = await setup();
  await s.db.query(`update scoring_config set value = value || '{"window_days": 7.5}' where key = 'rarity'`);
  await played(s, [['Sicilian Defence', 3]], { daysAgo: 1 });
  const r = await computeRarity(s.db, s.questionId);
  assertEquals([r.windowDays, r.totalPlayers], [7, 3]);
  assertEquals((await refreshRarity(s.db)).length, 1);
});
