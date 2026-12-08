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
            revealed_at = revealed_at - make_interval(secs => $2), turn_started_at = turn_started_at - make_interval(secs => $2)
      where room_id = $1`, [roomId, secs]);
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

// ---------------------------------------------------------------- turns around the campfire
const turnOf = st => st.round.turn;
const byName = st => Object.fromEntries(st.players.map(p => [p.name, p]));
const nameOf = (st, id) => st.players.find(p => p.playerId === id)?.name;
// The current round, once its countdown is over. Every player's game checks in, as real games do
// (a player whose game stops checking in has their turns skipped).
async function open(db, r) {
  await wait(db, r.roomId, 4);
  return tickAll(db, r);
}
async function tickAll(db, r) {
  for (const p of r.players.slice(1)) await tick(db, r, p);
  return tick(db, r, r.host);
}
// Answers on whoever's turn it is; `pick(answers, n)` chooses the answer for the n-th turn.
async function takeTurn(db, r, st, answer) {
  const res = await submit(db, r, turnOf(st), st.round.roundId, answer);
  if (res.status !== 200) throw new Error(`turn refused: ${JSON.stringify(res.body)}`);
  return res.body;
}
const pass = (db, r, p, roundId) => handleRaid(db, p, { action: 'pass', roomId: r.roomId, roundId });

Deno.test('everyone gets the same prompt, one shared 60-second clock and the same rules', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const [a, b] = await Promise.all(r.players.map(p => tick(db, r, p)));
  assertEquals(a.status, 'playing');
  assertEquals([a.round.questionId, a.round.text], [b.round.questionId, b.round.text]);
  assertEquals([a.round.startsAt, a.round.endsAt], [b.round.startsAt, b.round.endsAt]);
  assertEquals(a.rules, b.rules);
  assertEquals(a.rules, { rounds: 7, seconds: 60, turnSeconds: 20, loneFindBonus: 15, revealSeconds: 12, roundPoints: 100, lives: 3, unlimited: false });
  assertEquals((Date.parse(a.round.endsAt) - Date.parse(a.round.startsAt)) / 1000, 60);
  assertEquals([a.round.position, a.round.of, a.round.phase], [1, 7, 'countdown']);
  assertEquals(a.round.order, r.players, 'round 1 starts with the first to join');
  assertEquals(turnOf(a), r.host);
});

Deno.test('answers are refused during the countdown, off your turn, and after the clock', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  const early = await submit(db, r, r.host, s.round.roundId, 'anything');
  assertEquals([early.status, early.body.error.code], [409, 'round_closed']);
  const st = await open(db, r);
  const [first, second] = await answersOf(db, st.round.questionId);
  const notYours = await submit(db, r, r.players[1], st.round.roundId, first);
  assertEquals([notYours.status, notYours.body.error.code], [409, 'not_your_turn']);
  const ok = await submit(db, r, r.host, st.round.roundId, first);
  assertEquals([ok.status, ok.body.result.outcome], [200, 'correct']);
  assertEquals(turnOf(ok.body.state), r.players[1], 'the turn passed on');
  await wait(db, r.roomId, 70); // past the end and the grace
  const late = await submit(db, r, r.players[1], st.round.roundId, second);
  assertEquals([late.status, late.body.error.code], [409, 'round_closed']);
  const empty = await submit(db, r, r.host, s.round.roundId, '   ');
  assertEquals(empty.status, 409);
});

Deno.test('turns cycle around the fire for 2 to 8 players; the question and the clock never change', async () => {
  for (const n of [2, 3, 4, 5, 6, 7, 8]) {
    const db = await setup();
    const r = await started(db, n - 1);
    let st = await open(db, r);
    const { questionId, endsAt, order } = st.round;
    assertEquals(new Set(order).size, n);
    const answers = await answersOf(db, questionId);
    const seen = [];
    for (let k = 0; k < 2 * n + 1; k++) {
      seen.push(turnOf(st));
      st = (await takeTurn(db, r, st, k % 2 ? `nope ${k}` : answers[k % answers.length])).state;
      assertEquals([st.round.questionId, st.round.endsAt, st.round.phase], [questionId, endsAt, 'open'], `${n} players, turn ${k}`);
    }
    assertEquals(seen, Array.from({ length: 2 * n + 1 }, (_, k) => order[k % n]), `${n} players: one at a time, in order, round and round`);
  }
});

Deno.test('correct scores, wrong costs a heart, your own repeat costs nothing; every answer passes the turn', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const [h, p] = r.players;
  let st = await open(db, r);
  const answers = await answersOf(db, st.round.questionId);
  let res = await takeTurn(db, r, st, answers[1]); // host: Silver
  assertEquals([res.result.outcome, res.result.tier, res.result.points, res.result.lives], ['correct', 1, 30, 3]);
  res = await takeTurn(db, r, res.state, 'not even close'); // P1: wrong
  assertEquals([res.result.outcome, res.result.points, res.result.lives], ['incorrect', 0, 2]);
  res = await takeTurn(db, r, res.state, `alt ${answers[1]}`); // host again: the same answer, spelled another way
  assertEquals([res.result.outcome, res.result.repeat, res.result.points, res.result.lives], ['duplicate', true, 0, 3]);
  res = await takeTurn(db, r, res.state, answers[1]); // P1: the host's answer is fine for P1
  assertEquals([res.result.outcome, res.result.points], ['correct', 30]);
  st = res.state;
  assertEquals([byName(st).Host.lives, byName(st).P1.lives], [3, 2]);
  assertEquals(turnOf(st), h);
  // Your own answers this round come back to you, and only to you (a repeat isn't kept).
  assertEquals((await tick(db, r, h)).round.yours.map(a => a.answer), [answers[1]]);
  const theirs = await tick(db, r, p);
  assertEquals(theirs.round.yours.map(a => [a.answer, a.outcome]), [['not even close', 'incorrect'], [answers[1], 'correct']]);
});

Deno.test('a misspelt answer scores as its answer and costs no heart; given again, however spelled, it is a repeat', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const st = await open(db, r);
  const answers = await answersOf(db, st.round.questionId);
  const slip = s => s.slice(0, 1) + s.slice(2); // its second letter left out
  let res = await takeTurn(db, r, st, slip(answers[1])); // host: Silver, misspelt
  assertEquals([res.result.outcome, res.result.answer, res.result.tier, res.result.points, res.result.lives], ['correct', answers[1], 1, 30, 3]);
  res = await takeTurn(db, r, res.state, slip(answers[3])); // P1: a Relic, misspelt
  assertEquals([res.result.outcome, res.result.answer, res.result.points, res.result.lives], ['correct', answers[3], 100, 3]);
  res = await takeTurn(db, r, res.state, answers[1]); // host: the same answer, spelled right this time
  assertEquals([res.result.outcome, res.result.repeat, res.result.points, res.result.lives], ['duplicate', true, 0, 3]);
  res = await takeTurn(db, r, res.state, slip(answers[7])); // P1: another Relic, past the round's 100 points
  assertEquals([res.result.outcome, res.result.points, res.result.lives], ['correct', 0, 3]);
  assertEquals([byName(res.state).Host.lives, byName(res.state).P1.lives], [3, 3]);
  // Each counted spelling is in Review for an editor, like in the daily.
  const { rows } = await db.query(`select payload->>'reason' as reason from question_review_queue where kind = 'unrecognised_answer' order by id`);
  assertEquals(rows.map(x => x.reason), ['accepted_as_spelling', 'accepted_as_spelling', 'accepted_as_spelling']);
});

Deno.test('at most 100 points a round per player', async () => {
  const db = await setup();
  const r = await started(db, 1);
  let st = await open(db, r);
  const answers = await answersOf(db, st.round.questionId);
  let res = await takeTurn(db, r, st, answers[3]); // Relic: 100
  assertEquals(res.result.points, 100);
  await pass(db, r, r.players[1], st.round.roundId);
  st = await tick(db, r, r.host);
  res = await takeTurn(db, r, st, answers[7]); // another Relic: nothing more this round
  assertEquals([res.result.outcome, res.result.points], ['correct', 0]);
  await wait(db, r.roomId, 70);
  st = await tick(db, r, r.host);
  assertEquals(st.results.find(x => x.playerId === r.host).points, 100);
  assertEquals(byName(st).Host.points, 100);
});

Deno.test('Lone Find: one bonus per player per round, for their best answer nobody else gave', async () => {
  const db = await setup();
  const r = await started(db, 2);
  const [h, p1, p2] = r.players;
  let st = await open(db, r);
  const a = await answersOf(db, st.round.questionId);
  for (const ans of [a[0], `alt ${a[0]}`, a[3], a[1], a[4], a[5]]) st = (await takeTurn(db, r, st, ans)).state;
  await wait(db, r.roomId, 70);
  st = await tick(db, r, h);
  const res = Object.fromEntries(st.results.map(x => [x.playerId, x]));
  // Host: a[0] (shared with P1) and a[1] (alone): one bonus, on a[1].
  assertEquals(res[h].answers.map(x => [x.answer, x.loneFind]), [[a[0], false], [a[1], true]]);
  // P1: a[0] (shared) and a[4] (alone).
  assertEquals(res[p1].answers.map(x => [x.answer, x.loneFind]), [[a[0], false], [a[4], true]]);
  // P2: a[3] (Relic, alone) and a[5] (alone): one bonus, on the better one.
  assertEquals(res[p2].answers.map(x => [x.answer, x.loneFind]), [[a[3], true], [a[5], false]]);
  for (const id of [h, p1, p2]) assertEquals(res[id].bonus, 15);
  assertEquals(res[h].answers[0].sharedWith, 1);
  // The bonus is kept apart from the rarity points.
  const p = Object.fromEntries(st.players.map(x => [x.playerId, x]));
  assertEquals([p[p2].points, p[p2].bonus], [res[p2].points, 15]);
});

Deno.test('two answers sent at once for one turn: only one is taken', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const st = await open(db, r);
  const answers = await answersOf(db, st.round.questionId);
  const both = await Promise.all([submit(db, r, r.host, st.round.roundId, answers[0]), submit(db, r, r.host, st.round.roundId, answers[1])]);
  assertEquals(both.map(b => b.status).sort(), [200, 409]);
  assertEquals(both.find(b => b.status === 409).body.error.code, 'not_your_turn');
  const { rows } = await db.query('select count(*)::int as n from player_submissions where raid_round_id = $1 and player_id = $2', [st.round.roundId, r.host]);
  assertEquals(rows[0].n, 1);
});

Deno.test('only players in the room can answer, and only this room\'s round', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const other = await started(db, 1);
  const s = await open(db, r);
  const o = await tick(db, other, other.host);
  const answers = await answersOf(db, s.round.questionId);
  const stranger = await submit(db, r, player(), s.round.roundId, answers[0]);
  assertEquals([stranger.status, stranger.body.error.code], [403, 'not_in_room']);
  const wrongRound = await submit(db, r, r.host, o.round.roundId, answers[0]);
  assertEquals([wrongRound.status, wrongRound.body.error.code], [404, 'unknown_round']);
  const peek = await handleRaid(db, player(), { action: 'tick', roomId: r.roomId });
  assertEquals([peek.status, peek.body.error.code], [403, 'not_in_room']);
});

Deno.test('a turn passes on when its player is idle for 20 seconds or stops checking in, with no heart lost', async () => {
  const db = await setup();
  const r = await started(db, 2);
  const [h, p1, p2] = r.players;
  await open(db, r);
  for (const p of r.players) await tick(db, r, p);
  await wait(db, r.roomId, 21); // the host sits on the turn
  for (const p of [p1, p2]) await tick(db, r, p);
  let st = await tick(db, r, h);
  assertEquals(turnOf(st), p1);
  assertEquals(byName(st).Host.lives, 3);
  // P1 closes the game: once their game stops checking in, the turn moves past them.
  await wait(db, r.roomId, 16);
  await tick(db, r, p2);
  st = await tick(db, r, h);
  assertEquals(st.players.find(p => p.playerId === p1).connected, false);
  assertEquals(turnOf(st), p2);
  assertEquals(byName(st).P1.lives, 3);
  // Back in with the room code: same place, same hearts, and in the turns again.
  const back = await joinRoom(db, { code: r.code, playerId: p1, displayName: 'P1' });
  assertEquals(back.rejoined, true);
  st = await tick(db, r, p1);
  assertEquals(st.players.find(p => p.playerId === p1).connected, true);
  st = (await takeTurn(db, r, st, 'whatever')).state; // P2
  st = (await takeTurn(db, r, st, 'whatever')).state; // host
  assertEquals(turnOf(st), p1);
});

Deno.test('a turn held by a dropped player waits while nobody who can take it is here', async () => {
  const db = await setup();
  const r = await room(db, 2);
  await setLives(db, { roomId: r.roomId, playerId: r.host, lives: 1 });
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  const [h, p1, p2] = r.players;
  let st = await open(db, r);
  assertEquals(turnOf(st), h);
  st = (await takeTurn(db, r, st, 'wrong')).state; // the host is out, and watches
  assertEquals(turnOf(st), p1);
  await wait(db, r.roomId, 16); // P1 and P2 lose their connection
  st = await tick(db, r, h);
  assertEquals([byName(st).P1.connected, byName(st).P2.connected], [false, false]);
  const { turnNo } = st.round;
  for (let i = 0; i < 3; i++) st = await tick(db, r, h);
  assertEquals([turnOf(st), st.round.turnNo], [p1, turnNo], 'the turn rests with P1');
  await wait(db, r.roomId, 21); // P1's turn runs out: it passes on once, then rests again
  st = await tick(db, r, h);
  assertEquals([turnOf(st), st.round.turnNo], [p2, turnNo + 1]);
  st = await tick(db, r, h);
  assertEquals([turnOf(st), st.round.turnNo], [p2, turnNo + 1]);
  st = await tick(db, r, p1); // P1 is back: the turn goes to whoever is here
  assertEquals(turnOf(st), p1);
});

Deno.test('the clock ends the round: nobody loses a heart for running out of time', async () => {
  const db = await setup();
  const r = await started(db, 1);
  let st = await open(db, r);
  const answers = await answersOf(db, st.round.questionId);
  st = (await takeTurn(db, r, st, answers[0])).state;
  await wait(db, r.roomId, 60); // just past 60 s, still inside the grace
  assertEquals((await tick(db, r, r.host)).round.phase, 'closed');
  await wait(db, r.roomId, 3);
  st = await tick(db, r, r.host);
  assertEquals(st.round.phase, 'revealed');
  assertEquals(st.round.turn, null);
  const res = Object.fromEntries(st.results.map(x => [x.playerId, x]));
  assertEquals(res[r.players[1]].answers, []);
  assertEquals([byName(st).Host.lives, byName(st).P1.lives], [3, 3]);
});

Deno.test('each round starts with the next player; it opens after the reveal or when the host continues; the Raid ends after round 7', async () => {
  const db = await setup();
  const r = await started(db, 2);
  const seen = [];
  for (let round = 1; round <= 7; round++) {
    let st = await open(db, r);
    assertEquals([st.round.position, st.status], [round, 'playing']);
    assertEquals(turnOf(st), r.players[(round - 1) % 3], `round ${round} starts one further along`);
    seen.push(st.round.questionId);
    const answers = await answersOf(db, st.round.questionId);
    st = (await takeTurn(db, r, st, answers[3])).state;
    await wait(db, r.roomId, 62);
    st = await tickAll(db, r);
    assertEquals(st.round.phase, 'revealed');
    if (round === 2) {
      const notHost = await handleRaid(db, r.players[1], { action: 'continue', roomId: r.roomId });
      assertEquals(notHost.body.error.code, 'not_host');
      const go = await handleRaid(db, r.host, { action: 'continue', roomId: r.roomId });
      assertEquals(go.body.state.round.position, 3, 'the host went straight on');
      continue;
    }
    await wait(db, r.roomId, 6);
    assertEquals((await tickAll(db, r)).round.position, round, 'the results stay up for the reveal time');
    await wait(db, r.roomId, 7);
    await tickAll(db, r); // the next round opens
  }
  const end = await tick(db, r, r.host);
  assertEquals([end.status, end.ended], ['finished', 'complete']);
  assertEquals(new Set(seen).size, 7);
  assert(end.players.every(p => p.points <= 700));
  // The Deep Vault: each player's whole Raid.
  const f = end.final;
  assert(f[r.players[0]].finds >= 1 && f[r.players[0]].bestTier === 3 && typeof f[r.players[0]].bestAnswer === 'string');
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
  await db.query(`update scoring_config set value = value || '{"seconds": 30, "lone_find_bonus": 50, "turn_seconds": 5}' where key = 'raid'`);
  const after = (await tick(db, r, r.host)).rules;
  assertEquals([after.seconds, after.loneFindBonus, after.turnSeconds], [60, 15, 20]);
});

Deno.test('leaving: the lobby hands over the host; mid-Raid a player keeps their place in the results but gets no turns; an empty room closes', async () => {
  const db = await setup();
  const lobby = await room(db, 2);
  await leaveRoom(db, { roomId: lobby.roomId, playerId: lobby.host });
  const ls = await raidState(db, { roomId: lobby.roomId, playerId: lobby.players[1] });
  assertEquals(ls.hostId, lobby.players[1]);
  assertEquals(ls.players.length, 2);

  const r = await started(db, 2);
  let st = await open(db, r);
  await leaveRoom(db, { roomId: r.roomId, playerId: r.players[1] });
  st = (await takeTurn(db, r, st, 'anything')).state; // host
  assertEquals(turnOf(st), r.players[2], 'the turn skips a player who left');
  assertEquals(st.players.find(p => p.playerId === r.players[1]).left, true);
  await leaveRoom(db, { roomId: r.roomId, playerId: r.players[2] });
  await leaveRoom(db, { roomId: r.roomId, playerId: r.host });
  assertEquals((await raidState(db, { roomId: r.roomId, playerId: r.host })).status, 'abandoned');
});

Deno.test('answers stay hidden until the reveal; then everyone sees everyone\'s', async () => {
  const db = await setup();
  const r = await started(db, 1);
  const s = await tick(db, r, r.host);
  const answers = await answersOf(db, s.round.questionId);
  for (const a of answers) assert(!JSON.stringify(s).includes(a), `answer "${a}" leaked before the reveal`);
  let st = await open(db, r);
  st = (await takeTurn(db, r, st, 'something rude')).state;
  st = (await takeTurn(db, r, st, answers[0])).state;
  const mid = await tick(db, r, r.players[1]);
  assert(!JSON.stringify(mid).includes('something rude'), 'another player\'s answer leaked mid-round');
  assertEquals(mid.results, null);
  await wait(db, r.roomId, 70);
  const theirs = await tick(db, r, r.players[1]);
  const host = theirs.results.find(x => x.playerId === r.host);
  assertEquals(host.answers.map(a => [a.answer, a.outcome]), [['something rude', 'incorrect']]);
});

Deno.test('the API: create, join, start, pass and errors', async () => {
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
  const r = { roomId: c.body.roomId };
  await wait(db, r.roomId, 4);
  const roundId = go.body.state.round.roundId;
  assertEquals((await pass(db, r, b, roundId)).body.error.code, 'not_your_turn');
  const passed = await pass(db, r, a, roundId);
  assertEquals([passed.status, passed.body.state.round.turn], [200, b]);
  assertEquals(passed.body.state.players.find(p => p.playerId === a).lives, 3, 'passing costs nothing');
  assertEquals((await handleRaid(db, a, { action: 'continue', roomId: r.roomId })).body.error.code, 'not_revealed');
  assertEquals((await handleRaid(db, a, { action: 'nope' })).body.error.code, 'unknown_action');
  assertEquals((await handleRaid(db, a, { action: 'tick', roomId: 'x' })).body.error.code, 'invalid_room');
  assertEquals((await handleRaid(db, a, null)).body.error.code, 'bad_request');
  assertEquals((await handleRaid(db, a, { action: 'join', code: 'ZZZZ', name: 'A' })).status, 404);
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
    [{ displayName: 'Ok', hero: '<script>' }, 'invalid_hero'], [{ displayName: 'Ok', hero: 'constructor' }, 'invalid_hero'],
    [{ displayName: 'Ok', hero: 'paladin' }, 'invalid_hero'], [{ displayName: 'Ok', code: 'AB1' }, 'invalid_code']]) {
    const e = await assertRejects(() => joinRoom(db, { code: r.code, playerId: player(), ...input }), RaidError);
    assertEquals(e.code, code);
  }
  assertEquals((await joinRoom(db, { code: r.code.toLowerCase(), playerId: player(), displayName: 'Lower' })).rejoined, false);
  const other = await createRoom(db, { hostId: r.players[1], displayName: 'Again' });
  const first = await raidState(db, { roomId: r.roomId, playerId: r.host });
  assert(!first.players.some(p => p.playerId === r.players[1]), 'still listed in the first room');
  assert(other.code !== r.code);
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
  await wait(db, r.roomId, 64); // 1 s after the end: inside the Raid's 2 s grace
  const [first] = await answersOf(db, s.round.questionId);
  const late = await submit(db, r, r.host, s.round.roundId, first);
  assertEquals([late.status, late.body.result?.outcome], [200, 'correct']);
});

// ---------------------------------------------------------------- hearts
Deno.test('the host chooses 1 to 10 hearts or unlimited in the lobby; everyone starts with them', async () => {
  const db = await setup();
  const r = await room(db, 1);
  assertEquals((await tick(db, r, r.host)).rules.lives, 3, 'three by default');
  const notHost = await handleRaid(db, r.players[1], { action: 'lives', roomId: r.roomId, lives: 2 });
  assertEquals([notHost.status, notHost.body.error.code], [403, 'not_host']);
  for (const bad of [11, -1, 2.5, 'x', null]) {
    assertEquals((await handleRaid(db, r.host, { action: 'lives', roomId: r.roomId, lives: bad })).body.error.code, 'invalid_lives', String(bad));
  }
  assertEquals((await handleRaid(db, r.host, { action: 'lives', roomId: r.roomId, lives: 10 })).body.state.rules.lives, 10);
  const inf = await handleRaid(db, r.host, { action: 'lives', roomId: r.roomId, lives: 'unlimited' });
  assertEquals([inf.status, inf.body.state.rules.unlimited], [200, true]);
  const ok = await handleRaid(db, r.host, { action: 'lives', roomId: r.roomId, lives: 2 });
  assertEquals([ok.status, ok.body.state.rules.lives, ok.body.state.rules.unlimited], [200, 2, false]);
  assertEquals((await tick(db, r, r.players[1])).rules.lives, 2, 'the others see it');
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  const st = await tick(db, r, r.host);
  assertEquals([byName(st).Host.lives, byName(st).P1.lives], [2, 2]);
  assertEquals((await handleRaid(db, r.host, { action: 'lives', roomId: r.roomId, lives: 5 })).body.error.code, 'already_started');
});

Deno.test('out of hearts: out of the turns, can\'t answer, keeps their steps and stays at the fire', async () => {
  const db = await setup();
  const r = await room(db, 2);
  await setLives(db, { roomId: r.roomId, playerId: r.host, lives: 1 });
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  const [h, p1, p2] = r.players;
  let st = await open(db, r);
  const a = await answersOf(db, st.round.questionId);
  for (const ans of [a[0], a[1], a[2], a[4], a[5]]) st = (await takeTurn(db, r, st, ans)).state; // all right; P2 has a[2]
  const res = await takeTurn(db, r, st, 'no such thing'); // P2: wrong, out
  assertEquals([res.result.lives, res.result.out], [0, true]);
  st = res.state;
  assertEquals([byName(st).P2.out, byName(st).P2.eliminatedRound], [true, 1]);
  st = (await takeTurn(db, r, st, a[6])).state; // host
  assertEquals(turnOf(st), p1);
  st = (await takeTurn(db, r, st, a[7])).state; // P1
  assertEquals(turnOf(st), h, 'P2 is skipped');
  const refused = await submit(db, r, p2, st.round.roundId, 'anything');
  assertEquals([refused.status, refused.body.error.code], [409, 'out_of_lives']);
  await wait(db, r.roomId, 70);
  st = await tickAll(db, r);
  assertEquals(st.players.length, 3, 'still at the fire');
  assertEquals(byName(st).P2.points, st.results.find(x => x.playerId === p2).points, 'P2 keeps the steps from before');
  assert(byName(st).P2.points > 0);
});

Deno.test('the last adventurer standing ends the Raid; the rounds nobody saw are given back', async () => {
  const db = await setup();
  const r = await room(db, 1);
  await setLives(db, { roomId: r.roomId, playerId: r.host, lives: 1 });
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  let st = await open(db, r);
  const res = await takeTurn(db, r, st, 'wrong one'); // host is out: P1 stands alone
  st = res.state;
  assertEquals(st.round.phase, 'revealed', 'the round ends at once');
  await wait(db, r.roomId, 13);
  const end = await tick(db, r, r.host);
  assertEquals([end.status, end.ended, end.round.position], ['finished', 'last_standing', 1]);
  const { rows } = await db.query(`select question_id from question_usage where raid_room_id = $1 and context = 'raid'`, [r.roomId]);
  assertEquals(rows.map(x => x.question_id), [st.round.questionId]);
});

Deno.test('with unlimited hearts nobody is ever out', async () => {
  const db = await setup();
  const r = await room(db, 1);
  await setLives(db, { roomId: r.roomId, playerId: r.host, lives: 'unlimited' });
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  let st = await open(db, r);
  for (let k = 0; k < 12; k++) {
    const res = await takeTurn(db, r, st, `wrong ${k}`);
    assertEquals([res.result.lives, res.result.out], [null, false]);
    st = res.state;
  }
  assertEquals(st.players.map(p => [p.lives, p.out]), [[null, false], [null, false]]);
  assertEquals(st.round.phase, 'open');
});

Deno.test('Raid again: the same party goes to a new lobby, with the same names and heroes', async () => {
  const db = await setup();
  const r = await room(db, 1);
  await setLives(db, { roomId: r.roomId, playerId: r.host, lives: 1 });
  await startRaid(db, { roomId: r.roomId, playerId: r.host });
  const st = await open(db, r);
  await takeTurn(db, r, st, 'wrong');
  await wait(db, r.roomId, 13);
  await tick(db, r, r.host);
  const first = await handleRaid(db, r.players[1], { action: 'again', roomId: r.roomId });
  assertEquals([first.status, first.body.state.status, first.body.state.hostId], [200, 'lobby', r.players[1]]);
  const old = await tick(db, r, r.host);
  assertEquals([old.next.code, old.next.by], [first.body.code, 'P1'], 'the others see who lit the new fire');
  const second = await handleRaid(db, r.host, { action: 'again', roomId: r.roomId });
  assertEquals(second.body.roomId, first.body.roomId);
  assertEquals(second.body.state.players.map(p => p.name).sort(), ['Host', 'P1']);
  const busy = await handleRaid(db, r.host, { action: 'again', roomId: first.body.roomId });
  assertEquals(busy.body.error.code, 'not_finished');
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
