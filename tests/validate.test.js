// Server-side validation and submission against a real (in-memory) Postgres.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion, setAnswerActive, getQuestion, addAlias, QuestionBankError } from '../engine/question-bank.js';
import { submitAnswer, raidRoundAnswers, ValidationError } from '../engine/validate.js';
import { lockDailyScoring, lockRaidRoundScoring } from '../engine/rarity.js';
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
  const { rows: [c] } = await db.query(`insert into daily_challenges (day) values ((now() at time zone 'utc')::date) returning id`);
  await db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, q.id]);
  await lockDailyScoring(db, Number(c.id));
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

Deno.test('a close spelling counts as its answer, with its points, and is saved for review', async () => {
  const s = await setup();
  const r = await practice(s, 'Neptun');
  assertEquals([r.outcome, r.tier, r.points, r.display, r.matchedBy], ['correct', 3, 100, 'Neptune', 'spelling']);
  const { rows: [sub] } = await s.db.query('select raw_text, normalized, outcome, answer_id from player_submissions where id = $1', [r.submissionId]);
  assertEquals([sub.raw_text, sub.normalized, sub.outcome, Number(sub.answer_id)], ['Neptun', 'neptun', 'correct', r.answerId]);
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  assertEquals([item.id, item.sample_text, item.payload.reason], [r.reviewId, 'Neptun', 'accepted_as_spelling']);
  assertEquals(item.payload.closest[0], { answerId: r.answerId, answer: 'Neptune', form: 'neptune', distance: 1 });
  // In a daily it scores like the answer itself.
  const d = await daily(s, 'Jupitor');
  assertEquals([d.outcome, d.display, d.points], ['correct', 'Jupiter', 10]);
  // Counted spellings are listed after the answers that scored nothing, however often typed.
  await practice(s, 'Neptun');
  await practice(s, 'Heptune');
  const listed = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  assertEquals(listed.map(i => [i.sample_text, i.occurrences, i.payload.reason]),
    [['Heptune', 1, 'close_to_known_answer'], ['Neptun', 2, 'accepted_as_spelling'], ['Jupitor', 1, 'accepted_as_spelling']]);
});

Deno.test('an admin can stop a spelling from counting, or keep it as a spelling', async () => {
  const s = await setup();
  const first = await practice(s, 'Neptun');
  await rejectItem(s.db, first.reviewId);
  const after = await practice(s, 'Neptun');
  assertEquals([after.outcome, after.points, after.reviewId], ['incorrect', 0, null]);
  // The points already given stay.
  const { rows: [kept] } = await s.db.query('select outcome, points from player_submissions where id = $1', [first.submissionId]);
  assertEquals(kept, { outcome: 'correct', points: 100 });
  // Kept as a spelling, it is an exact match from then on and no longer comes to review.
  const sat = await practice(s, 'Satrun');
  const again = await acceptAsAlias(s.db, sat.reviewId, sat.answerId);
  assertEquals(again.regraded, 0, 'it already counted for that answer');
  const exact = await practice(s, 'satrun');
  assertEquals([exact.outcome, exact.display, exact.matchedBy, exact.reviewId], ['correct', 'Saturn', 'exact', null]);
});

Deno.test('a counted spelling that turns out to be another answer takes its finds with it', async () => {
  const db = await createTestDb();
  const q = await createQuestion(db, { text: 'Name an Impressionist painter', category: 'entertainment', answers: [
    { canonical: 'Monet', provisionalTier: 0 }, { canonical: 'Degas', provisionalTier: 1 }, { canonical: 'Renoir', provisionalTier: 0 }, { canonical: 'Pissarro', provisionalTier: 2 },
    { canonical: 'Sisley', provisionalTier: 2 }, { canonical: 'Morisot', provisionalTier: 3 }, { canonical: 'Cassatt', provisionalTier: 3 }, { canonical: 'Caillebotte', provisionalTier: 3 },
  ] });
  await setStatus(db, q.id, 'reviewing');
  await approveQuestion(db, q.id);
  const go = raw => submitAnswer(db, { questionId: q.id, playerId: player(), context: 'practice', raw });
  const [a, b] = [await go('Manet'), await go('manet')];
  assertEquals([a.display, a.points, b.display], ['Monet', 10, 'Monet'], 'nothing says Manet is a painter of his own yet');
  const monet = a.answerId;
  const added = await acceptAsNewAnswer(db, a.reviewId, { tier: 1 });
  assertEquals(added.regraded, 2);
  const { rows } = await db.query('select answer_id, outcome, points from player_submissions where question_id = $1 order by id', [q.id]);
  assertEquals(rows.map(r => [Number(r.answer_id), r.outcome, r.points]), [[added.answerId, 'correct', 10], [added.answerId, 'correct', 10]], 'Manet\'s finds now, with the points they scored');
  const { rows: [left] } = await db.query(`select count(*)::int as n from player_submissions where answer_id = $1`, [monet]);
  assertEquals(left.n, 0);
  const later = await go('Manet');
  assertEquals([later.display, later.matchedBy, later.points], ['Manet', 'exact', 30]);
});

