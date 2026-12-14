// The daily server function: today's prompts without answers, server-checked answers, resuming,
// and the day's rarest answers kept until the day is over.
import { assert, assertEquals } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';
import { scheduleDay, lockDue, currentDay, addDays } from '../engine/scheduler.js';
import { handleDaily, dayNumber } from '../engine/daily-api.js';

const CATS = ['geography', 'science', 'history', 'sport', 'entertainment', 'computing', 'nature', 'general-knowledge'];
const WORDS = ['river', 'mountain', 'island', 'desert', 'planet', 'element', 'emperor', 'battle', 'stadium', 'trophy'];

// The database's clock, set by a test: every query's now(), and so the server's challenge day,
// reads this time instead of the real one. (Column defaults keep the real time; nothing here
// depends on them.) The game's clock never comes into it: the server only uses its own.
async function setClock(db, iso) {
  await db.exec(`create schema if not exists testclock;
    create or replace function testclock.now() returns timestamptz language sql stable as
      $$ select coalesce(nullif(current_setting('test.now', true), '')::timestamptz, pg_catalog.now()) $$;`);
  await db.query(`select set_config('search_path', 'testclock, public, pg_catalog', false)`);
  await db.query(`select set_config('test.now', $1, false)`, [iso]);
}

async function setup({ lock = true, at = null } = {}) {
  const db = await createTestDb();
  if (at) await setClock(db, at);
  for (let i = 0; i < 10; i++) {
    const w = WORDS[i];
    const answers = Array.from({ length: 12 }, (_, k) => ({ canonical: `${w} ${k}`, provisionalTier: k % 4, aliases: [`alt ${w} ${k}`] }));
    const q = await createQuestion(db, { text: `Name a famous ${w}`, category: CATS[i % 8], difficulty: (i % 3) + 1, answers });
    await setStatus(db, q.id, 'reviewing');
    await approveQuestion(db, q.id);
  }
  const today = await currentDay(db);
  await scheduleDay(db, today);
  if (lock) await lockDue(db);
  return { db, today, player: crypto.randomUUID() };
}

const call = (s, body, player = s.player) => handleDaily(s.db, player, body);
const answersOf = async (db, questionId) =>
  (await db.query('select canonical, provisional_tier from accepted_answers where question_id = $1 order by id', [questionId])).rows;

Deno.test('today: the locked challenge\'s seven prompts, without any answers', async () => {
  const s = await setup();
  const r = await call(s, { action: 'today' });
  assertEquals(r.status, 200);
  assertEquals([r.body.available, r.body.day, r.body.number, r.body.prompts.length], [true, s.today, dayNumber(s.today), 7]);
  assertEquals(r.body.answered, []);
  const text = JSON.stringify(r.body);
  for (const p of r.body.prompts) {
    for (const a of await answersOf(s.db, p.questionId)) assert(!text.includes(a.canonical), `answer "${a.canonical}" was sent before answering`);
  }
});

Deno.test('today: no challenge, or one not locked yet, means play offline', async () => {
  const none = await createTestDb();
  const r = await handleDaily(none, crypto.randomUUID(), { action: 'today' });
  assertEquals([r.status, r.body.available], [200, false]);
  const unlocked = await setup({ lock: false });
  assertEquals((await call(unlocked, { action: 'today' })).body.available, false);
});

Deno.test('submit: the server checks and scores the answer, spellings included', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  const [p1, p2] = t.prompts;
  const a1 = await answersOf(s.db, p1.questionId);
  const relic = a1.find(a => a.provisional_tier === 3);
  const r = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p1.questionId, answer: relic.canonical.toUpperCase() });
  assertEquals([r.status, r.body.result.outcome, r.body.result.tier, r.body.result.points, r.body.result.display], [200, 'correct', 3, 100, relic.canonical]);
  const a2 = await answersOf(s.db, p2.questionId);
  const alt = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p2.questionId, answer: `alt ${a2[0].canonical}` });
  assertEquals([alt.body.result.outcome, alt.body.result.display], ['correct', a2[0].canonical]);
});

