// Raid Mode against a real (in-memory) Postgres. Time is moved on by shifting the Raid's stored
// timestamps into the past, which the server reads exactly as if the clock had run.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';
import { scheduleDay, currentDay, addDays } from '../engine/scheduler.js';
import {
  createRoom, joinRoom, leaveRoom, startRaid, setLives, advance, raidState, expireRooms, pickRaidQuestions, RaidError,
} from '../engine/raid.js';
import { handleRaid } from '../engine/raid-api.js';

const CATS = ['geography', 'science', 'history', 'sport', 'entertainment', 'computing', 'nature', 'general-knowledge'];
const WORDS = ['river', 'mountain', 'island', 'desert', 'planet', 'element', 'emperor', 'battle', 'stadium', 'trophy', 'film', 'album',
  'language', 'browser', 'mammal', 'bird', 'fruit', 'gemstone', 'instrument', 'dance', 'cheese', 'bridge', 'volcano', 'treaty',
  'canyon', 'galaxy', 'dynasty', 'sculpture', 'opera', 'compiler', 'insect'];
const player = () => crypto.randomUUID();

// n approved, unrelated questions. Every answer has a second spelling ("alt ...").
async function bank(db, n) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const w = WORDS[i];
    const answers = Array.from({ length: 8 }, (_, k) => ({ canonical: `${w} ${k} ${i}`, provisionalTier: k % 4, aliases: [`alt ${w} ${k} ${i}`] }));
    const q = await createQuestion(db, { text: `Name a famous ${w}`, category: CATS[i % CATS.length], difficulty: (i % 3) + 1, answers });
    await setStatus(db, q.id, 'reviewing');
    await approveQuestion(db, q.id);
    ids.push(q.id);
  }
  return ids;
}

async function setup(n = 12) {
  const db = await createTestDb();
  await bank(db, n);
  return db;
}

// A room with a host and `others` more players, in the lobby.
async function room(db, others = 1) {
  const host = player();
  const { roomId, code } = await createRoom(db, { hostId: host, displayName: 'Host' });
  const players = [host];
  for (let i = 0; i < others; i++) {
    const p = player();
    await joinRoom(db, { code, playerId: p, displayName: `P${i + 1}` });
    players.push(p);
  }
  return { roomId, code, host, players };
}

// Moves the Raid `secs` seconds into the future.
async function wait(db, roomId, secs) {
  await db.query(
    `update raid_rounds set started_at = started_at - make_interval(secs => $2), ends_at = ends_at - make_interval(secs => $2),
            revealed_at = revealed_at - make_interval(secs => $2) where room_id = $1`, [roomId, secs]);
  await db.query(`update raid_participants set last_seen_at = last_seen_at - make_interval(secs => $2) where room_id = $1`, [roomId, secs]);
}

// Answers of the current round's question, by canonical name.
async function answersOf(db, questionId) {
  const { rows } = await db.query('select canonical from accepted_answers where question_id = $1 order by id', [questionId]);
  return rows.map(r => r.canonical);
}

async function started(db, others = 1) {
  const r = await room(db, others);
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  return r;
}

const submit = (db, r, playerId, roundId, answer) => handleRaid(db, playerId, { action: 'submit', roomId: r.roomId, roundId, answer });
const tick = (db, r, playerId) => advance(db, { roomId: r.roomId, playerId });

Deno.test('two players get the same prompt, the same timer and the same rules', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const [a, b] = await Promise.all(r.players.map(p => tick(db, r, p)));
  assertEquals(a.status, 'playing');
  assertEquals(a.round.questionId, b.round.questionId);
  assertEquals(a.round.text, b.round.text);
  assertEquals([a.round.startsAt, a.round.endsAt], [b.round.startsAt, b.round.endsAt]);
  assertEquals(a.rules, b.rules);
  assertEquals(a.rules, { rounds: 7, seconds: 25, loneFindBonus: 15, revealSeconds: 8, lives: 3 });
  assertEquals((Date.parse(a.round.endsAt) - Date.parse(a.round.startsAt)) / 1000, 25);
  assertEquals([a.round.position, a.round.of, a.round.phase], [1, 7, 'countdown']);
});