Deno.test('a text close to two answers, or to none closely enough, is not counted', async () => {
  const db = await createTestDb();
  const q = await createQuestion(db, { text: 'Name a country in West Africa', category: 'geography', answers: ['Niger', 'Nigeria', 'Gambia', 'Ghana', 'Benin', 'Togo', 'Mali', 'Senegal'] });
  await setStatus(db, q.id, 'reviewing');
  await approveQuestion(db, q.id);
  const go = raw => submitAnswer(db, { questionId: q.id, playerId: player(), context: 'practice', raw });
  const both = await go('Nigera');
  assertEquals([both.outcome, both.points], ['unrecognised', 0]);
  assert(!('closest' in both), 'the player must not be told the answer');
  const [item] = await listReviewItems(db, { kind: 'unrecognised_answer' });
  assertEquals(item.payload.reason, 'close_to_known_answer');
  assertEquals(item.payload.closest.map(c => c.answer).sort(), ['Niger', 'Nigeria']);
  assertEquals((await go('Mala')).outcome, 'incorrect', 'four letters: exact only');
  assertEquals((await go('Zambia')).outcome, 'unrecognised', 'another first letter: close, but not a spelling');
  assertEquals((await go('Senagal')).display, 'Senegal');
});

Deno.test('an answer to another question is not a misspelling of this one', async () => {
  const db = await createTestDb();
  const make = async (text, answers) => {
    const q = await createQuestion(db, { text, category: 'geography', answers });
    await setStatus(db, q.id, 'reviewing');
    await approveQuestion(db, q.id);
    return q.id;
  };
  const nordic = await make('Name a Nordic country', ['Iceland', 'Norway', 'Sweden', 'Finland', 'Denmark', 'Greenland', 'Faroe Islands', 'Aland']);
  const go = raw => submitAnswer(db, { questionId: nordic, playerId: player(), context: 'practice', raw });
  assertEquals((await go('Ireland')).display, 'Iceland', 'nothing says Ireland is a thing of its own yet');
  const north = await make('Name a country in northern Europe', ['Ireland', 'United Kingdom', 'Sweden', 'Norway', 'Estonia', 'Latvia', 'Lithuania', 'Denmark']);
  const r = await go('Ireland');
  assertEquals([r.outcome, r.points], ['unrecognised', 0]);
  assertEquals((await go('Icland')).display, 'Iceland');
  // A misspelling stored for the other question's answer is not a thing of its own.
  const sweden = (await getQuestion(db, north)).answers.find(a => a.canonical === 'Sweden');
  await addAlias(db, sweden.id, { text: 'Sweeden', kind: 'spelling' });
  const sw = await go('Sweeden');
  assertEquals([sw.outcome, sw.display, sw.matchedBy], ['correct', 'Sweden', 'spelling']);
  // Nor is another name the other question has for the very answer it is close to here.
  const norway = (await getQuestion(db, north)).answers.find(a => a.canonical === 'Norway');
  await addAlias(db, norway.id, { text: 'Norwey', kind: 'alias' });
  const no = await go('Norwey');
  assertEquals([no.outcome, no.display, no.matchedBy], ['correct', 'Norway', 'spelling']);
  // But a name it has for a different answer is.
  const estonia = (await getQuestion(db, north)).answers.find(a => a.canonical === 'Estonia');
  await addAlias(db, estonia.id, { text: 'Finlandia', kind: 'alias' });
  assertEquals((await go('Finlandia')).outcome, 'unrecognised');
});