Deno.test('submit: wrong answers and running out of time score nothing', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  const wrong = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: t.prompts[0].questionId, answer: 'not an answer' });
  assertEquals([wrong.body.result.outcome, wrong.body.result.points], ['incorrect', 0]);
  const late = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: t.prompts[1].questionId, answer: '' });
  assertEquals([late.body.result.outcome, late.body.result.points], ['timeout', 0]);
});

Deno.test('a second answer to a prompt changes nothing; the first one comes back', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  const q = t.prompts[0].questionId;
  const [first] = await answersOf(s.db, q);
  const one = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: q, answer: first.canonical });
  const two = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: q, answer: 'something else' });
  assertEquals(two.body.result, { ...one.body.result, repeated: true });
});

Deno.test('a player who comes back sees what they already answered', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  const [a] = await answersOf(s.db, t.prompts[0].questionId);
  await call(s, { action: 'submit', challengeId: t.challengeId, questionId: t.prompts[0].questionId, answer: a.canonical });
  await call(s, { action: 'submit', challengeId: t.challengeId, questionId: t.prompts[1].questionId, answer: '' });
  const again = (await call(s, { action: 'today' })).body.answered;
  assertEquals(again.map(x => [x.questionId, x.outcome]), [[t.prompts[0].questionId, 'correct'], [t.prompts[1].questionId, 'timeout']]);
  assertEquals(again[0].display, a.canonical);
  // Another player starts fresh.
  assertEquals((await call(s, { action: 'today' }, crypto.randomUUID())).body.answered, []);
});

Deno.test('only today\'s prompts can be answered', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  const { rows: [other] } = await s.db.query(
    'select id from questions where id <> all($1::uuid[]) limit 1', [`{${t.prompts.map(p => p.questionId).join(',')}}`]);
  const off = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: other.id, answer: 'x' });
  assertEquals([off.status, off.body.error.code], [409, 'wrong_question']);
  // Yesterday's challenge is closed.
  const y = await scheduleDay(s.db, addDays(s.today, -1));
  await lockDue(s.db, { through: addDays(s.today, 1) });
  const { rows: [yq] } = await s.db.query('select question_id from daily_challenge_questions where challenge_id = $1 limit 1', [y.challengeId]);
  const old = await call(s, { action: 'submit', challengeId: y.challengeId, questionId: yq.question_id, answer: 'x' });
  assertEquals([old.status, old.body.error.code], [409, 'challenge_closed']);
});

Deno.test('bad requests and signed-out players are refused', async () => {
  const s = await setup();
  assertEquals((await call(s, { action: 'today' }, null)).status, 401);
  assertEquals((await call(s, { action: 'nope' })).body.error.code, 'unknown_action');
  assertEquals((await call(s, null)).body.error.code, 'bad_request');
  assertEquals((await call(s, { action: 'submit', challengeId: 'x', questionId: crypto.randomUUID() })).status, 400);
  assertEquals((await call(s, { action: 'submit', challengeId: 1, questionId: 'nope' })).status, 400);
  assertEquals((await call(s, { action: 'submit', challengeId: 1, questionId: crypto.randomUUID(), answer: 42 })).status, 400);
});

Deno.test('the daily function has its own rate limit', async () => {
  const s = await setup();
  await s.db.query(`update scoring_config set value = value || '{"daily_per_window": 2}' where key = 'limits'`);
  assertEquals((await call(s, { action: 'today' })).status, 200);
  assertEquals((await call(s, { action: 'today' })).status, 200);
  assertEquals((await call(s, { action: 'today' })).status, 429);
});

// ---------------------------------------------------------------- the day's rarest answers (O1)

// Every answer the body names other than the player's own: none may be sent while the day is open.
async function otherAnswersIn(db, body, questionId, own = null) {
  const text = JSON.stringify(body);
  return (await answersOf(db, questionId)).map(a => a.canonical).filter(a => a !== own && text.includes(a));
}
const DAY = '2026-12-14';
const NEXT = '2026-12-15';

