// The endless delve on the server (engine/endless.js, through the daily function): the questions
// a run is handed, its answers, and its request limit.
import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';
import { scheduleDay, lockDue, currentDay, addDays } from '../engine/scheduler.js';
import { createRoom, joinRoom, startRaid, advance, leaveRoom } from '../engine/raid.js';
import { handleDaily } from '../engine/daily-api.js';
import { endlessPicks, endlessAnswer, endlessFinds, BATCH, MAX_BATCH } from '../engine/endless.js';

const CATS = ['geography', 'science', 'history', 'sport', 'entertainment', 'computing', 'nature', 'general-knowledge'];
const WORDS = ['river', 'mountain', 'island', 'desert', 'planet', 'element', 'emperor', 'battle', 'stadium', 'trophy', 'film', 'album',
  'language', 'browser', 'mammal', 'bird', 'fruit', 'gemstone', 'instrument', 'dance', 'cheese', 'bridge', 'volcano', 'treaty'];

// n approved questions with distinct wording and answers (so none are related), each with a
// slug as the game's own questions have ("q-river"). Twelve answers each, three in every tier.
// Each was the prompt of a daily long ago (played), unless played is false: an endless delve
// asks only questions ranked play has already asked.
async function bank(db, n, { approve = true, played = approve, from = 0 } = {}) {
  const ids = [];
  for (let i = from; i < from + n; i++) {
    const w = WORDS[i];
    const answers = Array.from({ length: 12 }, (_, k) => ({ canonical: `${w} ${k}`, provisionalTier: k % 4, aliases: [`alt ${w} ${k}`] }));
    const q = await createQuestion(db, { slug: `q-${w}`, text: `Name a famous ${w}`, category: CATS[i % CATS.length], difficulty: (i % 3) + 1, answers });
    if (approve) { await setStatus(db, q.id, 'reviewing'); await approveQuestion(db, q.id); }
    if (played) await playedOn(db, q.id, -400);
    ids.push(q.id);
  }
  return ids;
}
// Records a question as played in a daily `days` from today (negative: in the past).
const playedOn = (db, id, days, context = 'daily') => db.query(
  `insert into question_usage (question_id, used_on, context) values ($1, (now() at time zone 'utc')::date + $2::int, $3)`, [id, days, context]);

const call = (db, player, body) => handleDaily(db, player, body);
const answersOf = async (db, questionId) =>
  (await db.query('select id, canonical, provisional_tier from accepted_answers where question_id = $1 order by id', [questionId])).rows;
const stored = async (db, player) =>
  (await db.query('select question_id, context::text, outcome::text, points from player_submissions where player_id = $1 order by id', [player])).rows;
// Asks one question the way a run does when the candle burns out: no answer, but it was shown.
const show = (db, playerId, questionId) => endlessAnswer(db, { playerId, questionId, raw: '' });

// ----- the questions a run is handed -----

Deno.test('a batch is prompt text only: no answer leaves the server before the player answers', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 6);
  const r = await call(db, crypto.randomUUID(), { action: 'endlessQuestions' });
  assertEquals([r.status, r.body.bank, r.body.questions.length], [200, 6, 6]);
  assertEquals(new Set(r.body.questions.map(q => q.questionId)), new Set(ids));
  for (const q of r.body.questions) {
    assertEquals(Object.keys(q).sort(), ['questionId', 'slug', 'text']);
    assert(/^Name a famous \w+$/.test(q.text) && q.slug === `q-${q.text.split(' ').pop()}`);
  }
  const sent = JSON.stringify(r.body);
  for (const id of ids) {
    for (const a of await answersOf(db, id)) assert(!sent.includes(a.canonical), `answer "${a.canonical}" was sent before answering`);
  }
});