Deno.test('answers are refused during the countdown, accepted while open, and refused after the round', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  const early = await submit(db, r, r.host, s.round.roundId, 'anything');
  assertEquals([early.status, early.body.error.code], [409, 'round_closed']);
  await wait(db, r.roomId, 4);
  const [first] = await answersOf(db, s.round.questionId);
  const ok = await submit(db, r, r.host, s.round.roundId, first);
  assertEquals([ok.status, ok.body.result.outcome], [200, 'correct']);
  await wait(db, r.roomId, 30); // past the end and the grace
  const late = await submit(db, r, r.players[1], s.round.roundId, first);
  assertEquals([late.status, late.body.error.code], [409, 'round_closed']);
});

Deno.test('a round closes as soon as everyone has answered, with everyone\'s results', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  await wait(db, r.roomId, 4);
  const answers = await answersOf(db, s.round.questionId);
  await submit(db, r, r.host, s.round.roundId, answers[0]);
  const mid = await tick(db, r, r.players[1]);
  assertEquals(mid.round.phase, 'open');
  assertEquals(mid.round.answered, [r.host]);
  assertEquals(mid.results, null);
  const done = await submit(db, r, r.players[1], s.round.roundId, answers[1]);
  const st = done.body.state;
  assertEquals(st.round.phase, 'revealed');
  assertEquals(st.results.length, 2);
  for (const res of st.results) assertEquals(res.outcome, 'correct');
  const byPlayer = Object.fromEntries(st.players.map(p => [p.playerId, p]));
  for (const res of st.results) assertEquals(byPlayer[res.playerId].points, res.points);
});

Deno.test('Lone Find: only an answer nobody else gave earns the bonus, and spellings count as one answer', async () => {
  const db = await setup();
  const r = await started(db, 2);
  const [h, p1, p2] = r.players;
  const s = await tick(db, r, h);
  await wait(db, r.roomId, 4);
  const answers = await answersOf(db, s.round.questionId);
  await submit(db, r, h, s.round.roundId, answers[0]);
  await submit(db, r, p1, s.round.roundId, `alt ${answers[0]}`); // the same answer, spelled another way
  const last = await submit(db, r, p2, s.round.roundId, answers[3]);
  const res = Object.fromEntries(last.body.state.results.map(x => [x.playerId, x]));
  assertEquals([res[h].loneFind, res[h].bonus, res[h].sharedWith], [false, 0, 1]);
  assertEquals([res[p1].loneFind, res[p1].bonus, res[p1].answer], [false, 0, answers[0]]);
  assertEquals([res[p2].loneFind, res[p2].bonus], [true, 15]);
  // The bonus is kept apart from the rarity points.
  const p = Object.fromEntries(last.body.state.players.map(x => [x.playerId, x]));
  assertEquals([p[p2].points, p[p2].bonus], [res[p2].points, 15]);
  assert(res[p2].points <= 100);
});

Deno.test('eight players can join; a ninth can\'t, even when joining at the same moment', async () => {
  const db = await setup();
  const host = player();
  const { code, roomId } = await createRoom(db, { hostId: host, displayName: 'Host' });
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => joinRoom(db, { code, playerId: player(), displayName: `P${i}` })));
  assertEquals(results.filter(x => x.status === 'fulfilled').length, 7);
  for (const x of results.filter(x => x.status === 'rejected')) assertEquals(x.reason.code, 'room_full');
  const st = await raidState(db, { roomId, playerId: host });
  assertEquals(st.players.length, 8);
});

Deno.test('eight players play a round on the same prompt', async () => {
  const db = await setup();
  const r = await started(db, 7);
  const states = await Promise.all(r.players.map(p => tick(db, r, p)));
  assertEquals(new Set(states.map(s => s.round.questionId)).size, 1);
  await wait(db, r.roomId, 4);
  const answers = await answersOf(db, states[0].round.questionId);
  const out = await Promise.all(r.players.map((p, i) => submit(db, r, p, states[0].round.roundId, answers[i])));
  assert(out.every(o => o.status === 200 && o.body.result.outcome === 'correct'));
  const st = await tick(db, r, r.host);
  assertEquals(st.round.phase, 'revealed');
  assertEquals(st.results.filter(x => x.loneFind).length, 8);
});