Deno.test('submit: no rarest answers while the day is open, whatever the answer', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  const [p1, p2, p3] = t.prompts;
  const relic = (await answersOf(s.db, p1.questionId)).find(a => a.provisional_tier === 3);
  const hit = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p1.questionId, answer: relic.canonical });
  const miss = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p2.questionId, answer: 'not an answer' });
  const out = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p3.questionId, answer: '' });
  // The game sends an answer again when the first reply was lost: still nothing.
  const again = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p1.questionId, answer: relic.canonical });
  for (const [r, q, own] of [[hit, p1, relic.canonical], [miss, p2], [out, p3], [again, p1, relic.canonical]]) {
    assertEquals(r.status, 200);
    assertEquals([r.body.finds, r.body.findsLater], [[], true]);
    assertEquals(await otherAnswersIn(s.db, r.body, q.questionId, own), [], 'an answer of the open day was sent');
  }
  // Scoring is as it was.
  assertEquals([hit.body.result.outcome, hit.body.result.tier, hit.body.result.points, hit.body.result.repeated], ['correct', 3, 100, false]);
  assertEquals([miss.body.result.outcome, miss.body.result.points, out.body.result.outcome], ['incorrect', 0, 'timeout']);
  assertEquals([again.body.result.points, again.body.result.repeated], [100, true]);
});

Deno.test('submit: an older game gets the reply it knows, with an empty list it already handles', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  const r = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: t.prompts[0].questionId, answer: 'x' });
  // js/game.js before this change read result and finds (finds as a list, else none) and showed
  // the verdict alone when the list was empty.
  assertEquals(Object.keys(r.body.result).sort(), ['display', 'outcome', 'points', 'repeated', 'tier']);
  assert(Array.isArray(r.body.finds) && r.body.finds.length === 0);
});

Deno.test('submit: nothing in the request brings the rarest answers forward', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  const q = t.prompts[0].questionId;
  const extra = {
    reveal_finds: 'immediate', reveal: true, findsLater: false, finds: [{ answer: 'x', tier: 3 }],
    now: '2099-01-01T00:00:00Z', time: 4102444800000, day: '2099-01-01', closed: true, status: 'closed',
  };
  const r = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: q, answer: 'x', ...extra });
  assertEquals([r.status, r.body.finds, r.body.findsLater], [200, [], true]);
  assertEquals(await otherAnswersIn(s.db, r.body, q), []);
  // Asking for the day's answers some other way: today's challenge id or day, or a later day.
  for (const body of [
    { action: 'rarest', day: s.today }, { action: 'rarest', day: addDays(s.today, 1) }, { action: 'rarest', day: '9999-12-31' },
    { action: 'rarest', day: s.today, challengeId: t.challengeId }, { action: 'rarest', day: s.today, now: '2099-01-01T00:00:00Z' },
  ]) {
    const no = await call(s, body);
    assertEquals([no.status, no.body.error.code], [409, 'not_over'], JSON.stringify(body));
  }
  // Without a day it is always yesterday, whatever else is sent; there was none here.
  const y = await call(s, { action: 'rarest', challengeId: t.challengeId, now: '2099-01-01T00:00:00Z', day: null });
  assertEquals([y.status, y.body.error.code], [404, 'not_found']);
  // Days that aren't dates, or are written some other way, are refused outright.
  for (const day of [`${s.today}T23:59:59Z`, '2026-02-30', '2026-13-01', '14/12/2026', '20261214', ' 2026-12-14', '', 20261214, true, {}, [s.today]]) {
    const bad = await call(s, { action: 'rarest', day });
    assertEquals([bad.status, bad.body.error.code], [400, 'bad_request'], JSON.stringify(day));
  }
});