Deno.test('a batch is a dozen questions unless asked otherwise, and never more than twenty', async () => {
  const db = await createTestDb();
  await bank(db, 24);
  const p = crypto.randomUUID();
  assertEquals((await endlessPicks(db, { playerId: p })).questions.length, BATCH);
  assertEquals((await endlessPicks(db, { playerId: p, count: 3 })).questions.length, 3);
  assertEquals((await endlessPicks(db, { playerId: p, count: 500 })).questions.length, MAX_BATCH);
  assertEquals((await endlessPicks(db, { playerId: p, count: 3 })).bank, 24, 'the bank is counted whole, not the batch');
});

Deno.test('questions the player has never seen come first', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 10);
  const player = crypto.randomUUID();
  for (const id of ids.slice(0, 7)) await show(db, player, id);
  const { questions } = await endlessPicks(db, { playerId: player, count: 3 });
  assertEquals(questions.map(q => q.seenBefore), [false, false, false]);
  assert(questions.every(q => ids.slice(7).includes(q.questionId)));
  // Another player has seen nothing yet.
  assert((await endlessPicks(db, { playerId: crypto.randomUUID(), count: 10 })).questions.every(q => !q.seenBefore));
});

Deno.test('only live questions with answers are asked', async () => {
  const db = await createTestDb();
  const live = await bank(db, 4);
  const [waiting] = await bank(db, 1, { approve: false, from: 4 });
  const [archived] = await bank(db, 1, { from: 5 });
  await setStatus(db, archived, 'archived');
  const [empty] = await bank(db, 1, { from: 6 });
  await db.query('update accepted_answers set active = false where question_id = $1', [empty]);
  const player = crypto.randomUUID();
  const { questions, bank: size } = await endlessPicks(db, { playerId: player, count: 20 });
  assertEquals([size, new Set(questions.map(q => q.questionId))], [4, new Set(live)]);
  // Nor can they be answered by naming them.
  for (const id of [waiting, archived]) {
    const r = await call(db, player, { action: 'endlessSubmit', questionId: id, answer: 'x' });
    assertEquals([r.status, r.body.error.code], [409, 'not_in_play']);
  }
  const none = await call(db, player, { action: 'endlessSubmit', questionId: crypto.randomUUID(), answer: 'x' });
  assertEquals([none.status, none.body.error.code], [404, 'not_found']);
  assertEquals(await stored(db, player), []);
});

Deno.test('only questions a daily or a Raid has already asked are part of an endless delve', async () => {
  const db = await createTestDb();
  const played = await bank(db, 3);
  const [fresh, ahead, raidOnly, yesterday] = await bank(db, 4, { played: false, from: 3 });
  // Not played yet: an approved question no daily or Raid has asked, one scheduled for a day to
  // come, and one a Raid took without revealing a round of it (see the Raid tests below).
  // Played: one asked by yesterday's daily.
  await playedOn(db, ahead, 5);
  await playedOn(db, raidOnly, 0, 'raid');
  await playedOn(db, yesterday, -1);
  const player = crypto.randomUUID();
  const r = await endlessPicks(db, { playerId: player, count: 20 });
  assertEquals([r.bank, new Set(r.questions.map(q => q.questionId))], [4, new Set([...played, yesterday])]);
  // A question not played yet can't be answered by naming it, and nothing is stored.
  for (const questionId of [fresh, ahead, raidOnly]) {
    const tried = await call(db, player, { action: 'endlessSubmit', questionId, answer: 'x' });
    assertEquals([tried.status, tried.body.error.code], [409, 'not_in_play']);
  }
  assertEquals(await stored(db, player), []);
  // Once a daily has asked it, it joins.
  await playedOn(db, fresh, 0);
  assertEquals((await endlessPicks(db, { playerId: player })).bank, 5);
});

// Plays a long run as the game does: a batch at a time, asking for the next one while it still
// holds a couple of questions, and answering every question it is handed. Returns the ids in
// the order they were asked.
async function longRun(db, player, { total, batch, low = 2 }) {
  const asked = [];
  let deck = [];
  while (asked.length < total) {
    if (deck.length <= low) {
      const more = await endlessPicks(db, { playerId: player, count: batch, holding: deck });
      deck = deck.concat(more.questions.map(q => q.questionId));
    }
    const next = deck.shift();
    await show(db, player, next);
    asked.push(next);
  }
  return asked;
}