Deno.test('one answer per player per round, even when sent twice at once', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  await wait(db, r.roomId, 4);
  const answers = await answersOf(db, s.round.questionId);
  const both = await Promise.all([submit(db, r, r.host, s.round.roundId, answers[0]), submit(db, r, r.host, s.round.roundId, answers[1])]);
  assertEquals(both.map(b => b.body.result.outcome).sort(), ['correct', 'duplicate']);
  const again = await submit(db, r, r.host, s.round.roundId, answers[2]);
  assertEquals([again.body.result.outcome, again.body.result.points], ['duplicate', 0]);
  const { rows } = await db.query('select count(*)::int as n from player_submissions where raid_round_id = $1 and player_id = $2', [s.round.roundId, r.host]);
  assertEquals(rows[0].n, 1);
});

Deno.test('only players in the room can answer, and only this room\'s round', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const other = await started(db, 1);
  const s = await tick(db, r, r.host);
  const o = await tick(db, other, other.host);
  await wait(db, r.roomId, 4);
  const answers = await answersOf(db, s.round.questionId);
  const stranger = await submit(db, r, player(), s.round.roundId, answers[0]);
  assertEquals([stranger.status, stranger.body.error.code], [403, 'not_in_room']);
  const wrongRound = await submit(db, r, r.host, o.round.roundId, answers[0]);
  assertEquals([wrongRound.status, wrongRound.body.error.code], [404, 'unknown_round']);
  const peek = await handleRaid(db, player(), { action: 'tick', roomId: r.roomId });
  assertEquals([peek.status, peek.body.error.code], [403, 'not_in_room']);
});

Deno.test('a round nobody finishes closes on the server timer; missing answers are timeouts', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  await wait(db, r.roomId, 4);
  const answers = await answersOf(db, s.round.questionId);
  await submit(db, r, r.host, s.round.roundId, answers[0]);
  await wait(db, r.roomId, 24); // just past 25 s, still inside the grace
  assertEquals((await tick(db, r, r.host)).round.phase, 'closed');
  await wait(db, r.roomId, 3);
  const st = await tick(db, r, r.host);
  assertEquals(st.round.phase, 'revealed');
  const res = Object.fromEntries(st.results.map(x => [x.playerId, x]));
  assertEquals([res[r.players[1]].outcome, res[r.players[1]].points], ['timeout', 0]);
  // With nobody to share it, the host's answer is a Lone Find.
  assertEquals(res[r.host].loneFind, true);
});

Deno.test('the next round opens after the reveal, and the Raid finishes after the last round', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const seen = [];
  let total = 0;
  for (let round = 1; round <= 7; round++) {
    const s = await tick(db, r, r.host);
    assertEquals([s.round.position, s.status], [round, 'playing']);
    seen.push(s.round.questionId);
    await wait(db, r.roomId, 4);
    const answers = await answersOf(db, s.round.questionId);
    await submit(db, r, r.host, s.round.roundId, answers[3]); // the rarest tier
    const done = await submit(db, r, r.players[1], s.round.roundId, answers[2]);
    assertEquals(done.body.state.round.phase, 'revealed');
    total = done.body.state.players.find(p => p.playerId === r.host).points;
    await wait(db, r.roomId, 5);
    assertEquals((await tick(db, r, r.host)).round.position, round, 'the results stay up for the reveal time');
    await wait(db, r.roomId, 4);
  }
  const end = await tick(db, r, r.host);
  assertEquals(end.status, 'finished');
  assertEquals(new Set(seen).size, 7);
  assert(total <= 700);
});

