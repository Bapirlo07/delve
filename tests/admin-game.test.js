// The dashboard's game pages: the daily schedule (and swapping a question), play and Raid
// totals, and the game's settings, against a real (in-memory) Postgres.
import { assert, assertEquals } from '@std/assert';
import { createTestDb, makeUser } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';
import { submitAnswer } from '../engine/validate.js';
import { selectQuestions, scheduleAhead, scheduleDay, lockDue, currentDay, addDays, swapChoices } from '../engine/scheduler.js';
import { raidConfig, createRoom, joinRoom } from '../engine/raid.js';
import { handleAdmin } from '../engine/admin-api.js';
import { isDay } from '../engine/admin-game.js';

const CATS = ['geography', 'science', 'history', 'sport', 'entertainment', 'computing', 'nature', 'general-knowledge'];
const WORDS = ['river', 'mountain', 'island', 'desert', 'planet', 'element', 'emperor', 'battle', 'stadium', 'trophy', 'film', 'album',
  'language', 'browser', 'mammal', 'bird', 'fruit', 'gemstone', 'instrument', 'dance', 'cheese', 'bridge', 'volcano', 'treaty',
  'opera', 'compiler', 'insect', 'spice', 'castle', 'comet', 'tribe', 'glacier', 'canyon', 'galaxy', 'dynasty', 'sculpture'];

// n approved questions over every category and difficulty, none related to another.
async function bank(db, n) {
  for (let i = 0; i < n; i++) {
    const w = WORDS[i];
    const answers = Array.from({ length: 8 }, (_, k) => ({ canonical: `${w} ${k}`, provisionalTier: k % 4 }));
    const q = await createQuestion(db, { text: `Name a famous ${w}`, category: CATS[i % CATS.length], difficulty: (i % 3) + 1, answers });
    await setStatus(db, q.id, 'reviewing');
    await approveQuestion(db, q.id);
  }
}