Deno.test('a long run asks every question once before any comes back, each time in a new order', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 12);
  const asked = await longRun(db, crypto.randomUUID(), { total: 48, batch: 5 });
  const passes = [0, 1, 2, 3].map(k => asked.slice(k * 12, (k + 1) * 12));
  for (const pass of passes) assertEquals(new Set(pass), new Set(ids));
  assertEquals(new Set(passes.map(p => p.join())).size, 4, 'two passes came in the same order');
  assertNotEquals(passes[0].join(), ids.join(), 'the first pass came in the order the questions were made');
});

Deno.test('in a long run a question returns only after half of the others', async () => {
  const db = await createTestDb();
  await bank(db, 12);
  // Batches of every size, also larger than the bank: the rule holds across and within them.
  for (const batch of [1, 5, 12, 20]) {
    const asked = await longRun(db, crypto.randomUUID(), { total: 48, batch, low: batch > 2 ? 2 : 0 });
    const lastAt = new Map();
    let closest = Infinity;
    asked.forEach((id, at) => {
      if (lastAt.has(id)) closest = Math.min(closest, at - lastAt.get(id));
      lastAt.set(id, at);
    });
    assert(closest >= 7, `in batches of ${batch}, a question came back after ${closest - 1} others`);
  }
});

Deno.test('a question added to the bank is asked before any the player has already had', async () => {
  const db = await createTestDb();
  const player = crypto.randomUUID();
  // An empty bank hands out nothing.
  assertEquals(await endlessPicks(db, { playerId: player }), { questions: [], bank: 0 });
  const first = await bank(db, 6);
  const run = await longRun(db, player, { total: 8, batch: 4 });
  assertEquals(new Set(run.slice(0, 6)), new Set(first));
  const [added] = await bank(db, 1, { from: 6 });
  assertEquals((await endlessPicks(db, { playerId: player, count: 1 })).questions[0].questionId, added);
});

Deno.test('what the device showed from its own files counts as seen', async () => {
  const db = await createTestDb();
  await bank(db, 10);
  const player = crypto.randomUUID();
  const now = Date.now();
  const seen = { 'q-river': now - 5000, 'q-island': now - 60000, 'q-planet': now - 864e5 };
  const { questions } = await endlessPicks(db, { playerId: player, count: 10, seen });
  assertEquals(questions.slice(0, 7).filter(q => seen[q.slug]).length, 0);
  assertEquals(new Set(questions.slice(7).map(q => q.slug)), new Set(Object.keys(seen)));
  assertEquals(questions.map(q => q.seenBefore), [false, false, false, false, false, false, false, true, true, true]);
  // The same through the function. Entries that aren't a slug and a time are left out, and a
  // time in the future is no later than now.
  const odd = { ...seen, 'Not A Slug': now, 'q-desert': 'yesterday', 'q-trophy': -5, 'q-stadium': now + 9e9, '': now };
  const r = await call(db, player, { action: 'endlessQuestions', count: 10, seen: odd });
  assertEquals(r.status, 200);
  assertEquals(new Set(r.body.questions.slice(6).map(q => q.slug)), new Set([...Object.keys(seen), 'q-stadium']));
});

Deno.test('questions a run still holds are not handed out again', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 8);
  const player = crypto.randomUUID();
  const first = (await endlessPicks(db, { playerId: player, count: 5 })).questions.map(q => q.questionId);
  const second = (await endlessPicks(db, { playerId: player, count: 5, holding: first })).questions.map(q => q.questionId);
  assertEquals(second.length, 3);
  assertEquals(new Set([...first, ...second]), new Set(ids));
  // Holding all of them: the next pass starts, without them.
  assertEquals((await endlessPicks(db, { playerId: player, holding: ids })).questions, []);
  // Ids that aren't ids are ignored.
  assertEquals((await endlessPicks(db, { playerId: player, count: 20, holding: ['nope', null, 7] })).questions.length, 8);
});