Deno.test('counting close spellings can be switched off', async () => {
  const s = await setup();
  await s.db.query(`update scoring_config set value = value || '{"accept_spellings": false}' where key = 'validation'`);
  const r = await practice(s, 'Neptun');
  assertEquals([r.outcome, r.points], ['unrecognised', 0]);
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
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
  // Close to Neptune, but with another first letter: not counted as a spelling by the game.
  const earlier = await practice(s, 'Heptune');
  assertEquals(earlier.outcome, 'unrecognised');
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  const q = await getQuestion(s.db, s.questionId);
  const neptune = q.answers.find(a => a.canonical === 'Neptune');
  const r = await acceptAsAlias(s.db, item.id, neptune.id);
  assertEquals(r.regraded, 1);
  const { rows: [old] } = await s.db.query('select outcome, answer_id, points from player_submissions where id = $1', [earlier.submissionId]);
  assertEquals([old.outcome, Number(old.answer_id), old.points], ['correct', Number(neptune.id), 0]);
  const later = await practice(s, 'heptune');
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

// A playing raid room with one open round on the question, and its players.
async function raidRound(s, { players = 3, startedAgo = 5, length = 25 } = {}) {
  const ids = Array.from({ length: players }, () => player());
  const code = Array.from({ length: 4 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
  const { rows: [room] } = await s.db.query(`insert into raid_rooms (code, host_id, status) values ($2, $1, 'playing') returning id`, [ids[0], code]);
  for (const id of ids) await s.db.query(`insert into raid_participants (room_id, player_id, display_name) values ($1, $2, 'Raider')`, [room.id, id]);
  const { rows: [round] } = await s.db.query(
    `insert into raid_rounds (room_id, position, question_id, scoring, started_at, ends_at)
     values ($1, 1, $2, '{}', now() - make_interval(secs => $3), now() - make_interval(secs => $3) + make_interval(secs => $4)) returning id`,
    [room.id, s.questionId, startedAgo, length]);
  await lockRaidRoundScoring(s.db, Number(round.id));
  const answer = (raw, p, questionId = s.questionId) => submitAnswer(s.db, { questionId, playerId: p, context: 'raid', raidRoundId: Number(round.id), raw });
  return { ids, roomId: room.id, roundId: Number(round.id), answer };
}

Deno.test('lone finds are counted per answer once the round is in, whoever answered first', async () => {
  const s = await setup();
  const r = await raidRound(s, { players: 4 });
  await r.answer('Mars', r.ids[0]);
  await r.answer('Neptune', r.ids[1]);
  await r.answer('the red planet? no: mars', r.ids[2]);
  await r.answer('mars', r.ids[3]);
  const counts = await raidRoundAnswers(s.db, r.roundId);
  const byPlayer = Object.fromEntries(counts.map(c => [c.playerId, c]));
  assertEquals(byPlayer[r.ids[0]].loneFind, false);
  assertEquals(byPlayer[r.ids[0]].players, 2);
  assertEquals(byPlayer[r.ids[1]].loneFind, true);
  assertEquals(byPlayer[r.ids[3]].loneFind, false);
  assertEquals(byPlayer[r.ids[2]], undefined);
});

Deno.test('spelling variants of one answer are the same answer for lone finds', async () => {
  const s = await setup();
  const r = await raidRound(s, { players: 2 });
  await r.answer('the earth', r.ids[0]);
  await r.answer('Terra', r.ids[1]);
  const counts = await raidRoundAnswers(s.db, r.roundId);
  assertEquals(counts.map(c => [c.players, c.loneFind]), [[2, false], [2, false]]);
  // In a Raid a player answers many times a round; only their own repeat is a duplicate.
  assertEquals((await r.answer('Earth', r.ids[0])).outcome, 'duplicate');
  assertEquals((await r.answer('Saturn', r.ids[0])).outcome, 'correct');
  // An answer given as a close spelling is that answer too.
  assertEquals((await r.answer('Jupitor', r.ids[1])).outcome, 'correct');
  assertEquals((await r.answer('Jupiter', r.ids[1])).outcome, 'duplicate');
});

Deno.test('accepting a Raid answer a player also gave another way that round doesn\'t count it twice', async () => {
  const s = await setup();
  const r = await raidRound(s, { players: 2 });
  await r.answer('Heptune', r.ids[0]); // unrecognised for now
  await r.answer('Neptune', r.ids[0]);
  await r.answer('Heptune', r.ids[1]);
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  const neptune = (await getQuestion(s.db, s.questionId)).answers.find(a => a.canonical === 'Neptune');
  assertEquals((await acceptAsAlias(s.db, item.id, neptune.id)).regraded, 2);
  const { rows } = await s.db.query(
    `select player_id, outcome from player_submissions where raid_round_id = $1 and answer_id = $2 order by id`, [r.roundId, neptune.id]);
  assertEquals(rows.map(x => [x.player_id, x.outcome]), [[r.ids[0], 'duplicate'], [r.ids[0], 'correct'], [r.ids[1], 'correct']]);
  const counts = await raidRoundAnswers(s.db, r.roundId);
  assertEquals(counts.map(c => [c.playerId, c.players]), [[r.ids[0], 2], [r.ids[1], 2]]);
});

Deno.test('a raid answer must be for that round\'s question, in time, from a player in the room', async () => {
  const s = await setup();
  const other = await createQuestion(s.db, { text: 'Name a dog breed', category: 'nature', answers: ['Beagle', 'Poodle', 'Pug', 'Boxer', 'Husky', 'Corgi', 'Akita', 'Whippet'] });
  await setStatus(s.db, other.id, 'reviewing');
  await approveQuestion(s.db, other.id);
  const r = await raidRound(s, { players: 2 });
  await assertRejects(() => r.answer('Beagle', r.ids[0], other.id), ValidationError, "not this round's prompt");
  await assertRejects(() => r.answer('Mars', player()), ValidationError, 'Only players in this raid');
  const late = await raidRound(s, { players: 1, startedAgo: 40, length: 25 });
  await assertRejects(() => late.answer('Mars', late.ids[0]), ValidationError, 'not open');
  // A couple of seconds of network delay are allowed.
  const justEnded = await raidRound(s, { players: 1, startedAgo: 26, length: 25 });
  assertEquals((await justEnded.answer('Mars', justEnded.ids[0])).outcome, 'correct');
  await s.db.query(`update raid_participants set left_at = now() where player_id = $1`, [r.ids[1]]);
  await assertRejects(() => r.answer('Mars', r.ids[1]), ValidationError, 'Only players in this raid');
});

Deno.test('a daily answer must be for a question in today\'s challenge', async () => {
  const s = await setup();
  const other = await createQuestion(s.db, { text: 'Name a dog breed', category: 'nature', answers: ['Beagle', 'Poodle', 'Pug', 'Boxer', 'Husky', 'Corgi', 'Akita', 'Whippet'] });
  await setStatus(s.db, other.id, 'reviewing');
  await approveQuestion(s.db, other.id);
  await assertRejects(() => submitAnswer(s.db, { questionId: other.id, playerId: player(), context: 'daily', challengeId: s.challengeId, raw: 'Beagle' }), ValidationError, 'not part of this daily challenge');
  const { rows: [old] } = await s.db.query(`insert into daily_challenges (day) values ((now() at time zone 'utc')::date - 1) returning id`);
  await s.db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [old.id, s.questionId]);
  await assertRejects(() => submitAnswer(s.db, { questionId: s.questionId, playerId: player(), context: 'daily', challengeId: Number(old.id), raw: 'Mars' }), ValidationError, 'not open');
  await assertRejects(() => submitAnswer(s.db, { questionId: s.questionId, playerId: player(), context: 'daily', challengeId: 999999, raw: 'Mars' }), ValidationError, 'does not exist');
});

Deno.test('a double-tapped wrong answer is counted once for review', async () => {
  const s = await setup();
  const p = player();
  const [a, b] = await Promise.all([daily(s, 'Heptune', p), daily(s, 'Heptune', p)]);
  assertEquals([a.outcome, b.outcome].sort(), ['duplicate', 'unrecognised']);
  const [item] = await listReviewItems(s.db, { kind: 'unrecognised_answer' });
  assertEquals(item.occurrences, 1);
});

Deno.test('answers without a tier score the configured default; a bad locked tier is ignored', async () => {
  const db = await createTestDb();
  const q = await createQuestion(db, { text: 'Name a chess piece on the board', category: 'general-knowledge', answers: ['King', 'Queen', 'Rook', 'Bishop', 'Knight', 'Pawn', 'Castle', 'Horse'] });
  await setStatus(db, q.id, 'reviewing');
  await approveQuestion(db, q.id);
  const go = (raw, opts) => submitAnswer(db, { questionId: q.id, playerId: player(), context: 'practice', raw }, opts);
  assertEquals([(await go('King')).tier, (await go('King')).points], [1, 30]);
  const king = (await getQuestion(db, q.id)).answers.find(a => a.canonical === 'King');
  assertEquals((await go('King', { scoring: { tiers: { [king.id]: 7 } } })).points, 30);
  assertEquals((await go('King', { scoring: { tiers: { [king.id]: 'gold' } } })).points, 30);
  assertEquals((await go('King', { scoring: { tiers: { [king.id]: 3 } } })).points, 100);
});
