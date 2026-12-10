// Privacy: "Delete my data" and the nightly clean-up of old player data (engine/privacy.js).
import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { createTestDb, makeUser } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';
import { scheduleDay, lockDue, currentDay } from '../engine/scheduler.js';
import { createRoom, joinRoom, startRaid, advance, raidAgain, raidState } from '../engine/raid.js';
import { handleRaid } from '../engine/raid-api.js';
import { handleDaily } from '../engine/daily-api.js';
import { deletePlayerData, cleanUpPlayerData, ANON_NAME } from '../engine/privacy.js';

const CATS = ['geography', 'science', 'history', 'sport', 'entertainment', 'computing', 'nature', 'general-knowledge'];
const WORDS = ['river', 'mountain', 'island', 'desert', 'planet', 'element', 'emperor', 'battle', 'stadium', 'trophy', 'film', 'album',
  'language', 'browser', 'mammal', 'bird'];

// 16 approved questions (enough for today's daily and a Raid besides), today's daily locked.
async function setup() {
  const db = await createTestDb();
  for (let i = 0; i < WORDS.length; i++) {
    const w = WORDS[i];
    const answers = Array.from({ length: 8 }, (_, k) => ({ canonical: `${w} ${k} ${i}`, provisionalTier: k % 4, aliases: [`alt ${w} ${k} ${i}`] }));
    const q = await createQuestion(db, { text: `Name a famous ${w}`, category: CATS[i % CATS.length], difficulty: (i % 3) + 1, answers });
    await setStatus(db, q.id, 'reviewing');
    await approveQuestion(db, q.id);
  }
  await scheduleDay(db, await currentDay(db));
  await lockDue(db);
  return db;
}

const firstAnswer = async (db, questionId) =>
  (await db.query('select canonical from accepted_answers where question_id = $1 order by id limit 1', [questionId])).rows[0].canonical;
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
// An entry in Supabase Auth's sign-in log, as Supabase writes one: the account id in the payload.
const signIn = (db, playerId, daysAgo = 0) => db.query(
  `insert into auth.audit_log_entries (id, payload, created_at, ip_address) values ($1, $2, now() - make_interval(days => $3), '203.0.113.9')`,
  [crypto.randomUUID(), JSON.stringify({ action: 'token_refreshed', actor_id: playerId }), daysAgo]);
const all = async (db, sql, params) => (await db.query(sql, params)).rows;

// Plays the first turn of each player in a started Raid: the first player answers right, the
// rest give a wrong answer.
async function playTurns(db, roomId, players) {
  await db.query(
    `update raid_rounds set started_at = started_at - interval '4 seconds', ends_at = ends_at - interval '4 seconds',
            turn_started_at = turn_started_at - interval '4 seconds' where room_id = $1`, [roomId]);
  let st = await advance(db, { roomId, playerId: players[0] });
  for (let i = 0; i < players.length; i++) {
    const answer = i === 0 ? await firstAnswer(db, st.round.questionId) : 'not an answer at all';
    const r = await handleRaid(db, st.round.turn, { action: 'submit', roomId, roundId: st.round.roundId, answer });
    assertEquals(r.status, 200, JSON.stringify(r.body));
    st = r.body.state;
  }
  return st;
}