// ----- questions in ranked play are held back -----

Deno.test('a prompt of today\'s daily delve, or of a day already scheduled, is never part of an endless delve', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 20);
  const today = await currentDay(db);
  await scheduleDay(db, today);
  await scheduleDay(db, addDays(today, 1));
  await lockDue(db);
  const scheduled = (await db.query('select question_id from daily_challenge_questions')).rows.map(r => r.question_id);
  assertEquals(scheduled.length, 14);
  const player = crypto.randomUUID();
  const r = await call(db, player, { action: 'endlessQuestions', count: 20 });
  assertEquals(r.body.bank, 6);
  assertEquals(new Set(r.body.questions.map(q => q.questionId)), new Set(ids.filter(id => !scheduled.includes(id))));
  // The answer check holds them back too: naming a daily prompt gets nothing, and nothing is stored.
  const { body: t } = await call(db, player, { action: 'today' });
  const [a] = await answersOf(db, t.prompts[0].questionId);
  for (const questionId of [t.prompts[0].questionId, scheduled.find(id => !t.prompts.some(p => p.questionId === id))]) {
    const tried = await call(db, player, { action: 'endlessSubmit', questionId, answer: a.canonical });
    assertEquals([tried.status, tried.body.error.code], [409, 'not_in_play']);
    assert(!JSON.stringify(tried.body).includes('finds'));
  }
  assertEquals(await stored(db, player), []);
  // A day that is over is asked again.
  await db.query(`update daily_challenges set day = day - 3`);
  assertEquals((await endlessPicks(db, { playerId: player, count: 20 })).bank, 20);
});

Deno.test('the questions of a Raid in progress are held back from everyone', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 10);
  const [ann, bob, cat] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const room = await createRoom(db, { hostId: ann, displayName: 'Ann' });
  await joinRoom(db, { code: room.code, playerId: bob, displayName: 'Bob' });
  // In the lobby nothing is chosen yet.
  assertEquals((await endlessPicks(db, { playerId: ann })).bank, 10);
  await startRaid(db, { roomId: room.roomId, playerId: ann });
  const raid = (await db.query('select question_id from raid_room_questions where room_id = $1', [room.roomId])).rows.map(r => r.question_id);
  assert(raid.length > 0 && raid.length < 10);
  // Its players, and anyone they pass a round's question to (the Raid's state names it).
  for (const p of [ann, bob, cat]) {
    const { questions, bank: size } = await endlessPicks(db, { playerId: p, count: 20 });
    assertEquals(size, 10 - raid.length);
    assertEquals(new Set(questions.map(q => q.questionId)), new Set(ids.filter(id => !raid.includes(id))));
    for (const questionId of raid) {
      const tried = await call(db, p, { action: 'endlessSubmit', questionId, answer: 'x' });
      assertEquals([tried.status, tried.body.error.code], [409, 'not_in_play']);
    }
    assertEquals(await stored(db, p), []);
  }
  // Once the Raid is over they are free again (dailies asked them all long ago).
  await db.query(`update raid_rooms set status = 'finished', finished_at = now() where id = $1`, [room.roomId]);
  assertEquals((await endlessPicks(db, { playerId: ann })).bank, 10);
});

