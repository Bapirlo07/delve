// The daily server function: today's prompts without answers, server-checked answers, resuming.
import { assert, assertEquals } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';
import { scheduleDay, lockDue, currentDay, addDays } from '../engine/scheduler.js';
import { handleDaily, dayNumber } from '../engine/daily-api.js';

const CATS = ['geography', 'science', 'history', 'sport', 'entertainment', 'computing', 'nature', 'general-knowledge'];
const WORDS = ['river', 'mountain', 'island', 'desert', 'planet', 'element', 'emperor', 'battle', 'stadium', 'trophy'];

async function setup({ lock = true } = {}) {
  const db = await createTestDb();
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
  assert(r.body.finds.length > 0 && r.body.finds.length <= 3);
  assert(!r.body.finds.some(f => f.answer === relic.canonical), 'the player\'s own answer is shown as a rarest find');
  assert(r.body.finds.every(f => f.tier >= 2));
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
