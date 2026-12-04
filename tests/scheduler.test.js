import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';
import { submitAnswer } from '../engine/validate.js';
import { indexFromTiers, lookup } from '../engine/match.js';
import {
  selectQuestions, scheduleDay, scheduleAhead, lockDue, getDailyChallenge, challengeToDailyFile, practicePicks,
  currentDay, addDays, SchedulerError, syncDailyFiles,
} from '../engine/scheduler.js';

const CATS = ['geography', 'science', 'history', 'sport', 'entertainment', 'computing', 'nature', 'general-knowledge'];
const WORDS = ['river', 'mountain', 'island', 'desert', 'planet', 'element', 'emperor', 'battle', 'stadium', 'trophy', 'film', 'album',
  'language', 'browser', 'mammal', 'bird', 'fruit', 'gemstone', 'instrument', 'dance', 'cheese', 'bridge', 'volcano', 'treaty',
  'opera', 'compiler', 'insect', 'spice', 'castle', 'comet', 'tribe', 'glacier', 'canyon', 'galaxy', 'dynasty', 'sculpture'];

// Creates n approved questions spread over categories and difficulties, with distinct wording
// and answers, so none of them are related.
async function bank(db, n, { approve = true } = {}) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const w = WORDS[i];
    const answers = Array.from({ length: 8 }, (_, k) => ({ canonical: `${w} ${k} ${i}`, provisionalTier: k % 4 }));
    const q = await createQuestion(db, { text: `Name a famous ${w}`, category: CATS[i % CATS.length], difficulty: (i % 3) + 1, answers });
    if (approve) { await setStatus(db, q.id, 'reviewing'); await approveQuestion(db, q.id); }
    ids.push(q.id);
  }
  return ids;
}

const cand = (id, category, difficulty, extra = {}) => ({ id, category, difficulty, uses: [], related: [], ...extra });
const CFG = { questions: 7, cooldown_days: 30, max_per_category: 2, difficulty_mix: [2, 3, 2], variant_cooldown_days: 14 };

Deno.test('a day has seven different questions with the configured difficulty mix and category limit', () => {
  const candidates = Array.from({ length: 24 }, (_, i) => cand(`q${i}`, CATS[i % 4], (i % 3) + 1));
  const { ids, relaxed } = selectQuestions({ day: '2027-03-01', candidates, usage: new Map(), cfg: CFG });
  assertEquals(ids.length, 7);
  assertEquals(new Set(ids).size, 7);
  assertEquals(relaxed, []);
  const picked = ids.map(id => candidates.find(c => c.id === id));
  assertEquals([1, 2, 3].map(d => picked.filter(c => c.difficulty === d).length), [2, 3, 2]);
  for (const c of CATS.slice(0, 4)) assert(picked.filter(p => p.category === c).length <= 2);
});

Deno.test('the same inputs always give the same day', () => {
  const candidates = Array.from({ length: 30 }, (_, i) => cand(`q${i}`, CATS[i % 8], (i % 3) + 1));
  const a = selectQuestions({ day: '2027-03-01', candidates, usage: new Map(), cfg: CFG });
  const b = selectQuestions({ day: '2027-03-01', candidates: [...candidates].reverse(), usage: new Map(), cfg: CFG });
  assertEquals(a.ids, b.ids);
  const other = selectQuestions({ day: '2027-03-02', candidates, usage: new Map(), cfg: CFG });
  assert(other.ids.join() !== a.ids.join());
});

Deno.test('questions used within the cooldown are skipped, and unused ones come first', () => {
  const candidates = Array.from({ length: 16 }, (_, i) => cand(`q${i}`, CATS[i % 8], (i % 3) + 1));
  candidates[0].uses = ['2027-02-20'];
  candidates[1].uses = ['2027-03-25'];
  candidates[2].uses = ['2026-12-01'];
  const { ids } = selectQuestions({ day: '2027-03-01', candidates, usage: new Map(), cfg: CFG });
  assert(!ids.includes('q0'), 'used 9 days before');
  assert(!ids.includes('q1'), 'already scheduled 24 days after');
  assert(!ids.includes('q2'), 'used long ago, so fresh ones go first');
});