Deno.test('a Raid question is played once its round has been revealed; a Raid that ends early leaves the rest out', async () => {
  const db = await createTestDb();
  // No daily has asked any of these: only the Raid can make them played.
  await bank(db, 10, { played: false });
  const [ann, bob, cat] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const room = await createRoom(db, { hostId: ann, displayName: 'Ann' });
  await joinRoom(db, { code: room.code, playerId: bob, displayName: 'Bob' });
  await startRaid(db, { roomId: room.roomId, playerId: ann });
  const raid = (await db.query('select question_id from raid_room_questions where room_id = $1 order by position', [room.roomId]))
    .rows.map(r => r.question_id);
  assert(raid.length >= 3, `a Raid of ${raid.length} questions`);
  const [first, second, ...rest] = raid;
  const tick = () => advance(db, { roomId: room.roomId, playerId: ann });
  // Moves the Raid's clocks an hour on: the round in play runs out, or its results have been up long enough.
  const later = () => db.query(
    `update raid_rounds set started_at = started_at - interval '1 hour', ends_at = ends_at - interval '1 hour',
            revealed_at = revealed_at - interval '1 hour', turn_started_at = turn_started_at - interval '1 hour' where room_id = $1`,
    [room.roomId]);
  const refused = async (p, questionId) => {
    const tried = await call(db, p, { action: 'endlessSubmit', questionId, answer: 'x' });
    assertEquals([tried.status, tried.body.error.code], [409, 'not_in_play']);
  };

  // The first round is played through to its reveal; while the Raid goes on it stays held back.
  await later();
  assertEquals((await tick()).round.phase, 'revealed');
  assertEquals((await endlessPicks(db, { playerId: cat })).bank, 0);
  await refused(cat, first);

  // The second round opens, and then everyone leaves before it is revealed: the Raid ends early.
  await later();
  const st = await tick();
  assertEquals([st.round.position, st.round.phase === 'revealed'], [2, false]);
  await leaveRoom(db, { roomId: room.roomId, playerId: bob });
  await leaveRoom(db, { roomId: room.roomId, playerId: ann });
  assertEquals((await db.query('select status::text from raid_rooms where id = $1', [room.roomId])).rows[0].status, 'abandoned');
  // The second round's question is still recorded as asked by the Raid (so the daily waits for
  // it), but no reveal showed its answers; the rounds that never opened were given back.
  const usage = async id => (await db.query(`select count(*)::int as n from question_usage where question_id = $1 and context = 'raid'`, [id])).rows[0].n;
  assertEquals([await usage(first), await usage(second), ...await Promise.all(rest.map(usage))], [1, 1, ...rest.map(() => 0)]);

  // Only the revealed round's question is part of an endless delve now, for its players and anyone else.
  for (const p of [ann, cat]) {
    const r = await endlessPicks(db, { playerId: p, count: 20 });
    assertEquals([r.bank, r.questions.map(q => q.questionId)], [1, [first]]);
    for (const questionId of [second, ...rest]) await refused(p, questionId);
  }
  assertEquals(await stored(db, cat), []);
  const ok = await call(db, cat, { action: 'endlessSubmit', questionId: first, answer: 'x' });
  assertEquals([ok.status, ok.body.result.outcome], [200, 'incorrect']);
});

