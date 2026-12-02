// Server-side validation and submission against a real (in-memory) Postgres.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion, setAnswerActive, getQuestion, QuestionBankError } from '../engine/question-bank.js';
import { submitAnswer, ValidationError } from '../engine/validate.js';
import { listReviewItems, acceptAsAlias, acceptAsNewAnswer, rejectItem } from '../engine/review.js';

const ANSWERS = [
  { canonical: 'Mercury', provisionalTier: 2 }, { canonical: 'Venus', provisionalTier: 1 },
  { canonical: 'Earth', provisionalTier: 0, aliases: ['Terra'] }, { canonical: 'Mars', provisionalTier: 0 },
  { canonical: 'Jupiter', provisionalTier: 0 }, { canonical: 'Saturn', provisionalTier: 0 },
  { canonical: 'Uranus', provisionalTier: 2 }, { canonical: 'Neptune', provisionalTier: 3 },
];
const player = () => crypto.randomUUID();

async function setup() {
  const db = await createTestDb();
  const q = await createQuestion(db, { text: 'Name a planet in our solar system', category: 'science', answers: ANSWERS });
  await setStatus(db, q.id, 'reviewing');
  await approveQuestion(db, q.id);
  const { rows: [c] } = await db.query(`insert into daily_challenges (day) values ('2027-01-01') returning id`);
  return { db, questionId: q.id, challengeId: Number(c.id) };
}

const practice = (s, raw, playerId = player()) => submitAnswer(s.db, { questionId: s.questionId, playerId, context: 'practice', raw });
const daily = (s, raw, playerId = player()) => submitAnswer(s.db, { questionId: s.questionId, playerId, context: 'daily', challengeId: s.challengeId, raw });

Deno.test('a correct answer scores the points of its tier', async () => {
  const s = await setup();
  const earth = await practice(s, 'Earth');
  assertEquals([earth.outcome, earth.tier, earth.points, earth.display, earth.matchedBy], ['correct', 0, 10, 'Earth', 'exact']);
  const neptune = await practice(s, 'Neptune');
  assertEquals([neptune.tier, neptune.points], [3, 100]);
});

Deno.test('case, punctuation, accents and aliases are handled', async () => {
  const s = await setup();
  for (const raw of ['EARTH', '  earth  ', 'Earth!', 'Ëarth', 'terra', 'The Earth']) {
    const r = await practice(s, raw);
    assertEquals([raw, r.outcome, r.display], [raw, 'correct', 'Earth']);
  }
});

Deno.test('a wrong answer scores nothing and is stored', async () => {
  const s = await setup();
  const r = await practice(s, 'Pluto');
  assertEquals([r.outcome, r.points, r.answerId], ['incorrect', 0, null]);
  const { rows } = await s.db.query(`select raw_text, normalized, outcome from player_submissions where id = $1`, [r.submissionId]);
  assertEquals(rows[0], { raw_text: 'Pluto', normalized: 'pluto', outcome: 'incorrect' });
});

Deno.test('a near miss is not accepted; it goes to review with the closest answer', async () => {
  const s = await setup();
  const r = await practice(s, 'Neptun');
  assertEquals([r.outcome, r.points], ['unrecognised', 0]);
  assert(!('closest' in r), 'the player must not be told the answer');
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  assertEquals(item.sample_text, 'Neptun');
  assertEquals(item.payload.reason, 'close_to_known_answer');
  assertEquals(item.payload.closest[0].answer, 'Neptune');
});

Deno.test('a wrong answer typed by several players goes to review', async () => {
  const s = await setup();
  assertEquals((await practice(s, 'Planet X')).outcome, 'incorrect');
  assertEquals((await practice(s, 'planet x')).outcome, 'incorrect');
  const third = await practice(s, 'PLANET X');
  assertEquals(third.outcome, 'unrecognised');
  const items = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  assertEquals(items.length, 1);
  assertEquals(items[0].payload.reason, 'given_by_several_players');
  // The same player repeating it doesn't count as more players.
  const s2 = await setup();
  const p = player();
  for (let i = 0; i < 3; i++) assertEquals((await practice(s2, 'Planet X', p)).outcome, 'incorrect');
});