Deno.test('delete my data: daily answers, account and counters go; past Raids keep their results under a stand-in', async () => {
  const db = await setup();
  const [ann, bob, cat] = [await makeUser(db), await makeUser(db), await makeUser(db)];

  // Ann plays two prompts of the daily.
  const { body: today } = await handleDaily(db, ann, { action: 'today' });
  for (const [i, p] of today.prompts.slice(0, 2).entries()) {
    const answer = i === 0 ? await firstAnswer(db, p.questionId) : 'something wrong';
    await handleDaily(db, ann, { action: 'submit', challengeId: today.challengeId, questionId: p.questionId, answer });
  }

  // And two questions of an endless delve, which asks only questions a daily or a Raid has
  // already asked: two that a daily asked a month ago.
  await db.query(
    `insert into question_usage (question_id, used_on, context)
     select id, (now() at time zone 'utc')::date - 30, 'daily' from questions
      where status = 'approved' and id not in (select question_id from daily_challenge_questions) order by id limit 2`);
  const { body: batch } = await handleDaily(db, ann, { action: 'endlessQuestions', count: 2 });
  assertEquals(batch.questions.length, 2);
  for (const q of batch.questions) await handleDaily(db, ann, { action: 'endlessSubmit', questionId: q.questionId, answer: await firstAnswer(db, q.questionId) });
  assertEquals((await one(db, `select count(*)::int as n from player_submissions where context = 'practice' and player_id = $1`, [ann])).n, 2);

  // A finished Raid Ann hosted with Bob, which she then started a new one from (still a lobby).
  const r1 = await createRoom(db, { hostId: ann, displayName: 'Ann' });
  await joinRoom(db, { code: r1.code, playerId: bob, displayName: 'Bob' });
  await startRaid(db, { roomId: r1.roomId, playerId: ann });
  await playTurns(db, r1.roomId, [ann, bob]);
  await db.query(`update raid_rooms set status = 'finished', finished_at = now() where id = $1`, [r1.roomId]);
  const again = await raidAgain(db, { roomId: r1.roomId, playerId: ann });
  assertEquals((await one(db, 'select settings from raid_rooms where id = $1', [r1.roomId])).settings.next.by, 'Ann');

  // A Raid Cat hosts that Ann is playing in right now.
  const r2 = await createRoom(db, { hostId: cat, displayName: 'Cat' });
  await joinRoom(db, { code: r2.code, playerId: ann, displayName: 'Ann' });
  await startRaid(db, { roomId: r2.roomId, playerId: cat });

  const before = await one(db, `select count(*)::int as n from rate_limits where key like '%' || $1`, [ann]);
  assertEquals(before.n, 3, 'Ann has daily, endless and Raid counters');
  await signIn(db, ann);
  await signIn(db, ann, 3);
  await signIn(db, bob);
  const version1 = (await one(db, 'select version from raid_rooms where id = $1', [r1.roomId])).version;

  const out = await deletePlayerData(db, ann);
  assertEquals(out.account, 'deleted');
  assertEquals(out.raids, 2, 'her place in the finished Raid and the one in play');

  // Nothing is left under her id, and the account and profile are gone.
  for (const [table, col] of [['player_submissions', 'player_id'], ['raid_participants', 'player_id'], ['raid_rooms', 'host_id'], ['profiles', 'id']]) {
    assertEquals((await one(db, `select count(*)::int as n from ${table} where ${col} = $1`, [ann])).n, 0, table);
  }
  assertEquals((await one(db, 'select count(*)::int as n from auth.users where id = $1', [ann])).n, 0);
  assertEquals((await one(db, `select count(*)::int as n from raid_rounds where $1::uuid = any(turn_order) or turn_player_id = $1`, [ann])).n, 0);
  assertEquals((await one(db, `select count(*)::int as n from rate_limits where key like '%' || $1`, [ann])).n, 0);
  const log = await all(db, `select payload->>'actor_id' as who from auth.audit_log_entries`);
  assertEquals(log.map(l => l.who), [bob], 'her sign-in log entries go; other players\' stay');
  assertEquals((await one(db, `select count(*)::int as n from player_submissions where context in ('daily', 'practice')`)).n, 0, 'her daily and endless answers are deleted');
  assert((await one(db, `select count(*)::int as n from rate_limits where key = $1`, [`raid:${bob}`])).n === 1, 'other players keep theirs');

  // The finished Raid still adds up for Bob: Ann's place is a stand-in called Delver, with her
  // score but not what she typed.
  const p1 = await all(db, 'select player_id, display_name, total_points from raid_participants where room_id = $1 order by display_name', [r1.roomId]);
  assertEquals(p1.map(p => p.display_name), ['Bob', ANON_NAME]);
  const ghost1 = p1[1].player_id;
  const room1 = await one(db, 'select host_id, settings from raid_rooms where id = $1', [r1.roomId]);
  assertEquals(room1.host_id, ghost1);
  assertEquals([room1.settings.next.by, room1.settings.next.code], [undefined, again.code], 'Raid again still works, without her name');
  const subs = await all(db,
    `select s.player_id, s.raw_text, s.normalized, s.outcome::text, s.points from player_submissions s
       join raid_rounds r on r.id = s.raid_round_id where r.room_id = $1 order by s.id`, [r1.roomId]);
  assertEquals(subs.map(s => [s.player_id === ghost1, s.raw_text === '', s.normalized === '', s.outcome]),
    [[true, true, true, 'correct'], [false, false, false, subs[1].outcome]]);
  assert(subs[0].points > 0, 'her score stays');
  const order = await one(db, 'select turn_order from raid_rounds where room_id = $1 and position = 1', [r1.roomId]);
  assertEquals(order.turn_order, [ghost1, bob]);
  const seen = await raidState(db, { roomId: r1.roomId, playerId: bob });
  assertEquals(seen.players.map(p => p.name).sort(), ['Bob', ANON_NAME]);
  assert(seen.version > version1, 'games showing the Raid see that it changed');

  // The Raid in play: she has left it, under a different stand-in; Cat carries on.
  const p2 = await all(db, 'select player_id, display_name, left_at from raid_participants where room_id = $1 order by joined_at', [r2.roomId]);
  assertEquals(p2.map(p => p.display_name), ['Cat', ANON_NAME]);
  assert(p2[1].left_at !== null, 'she left the Raid in play');
  assertNotEquals(p2[1].player_id, ghost1, 'each Raid gets its own stand-in');
  assertEquals((await one(db, 'select status, host_id from raid_rooms where id = $1', [r2.roomId])), { status: 'playing', host_id: cat });

  // The new lobby she was alone in has closed.
  assertEquals((await one(db, 'select status from raid_rooms where id = $1', [again.roomId])).status, 'abandoned');
  assertEquals((await one(db, 'select count(*)::int as n from raid_participants where room_id = $1', [again.roomId])).n, 0);

  // Bob and Cat are untouched.
  assertEquals((await one(db, 'select count(*)::int as n from auth.users where id = any($1::uuid[])', [`{${bob},${cat}}`])).n, 2);
  assertEquals(subs[1].player_id, bob);
});