Deno.test('of two live questions that ask the same thing, one is asked; a double of a ranked prompt is held back', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 9);
  // Approval refuses doubles, so these are linked by hand: 0 and 1 overlap, and so do 2 and 3.
  // Question 1 has more answers than 0; 2 and 3 have as many, and 2 is the older.
  const link = (a, b, kind) => db.query('insert into question_relations (question_id, related_id, kind, similarity) values ($1, $2, $3, 0.9)', [a, b, kind]);
  await link(ids[0], ids[1], 'overlap');
  await link(ids[3], ids[2], 'duplicate');
  await link(ids[4], ids[5], 'variant');
  await db.query('update accepted_answers set active = false where id = (select max(id) from accepted_answers where question_id = $1)', [ids[0]]);
  const player = crypto.randomUUID();
  const dealt = async () => {
    const r = await endlessPicks(db, { playerId: player, count: 20 });
    return [r.bank, new Set(r.questions.map(q => q.questionId))];
  };
  // A close variant is a different question, and both are asked.
  assertEquals(await dealt(), [7, new Set(ids.filter((_, i) => i !== 0 && i !== 3))]);
  // Question 0 is in today's daily: its double is held back with it, wherever the link starts.
  const today = await currentDay(db);
  const { rows: [c] } = await db.query(`insert into daily_challenges (day, status) values ($1, 'locked') returning id`, [today]);
  await db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}'), ($1, 2, $3, '{}')`, [c.id, ids[0], ids[2]]);
  assertEquals(await dealt(), [5, new Set(ids.slice(4))]);
  for (const questionId of [ids[1], ids[3]]) {
    const tried = await call(db, player, { action: 'endlessSubmit', questionId, answer: 'x' });
    assertEquals([tried.status, tried.body.error.code], [409, 'not_in_play']);
  }
  // A double that may not be asked yet (never played) keeps nothing out: question 6 overlaps a
  // newer one with more answers that no daily or Raid has asked, and is asked itself.
  const [newer] = await bank(db, 1, { played: false, from: 9 });
  await link(ids[6], newer, 'overlap');
  assertEquals(await dealt(), [5, new Set(ids.slice(4))]);
  await playedOn(db, newer, -1);
  assert((await answersOf(db, newer)).length >= (await answersOf(db, ids[6])).length);
  await db.query('update accepted_answers set active = false where id = (select max(id) from accepted_answers where question_id = $1)', [ids[6]]);
  assertEquals(await dealt(), [5, new Set([ids[4], ids[5], newer, ids[7], ids[8]])]);
});

// ----- answers -----

Deno.test('an endless answer is checked and scored on the server, as practice', async () => {
  const db = await createTestDb();
  await bank(db, 4);
  const player = crypto.randomUUID();
  const { body: { questions: [q1, q2, q3, q4] } } = await call(db, player, { action: 'endlessQuestions' });
  const a1 = await answersOf(db, q1.questionId);
  const relic = a1.find(a => a.provisional_tier === 3);
  const r = await call(db, player, { action: 'endlessSubmit', questionId: q1.questionId, answer: relic.canonical.toUpperCase() });
  assertEquals(r.status, 200);
  assertEquals(r.body.result, { outcome: 'correct', tier: 3, points: 100, display: relic.canonical, repeated: false });
  // The reveal: the day's three rarest answers, Relics first, without the player's own. This
  // question has three Relics, so they are the three, and the player found one of them.
  const day = await endlessFinds(db, q1.questionId);
  assertEquals(day.map(f => f.tier), [3, 3, 3]);
  assert(day.some(f => f.answer === relic.canonical));
  assertEquals(r.body.finds, day.filter(f => f.answer !== relic.canonical));
  assert(r.body.finds.every(f => a1.some(a => a.canonical === f.answer && a.provisional_tier === f.tier)));
  // Another way to write it, and a spelling slip, count as the answer.
  const a2 = await answersOf(db, q2.questionId);
  const alt = await call(db, player, { action: 'endlessSubmit', questionId: q2.questionId, answer: `alt ${a2[0].canonical}` });
  assertEquals([alt.body.result.outcome, alt.body.result.tier, alt.body.result.points, alt.body.result.display], ['correct', 0, 10, a2[0].canonical]);
  // A wrong answer and a burnt-out candle score nothing, and still show the finds.
  const wrong = await call(db, player, { action: 'endlessSubmit', questionId: q3.questionId, answer: 'not an answer' });
  assertEquals([wrong.body.result.outcome, wrong.body.result.points, wrong.body.result.display, wrong.body.finds.length], ['incorrect', 0, null, 3]);
  const late = await call(db, player, { action: 'endlessSubmit', questionId: q4.questionId });
  assertEquals([late.body.result.outcome, late.body.result.points, late.body.finds.map(f => f.tier)], ['timeout', 0, [3, 3, 3]]);
  // All of it is stored as practice, which rarity never counts (tests/rarity.test.js).
  assertEquals((await stored(db, player)).map(s => [s.context, s.outcome, s.points]),
    [['practice', 'correct', 100], ['practice', 'correct', 10], ['practice', 'incorrect', 0], ['practice', 'timeout', 0]]);
});