Deno.test('a Raid\'s questions: approved, not in today\'s or tomorrow\'s daily challenge, unrelated, easiest first', async () => {
  const db = await setup(24);
  const today = await currentDay(db);
  const day = await scheduleDay(db, today);
  const tomorrow = await scheduleDay(db, addDays(today, 1));
  const later = await scheduleDay(db, addDays(today, 2));
  const pending = await createQuestion(db, { text: 'Name a pending thing', category: 'science', answers: [{ canonical: 'thing' }] });
  const players = [player(), player()];
  const ids = await pickRaidQuestions(db, { count: 7, playerIds: players });
  assertEquals(ids.length, 7);
  for (const id of ids) assert(!day.questions.includes(id), 'today\'s daily question used in a Raid');
  for (const id of ids) assert(!tomorrow.questions.includes(id), 'tomorrow\'s daily question used in a Raid');
  // 24 questions, 21 of them on the next three days: the 3 free ones first, then 4 from the day
  // after tomorrow, which is far enough off to fall back on.
  const free = (await db.query(`select id from questions where status in ('approved', 'published')`)).rows.map(r => r.id)
    .filter(id => ![...day.questions, ...tomorrow.questions, ...later.questions].includes(id));
  for (const id of free) assert(ids.includes(id), 'a question free of daily challenges was skipped');
  assertEquals(ids.filter(id => later.questions.includes(id)).length, 4);
  assert(!ids.includes(pending.id), 'an unapproved question used in a Raid');
  const { rows } = await db.query(`select id, status, difficulty from questions where id = any($1::uuid[])`, [`{${ids.join(',')}}`]);
  for (const q of rows) assert(['approved', 'published'].includes(q.status));
  const diff = ids.map(id => rows.find(q => q.id === id).difficulty);
  assertEquals(diff, [...diff].sort());
});

Deno.test('when it must use questions of a scheduled daily challenge, a Raid takes the furthest day first', async () => {
  const db = await setup(31);
  const today = await currentDay(db);
  const days = [];
  for (let i = 0; i < 4; i++) days.push(await scheduleDay(db, addDays(today, i)));
  assert(days.every(d => !d.relaxed.includes('cooldown')), 'the four days should not share questions');
  const ids = await pickRaidQuestions(db, { count: 7, playerIds: [player()] });
  assertEquals(ids.length, 7);
  const on = d => ids.filter(id => days[d].questions.includes(id)).length;
  assertEquals([on(0), on(1), on(2), on(3)], [0, 0, 0, 4]);
});

Deno.test('in the fallback, a third question from one category beats spoiling a nearer day', async () => {
  const db = await setup(31);
  const today = await currentDay(db);
  const days = [];
  for (let i = 0; i < 4; i++) days.push(await scheduleDay(db, addDays(today, i)));
  // Make every spare question and every day +3 question science.
  const { rows: [sci] } = await db.query(`select id from categories where slug = 'science'`);
  const scheduled = days.flatMap(d => d.questions);
  await db.query(`update questions set category_id = $1 where not (id = any($2::uuid[])) or id = any($3::uuid[])`,
    [sci.id, `{${scheduled.join(',')}}`, `{${days[3].questions.join(',')}}`]);
  const ids = await pickRaidQuestions(db, { count: 7, playerIds: [player()] });
  const on = d => ids.filter(id => days[d].questions.includes(id)).length;
  assertEquals([on(0), on(1), on(2), on(3)], [0, 0, 0, 4]);
});

Deno.test('related questions never share a Raid', async () => {
  const db = await setup(9);
  const { rows } = await db.query('select id from questions order by created_at limit 2');
  await db.query(`insert into question_relations (question_id, related_id, kind) values ($1, $2, 'overlap')`, [rows[0].id, rows[1].id]);
  for (let i = 0; i < 10; i++) {
    const ids = await pickRaidQuestions(db, { count: 7, playerIds: [player()] });
    assert(!(ids.includes(rows[0].id) && ids.includes(rows[1].id)));
  }
});

Deno.test('scoring is locked from the whole population when a round opens, and rules are fixed at the start', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  const { rows: [round] } = await db.query('select scoring from raid_rounds where id = $1', [s.round.roundId]);
  assert(round.scoring.tiers && Object.keys(round.scoring.tiers).length === 8, 'scoring not locked when the round opened');
  await db.query(`update scoring_config set value = value || '{"seconds": 60, "lone_find_bonus": 50}' where key = 'raid'`);
  assertEquals((await tick(db, r, r.host)).rules, { rounds: 7, seconds: 25, loneFindBonus: 15, revealSeconds: 8, lives: 3 });
});