Deno.test('delete my data: a dashboard account keeps its sign-in, only its player data goes', async () => {
  const db = await setup();
  const admin = await makeUser(db, 'admin');
  const { body: today } = await handleDaily(db, admin, { action: 'today' });
  await handleDaily(db, admin, { action: 'submit', challengeId: today.challengeId, questionId: today.prompts[0].questionId, answer: 'x' });
  const out = await deletePlayerData(db, admin);
  assertEquals([out.account, out.answers], ['kept', 1]);
  assertEquals((await one(db, 'select role from profiles where id = $1', [admin])).role, 'admin');
  assertEquals((await one(db, 'select count(*)::int as n from player_submissions where player_id = $1', [admin])).n, 0);
});

Deno.test('delete my data: where accounts can\'t be deleted, the profile goes and the answer says so', async () => {
  const db = await createTestDb();
  const p = await makeUser(db);
  await signIn(db, p);
  // A database user that can work with Delve's tables but not delete accounts or the sign-in log.
  await db.exec(`create role limited bypassrls;
    grant usage on schema public, auth to limited;
    grant all on all tables in schema public to limited;
    grant all on all sequences in schema public to limited;
    grant select on auth.users, auth.audit_log_entries to limited`);
  await db.exec('set role limited');
  let out;
  try {
    out = await deletePlayerData(db, p);
  } finally {
    await db.exec('reset role');
  }
  assertEquals(out.account, 'unlinked');
  assertEquals((await one(db, 'select count(*)::int as n from auth.users where id = $1', [p])).n, 1, 'the empty account stays');
  assertEquals((await one(db, 'select count(*)::int as n from profiles where id = $1', [p])).n, 0);
  assertEquals((await one(db, 'select count(*)::int as n from auth.audit_log_entries')).n, 1);
});

Deno.test('delete my data through the daily function: asked for in so many words, and safe to repeat', async () => {
  const db = await setup();
  const p = await makeUser(db);
  const no = await handleDaily(db, p, { action: 'deleteMyData' });
  assertEquals([no.status, no.body.error.code], [400, 'bad_request']);
  assertEquals((await one(db, 'select count(*)::int as n from auth.users where id = $1', [p])).n, 1, 'nothing deleted without confirm');
  const yes = await handleDaily(db, p, { action: 'deleteMyData', confirm: true });
  assertEquals([yes.status, yes.body], [200, { deleted: true, account: 'deleted' }]);
  assertEquals((await one(db, 'select count(*)::int as n from auth.users where id = $1', [p])).n, 0);
  // A player with no account and no data (as after a first delete): nothing to do, no error.
  const again = await handleDaily(db, p, { action: 'deleteMyData', confirm: true });
  assertEquals(again.status, 200);
  assertEquals((await one(db, 'select count(*)::int as n from rate_limits where key = $1', [`daily:${p}`])).n, 0);
});