Deno.test('the reveal shows the same finds all day, at the tiers the answers score', async () => {
  const db = await createTestDb();
  const [id] = await bank(db, 1);
  const player = crypto.randomUUID();
  const finds = async () => (await call(db, player, { action: 'endlessSubmit', questionId: id, answer: 'nothing' })).body.finds;
  const first = await finds();
  assertEquals(await finds(), first);
  assertEquals(await finds(), first);
  // The latest rarity snapshot decides the tiers, as it does the points. Here it makes one
  // Copper answer the only Relic and every other answer Copper.
  const all = await answersOf(db, id);
  const star = all.find(a => a.provisional_tier === 0);
  const distribution = Object.fromEntries(all.map(a => [a.id, { tier: a.id === star.id ? 3 : 0 }]));
  await db.query(`insert into rarity_snapshots (question_id, distribution, total_players, method) values ($1, $2, 50, 'observed')`, [id, JSON.stringify(distribution)]);
  assertEquals(await finds(), [{ answer: star.canonical, tier: 3 }]);
  const own = await call(db, player, { action: 'endlessSubmit', questionId: id, answer: star.canonical });
  assertEquals([own.body.result.tier, own.body.result.points, own.body.finds], [3, 100, []]);
  await db.query('delete from rarity_snapshots where question_id = $1', [id]);
  // Typing one of the three shows the other two, never a fourth: answering again can't be used
  // to see more of the question's rarest answers.
  const three = await finds();
  assertEquals(three.length, 3);
  const mine = await call(db, crypto.randomUUID(), { action: 'endlessSubmit', questionId: id, answer: three[1].answer });
  assertEquals([mine.body.result.outcome, mine.body.finds], ['correct', [three[0], three[2]]]);
  // An answer that has been switched off is never shown.
  await db.query('update accepted_answers set active = false where id = $1', [star.id]);
  assertEquals((await finds()).some(f => f.answer === star.canonical), false);
});

Deno.test('an answer sent again after a lost reply is stored once', async () => {
  const db = await createTestDb();
  const [id] = await bank(db, 1);
  const [right] = await answersOf(db, id);
  const player = crypto.randomUUID();
  const send = answer => call(db, player, { action: 'endlessSubmit', questionId: id, answer });
  const first = await send(right.canonical);
  assertEquals([first.status, first.body.result.repeated], [200, false]);
  // The same text again, and with the spaces the answer check cleans away: the first result.
  for (const again of [await send(right.canonical), await send(`  ${right.canonical} `)]) {
    assertEquals(again.body.result, { ...first.body.result, repeated: true });
    assertEquals(again.body.finds, first.body.finds);
  }
  assertEquals((await stored(db, player)).length, 1);
  // A burnt-out candle sent twice is one too; a different answer is another answer.
  await send(''); await send('');
  await send('something else');
  assertEquals((await stored(db, player)).map(r => r.outcome), ['correct', 'timeout', 'incorrect']);
  // After answering another question, the same answer is a new one: the question has come
  // round again. So is one sent more than ten minutes after the first.
  await send(right.canonical);
  assertEquals((await stored(db, player)).length, 4);
  const [other] = await bank(db, 1, { from: 1 });
  await call(db, player, { action: 'endlessSubmit', questionId: other, answer: 'x' });
  assertEquals((await send(right.canonical)).body.result.repeated, false);
  await db.query(`update player_submissions set submitted_at = submitted_at - interval '11 minutes' where player_id = $1`, [player]);
  assertEquals((await send(right.canonical)).body.result.repeated, false);
  assertEquals((await stored(db, player)).filter(r => r.question_id === id).length, 6);
  // Another player's answer is their own.
  assertEquals((await call(db, crypto.randomUUID(), { action: 'endlessSubmit', questionId: id, answer: right.canonical })).body.result.repeated, false);
});