Deno.test('a player who drops out shows as disconnected, the round waits for the timer, and they can come back', async () => {
  const db = await setup();
  const r = await started(db, 2);
  const [h, p1, gone] = r.players;
  const s = await tick(db, r, h);
  await wait(db, r.roomId, 20); // nobody ticks for 20 s, then two players come back
  await tick(db, r, p1);
  const st = await tick(db, r, h);
  assertEquals(st.players.find(p => p.playerId === gone).connected, false);
  assertEquals(st.players.find(p => p.playerId === h).connected, true);
  const answers = await answersOf(db, s.round.questionId);
  await submit(db, r, h, s.round.roundId, answers[0]);
  const after = (await submit(db, r, p1, s.round.roundId, answers[1])).body.state;
  assertEquals(after.round.phase, 'open', 'a disconnected player is still in the round');
  await wait(db, r.roomId, 12); // past the end and the grace
  const closed = await tick(db, r, h);
  assertEquals(closed.results.find(x => x.playerId === gone).outcome, 'timeout');
  // Back in with the room code: same place, same points.
  const back = await joinRoom(db, { code: r.code, playerId: gone, displayName: 'P2' });
  assertEquals(back.rejoined, true);
  const mine = await tick(db, r, gone);
  assertEquals(mine.players.find(p => p.playerId === gone).connected, true);
});

Deno.test('leaving: the lobby hands over the host; mid-Raid a player stays in the results; an empty room closes', async () => {
  const db = await setup();
  const lobby = await room(db, 2);
  await leaveRoom(db, { roomId: lobby.roomId, playerId: lobby.host });
  const ls = await raidState(db, { roomId: lobby.roomId, playerId: lobby.players[1] });
  assertEquals(ls.hostId, lobby.players[1]);
  assertEquals(ls.players.length, 2);

  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  await wait(db, r.roomId, 4);
  await leaveRoom(db, { roomId: r.roomId, playerId: r.players[1] });
  const answers = await answersOf(db, s.round.questionId);
  const st = (await submit(db, r, r.host, s.round.roundId, answers[0])).body.state;
  assertEquals(st.round.phase, 'revealed', 'a player who left isn\'t waited for');
  assertEquals(st.players.find(p => p.playerId === r.players[1]).left, true);
  await leaveRoom(db, { roomId: r.roomId, playerId: r.host });
  assertEquals((await raidState(db, { roomId: r.roomId, playerId: r.host })).status, 'abandoned');
});

Deno.test('starting: host only, enough players, enough questions', async () => {
  const db = await setup();
  const solo = await room(db, 0);
  await assertRejects(() => startRaid(db, { roomId: solo.roomId, playerId: solo.host }), RaidError, 'at least 2');
  const r = await room(db, 1);
  await assertRejects(() => startRaid(db, { roomId: r.roomId, playerId: r.players[1] }), RaidError, 'Only the host');
  const small = await createTestDb();
  await bank(small, 5);
  const t = await room(small, 1);
  const e = await assertRejects(() => startRaid(small, { roomId: t.roomId, playerId: t.host }), RaidError);
  assertEquals(e.code, 'not_enough_questions');
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  const late = await assertRejects(() => joinRoom(db, { code: r.code, playerId: player(), displayName: 'Late' }), RaidError);
  assertEquals(late.code, 'already_started');
});

Deno.test('names, codes and heroes are checked; a player is in one Raid at a time', async () => {
  const db = await setup();
  const r = await room(db, 1);
  const taken = await assertRejects(() => joinRoom(db, { code: r.code, playerId: player(), displayName: ' host ' }), RaidError);
  assertEquals(taken.code, 'name_taken');
  for (const [input, code] of [[{ displayName: '' }, 'invalid_name'], [{ displayName: 'x'.repeat(25) }, 'invalid_name'],
    [{ displayName: 'Ok', hero: '<script>' }, 'invalid_hero'], [{ displayName: 'Ok', code: 'AB1' }, 'invalid_code']]) {
    const e = await assertRejects(() => joinRoom(db, { code: r.code, playerId: player(), ...input }), RaidError);
    assertEquals(e.code, code);
  }
  assertEquals((await joinRoom(db, { code: r.code.toLowerCase(), playerId: player(), displayName: 'Lower' })).rejoined, false);
  const other = await createRoom(db, { hostId: r.players[1], displayName: 'Again' });
  const first = await raidState(db, { roomId: r.roomId, playerId: r.host });
  assert(!first.players.some(p => p.playerId === r.players[1]), 'still listed in the first room');
  assert(other.code !== r.code);
});