Deno.test('the rarest answers come when the day is over, by the server\'s clock (UTC)', async () => {
  const s = await setup({ at: `${DAY}T12:00:00Z` });
  assertEquals(s.today, DAY);
  const { body: t } = await call(s, { action: 'today' });
  const [p1, p2] = t.prompts;
  const answers = await answersOf(s.db, p1.questionId);
  const relic = answers.find(a => a.provisional_tier === 3);

  // A moment before midnight: the answer counts, and its rarest answers wait.
  await setClock(s.db, `${DAY}T23:59:59.999Z`);
  const last = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p1.questionId, answer: relic.canonical });
  assertEquals([last.status, last.body.result.points, last.body.finds, last.body.findsLater], [200, 100, [], true]);
  const early = await call(s, { action: 'rarest', day: DAY });
  assertEquals([early.status, early.body.error.code], [409, 'not_over']);

  // Midnight: the day is over. No more answers, and its rarest answers are there.
  await setClock(s.db, `${NEXT}T00:00:00.000Z`);
  const late = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p2.questionId, answer: 'x' });
  assertEquals([late.status, late.body.error.code, late.body.finds], [409, 'challenge_closed', undefined]);
  const y = await call(s, { action: 'rarest' });
  assertEquals([y.status, y.body.day, y.body.number, y.body.prompts.length], [200, DAY, dayNumber(DAY), 7]);
  assertEquals(y.body.prompts.map(p => p.text), t.prompts.map(p => p.text));
  for (const p of y.body.prompts) {
    assert(p.finds.length > 0 && p.finds.length <= 3);
    assert(p.finds.every(f => f.tier >= 2 && typeof f.answer === 'string' && Object.keys(f).sort().join() === 'answer,mine,tier'));
  }
  // The same three for everyone, and the player's own answer is marked when it is one of them.
  const first = y.body.prompts[0];
  assertEquals(first.yours, { display: relic.canonical, outcome: 'correct', tier: 3, points: 100 });
  assertEquals(first.finds.filter(f => f.mine).map(f => f.answer), first.finds.some(f => f.answer === relic.canonical) ? [relic.canonical] : []);
  assertEquals(y.body.prompts[1].yours, null, 'the answer after midnight was never taken');
  // Named, the same day; the new day is still open.
  assertEquals((await call(s, { action: 'rarest', day: DAY })).body, y.body);
  assertEquals((await call(s, { action: 'rarest', day: NEXT })).body.error.code, 'not_over');
});

Deno.test('with a later reset hour, the day ends at that hour (UTC)', async () => {
  const s = await setup({ at: `${DAY}T12:00:00Z` });
  await s.db.query(`update scoring_config set value = value || '{"reset_utc_hour": 3}' where key = 'daily'`);
  assertEquals(await currentDay(s.db), DAY);
  await setClock(s.db, `${NEXT}T02:59:59.999Z`);
  assertEquals((await call(s, { action: 'rarest', day: DAY })).body.error.code, 'not_over');
  assertEquals((await call(s, { action: 'rarest' })).body.error.code, 'not_found', 'yesterday, by the reset hour, had no delve');
  await setClock(s.db, `${NEXT}T03:00:00Z`);
  const y = await call(s, { action: 'rarest' });
  assertEquals([y.status, y.body.day], [200, DAY]);
});

Deno.test('the server\'s day is the only one: the device\'s clock and time zone play no part', async () => {
  // Late evening in the Americas is already the next UTC day: the day is over then, not later.
  const s = await setup({ at: `${DAY}T12:00:00Z` });
  await setClock(s.db, '2026-12-14T20:30:00-05:00'); // 01:30 UTC on the 15th
  assertEquals((await call(s, { action: 'rarest' })).body.day, DAY);
  // Early morning further east is still the 14th in UTC: not over yet.
  await setClock(s.db, '2026-12-15T08:59:00+09:00'); // 23:59 UTC on the 14th
  assertEquals((await call(s, { action: 'rarest', day: DAY })).body.error.code, 'not_over');
});