Deno.test('repeats of an unrecognised answer are merged into one review item', async () => {
  const s = await setup();
  await practice(s, 'Neptun');
  await practice(s, 'neptun');
  await practice(s, 'NEPTUN!');
  const items = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  assertEquals(items.length, 1);
  assertEquals(items[0].occurrences, 3);
});

Deno.test('a typed plural counts, unless the question switches plurals off', async () => {
  const db = await createTestDb();
  const dogs = ['Beagle', 'Poodle', 'Pug', 'Boxer', 'Husky', 'Corgi', 'Akita', 'Whippet'];
  const q = await createQuestion(db, { text: 'Name a dog breed', category: 'nature', answers: dogs });
  await setStatus(db, q.id, 'reviewing');
  await approveQuestion(db, q.id);
  const r = await submitAnswer(db, { questionId: q.id, playerId: player(), context: 'practice', raw: 'Beagles' });
  assertEquals([r.outcome, r.display, r.matchedBy], ['correct', 'Beagle', 'plural']);
  await db.query('update questions set match_plurals = false where id = $1', [q.id]);
  // Not credited; it is one letter from a known answer, so it goes to review instead.
  const off = await submitAnswer(db, { questionId: q.id, playerId: player(), context: 'practice', raw: 'Beagles' });
  assertEquals([off.outcome, off.points], ['unrecognised', 0]);
});

Deno.test('a second daily answer from the same player is a duplicate and scores nothing', async () => {
  const s = await setup();
  const p = player();
  const first = await daily(s, 'Neptune', p);
  assertEquals(first.points, 100);
  const again = await daily(s, 'Earth', p);
  assertEquals([again.outcome, again.points, again.previousOutcome, again.submissionId], ['duplicate', 0, 'correct', first.submissionId]);
  const { rows } = await s.db.query(`select count(*)::int n from player_submissions where player_id = $1`, [p]);
  assertEquals(rows[0].n, 1);
});

Deno.test('two answers sent at the same moment: one counts, one is a duplicate', async () => {
  const s = await setup();
  const p = player();
  const [a, b] = await Promise.all([daily(s, 'Mars', p), daily(s, 'Neptune', p)]);
  assertEquals([a.outcome, b.outcome].sort(), ['correct', 'duplicate']);
});

Deno.test('running out of time is recorded as a timeout', async () => {
  const s = await setup();
  const r = await daily(s, null);
  assertEquals([r.outcome, r.points], ['timeout', 0]);
  assertEquals((await daily(s, '   ')).outcome, 'timeout');
});

Deno.test('bad input is refused before anything is stored', async () => {
  const s = await setup();
  await assertRejects(() => practice(s, 'x'.repeat(81)), ValidationError, 'at most 80');
  await assertRejects(() => submitAnswer(s.db, { questionId: s.questionId, playerId: 'nobody', context: 'practice', raw: 'Mars' }), ValidationError, 'player');
  await assertRejects(() => submitAnswer(s.db, { questionId: s.questionId, playerId: player(), context: 'ranked', raw: 'Mars' }), ValidationError, 'context');
  await assertRejects(() => submitAnswer(s.db, { questionId: s.questionId, playerId: player(), context: 'daily', raw: 'Mars' }), ValidationError, 'challenge');
  // Control characters are stripped rather than stored.
  const r = await practice(s, 'Ma\u0000rs\n');
  assertEquals(r.points, 0);
  const { rows } = await s.db.query('select raw_text from player_submissions where id = $1', [r.submissionId]);
  assertEquals(rows[0].raw_text, 'Ma rs');
});

Deno.test('questions not in play cannot be answered', async () => {
  const db = await createTestDb();
  const q = await createQuestion(db, { text: 'Name a planet in our solar system', category: 'science', answers: ANSWERS });
  await assertRejects(() => submitAnswer(db, { questionId: q.id, playerId: player(), context: 'practice', raw: 'Mars' }), ValidationError, 'not in play');
});