Deno.test('the state never gives away answers; other players\' wrong answers are never shown', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  const answers = await answersOf(db, s.round.questionId);
  const before = JSON.stringify(s);
  for (const a of answers) assert(!before.includes(a), `answer "${a}" leaked before the reveal`);
  await wait(db, r.roomId, 4);
  await submit(db, r, r.host, s.round.roundId, 'something rude');
  await submit(db, r, r.players[1], s.round.roundId, answers[0]);
  const theirs = await tick(db, r, r.players[1]);
  assertEquals(theirs.results.find(x => x.playerId === r.host).answer, null);
  const mine = await tick(db, r, r.host);
  assertEquals(mine.results.find(x => x.playerId === r.host).answer, 'something rude');
  assertEquals(mine.round.yourAnswer.outcome, 'incorrect');
});

Deno.test('the API: create, join, start and errors', async () => {
  const db = await setup();
  const a = player(), b = player();
  const c = await handleRaid(db, a, { action: 'create', name: 'Ann' });
  assertEquals([c.status, c.body.state.status, c.body.state.players.length], [200, 'lobby', 1]);
  const j = await handleRaid(db, b, { action: 'join', code: c.body.code, name: 'Ben' });
  assertEquals([j.status, j.body.state.players.length], [200, 2]);
  const notHost = await handleRaid(db, b, { action: 'start', roomId: c.body.roomId });
  assertEquals([notHost.status, notHost.body.error.code], [403, 'not_host']);
  const go = await handleRaid(db, a, { action: 'start', roomId: c.body.roomId });
  assertEquals([go.status, go.body.state.status], [200, 'playing']);
  assertEquals((await handleRaid(db, a, { action: 'nope' })).body.error.code, 'unknown_action');
  assertEquals((await handleRaid(db, a, { action: 'tick', roomId: 'x' })).body.error.code, 'invalid_room');
  assertEquals((await handleRaid(db, a, null)).body.error.code, 'bad_request');
  assertEquals((await handleRaid(db, a, { action: 'join', code: 'ZZZZ', name: 'A' })).status, 404);
});

Deno.test('old lobbies and stalled Raids are closed, freeing their codes', async () => {
  const db = await setup();
  const lobby = await room(db, 1);
  const r = await started(db, 1);
  const fresh = await room(db, 1);
  const busy = await room(db, 1);
  await db.query(`update raid_rooms set updated_at = now() - interval '2 hours' where id = any($1::uuid[])`, [`{${lobby.roomId},${r.roomId},${busy.roomId}}`]);
  await db.query(`update raid_participants set last_seen_at = now() - interval '2 hours' where room_id = $1`, [lobby.roomId]);
  assertEquals(await expireRooms(db), 2);
  // A lobby whose players are still checking in stays open, however long they wait.
  assertEquals((await raidState(db, { roomId: busy.roomId, playerId: busy.host })).status, 'lobby');
  assertEquals((await raidState(db, { roomId: lobby.roomId, playerId: lobby.host })).status, 'abandoned');
  assertEquals((await raidState(db, { roomId: r.roomId, playerId: r.host })).status, 'abandoned');
  assertEquals((await raidState(db, { roomId: fresh.roomId, playerId: fresh.host })).status, 'lobby');
});