Deno.test('overlapping questions never share a day; recent variants wait', () => {
  const candidates = Array.from({ length: 20 }, (_, i) => cand(`q${i}`, CATS[i % 8], (i % 3) + 1));
  for (let i = 0; i < 20; i += 2) {
    candidates[i].related = [{ id: `q${i + 1}`, kind: 'overlap' }];
    candidates[i + 1].related = [{ id: `q${i}`, kind: 'overlap' }];
  }
  const { ids } = selectQuestions({ day: '2027-03-01', candidates, usage: new Map(), cfg: CFG });
  for (let i = 0; i < 20; i += 2) assert(!(ids.includes(`q${i}`) && ids.includes(`q${i + 1}`)));

  const fresh = Array.from({ length: 16 }, (_, i) => cand(`v${i}`, CATS[i % 8], (i % 3) + 1));
  fresh[0].related = [{ id: 'old', kind: 'variant' }];
  const usage = new Map([['old', ['2027-02-25']]]);
  assert(!selectQuestions({ day: '2027-03-01', candidates: fresh, usage, cfg: CFG }).ids.includes('v0'));
});

Deno.test('categories used yesterday are picked last', () => {
  const candidates = Array.from({ length: 16 }, (_, i) => cand(`q${i}`, CATS[i % 8], (i % 3) + 1));
  const { ids } = selectQuestions({ day: '2027-03-01', candidates, usage: new Map(), yesterday: ['geography', 'science'], cfg: { ...CFG, difficulty_mix: [0, 0, 0] } });
  const cats = ids.map(id => candidates.find(c => c.id === id).category);
  assert(!cats.includes('geography') && !cats.includes('science'));
});

Deno.test('rules relax one at a time when the bank is small, and the day records it', () => {
  // Only two categories and one difficulty: the mix and the category limit can't both hold.
  const candidates = Array.from({ length: 8 }, (_, i) => cand(`q${i}`, CATS[i % 2], 2));
  const { ids, relaxed } = selectQuestions({ day: '2027-03-01', candidates, usage: new Map(), cfg: CFG });
  assertEquals(ids.length, 7);
  assertEquals(relaxed, ['difficulty_mix', 'category_limit']);
  // Everything used recently: the cooldown is the last rule to give.
  const used = Array.from({ length: 7 }, (_, i) => cand(`u${i}`, CATS[i], (i % 3) + 1, { uses: ['2027-02-27'] }));
  assertEquals(selectQuestions({ day: '2027-03-01', candidates: used, usage: new Map(), cfg: CFG }).relaxed.at(-1), 'cooldown');
});

Deno.test('too few approved questions: no day is made, with a clear reason', () => {
  const candidates = Array.from({ length: 5 }, (_, i) => cand(`q${i}`, CATS[i], 1));
  const e = (() => { try { selectQuestions({ day: '2027-03-01', candidates, usage: new Map(), cfg: CFG }); } catch (err) { return err; } })();
  assert(e instanceof SchedulerError);
  assertEquals(e.code, 'not_enough_questions');
});

Deno.test('scheduling creates the day once, records usage and publishes the questions', async () => {
  const db = await createTestDb();
  await bank(db, 16);
  const day = await currentDay(db);
  const a = await scheduleDay(db, day);
  assertEquals(a.created, true);
  assertEquals(a.questions.length, 7);
  const again = await scheduleDay(db, day);
  assertEquals([again.created, again.challengeId], [false, a.challengeId]);
  const { rows } = await db.query(`select q.status, q.times_used, to_char(q.last_used_on, 'YYYY-MM-DD') as last from questions q
    join daily_challenge_questions dq on dq.question_id = q.id where dq.challenge_id = $1`, [a.challengeId]);
  assert(rows.every(r => r.status === 'published' && r.times_used === 1 && r.last === day));
  const usage = await db.query(`select count(*)::int n from question_usage where challenge_id = $1`, [a.challengeId]);
  assertEquals(usage.rows[0].n, 7);
});

Deno.test('unapproved questions are never scheduled, even when that means no day', async () => {
  const db = await createTestDb();
  await bank(db, 5);
  await bank(db, 10, { approve: false }).catch(() => {});
  await assertRejects(() => scheduleDay(db, '2027-03-01'), SchedulerError, 'Approve more questions');
  assertEquals((await db.query('select count(*)::int n from daily_challenges')).rows[0].n, 0);
});

Deno.test('days ahead respect the cooldown between each other', async () => {
  const db = await createTestDb();
  await bank(db, 30);
  const days = await scheduleAhead(db, { from: '2027-03-01' });
  assertEquals(days.map(d => d.day), ['2027-03-01', '2027-03-02', '2027-03-03', '2027-03-04']);
  const all = days.flatMap(d => d.questions);
  assertEquals(new Set(all).size, 28);
});