Deno.test('nightly clean-up: answer text goes after 90 days, scores stay; endless answers go whole; Raid names a day after the Raid; the sign-in log after 30 days', async () => {
  const db = await setup();
  const player = crypto.randomUUID();
  // Daily answers, one to each of the challenge's seven prompts.
  const { id: challenge } = await one(db, 'select id from daily_challenges limit 1');
  const prompts = (await all(db, 'select question_id from daily_challenge_questions where challenge_id = $1 order by position', [challenge])).map(r => r.question_id);
  const add = (text, days, points) => db.query(
    `insert into player_submissions (question_id, player_id, context, challenge_id, raw_text, normalized, outcome, tier, points, submitted_at)
     values ($1, $2, 'daily', $3, $4, $4, $5, $6, $7, now() - make_interval(days => $8))`,
    [prompts.shift(), player, challenge, text, points ? 'correct' : 'incorrect', points ? 2 : null, points, days]);
  for (let i = 0; i < 5; i++) await add(`old ${i}`, 91 + i, i % 2 ? 40 : 0);
  await add('recent', 89, 40);
  await add('today', 0, 0);
  // Endless answers: three past their 90 days, two within them.
  const { id: q } = await one(db, 'select id from questions limit 1');
  const endless = (text, days) => db.query(
    `insert into player_submissions (question_id, player_id, context, raw_text, normalized, outcome, tier, points, submitted_at)
     values ($1, $2, 'practice', $3, $3, 'correct', 2, 60, now() - make_interval(days => $4))`, [q, player, text, days]);
  for (const days of [91, 120, 400]) await endless(`endless ${days}`, days);
  await endless('endless 89', 89);
  await endless('endless today', 0);

  // Rooms: one that ended two days ago (with a "Raid again" note), one that ended an hour ago,
  // one abandoned long ago without an end time, one still open, and a lobby everyone walked
  // away from days ago that nothing has closed.
  const rooms = {};
  for (const [key, names] of Object.entries({ old: ['Ann', 'Bob'], fresh: ['Cy', 'Di'], dropped: ['Eve'], open: ['Flo'], idle: ['Gus'] })) {
    const r = await createRoom(db, { hostId: crypto.randomUUID(), displayName: names[0] });
    for (const n of names.slice(1)) await joinRoom(db, { code: r.code, playerId: crypto.randomUUID(), displayName: n });
    rooms[key] = r.roomId;
  }
  const next = JSON.stringify({ next: { roomId: rooms.open, code: 'ABCD', by: 'Ann' } });
  await db.query(`update raid_rooms set status = 'finished', finished_at = now() - interval '2 days', settings = settings || $2::jsonb where id = $1`, [rooms.old, next]);
  await db.query(`update raid_rooms set status = 'finished', finished_at = now() - interval '1 hour', settings = settings || $2::jsonb where id = $1`, [rooms.fresh, next]);
  await db.query(`update raid_rooms set status = 'abandoned', finished_at = null, updated_at = now() - interval '3 days' where id = $1`, [rooms.dropped]);
  await db.query(`update raid_rooms set updated_at = now() - interval '3 days' where id = $1`, [rooms.idle]);
  await db.query(`update raid_participants set last_seen_at = now() - interval '3 days' where room_id = $1`, [rooms.idle]);
  for (const days of [31, 40, 29, 0]) await signIn(db, player, days);

  const out = await cleanUpPlayerData(db, { batch: 2 });
  assertEquals(out, { texts: 5, endless: 3, names: 3, closed: 1, signIns: 2 });

  // Endless answers past 90 days are gone, score and all; the newer ones are whole.
  const kept = await all(db, `select raw_text, points from player_submissions where player_id = $1 and context = 'practice' order by submitted_at`, [player]);
  assertEquals(kept, [{ raw_text: 'endless 89', points: 60 }, { raw_text: 'endless today', points: 60 }]);

  const subs = await all(db, `select raw_text, normalized, outcome::text, tier, points from player_submissions where player_id = $1 and context = 'daily' order by submitted_at`, [player]);
  assertEquals(subs.map(s => s.raw_text), ['', '', '', '', '', 'recent', 'today']);
  assert(subs.slice(0, 5).every(s => s.normalized === ''));
  assertEquals(subs.slice(0, 5).map(s => [s.outcome, s.tier, s.points]).sort(),
    [['correct', 2, 40], ['correct', 2, 40], ['incorrect', null, 0], ['incorrect', null, 0], ['incorrect', null, 0]], 'scores stay');

  const names = async id => (await all(db, 'select display_name from raid_participants where room_id = $1 order by joined_at', [id])).map(r => r.display_name);
  assertEquals(await names(rooms.old), [ANON_NAME, ANON_NAME]);
  assertEquals(await names(rooms.dropped), [ANON_NAME]);
  assertEquals(await names(rooms.fresh), ['Cy', 'Di']);
  assertEquals(await names(rooms.open), ['Flo']);
  assertEquals((await one(db, 'select status from raid_rooms where id = $1', [rooms.idle])).status, 'abandoned', 'the idle lobby is closed now');
  assertEquals(await names(rooms.idle), ['Gus'], 'and its names go a day after that');
  assertEquals((await one(db, 'select count(*)::int as n from auth.audit_log_entries')).n, 2, 'sign-ins from the last 30 days stay');
  const nextOf = async id => (await one(db, 'select settings from raid_rooms where id = $1', [id])).settings.next;
  assertEquals(await nextOf(rooms.old), { roomId: rooms.open, code: 'ABCD' });
  assertEquals((await nextOf(rooms.fresh)).by, 'Ann');

  assertEquals(await cleanUpPlayerData(db), { texts: 0, endless: 0, names: 0, closed: 0, signIns: 0 }, 'a second run finds nothing left to do');
});