Deno.test('players can read their own room and its players, and nothing else', async () => {
  const { asRole, makeUser } = await import('./helpers/db.js');
  const db = await setup();
  const a = await makeUser(db), b = await makeUser(db), outsider = await makeUser(db);
  const { roomId, code } = await createRoom(db, { hostId: a, displayName: 'A' });
  await joinRoom(db, { code, playerId: b, displayName: 'B' });
  const mine = await asRole(db, 'authenticated', b, () => db.query('select count(*)::int as n from raid_participants where room_id = $1', [roomId]));
  assertEquals(mine.rows[0].n, 2);
  const theirs = await asRole(db, 'authenticated', outsider, () => db.query('select count(*)::int as n from raid_rooms where id = $1', [roomId]));
  assertEquals(theirs.rows[0].n, 0);
  const rounds = await asRole(db, 'authenticated', b, () => db.query('select count(*)::int as n from raid_rounds'));
  assertEquals(rounds.rows[0].n, 0);
  // Not even the questions picked for their own Raid, before their rounds open.
  await startRaid(db, { roomId, playerId: a });
  const picked = await asRole(db, 'authenticated', b, () => db.query('select count(*)::int as n from raid_room_questions'));
  assertEquals(picked.rows[0].n, 0);
  const { rows: [room] } = await asRole(db, 'authenticated', b, () => db.query('select * from raid_rooms where id = $1', [roomId]));
  assert(!JSON.stringify(room).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g).some(id => id !== roomId && id !== a),
    'the room row names a question');
});

Deno.test('a Raid keeps the grace it started with when the config changes', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  await db.query(`update scoring_config set value = value || '{"grace_seconds": 0}' where key = 'raid'`);
  await wait(db, r.roomId, 29); // 1 s after the end: inside the Raid's 2 s grace
  const [first] = await answersOf(db, s.round.questionId);
  const late = await submit(db, r, r.host, s.round.roundId, first);
  assertEquals([late.status, late.body.result?.outcome], [200, 'correct']);
});

Deno.test('player ids in capitals are the same player', async () => {
  const db = await setup();
  const host = player();
  const { roomId, code } = await createRoom(db, { hostId: host.toUpperCase(), displayName: 'Host' });
  await joinRoom(db, { code, playerId: player().toUpperCase(), displayName: 'Two' });
  await startRaid(db, { roomId, playerId: host.toUpperCase() });
  const st = await advance(db, { roomId, playerId: host.toUpperCase() });
  assertEquals([st.status, st.hostId], ['playing', host]);
});

Deno.test('a round id too big for the database is a bad request, not a server error', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const res = await submit(db, r, r.host, 1e300, 'x');
  assertEquals([res.status, res.body.error.code], [400, 'invalid_round']);
});

Deno.test('a round\'s clock starts once its scoring is locked', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const { rows: [x] } = await db.query(
    `select extract(epoch from r.started_at - clock_timestamp())::float as ahead from raid_rounds r
      join raid_rooms rm on rm.id = r.room_id where rm.id = $1`, [r.roomId]);
  assert(x.ahead > 1 && x.ahead <= 3, `the countdown should still be running (${x.ahead} s left)`);
});

// ---------------------------------------------------------------- lives
// Plays the current round: each entry of `moves` is [playerId, answer] (answer null = no answer).
// Returns the revealed state.
async function playRound(db, r, moves) {
  const s = await tick(db, r, r.host);
  await wait(db, r.roomId, 4);
  const answers = await answersOf(db, s.round.questionId);
  for (const [p, a] of moves) if (a != null) await submit(db, r, p, s.round.roundId, a === 'right' ? answers[2] : a);
  let st = await tick(db, r, r.host);
  if (st.round.phase !== 'revealed') { await wait(db, r.roomId, 30); st = await tick(db, r, r.host); }
  assertEquals(st.round.phase, 'revealed');
  return st;
}
const nextRound = async (db, r) => { await wait(db, r.roomId, 9); return tick(db, r, r.host); };
const livesOf = st => Object.fromEntries(st.players.map(p => [p.name, p.lives]));