Deno.test('answers still waiting for review are not credited', async () => {
  const s = await setup();
  const q = await getQuestion(s.db, s.questionId);
  await setAnswerActive(s.db, q.answers.find(a => a.canonical === 'Mars').id, false);
  const r = await practice(s, 'Mars');
  assertEquals([r.outcome, r.points], ['unrecognised', 0]);
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  assertEquals(item.payload.reason, 'answer_pending_review');
});

Deno.test('a locked scoring table overrides provisional tiers', async () => {
  const s = await setup();
  const q = await getQuestion(s.db, s.questionId);
  const earth = q.answers.find(a => a.canonical === 'Earth');
  const r = await submitAnswer(s.db, { questionId: s.questionId, playerId: player(), context: 'practice', raw: 'Earth' }, { scoring: { tiers: { [earth.id]: 2 } } });
  assertEquals([r.tier, r.points], [2, 60]);
});

Deno.test('points per tier come from configuration and never exceed 100', async () => {
  const s = await setup();
  await s.db.query(`update scoring_config set value = '{"points": [5, 25, 50, 250]}' where key = 'tiers'`);
  assertEquals((await practice(s, 'Earth')).points, 5);
  assertEquals((await practice(s, 'Neptune')).points, 100);
});

Deno.test('admin accepts an unrecognised answer as a spelling; later and earlier answers count', async () => {
  const s = await setup();
  const earlier = await practice(s, 'Neptun');
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  const q = await getQuestion(s.db, s.questionId);
  const neptune = q.answers.find(a => a.canonical === 'Neptune');
  const r = await acceptAsAlias(s.db, item.id, neptune.id);
  assertEquals(r.regraded, 1);
  const { rows: [old] } = await s.db.query('select outcome, answer_id, points from player_submissions where id = $1', [earlier.submissionId]);
  assertEquals([old.outcome, Number(old.answer_id), old.points], ['correct', Number(neptune.id), 0]);
  const later = await practice(s, 'neptun');
  assertEquals([later.outcome, later.display], ['correct', 'Neptune']);
  await assertRejects(() => rejectItem(s.db, item.id), QuestionBankError, 'already accepted');
});

Deno.test('admin accepts an unrecognised answer as a new answer with a tier', async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) await practice(s, 'Planet Nine');
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  const r = await acceptAsNewAnswer(s.db, item.id, { canonical: 'Planet Nine', tier: 3 });
  assertEquals(r.regraded, 3);
  const after = await practice(s, 'planet nine');
  assertEquals([after.outcome, after.points], ['correct', 100]);
});

Deno.test('a rejected answer is not raised for review again', async () => {
  const s = await setup();
  await practice(s, 'Neptun');
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  await rejectItem(s.db, item.id, { note: 'not a planet name' });
  const again = await practice(s, 'Neptun');
  assertEquals(again.outcome, 'incorrect');
  assertEquals((await listReviewItems(s.db, { kind: 'unrecognised_answer' })).length, 0);
});

Deno.test('in a raid, a player learns whether someone else gave the same answer', async () => {
  const s = await setup();
  const { rows: [room] } = await s.db.query(`insert into raid_rooms (code, host_id) values ('ABCD', $1) returning id`, [player()]);
  const { rows: [round] } = await s.db.query(
    `insert into raid_rounds (room_id, position, question_id, scoring, started_at, ends_at) values ($1, 1, $2, '{}', now(), now() + interval '25 seconds') returning id`,
    [room.id, s.questionId]);
  const raid = (raw, p = player()) => submitAnswer(s.db, { questionId: s.questionId, playerId: p, context: 'raid', raidRoundId: Number(round.id), raw });
  assertEquals((await raid('Mars')).sharedWith, 0);
  assertEquals((await raid('mars')).sharedWith, 1);
  assertEquals((await raid('Neptune')).sharedWith, 0);
  // A spelling variant of the same answer is the same answer.
  assertEquals((await raid('the earth')).sharedWith, 0);
  assertEquals((await raid('Terra')).sharedWith, 1);
  const p = player();
  await raid('Jupiter', p);
  assertEquals((await raid('Saturn', p)).outcome, 'duplicate');
});