Deno.test('bad requests and signed-out players are refused', async () => {
  const db = await createTestDb();
  const [id] = await bank(db, 1);
  const p = crypto.randomUUID();
  assertEquals((await call(db, null, { action: 'endlessQuestions' })).status, 401);
  assertEquals((await call(db, null, { action: 'endlessSubmit', questionId: id, answer: 'x' })).status, 401);
  for (const body of [
    { action: 'endlessQuestions', count: 'ten' }, { action: 'endlessQuestions', count: 2.5 },
    { action: 'endlessQuestions', holding: 'all' }, { action: 'endlessQuestions', seen: [1, 2] }, { action: 'endlessQuestions', seen: 'x' },
    { action: 'endlessSubmit' }, { action: 'endlessSubmit', questionId: 'nope', answer: 'x' }, { action: 'endlessSubmit', questionId: id, answer: 42 },
    { action: 'endlessSubmit', questionId: id, answer: 'x'.repeat(81) },
  ]) {
    const r = await call(db, p, body);
    assertEquals(r.status, 400, JSON.stringify(body));
  }
  assertEquals(await stored(db, p), []);
});

// ----- limits -----

Deno.test('the endless delve has its own request limit, apart from the daily delve\'s', async () => {
  const db = await createTestDb();
  // The migration sets it; without the setting the built-in default is the same.
  assertEquals((await db.query(`select value->'endless_per_window' as n from scoring_config where key = 'limits'`)).rows[0].n, 40);
  const [id] = await bank(db, 1);
  await db.query(`update scoring_config set value = value || '{"endless_per_window": 3, "daily_per_window": 2}' where key = 'limits'`);
  const p = crypto.randomUUID();
  assertEquals((await call(db, p, { action: 'endlessQuestions' })).status, 200);
  assertEquals((await call(db, p, { action: 'endlessSubmit', questionId: id, answer: 'x' })).status, 200);
  assertEquals((await call(db, p, { action: 'endlessSubmit', questionId: id, answer: 'y' })).status, 200);
  // Over the limit: both actions are refused, and the answer is neither checked nor stored.
  const over = await call(db, p, { action: 'endlessSubmit', questionId: id, answer: 'z' });
  assertEquals([over.status, over.body.error.code], [429, 'rate_limited']);
  assert(over.body.error.retryAfter >= 1 && over.body.error.retryAfter <= 60);
  assertEquals((await call(db, p, { action: 'endlessQuestions' })).status, 429);
  assertEquals((await stored(db, p)).length, 2);
  // The daily delve and "Delete my data" still get through, on the daily's own allowance.
  assertEquals((await call(db, p, { action: 'today' })).status, 200);
  assertEquals((await call(db, p, { action: 'today' })).status, 200);
  assertEquals((await call(db, p, { action: 'today' })).status, 429);
  // And the other way round: a player over the daily limit can still delve endlessly.
  const q = crypto.randomUUID();
  for (let i = 0; i < 3; i++) await call(db, q, { action: 'today' });
  assertEquals((await call(db, q, { action: 'today' })).status, 429);
  assertEquals((await call(db, q, { action: 'endlessQuestions' })).status, 200);
  // A new window starts afresh.
  await db.query(`update rate_limits set window_start = window_start - interval '1 minute'`);
  assertEquals((await call(db, p, { action: 'endlessSubmit', questionId: id, answer: 'z' })).status, 200);
});

Deno.test('without the setting, the endless limit is 40 requests a minute', async () => {
  const db = await createTestDb();
  await bank(db, 1);
  await db.query(`update scoring_config set value = value - 'endless_per_window' where key = 'limits'`);
  const p = crypto.randomUUID();
  const res = [];
  for (let i = 0; i < 42; i++) res.push((await call(db, p, { action: 'endlessQuestions', count: 1 })).status);
  assertEquals([res.filter(s => s === 200).length, res.slice(40)], [40, [429, 429]]);
});