Deno.test('every player gets the same challenge, and it shows prompts but no answers', async () => {
  const db = await createTestDb();
  await bank(db, 16);
  const day = await currentDay(db);
  await scheduleDay(db, day);
  const a = await getDailyChallenge(db, day);
  const b = await getDailyChallenge(db, day);
  assertEquals(a, b);
  assertEquals(a.prompts.length, 7);
  assert(!JSON.stringify(a).includes(' 0 '), 'no answer text');
});

Deno.test('scoring is locked through tomorrow, and the daily file matches the locked tiers', async () => {
  const db = await createTestDb();
  await bank(db, 30);
  const today = await currentDay(db);
  await scheduleAhead(db, { from: today });
  assertEquals(await lockDue(db), [today, addDays(today, 1)]);
  await assertRejects(() => challengeToDailyFile(db, addDays(today, 2)), SchedulerError, 'locked');
  const file = await challengeToDailyFile(db, today);
  assertEquals(file.prompts.length, 7);
  // The game can play it: an answer from the file matches, and it's the same tier the server scores.
  const first = (await getDailyChallenge(db, today)).prompts[0];
  const prompt = file.prompts[0];
  const name = prompt.t.find(x => x).split(',')[0].split('|')[0];
  const hit = lookup(indexFromTiers(prompt.t), name).entry;
  const r = await submitAnswer(db, { questionId: first.questionId, playerId: crypto.randomUUID(), context: 'daily', challengeId: (await getDailyChallenge(db, today)).challengeId, raw: name });
  assertEquals([r.outcome, r.tier], ['correct', hit.tier]);
});

Deno.test('practice picks questions the player has not seen first', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 10);
  const player = crypto.randomUUID();
  for (const id of ids.slice(0, 7)) {
    await submitAnswer(db, { questionId: id, playerId: player, context: 'practice', raw: 'nothing' });
  }
  const picks = await practicePicks(db, { playerId: player, count: 3 });
  assertEquals(picks.map(p => p.seenBefore), [false, false, false]);
  assert(picks.every(p => ids.slice(7).includes(p.questionId)));
});

Deno.test('a day that cannot be filled is reported, and the other days still happen', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 16);
  const today = await currentDay(db);
  await scheduleDay(db, today);
  // Most questions are withdrawn: the next days can no longer be filled.
  for (const id of ids.slice(0, 11)) await db.query(`update questions set status = 'archived' where id = $1`, [id]);
  const days = await scheduleAhead(db, { from: today });
  assertEquals(days[0].created, false);
  assert(days.slice(1).every(d => d.code === 'not_enough_questions'));
  assertEquals(await lockDue(db), [today]);
});

Deno.test('a question already scheduled for an upcoming day is the last resort, not the first pick', () => {
  const day = '2027-03-10';
  const candidates = Array.from({ length: 8 }, (_, i) => cand(`q${i}`, CATS[i], (i % 3) + 1, { uses: ['2027-02-18'] }));
  candidates[7].uses = ['2027-03-11'];
  const { ids, relaxed } = selectQuestions({ day, candidates, usage: new Map(), cfg: CFG });
  assert(relaxed.includes('cooldown'));
  assert(!ids.includes('q7'), 'it is on tomorrow');
});

Deno.test('daily answers follow the configured reset hour', async () => {
  const db = await createTestDb();
  const [qid] = await bank(db, 1);
  await db.query(`update scoring_config set value = value || '{"reset_utc_hour": 23}' where key = 'daily'`);
  const today = await currentDay(db);
  const { rows: [c] } = await db.query(`insert into daily_challenges (day) values ($1) returning id`, [today]);
  await db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, qid]);
  const { lockDailyScoring } = await import('../engine/rarity.js');
  await lockDailyScoring(db, Number(c.id));
  const r = await submitAnswer(db, { questionId: qid, playerId: crypto.randomUUID(), context: 'daily', challengeId: Number(c.id), raw: 'river 0 0' });
  assertEquals(r.outcome, 'correct');
});

Deno.test('daily files are rewritten until they match the locked challenge, and rebuild forces it', async () => {
  const db = await createTestDb();
  await bank(db, 16);
  const today = await currentDay(db);
  await scheduleDay(db, today);
  await lockDue(db);
  const files = new Map([[today, JSON.stringify({ date: today, prompts: [{ id: 'wd-volcanoes', q: 'Name a volcano', t: ['', '', '', ''], src: 'wikidata' }] })]]);
  const io = { read: async d => files.get(d) ?? null, write: async (d, text) => { files.set(d, text); } };
  assertEquals(await syncDailyFiles(db, io), [today]);
  const file = JSON.parse(files.get(today));
  assertEquals(file.prompts.length, 7);
  assert(file.prompts.every(p => p.src === 'database'));
  assertEquals(await syncDailyFiles(db, io), []);
  assertEquals(await syncDailyFiles(db, io, { force: true }), [today]);
});