// Today to three days ahead scheduled; today and tomorrow locked, as the daily job leaves them.
async function setup() {
  const db = await createTestDb();
  const admin = await makeUser(db, 'admin');
  const editor = await makeUser(db, 'editor');
  const player = await makeUser(db, 'player');
  await bank(db, WORDS.length);
  await scheduleAhead(db);
  await lockDue(db);
  const today = await currentDay(db);
  const call = (who, action, fields = {}) => handleAdmin(db, who, { action, ...fields });
  const ok = async (who, action, fields) => {
    const r = await call(who, action, fields);
    if (r.status !== 200) throw new Error(`${action}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.result;
  };
  return { db, admin, editor, player, today, call, ok };
}

const cand = (id, category, difficulty, extra = {}) => ({ id, category, difficulty, uses: [], related: [], ...extra });

Deno.test('filling one place keeps the day\'s other questions, its category limit, mix and relations', () => {
  const fixed = [cand('f1', 'geography', 1), cand('f2', 'geography', 2), cand('f3', 'science', 2), cand('f4', 'history', 2), cand('f5', 'sport', 3), cand('f6', 'nature', 3)];
  const candidates = [
    cand('geo', 'geography', 1), // geography already has two
    cand('dup', 'computing', 1, { related: [{ id: 'f3', kind: 'duplicate' }] }), // like a question already on the day
    cand('med', 'entertainment', 2), // the day needs an easy one
    cand('easy', 'computing', 1),
  ];
  const cfg = { questions: 7, cooldown_days: 30, max_per_category: 2, difficulty_mix: [2, 3, 2], variant_cooldown_days: 14 };
  const { ids, relaxed } = selectQuestions({ day: '2027-03-01', candidates, usage: new Map(), cfg, fixed });
  assertEquals(relaxed, []);
  assertEquals(ids.filter(id => !id.startsWith('f')), ['easy']);
  assertEquals(ids.length, 7);
});

Deno.test('the schedule lists the days around today, and only days not yet locked can change', async () => {
  const s = await setup();
  const { today, days } = await s.ok(s.editor, 'dailySchedule');
  assertEquals(today, s.today);
  assertEquals(days.map(d => [d.day, d.status, d.canSwap]), [
    [s.today, 'locked', false], [addDays(s.today, 1), 'locked', false],
    [addDays(s.today, 2), 'scheduled', true], [addDays(s.today, 3), 'scheduled', true],
  ]);
  assert(days.every(d => d.questions.length === 7 && d.players === 0));
  for (const day of [s.today, addDays(s.today, 1)]) {
    for (const action of ['swapDailyQuestion', 'swapChoices']) {
      const r = await s.call(s.editor, action, { day, position: 1 });
      assertEquals([r.status, r.body.error.code], [409, 'not_swappable'], `${action} on ${day}`);
    }
  }
  assertEquals((await s.call(s.editor, 'swapDailyQuestion', { day: addDays(s.today, 30), position: 1 })).status, 404);
  assertEquals((await s.call(s.editor, 'swapDailyQuestion', { day: addDays(s.today, 2), position: 9 })).status, 404);
  assertEquals((await s.call(s.editor, 'swapDailyQuestion', { day: 'soon', position: 1 })).status, 400);
  // Days that look right but aren't on the calendar are refused before reaching the database.
  for (const day of ['2026-02-30', '2027-02-29', '2026-13-01', '0000-01-01']) {
    for (const action of ['dailyPreview', 'swapChoices', 'dayAnswers']) {
      const r = await s.call(s.editor, action, { day, position: 1 });
      assertEquals([r.status, r.body.error.code], [400, 'bad_request'], `${action} ${day}`);
    }
  }
  assert(isDay('2028-02-29') && isDay('2026-12-31') && !isDay('2026-04-31') && !isDay(null));
  assertEquals((await s.call(s.player, 'dailySchedule')).status, 403);
});

Deno.test('today never changes, even if the daily job hasn\'t locked it yet', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  await bank(db, 14);
  const today = await currentDay(db);
  await scheduleAhead(db, { from: today });
  const { rows: [c] } = await db.query('select status from daily_challenges where day = $1', [today]);
  assertEquals(c.status, 'scheduled');
  const r = await handleAdmin(db, editor, { action: 'swapDailyQuestion', day: today, position: 1 });
  assertEquals([r.status, r.body.error.code], [409, 'not_swappable']);
});

Deno.test('a swap puts a fresh question in one place and keeps the books straight', async () => {
  const s = await setup();
  const day = addDays(s.today, 2);
  const before = (await s.ok(s.editor, 'dailySchedule')).days.find(d => d.day === day);
  const out = before.questions[2];
  const r = await s.ok(s.editor, 'swapDailyQuestion', { day, position: 3 });
  assertEquals([r.day, r.position, r.from], [day, 3, out.id]);
  assert(r.relaxed.every(x => x === 'difficulty_mix'), `no rule but the mix bent (${r.relaxed})`);

  const all = (await s.ok(s.editor, 'dailySchedule')).days;
  const after = all.find(d => d.day === day);
  assertEquals(after.questions.map(q => q.id), before.questions.map(q => (q.position === 3 ? r.to : q.id)));
  assertEquals(after.swaps, 1);
  // The new one is on no other day; the old one is off this one.
  assertEquals(all.flatMap(d => d.questions).filter(q => q.id === r.to).length, 1);
  assert(!all.flatMap(d => d.questions).some(q => q.id === out.id));
  const { rows: usage } = await s.db.query(
    `select question_id from question_usage u join daily_challenges d on d.id = u.challenge_id where d.day = $1 order by question_id`, [day]);
  assertEquals(usage.map(u => u.question_id), after.questions.map(q => q.id).sort());
  const { rows: [o] } = await s.db.query('select times_used, last_used_on from questions where id = $1', [out.id]);
  const { rows: [n] } = await s.db.query(`select times_used, to_char(last_used_on, 'YYYY-MM-DD') as last, status from questions where id = $1`, [r.to]);
  assertEquals([o.times_used, o.last_used_on], [0, null]);
  assertEquals([n.times_used, n.last, n.status], [1, day, 'published']);
  const { rows: [log] } = await s.db.query(`select actor_id, target_id, details from admin_actions where action = 'swap_daily_question'`);
  assertEquals([log.actor_id, log.target_id, log.details.from, log.details.to], [s.editor, day, out.id, r.to]);
  const { rows: [nq] } = await s.db.query('select text from questions where id = $1', [r.to]);
  assertEquals([log.details.fromText, log.details.toText], [out.text, nq.text]);
});

Deno.test('a swap brings the day\'s list of bent rules up to date', async () => {
  const s = await setup();
  const day = addDays(s.today, 2);
  const relaxedOn = async () => (await s.ok(s.editor, 'dailySchedule')).days.find(d => d.day === day).relaxed;
  // The day says it repeats a question; a swap for a fresh one shows it no longer does.
  await s.db.query(`update daily_challenges set selection = selection || '{"relaxed": ["difficulty_mix", "category_limit", "variant_cooldown", "cooldown"]}' where day = $1`, [day]);
  await s.ok(s.editor, 'swapDailyQuestion', { day, position: 1 });
  assert(!(await relaxedOn()).includes('cooldown'), `nothing repeats now (${await relaxedOn()})`);

  // A later day reusing one of this day's questions is that day's doing: a swap elsewhere here
  // doesn't make this day claim it.
  const next = addDays(day, 1);
  const { rows: [kept] } = await s.db.query(
    `select dq.question_id from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id where d.day = $1 and dq.position = 4`, [day]);
  const { rows: [n1] } = await s.db.query(
    `select d.id, dq.question_id from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id where d.day = $1 and dq.position = 1`, [next]);
  await s.db.query('update daily_challenge_questions set question_id = $2 where challenge_id = $1 and position = 1', [n1.id, kept.question_id]);
  await s.db.query(`update question_usage set question_id = $3 where challenge_id = $1 and question_id = $2 and context = 'daily'`, [n1.id, n1.question_id, kept.question_id]);
  await s.ok(s.editor, 'swapDailyQuestion', { day, position: 3 });
  assert(!(await relaxedOn()).includes('cooldown'), `a repeat made by the next day isn't this day's (${await relaxedOn()})`);

  // With only questions already on nearby days left, the scheduler repeats one, and the day says so.
  await s.db.query(`update questions set status = 'archived' where id not in (select question_id from daily_challenge_questions)`);
  const r = await s.ok(s.editor, 'swapDailyQuestion', { day, position: 2 });
  assert(r.relaxed.includes('cooldown'), `the swap bent the repeat gap (${r.relaxed})`);
  assert((await relaxedOn()).includes('cooldown'), 'the schedule shows it');
  const { rows: [o] } = await s.db.query(`select o.relaxed from admin_actions a, jsonb_to_record(a.details) as o(relaxed jsonb) where a.action = 'swap_daily_question' order by a.id desc limit 1`);
  assertEquals(o.relaxed, r.relaxed);
});

Deno.test('a question taken off a day isn\'t put back by the scheduler, and is offered last', async () => {
  const s = await setup();
  const day = addDays(s.today, 2);
  const first = await s.ok(s.editor, 'swapDailyQuestion', { day, position: 1 });
  // However many other questions fit, it's still offered, after them. A taken-off question is
  // offered only where it meets the day's rules, and which places a fresh question fits depends
  // on the random schedule, so this uses the first place where both are offered (place 1, where
  // it came from, always takes it back).
  let position = 0, few = null;
  for (let p = 1; p <= 7 && !few; p++) {
    const c = await swapChoices(s.db, day, p, { limit: 1 });
    if (c.choices.some(x => x.takenOff) && c.choices.some(x => !x.takenOff)) [position, few] = [p, c];
  }
  assert(few, 'some place on the day offers both a fresh question and the one taken off');
  assertEquals(few.choices.map(c => [c.id === first.from, c.takenOff]), [[false, false], [true, true]]);
  // Nothing else fresh is left: the question just taken off would be the scheduler's best pick.
  await s.db.query(`update questions set status = 'archived' where id <> $1 and id not in (select question_id from daily_challenge_questions)`, [first.from]);
  const { choices } = await s.ok(s.editor, 'swapChoices', { day, position });
  const back = choices.find(c => c.id === first.from);
  assert(back && back.takenOff && choices.at(-1) === back, 'it can still be chosen by hand, last and marked');
  const second = await s.ok(s.editor, 'swapDailyQuestion', { day, position });
  assert(second.to !== first.from, 'the scheduler picks something else');
  assert(second.relaxed.includes('cooldown'), `even if it has to repeat one (${second.relaxed})`);
  // By hand it can come back, in the place it was offered for.
  const third = await s.ok(s.editor, 'swapDailyQuestion', { day, position, questionId: first.from });
  assertEquals(third.to, first.from);
});

Deno.test('a chosen replacement must meet every rule', async () => {
  const s = await setup();
  const day = addDays(s.today, 2);
  const days = (await s.ok(s.editor, 'dailySchedule')).days;
  const scheduled = new Set(days.flatMap(d => d.questions.map(q => q.id)));
  const { current, choices } = await s.ok(s.editor, 'swapChoices', { day, position: 1 });
  assertEquals(current.id, days.find(d => d.day === day).questions[0].id);
  assert(choices.length > 0, 'unused questions can go in');
  assert(choices.every(c => !scheduled.has(c.id)), 'nothing already on a day within the repeat gap');
  assert(choices.every(c => c.lastUsed === null));

  // On another day within the repeat gap, or already on this day: refused.
  for (const id of [days.find(d => d.day === addDays(s.today, 3)).questions[0].id, days.find(d => d.day === day).questions[1].id]) {
    const r = await s.call(s.editor, 'swapDailyQuestion', { day, position: 1, questionId: id });
    assertEquals([r.status, r.body.error.code], [409, 'not_eligible']);
  }
  const r = await s.ok(s.editor, 'swapDailyQuestion', { day, position: 1, questionId: choices[0].id });
  assertEquals([r.from, r.to], [current.id, choices[0].id]);
  // The question taken out is free again for later days.
  const later = await s.ok(s.editor, 'swapChoices', { day: addDays(s.today, 3), position: 1 });
  assert(!later.choices.some(c => c.id === choices[0].id), 'now on a day nearby');
});

Deno.test('the preview shows a day\'s prompts with every answer and the tier it scores', async () => {
  const s = await setup();
  const locked = await s.ok(s.editor, 'dailyPreview', { day: s.today });
  assertEquals([locked.locked, locked.canSwap, locked.prompts.length], [true, false, 7]);
  const p = locked.prompts[0];
  const { rows: [dq] } = await s.db.query(
    `select scoring from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id where d.day = $1 and dq.position = 1`, [s.today]);
  const { rows: frozen } = await s.db.query('select id, canonical from accepted_answers where question_id = $1', [p.questionId]);
  assertEquals(p.answers.length, 8);
  for (const a of p.answers) assertEquals(a.tier, dq.scoring.tiers[String(frozen.find(f => f.canonical === a.text).id)]);
  const upcoming = await s.ok(s.editor, 'dailyPreview', { day: addDays(s.today, 2) });
  assertEquals([upcoming.locked, upcoming.canSwap], [false, true]);
  assertEquals((await s.call(s.editor, 'dailyPreview', { day: addDays(s.today, 40) })).status, 404);
});

Deno.test('play totals and common answers never show who played or what one person typed', async () => {
  const s = await setup();
  const { rows: [c] } = await s.db.query('select id from daily_challenges where day = $1', [s.today]);
  const { rows: prompts } = await s.db.query('select question_id from daily_challenge_questions where challenge_id = $1 order by position', [c.id]);
  const firstAnswer = (await s.db.query('select canonical from accepted_answers where question_id = $1 order by id limit 1', [prompts[0].question_id])).rows[0].canonical;
  const players = Array.from({ length: 4 }, () => crypto.randomUUID());
  // Three finish the day, all with the same first answer; the fourth answers once, with something
  // only they typed.
  for (const p of players.slice(0, 3)) {
    for (const [i, q] of prompts.entries()) {
      await submitAnswer(s.db, { questionId: q.question_id, playerId: p, context: 'daily', challengeId: Number(c.id), raw: i === 0 ? firstAnswer : 'zzz' });
    }
  }
  await submitAnswer(s.db, { questionId: prompts[0].question_id, playerId: players[3], context: 'daily', challengeId: Number(c.id), raw: 'Jane Doe from Leeds' });

  const stats = await s.ok(s.editor, 'playStats');
  const day = stats.days.find(d => d.day === s.today);
  assertEquals([day.players, day.finished, day.newPlayers, day.returning], [4, 3, 4, 0]);

  // A player who last played long ago, well before the days shown, is returning, not new.
  const old = addDays(s.today, -200);
  const { challengeId: oldId } = await scheduleDay(s.db, old);
  const { rows: [oq] } = await s.db.query('select question_id from daily_challenge_questions where challenge_id = $1 and position = 1', [oldId]);
  await s.db.query(
    `insert into player_submissions (question_id, player_id, context, challenge_id, raw_text, normalized, outcome, submitted_at)
     values ($1, $2, 'daily', $3, 'x', 'x', 'incorrect', now() - interval '200 days')`,
    [oq.question_id, players[0], oldId]);
  const again = (await s.ok(s.editor, 'playStats', { days: 7 })).days;
  const t = again.find(d => d.day === s.today);
  assertEquals([t.players, t.newPlayers, t.returning], [4, 3, 1]);
  assert(!again.some(d => d.day === old), 'only the days asked for');
  const { rows: [steps] } = await s.db.query(
    `select round(avg(t))::int as avg from (select sum(points) as t from player_submissions where challenge_id = $1 and player_id = any($2::uuid[]) group by player_id) x`,
    [c.id, `{${players.slice(0, 3).join(',')}}`]);
  assertEquals(day.avgSteps, steps.avg);
  assertEquals([stats.totals.dailyWeek, stats.totals.allTime], [4, 4]);
  await submitAnswer(s.db, { questionId: prompts[1].question_id, playerId: players[3], context: 'daily', challengeId: Number(c.id), raw: 'again' });
  assertEquals((await s.ok(s.editor, 'playStats')).totals.allTime, 4, 'each player counted once');

  const answers = await s.ok(s.editor, 'dayAnswers', { day: s.today });
  assertEquals([answers.prompts[0].players, answers.prompts[0].found], [4, 3]);
  assertEquals(answers.prompts[0].common, [{ answer: firstAnswer, correct: true, players: 3 }]);
  const text = JSON.stringify([stats, answers]);
  assert(!text.includes('Jane Doe') && !text.toLowerCase().includes('jane doe'), 'one person\'s answer stays hidden');
  for (const p of players) assert(!text.includes(p), 'no player ids');
});

Deno.test('Raid activity counts rooms and players, without codes or names', async () => {
  const s = await setup();
  const host = crypto.randomUUID();
  const { code } = await createRoom(s.db, { hostId: host, displayName: 'Alice Smith' });
  await joinRoom(s.db, { code, playerId: crypto.randomUUID(), displayName: 'Bob Jones' });
  const r = await s.ok(s.editor, 'raidActivity');
  assertEquals(r.live.length, 1);
  assertEquals([r.live[0].status, r.live[0].players, r.live[0].roundsPlayed], ['lobby', 2, 0]);
  assertEquals(r.recent, []);
  const text = JSON.stringify(r);
  for (const secret of ['Alice', 'Bob', code, host]) assert(!text.includes(secret), `${secret} stays off the dashboard`);
  // Raid players over the last week are those in Raids started then, answers or not.
  assertEquals((await s.ok(s.editor, 'playStats')).totals.raidWeek, 0, 'a lobby isn\'t a Raid yet');
  await s.db.query(`update raid_rooms set status = 'playing', started_at = now() - interval '2 days'`);
  assertEquals((await s.ok(s.editor, 'playStats')).totals.raidWeek, 2);
  await s.db.query(`update raid_rooms set started_at = now() - interval '9 days'`);
  assertEquals((await s.ok(s.editor, 'playStats')).totals.raidWeek, 0);
});

Deno.test('game settings: editors look, admins change them within their ranges', async () => {
  const s = await setup();
  const before = await s.ok(s.editor, 'gameSettings');
  assertEquals([before.daily.cooldown_days, before.daily.difficulty_mix, before.raid.lives, before.fixed.questions], [30, [2, 3, 2], 3, 7]);
  assertEquals((await s.call(s.editor, 'setGameSettings', { raid: { lives: 5 } })).status, 403);

  const after = await s.ok(s.admin, 'setGameSettings', { daily: { cooldown_days: 20, difficulty_mix: [1, 4, 2] }, raid: { lives: 5, rounds: '5' } });
  assertEquals([after.daily.cooldown_days, after.daily.difficulty_mix, after.raid.lives, after.raid.rounds], [20, [1, 4, 2], 5, 5]);
  assertEquals((await raidConfig(s.db)).lives, 5);
  const { rows: [log] } = await s.db.query(`select actor_id, details from admin_actions where action = 'set_game_settings'`);
  assertEquals([log.actor_id, log.details], [s.admin, { daily: { cooldown_days: 20, difficulty_mix: [1, 4, 2] }, raid: { lives: 5, rounds: 5 } }]);

  for (const [body, says] of [
    [{ raid: { lives: 11 } }, 'Hearts must be a whole number from 1 to 10'],
    [{ daily: { days_ahead: 0 } }, 'Days scheduled ahead must be a whole number from 1 to 14'],
    [{ raid: { lives: '' } }, 'Hearts must be a whole number'],
    [{ raid: { seconds: 12.5 } }, 'Round time must be a whole number from 10 to 180'],
    [{ daily: { difficulty_mix: [1, 1, 1] } }, 'add up to 7'],
    [{ raid: { min_players: 5, max_players: 4 } }, 'Most players can\'t be fewer'],
    [{ daily: { questions: 5, reset_utc_hour: 6 } }, 'Nothing to change'],
    [{}, 'Nothing to change'],
  ]) {
    const r = await s.call(s.admin, 'setGameSettings', body);
    assertEquals(r.status, 400, JSON.stringify(body));
    assert(r.body.error.message.includes(says), `${JSON.stringify(body)}: ${r.body.error.message}`);
  }
  assertEquals((await s.ok(s.editor, 'gameSettings')).fixed, { questions: 7, reset_utc_hour: 0 });
});

Deno.test('game settings: counting close spellings is on until an admin switches it off', async () => {
  const s = await setup();
  assertEquals((await s.ok(s.editor, 'gameSettings')).answers, { accept_spellings: true });
  assertEquals((await s.call(s.editor, 'setGameSettings', { answers: { accept_spellings: false } })).status, 403);
  const bad = await s.call(s.admin, 'setGameSettings', { answers: { accept_spellings: 'no' } });
  assertEquals(bad.status, 400);
  assert(bad.body.error.message.includes('Count close spellings must be on or off'), bad.body.error.message);

  const off = await s.ok(s.admin, 'setGameSettings', { answers: { accept_spellings: false } });
  assertEquals(off.answers, { accept_spellings: false });
  const { rows: [cfg] } = await s.db.query(`select value from scoring_config where key = 'validation'`);
  assertEquals([cfg.value.accept_spellings, cfg.value.max_answer_length], [false, 80], 'the other answer settings stay');
  const { rows: [log] } = await s.db.query(`select details from admin_actions where action = 'set_game_settings' order by id desc limit 1`);
  assertEquals(log.details, { answers: { accept_spellings: false } });
  assertEquals((await s.ok(s.admin, 'setGameSettings', { answers: { accept_spellings: true }, raid: { lives: 4 } })).answers, { accept_spellings: true });
});