Deno.test('the host chooses 1 to 5 lives in the lobby; everyone starts with them', async () => {
  const db = await setup();
  const r = await room(db, 1);
  assertEquals((await tick(db, r, r.host)).rules.lives, 3, 'three by default');
  const notHost = await handleRaid(db, r.players[1], { action: 'lives', roomId: r.roomId, lives: 2 });
  assertEquals([notHost.status, notHost.body.error.code], [403, 'not_host']);
  for (const bad of [0, 6, 2.5, 'x']) {
    assertEquals((await handleRaid(db, r.host, { action: 'lives', roomId: r.roomId, lives: bad })).body.error.code, 'invalid_lives');
  }
  const ok = await handleRaid(db, r.host, { action: 'lives', roomId: r.roomId, lives: 2 });
  assertEquals([ok.status, ok.body.state.rules.lives], [200, 2]);
  assertEquals((await tick(db, r, r.players[1])).rules.lives, 2, 'the others see it');
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  const st = await tick(db, r, r.host);
  assertEquals(livesOf(st), { Host: 2, P1: 2 });
  assertEquals((await handleRaid(db, r.host, { action: 'lives', roomId: r.roomId, lives: 5 })).body.error.code, 'already_started');
});

Deno.test('a wrong or missing answer costs a life; a player out of lives watches and keeps their steps', async () => {
  const db = await setup();
  const r = await room(db, 2);
  await setLives(db, { roomId: r.roomId, playerId: r.host, lives: 1 });
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  const [host, p1, p2] = r.players;

  // Round 1: the host is right, P1 is wrong, P2 doesn't answer.
  let st = await playRound(db, r, [[host, 'right'], [p1, 'nothing like it'], [p2, null]]);
  assertEquals(livesOf(st), { Host: 1, P1: 0, P2: 0 });
  assertEquals(st.players.filter(p => p.out).map(p => p.name), ['P1', 'P2']);
  const p1Points = st.players.find(p => p.name === 'P1').points;

  // Round 2: P1 and P2 can't answer, and the round closes as soon as the host has.
  st = await nextRound(db, r);
  await wait(db, r.roomId, 4);
  const refused = await submit(db, r, p1, st.round.roundId, 'anything');
  assertEquals([refused.status, refused.body.error.code], [409, 'out_of_lives']);
  const answers = await answersOf(db, st.round.questionId);
  const done = await submit(db, r, host, st.round.roundId, answers[1]);
  assertEquals(done.body.state.round.phase, 'revealed', 'nobody waits for players who are out');
  assertEquals(done.body.state.results.map(x => x.name), ['Host'], 'players who are out get no timeout');
  assertEquals(done.body.state.players.find(p => p.name === 'P1').points, p1Points, 'they keep their steps');
  assertEquals(livesOf(done.body.state).Host, 1);
});

Deno.test('when everyone is out of lives the Raid ends early', async () => {
  const db = await setup();
  const r = await room(db, 1);
  await setLives(db, { roomId: r.roomId, playerId: r.host, lives: 1 });
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  const st = await playRound(db, r, [[r.host, 'wrong one'], [r.players[1], null]]);
  assert(st.players.every(p => p.out));
  const end = await nextRound(db, r);
  assertEquals([end.status, end.round.position], ['finished', 1]);
  // Only the question that was played still counts as used in a Raid.
  const { rows } = await db.query(
    `select u.question_id from question_usage u join raid_room_questions rq on rq.question_id = u.question_id
      where rq.room_id = $1 and u.context = 'raid'`, [r.roomId]);
  assertEquals(rows.map(x => x.question_id), [st.round.questionId]);
});

Deno.test('a Raid everyone leaves, or that goes idle, gives back the questions nobody saw', async () => {
  const db = await setup();
  const usesOf = async roomId => (await db.query(
    `select question_id from question_usage where raid_room_id = $1 and context = 'raid'`, [roomId])).rows.map(x => x.question_id);

  // Everyone leaves during round 1.
  const a = await started(db, 1);
  const first = (await tick(db, a, a.host)).round.questionId;
  assertEquals((await usesOf(a.roomId)).length, 7);
  await leaveRoom(db, { roomId: a.roomId, playerId: a.players[1] });
  await leaveRoom(db, { roomId: a.roomId, playerId: a.host });
  assertEquals(await usesOf(a.roomId), [first], 'only the round that opened still counts');

  // Another goes idle during round 1 and is closed.
  const b = await started(db, 1);
  await db.query(`update raid_rooms set updated_at = now() - interval '2 hours' where id = $1`, [b.roomId]);
  assertEquals(await expireRooms(db) >= 1, true);
  assertEquals((await usesOf(b.roomId)).length, 1);
});