Deno.test('the public daily file only carries answers once its day is over', async () => {
  const db = await createTestDb();
  await bank(db, 24);
  const today = await currentDay(db);
  const yesterday = addDays(today, -1);
  for (const d of [yesterday, today, addDays(today, 1)]) await scheduleDay(db, d);
  await lockDue(db, { through: addDays(today, 1) });
  const files = new Map();
  const io = { read: async d => files.get(d) ?? null, write: async (d, text) => { files.set(d, text); } };
  assertEquals(await syncDailyFiles(db, io), [yesterday, today, addDays(today, 1)]);
  const past = JSON.parse(files.get(yesterday));
  assertEquals(past.answers, true);
  assert(past.prompts.every(p => Array.isArray(p.t) && p.t.length === 4));
  for (const d of [today, addDays(today, 1)]) {
    const f = JSON.parse(files.get(d));
    assertEquals(f.answers, false);
    assert(f.prompts.every(p => !('t' in p)), `${d}'s file lists answers`);
    const text = files.get(d);
    const { rows } = await db.query(
      `select a.canonical from accepted_answers a join daily_challenge_questions dq on dq.question_id = a.question_id
         join daily_challenges c on c.id = dq.challenge_id where c.day = $1`, [d]);
    for (const r of rows) assert(!text.includes(`"${r.canonical}`), `"${r.canonical}" is in ${d}'s public file`);
  }
  // Nothing changes until a day passes; then that day's file gains its answers.
  assertEquals(await syncDailyFiles(db, io), []);
  assertEquals(await syncDailyFiles(db, io, { today: addDays(today, 1), since: today }), [today]);
  const after = JSON.parse(files.get(today));
  assertEquals(after.answers, true);
  assert(after.prompts.every(p => Array.isArray(p.t) && p.t.length === 4));
});

Deno.test('a question played in a Raid recently is kept out of the daily challenge', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 30);
  const day = '2027-05-10';
  const raided = ids.slice(0, 6);
  for (const id of raided) {
    await db.query(`insert into question_usage (question_id, used_on, context) values ($1, $2::date - 2, 'raid')`, [id, day]);
  }
  const r = await scheduleDay(db, day);
  assertEquals(r.relaxed, []);
  for (const id of raided) assert(!r.questions.includes(id), 'a question from a Raid two days ago was scheduled');
  // Raid plays older than the Raid cooldown (7 days) don't count.
  const later = await scheduleDay(db, '2027-05-20');
  assert(later.created);
});

Deno.test('selectQuestions: a recent Raid play blocks a question unless the cooldown has to relax', () => {
  const candidates = Array.from({ length: 7 }, (_, i) => cand(`q${i}`, CATS[i], (i % 3) + 1));
  candidates[0].raidUses = ['2027-03-08'];
  const cfg = { ...CFG, raid_cooldown_days: 7, difficulty_mix: [0, 0, 0] };
  const { ids, relaxed } = selectQuestions({ day: '2027-03-10', candidates, usage: new Map(), cfg });
  assertEquals(ids.length, 7);
  assert(relaxed.includes('raid_cooldown'), 'only seven questions exist, so the Raid cooldown had to relax');
  const more = [...candidates, cand('q7', 'nature', 1)];
  const strict = selectQuestions({ day: '2027-03-10', candidates: more, usage: new Map(), cfg });
  assert(!strict.ids.includes('q0'));
  assert(!strict.relaxed.includes('cooldown'));
});

Deno.test('selectQuestions: the 30-day cooldown gives way before the Raid cooldown', () => {
  const candidates = Array.from({ length: 8 }, (_, i) => cand(`q${i}`, CATS[i], (i % 3) + 1));
  candidates[0].raidUses = ['2027-03-08'];
  candidates[7].uses = ['2027-03-05'];
  const cfg = { ...CFG, raid_cooldown_days: 7, difficulty_mix: [0, 0, 0] };
  const { ids, relaxed } = selectQuestions({ day: '2027-03-10', candidates, usage: new Map(), cfg });
  assertEquals(ids.length, 7);
  assert(ids.includes('q7') && !ids.includes('q0'), 'the Raid question should be the one left out');
  assertEquals(relaxed.at(-1), 'cooldown');
});