Deno.test('a closed day shows each player only their own answers', async () => {
  const s = await setup({ at: `${DAY}T12:00:00Z` });
  const { body: t } = await call(s, { action: 'today' });
  const other = crypto.randomUUID();
  await call(s, { action: 'submit', challengeId: t.challengeId, questionId: t.prompts[0].questionId, answer: 'a very private guess' });
  for (const p of t.prompts.slice(1)) {
    const [a] = await answersOf(s.db, p.questionId);
    await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p.questionId, answer: a.canonical });
  }
  await setClock(s.db, `${NEXT}T00:00:01Z`);
  const mine = await call(s, { action: 'rarest' });
  assertEquals(mine.body.prompts[0].yours, { display: 'a very private guess', outcome: 'incorrect', tier: null, points: 0 });
  assert(mine.body.prompts.every(p => p.yours));
  const theirs = await call(s, { action: 'rarest' }, other);
  assertEquals(theirs.status, 200);
  assert(theirs.body.prompts.every(p => p.yours === null && p.finds.every(f => !f.mine)));
  assert(!JSON.stringify(theirs.body).includes('a very private guess'));
});

Deno.test('reopening the day: today sends only the player\'s own answers, never the rarest', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  for (const p of t.prompts) {
    const [a] = await answersOf(s.db, p.questionId);
    await call(s, { action: 'submit', challengeId: t.challengeId, questionId: p.questionId, answer: a.canonical });
  }
  const again = await call(s, { action: 'today' });
  assertEquals(again.body.answered.length, 7);
  assertEquals(again.body.finds, undefined);
  for (const p of t.prompts) {
    const own = again.body.answered.find(a => a.questionId === p.questionId).display;
    assertEquals(await otherAnswersIn(s.db, again.body, p.questionId, own), []);
  }
});

Deno.test('a day that was never played has no rarest answers to show', async () => {
  const s = await setup({ at: `${DAY}T12:00:00Z` });
  // Scheduled but never locked: it was never played.
  await scheduleDay(s.db, addDays(DAY, -1));
  await s.db.query(`update daily_challenges set status = 'scheduled' where day = $1`, [addDays(DAY, -1)]);
  assertEquals((await call(s, { action: 'rarest' })).body.error.code, 'not_found');
  assertEquals((await call(s, { action: 'rarest', day: '2020-01-01' })).body.error.code, 'not_found');
});

Deno.test('the old reveal comes back only when the setting says exactly so', async () => {
  const s = await setup();
  const { body: t } = await call(s, { action: 'today' });
  const relic = (await answersOf(s.db, t.prompts[0].questionId)).find(a => a.provisional_tier === 3);
  const setTo = v => s.db.query(`update scoring_config set value = jsonb_set(value, '{reveal_finds}', $1::jsonb) where key = 'daily'`, [JSON.stringify(v)]);
  for (const v of ['IMMEDIATE', ' immediate', 'now', true, 1, null, 'after_close']) {
    await setTo(v);
    const r = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: t.prompts[0].questionId, answer: relic.canonical });
    assertEquals([r.body.finds, r.body.findsLater], [[], true], JSON.stringify(v));
  }
  await setTo('immediate');
  const r = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: t.prompts[1].questionId, answer: 'x' });
  assert(r.body.finds.length > 0 && r.body.finds.length <= 3);
  assert(r.body.finds.every(f => f.tier >= 2 && Object.keys(f).sort().join() === 'answer,tier'), 'answer ids stay on the server');
  assertEquals(r.body.findsLater, undefined);
  // Even then, the player's own answer is not shown back as a rarest find.
  const own = await call(s, { action: 'submit', challengeId: t.challengeId, questionId: t.prompts[2].questionId,
    answer: (await answersOf(s.db, t.prompts[2].questionId)).find(a => a.provisional_tier === 3).canonical });
  assert(!own.body.finds.some(f => f.answer === own.body.result.display));
});

Deno.test('asking for a closed day counts toward the daily request limit', async () => {
  const s = await setup();
  await s.db.query(`update scoring_config set value = value || '{"daily_per_window": 1}' where key = 'limits'`);
  assertEquals((await call(s, { action: 'rarest' })).status, 404);
  assertEquals((await call(s, { action: 'rarest' })).status, 429);
});
