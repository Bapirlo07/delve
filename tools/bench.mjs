#!/usr/bin/env -S deno run --allow-read --allow-env
// Load test for the question engine, on an in-memory Postgres (PGlite) filled with a large
// generated question bank. PGlite runs Postgres in WebAssembly on one thread, so a real Supabase
// database is faster; these numbers are an upper bound for one connection.
//
//   deno task bench                                   500 questions × 150 answers
//   deno task bench --questions 1000 --answers 300
//   deno task bench --submissions 3000
//
// Prints timings for: answer validation (correct, wrong, spelling variants), scheduling and
// locking a day, a rarity refresh over many players' answers, and a full eight-player Raid round.

import { createLocalDb } from './local-db.js';
import { submitAnswer } from '../engine/validate.js';
import { scheduleDay, lockDue, currentDay } from '../engine/scheduler.js';
import { refreshRarity } from '../engine/rarity.js';
import { createRoom, joinRoom, startRaid, advance } from '../engine/raid.js';

const args = Deno.args;
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? Number(args[i + 1]) || d : d; };
const N = opt('--questions', 500);
const M = opt('--answers', 150);
const SUBS = opt('--submissions', 2000);

const ms = t0 => performance.now() - t0;
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const fmt = x => `${x.toFixed(1)} ms`;
const rows = [];
const report = (what, t, note = '') => { rows.push([what, t, note]); console.log(`  ${what}: ${t}${note ? ` (${note})` : ''}`); };

console.log(`Building a bank of ${N} questions × ${M} answers…`);
let t0 = performance.now();
const db = await createLocalDb();
await db.exec(`
  alter table accepted_answers disable trigger user;
  insert into questions (text, text_norm, category_id, difficulty, status, answer_diversity)
    select 'Name bench thing ' || g, 'name bench thing ' || g,
           (select id from categories order by id offset (g % 8) limit 1), (g % 3) + 1, 'approved', ${M}
      from generate_series(1, ${N}) g;
  insert into accepted_answers (question_id, canonical, canonical_norm, provisional_tier, active, source_kind)
    select q.id, 'Answer ' || k, 'answer ' || k, k % 4, true, 'manual'
      from questions q cross join generate_series(1, ${M}) k;
  insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind)
    select a.id, a.question_id, a.canonical, a.canonical_norm, 'canonical' from accepted_answers a;
  insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind)
    select a.id, a.question_id, 'Other ' || a.canonical, 'other ' || a.canonical_norm, 'spelling' from accepted_answers a;
  alter table accepted_answers enable trigger user;
  analyze;
`);
const { rows: qs } = await db.query('select id from questions');
const ids = qs.map(r => r.id);
report('Build the bank', fmt(ms(t0)), `${N * M} answers, ${N * M * 2} written forms`);

// ---------------------------------------------------------------- validation
console.log(`\nValidating ${SUBS} answers…`);
const kinds = { correct: [], spelling: [], wrong: [] };
for (let i = 0; i < SUBS; i++) {
  const q = ids[i % ids.length];
  const k = 1 + (i * 7) % M;
  const kind = i % 3 === 0 ? 'correct' : i % 3 === 1 ? 'spelling' : 'wrong';
  const raw = kind === 'correct' ? `ANSWER ${k}!` : kind === 'spelling' ? `other answer ${k}` : `nothing like it ${i % 50}`;
  const s = performance.now();
  await submitAnswer(db, { questionId: q, playerId: crypto.randomUUID(), context: 'practice', raw });
  kinds[kind].push(ms(s));
}
for (const [k, xs] of Object.entries(kinds)) {
  report(`Validate a ${k} answer`, `p50 ${fmt(pct(xs, 50))} · p95 ${fmt(pct(xs, 95))} · p99 ${fmt(pct(xs, 99))}`, `${xs.length} answers`);
}

// ---------------------------------------------------------------- daily
console.log('\nScheduling a day…');
const today = await currentDay(db);
t0 = performance.now();
await scheduleDay(db, today);
report('Schedule a day', fmt(ms(t0)), `choosing 7 of ${N}`);
t0 = performance.now();
await lockDue(db);
report('Lock its scoring', fmt(ms(t0)), '7 rarity snapshots');

// ---------------------------------------------------------------- rarity
console.log('\nRefreshing rarity…');
const hot = ids.slice(0, 50);
const { rows: [{ id: challengeId }] } = await db.query('select id from daily_challenges limit 1');
await db.exec(`
  insert into player_submissions (question_id, player_id, context, challenge_id, raw_text, normalized, answer_id, outcome, tier, points)
    select a.question_id, gen_random_uuid(), 'daily', ${Number(challengeId)}, a.canonical, a.canonical_norm, a.id, 'correct', 0, 10
      from accepted_answers a cross join generate_series(1, 4) g
     where a.question_id = any('{${hot.join(',')}}'::uuid[]);
  analyze player_submissions;`);
const { rows: [{ n: answers }] } = await db.query(`select count(*)::int as n from player_submissions where context = 'daily'`);
t0 = performance.now();
const refreshed = await refreshRarity(db);
report('Refresh rarity', fmt(ms(t0)), `${refreshed.length ?? refreshed} questions, ${answers} players' answers`);

// ---------------------------------------------------------------- raid
console.log('\nPlaying a Raid round with 8 players…');
t0 = performance.now();
const host = crypto.randomUUID();
const { roomId, code } = await createRoom(db, { hostId: host, displayName: 'Host' });
const players = [host];
for (let i = 1; i < 8; i++) { const p = crypto.randomUUID(); await joinRoom(db, { code, playerId: p, displayName: `P${i}` }); players.push(p); }
const lobbyMs = ms(t0);
t0 = performance.now();
await startRaid(db, { roomId, playerId: host });
const startMs = ms(t0);
await db.query(`update raid_rounds set started_at = now() - interval '1 second', ends_at = now() + interval '24 seconds' where room_id = $1`, [roomId]);
const { rows: [round] } = await db.query('select id, question_id from raid_rounds where room_id = $1', [roomId]);
const ticks = [];
for (const p of players) { const s = performance.now(); await advance(db, { roomId, playerId: p }); ticks.push(ms(s)); }
t0 = performance.now();
await Promise.all(players.map((p, i) => submitAnswer(db, { questionId: round.question_id, playerId: p, context: 'raid', raidRoundId: Number(round.id), raw: `answer ${i + 1}` })));
const submitMs = ms(t0);
t0 = performance.now();
const st = await advance(db, { roomId, playerId: host });
const revealMs = ms(t0);
report('Raid: create a room and seat 8 players', fmt(lobbyMs));
report('Raid: start (choose 7 questions, open round 1)', fmt(startMs));
report('Raid: one player\'s check-in', `p50 ${fmt(pct(ticks, 50))} · max ${fmt(Math.max(...ticks))}`);
report('Raid: 8 answers at once', fmt(submitMs));
report('Raid: close the round and reveal', fmt(revealMs), `${st.results.filter(r => r.loneFind).length} Lone Finds`);

console.log('\n| What | Time | Notes |\n|---|---|---|');
for (const [w, t, n] of rows) console.log(`| ${w} | ${t} | ${n} |`);
await db.close();
