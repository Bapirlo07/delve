// Raid Mode: 2 to 8 players answer the same prompts on the same server timer.
//
// A Raid goes lobby -> playing -> finished (or abandoned when everyone leaves or it goes idle).
//   - The host starts it. Its questions are all chosen then, and its rules (timer, rounds, Lone
//     Find bonus) are copied into the room, so a config change never alters a Raid in progress.
//   - Each round is opened with a short countdown and a fixed end time, both set by the server.
//     Its scoring is locked from the whole player population in the same step, so no answer can
//     arrive before the table exists and the room's own answers never decide rarity.
//   - Answers go through the same validation as daily play (engine/validate.js): one per player
//     per round, the round must be open, and only players in the room can answer.
//   - A round closes once every player in the room has answered, or when its timer (plus a short
//     grace for network delay) runs out. Players who didn't answer get a timeout. Lone Finds are
//     then counted per answer, never per spelling, and the bonus is stored apart from the points.
//   - After the results have been up for reveal_seconds the next round opens, until the last.
// There is no server loop: every player's game calls advance() every second or two, and
// whichever call comes first moves the Raid on. Row locks make that safe to do concurrently.

import { PLAYABLE } from './question-bank.js';
import { lockRaidRoundScoringTx } from './rarity.js';
import { raidRoundAnswers } from './validate.js';
import { currentDay, QUESTION_PICK_LOCK } from './scheduler.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HERO = /^[a-z][a-z-]{0,19}$/;
// No I or O, which are easy to misread as 1 and 0.
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DEFAULTS = {
  seconds: 25, min_players: 2, max_players: 8, lone_find_bonus: 15, grace_seconds: 2, rounds: 7,
  countdown_seconds: 3, reveal_seconds: 8, lobby_minutes: 60, idle_minutes: 15, stale_seconds: 15, lives: 3,
};
export const MAX_LIVES = 5;

export class RaidError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RaidError';
    this.code = code;
  }
}

const int = (v, d, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d));

export async function raidConfig(q) {
  const { rows } = await q.query(`select value from scoring_config where key = 'raid'`);
  const c = { ...DEFAULTS, ...(rows[0]?.value || {}) };
  const min = int(c.min_players, 2, 2, 8);
  return {
    seconds: int(c.seconds, 25, 5, 120),
    min_players: min,
    max_players: int(c.max_players, 8, min, 8),
    lone_find_bonus: int(c.lone_find_bonus, 15, 0, 100),
    grace_seconds: int(c.grace_seconds, 2, 0, 10),
    // At most 7 rounds of at most 100 points: a Raid never goes past 700 steps.
    rounds: int(c.rounds, 7, 1, 7),
    countdown_seconds: int(c.countdown_seconds, 3, 0, 30),
    reveal_seconds: int(c.reveal_seconds, 8, 0, 60),
    lobby_minutes: int(c.lobby_minutes, 60, 1, 1440),
    idle_minutes: int(c.idle_minutes, 15, 1, 1440),
    stale_seconds: int(c.stale_seconds, 15, 3, 300),
    // The default number of lives; the host can choose 1 to MAX_LIVES in the lobby.
    lives: int(c.lives, 3, 1, MAX_LIVES),
  };
}

// Postgres returns uuids in lower case, so ids are compared in lower case too.
function checkPlayer(playerId) {
  if (!UUID.test(String(playerId || ''))) throw new RaidError('invalid_player', 'A valid player id is required');
  return String(playerId).toLowerCase();
}

function cleanName(name) {
  const n = String(name ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (n.length < 1 || n.length > 24) throw new RaidError('invalid_name', 'Names are 1 to 24 characters');
  return n;
}

function cleanHero(hero) {
  if (hero == null || hero === '') return 'knight';
  if (!HERO.test(String(hero))) throw new RaidError('invalid_hero', 'Unknown hero');
  return String(hero);
}

export function cleanCode(code) {
  const c = String(code ?? '').trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(c)) throw new RaidError('invalid_code', 'Room codes are four letters');
  return c;
}

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return [...bytes].map(b => CODE_LETTERS[b % CODE_LETTERS.length]).join('');
}

// Tells clients watching the room row (Realtime) that something changed.
async function touch(tx, roomId) {
  await tx.query('update raid_rooms set version = version + 1, updated_at = now() where id = $1', [roomId]);
}

async function activePlayers(tx, roomId) {
  const { rows } = await tx.query(
    'select player_id, display_name from raid_participants where room_id = $1 and left_at is null order by joined_at, player_id', [roomId]);
  return rows;
}

// ---------------------------------------------------------------- rooms

// Closes lobbies none of their players has checked in on for lobby_minutes, and Raids that
// stopped moving for idle_minutes, which also frees their codes. Rooms someone is busy with
// right now are skipped and looked at next time.
export async function expireRooms(db) {
  const cfg = await raidConfig(db);
  const { rows } = await db.query(
    `with stale as (
       select r.id from raid_rooms r
        where (r.status = 'lobby' and r.updated_at < now() - make_interval(mins => $1)
               and not exists (select 1 from raid_participants p where p.room_id = r.id and p.left_at is null
                                  and p.last_seen_at >= now() - make_interval(mins => $1)))
           or (r.status = 'playing' and r.updated_at < now() - make_interval(mins => $2))
        order by r.id for update skip locked)
     update raid_rooms r set status = 'abandoned', finished_at = now(), version = version + 1, updated_at = now()
       from stale where r.id = stale.id returning r.id`, [cfg.lobby_minutes, cfg.idle_minutes]);
  for (const r of rows) await releaseUnplayed(db, r.id);
  return rows.length;
}

// A Raid that ends early (everyone out of lives, everyone gone, or idle) gives back the questions
// of rounds that never opened: nobody saw them, so they shouldn't keep the daily from using them.
export async function releaseUnplayed(q, roomId) {
  await q.query(
    `delete from question_usage u using raid_room_questions rq
      where u.raid_room_id = $1 and u.context = 'raid' and rq.room_id = $1 and rq.question_id = u.question_id
        and not exists (select 1 from raid_rounds r where r.room_id = $1 and r.position = rq.position)`, [roomId]);
}

// The other open rooms a player is in (normally none, at most one).
async function otherRooms(tx, playerId, keepRoomId) {
  const { rows } = await tx.query(
    `select p.room_id from raid_participants p join raid_rooms r on r.id = p.room_id
      where p.player_id = $1 and p.left_at is null and r.status in ('lobby', 'playing') and p.room_id is distinct from $2`,
    [playerId, keepRoomId]);
  return rows.map(r => r.room_id);
}

// Locks rooms in one fixed order (by id), so two players swapping rooms at the same moment
// wait for each other instead of deadlocking.
async function lockRooms(tx, ids) {
  if (ids.length) await tx.query('select id from raid_rooms where id = any($1::uuid[]) order by id for update', [`{${ids.join(',')}}`]);
}

// A player is in one Raid at a time: joining or creating one leaves any other.
async function leaveOthers(tx, playerId, keepRoomId) {
  for (const id of await otherRooms(tx, playerId, keepRoomId)) await leaveTx(tx, id, playerId);
}

export async function createRoom(db, { hostId: rawHostId, displayName, hero }) {
  const hostId = checkPlayer(rawHostId);
  const name = cleanName(displayName);
  const h = cleanHero(hero);
  await expireRooms(db);
  return db.transaction(async tx => {
    await lockRooms(tx, await otherRooms(tx, hostId, null));
    await leaveOthers(tx, hostId, null);
    // The default lives are stored with the room, so the lobby shows them without reading the
    // config on every tick; the host can change them before the start.
    const cfg = await raidConfig(tx);
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = randomCode();
      // The code is unique among open rooms only; a clash just means another try.
      const { rows: [room] } = await tx.query(
        `insert into raid_rooms (code, host_id, settings) values ($1, $2, $3) on conflict do nothing returning id`,
        [code, hostId, JSON.stringify({ lives: cfg.lives })]);
      if (!room) continue;
      await tx.query(
        `insert into raid_participants (room_id, player_id, display_name, hero) values ($1, $2, $3, $4)`, [room.id, hostId, name, h]);
      return { roomId: room.id, code };
    }
    throw new RaidError('no_code', 'Could not find a free room code; try again');
  });
}

export async function joinRoom(db, { code, playerId: rawPlayerId, displayName, hero }) {
  const playerId = checkPlayer(rawPlayerId);
  const c = cleanCode(code);
  const name = cleanName(displayName);
  const h = cleanHero(hero);
  return db.transaction(async tx => {
    const { rows: [found] } = await tx.query(`select id from raid_rooms where code = $1 and status in ('lobby', 'playing')`, [c]);
    if (!found) throw new RaidError('room_not_found', 'No open Raid has that code');
    // This room and any the player is leaving are locked together, in id order. Holding this
    // room's lock also means two players can't both take the last place.
    await lockRooms(tx, [found.id, ...await otherRooms(tx, playerId, found.id)]);
    const { rows: [room] } = await tx.query(`select * from raid_rooms where id = $1 and status in ('lobby', 'playing')`, [found.id]);
    if (!room) throw new RaidError('room_not_found', 'No open Raid has that code');
    const cfg = await raidConfig(tx);
    const { rows: [me] } = await tx.query('select * from raid_participants where room_id = $1 and player_id = $2', [room.id, playerId]);

    if (me) {
      // Coming back: after a dropped connection, a reload, or leaving by mistake.
      await leaveOthers(tx, playerId, room.id);
      if (me.left_at && room.status === 'lobby') await deleteParticipant(tx, room.id, playerId);
      else {
        await tx.query(
          `update raid_participants set left_at = null, connected = true, last_seen_at = now() where room_id = $1 and player_id = $2`,
          [room.id, playerId]);
        await touch(tx, room.id);
        return { roomId: room.id, code: room.code, rejoined: true };
      }
    }
    if (room.status !== 'lobby') throw new RaidError('already_started', 'That Raid has already started');
    const active = await activePlayers(tx, room.id);
    if (active.length >= cfg.max_players) throw new RaidError('room_full', `That Raid is full (${cfg.max_players} players)`);
    if (active.some(p => p.display_name.toLowerCase() === name.toLowerCase())) throw new RaidError('name_taken', 'Someone in that Raid already has that name');
    await leaveOthers(tx, playerId, room.id);
    await tx.query(
      `insert into raid_participants (room_id, player_id, display_name, hero) values ($1, $2, $3, $4)`, [room.id, playerId, name, h]);
    await touch(tx, room.id);
    return { roomId: room.id, code: room.code, rejoined: false };
  });
}

async function deleteParticipant(tx, roomId, playerId) {
  await tx.query('delete from raid_participants where room_id = $1 and player_id = $2', [roomId, playerId]);
}

async function leaveTx(tx, roomId, playerId) {
  const { rows: [room] } = await tx.query('select * from raid_rooms where id = $1 for update', [roomId]);
  if (!room || !['lobby', 'playing'].includes(room.status)) return { left: false };
  const { rows: [me] } = await tx.query(
    'select 1 from raid_participants where room_id = $1 and player_id = $2 and left_at is null', [roomId, playerId]);
  if (!me) return { left: false };
  // In the lobby a player simply goes; once playing they stay in the results, marked as left.
  if (room.status === 'lobby') await deleteParticipant(tx, roomId, playerId);
  else await tx.query('update raid_participants set left_at = now(), connected = false where room_id = $1 and player_id = $2', [roomId, playerId]);
  const rest = await activePlayers(tx, roomId);
  if (!rest.length) {
    await tx.query(`update raid_rooms set status = 'abandoned', finished_at = now() where id = $1`, [roomId]);
    await releaseUnplayed(tx, roomId);
  } else if (room.host_id === playerId) {
    await tx.query('update raid_rooms set host_id = $2 where id = $1', [roomId, rest[0].player_id]);
  }
  await touch(tx, roomId);
  return { left: true };
}

export async function leaveRoom(db, { roomId, playerId }) {
  const player = checkPlayer(playerId);
  return db.transaction(tx => leaveTx(tx, roomId, player));
}

// ---------------------------------------------------------------- questions

// Questions for a Raid: approved ones with answers, never a prompt of today's or tomorrow's
// daily challenge (the reveal shows answers, which would spoil it), and prompts of later days
// already scheduled only if nothing else is left, no two that are duplicates, variants or overlapping answer sets,
// at most two per category if the bank allows, and those the room's players have seen least
// come first. Played easiest first, so the Raid gets harder as it goes deeper.
export async function pickRaidQuestions(q, { count, playerIds }) {
  const today = await currentDay(q);
  const { rows: candidates } = await q.query(
    `select q.id, c.slug as category, q.difficulty,
            (select count(distinct s.player_id) from player_submissions s
              where s.question_id = q.id and s.player_id = any($2::uuid[]) and s.submitted_at > now() - interval '30 days')::int as seen,
            (select to_char(min(d.day), 'YYYY-MM-DD') from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id
              where dq.question_id = q.id and d.day > $3::date + 1) as upcoming
       from questions q join categories c on c.id = q.category_id
      where q.status = any($1::question_status[]) and q.answer_diversity > 0
        and q.id not in (select dq.question_id from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id
                          where d.day between $3::date and $3::date + 1)`,
    [`{${PLAYABLE.join(',')}}`, `{${playerIds.join(',')}}`, today]);
  const { rows: rel } = await q.query('select question_id, related_id from question_relations');
  const related = new Map();
  for (const r of rel) {
    for (const [a, b] of [[r.question_id, r.related_id], [r.related_id, r.question_id]]) {
      if (!related.has(a)) related.set(a, new Set());
      related.get(a).add(b);
    }
  }
  const order = candidates.map(c => ({ ...c, r: Math.random() })).sort((a, b) => a.seen - b.seen || a.r - b.r);
  // Questions free of daily challenges first. Only if those run out, questions already in a later
  // daily challenge, a day at a time from the furthest, so any challenge a Raid does spoil is as
  // far off as possible. Within each group the category limit gives way before moving on: a
  // third question from one category is better than spoiling a nearer day.
  const days = [...new Set(candidates.map(c => c.upcoming).filter(Boolean))].sort().reverse();
  const chosen = [];
  for (const group of [null, ...days]) {
    for (const perCategory of [2, Infinity]) {
      for (const c of order) {
        if (chosen.length >= count) break;
        if ((c.upcoming || null) !== group) continue;
        if (chosen.some(x => x.id === c.id || related.get(c.id)?.has(x.id))) continue;
        if (chosen.filter(x => x.category === c.category).length >= perCategory) continue;
        chosen.push(c);
      }
    }
  }
  return chosen.sort((a, b) => a.difficulty - b.difficulty || a.r - b.r).map(c => c.id);
}

// ---------------------------------------------------------------- play

// The host chooses how many lives each player gets, in the lobby only.
export async function setLives(db, { roomId, playerId: rawPlayerId, lives }) {
  const playerId = checkPlayer(rawPlayerId);
  const n = Number(lives);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIVES) throw new RaidError('invalid_lives', `Lives are 1 to ${MAX_LIVES}`);
  return db.transaction(async tx => {
    const { rows: [room] } = await tx.query('select host_id, status from raid_rooms where id = $1 for update', [roomId]);
    if (!room) throw new RaidError('room_not_found', 'That Raid does not exist');
    if (room.host_id !== playerId) throw new RaidError('not_host', 'Only the host can choose the lives');
    if (room.status !== 'lobby') throw new RaidError('already_started', 'That Raid has already started');
    await tx.query(`update raid_rooms set settings = settings || $2::jsonb where id = $1`, [roomId, JSON.stringify({ lives: n })]);
    await touch(tx, roomId);
    return { lives: n };
  });
}

export async function startRaid(db, { roomId, playerId: rawPlayerId }) {
  const playerId = checkPlayer(rawPlayerId);
  return db.transaction(async tx => {
    const { rows: [room] } = await tx.query('select * from raid_rooms where id = $1 for update', [roomId]);
    if (!room) throw new RaidError('room_not_found', 'That Raid does not exist');
    if (room.host_id !== playerId) throw new RaidError('not_host', 'Only the host can start the Raid');
    if (room.status !== 'lobby') throw new RaidError('already_started', 'That Raid has already started');
    const cfg = await raidConfig(tx);
    const players = await activePlayers(tx, roomId);
    if (players.length < cfg.min_players) throw new RaidError('not_enough_players', `A Raid needs at least ${cfg.min_players} players`);
    // Taken by the daily scheduler too, so a Raid and a new daily challenge never choose at the
    // same moment without seeing each other's picks.
    await tx.query('select pg_advisory_xact_lock($1)', [QUESTION_PICK_LOCK]);
    const ids = await pickRaidQuestions(tx, { count: cfg.rounds, playerIds: players.map(p => p.player_id) });
    if (ids.length < cfg.rounds) throw new RaidError('not_enough_questions', `Only ${ids.length} questions are available; a Raid needs ${cfg.rounds}`);
    const rules = {
      rounds: cfg.rounds, seconds: cfg.seconds, lone_find_bonus: cfg.lone_find_bonus, grace_seconds: cfg.grace_seconds,
      countdown_seconds: cfg.countdown_seconds, reveal_seconds: cfg.reveal_seconds,
      lives: int(room.settings?.lives, cfg.lives, 1, MAX_LIVES),
    };
    await tx.query(
      `update raid_rooms set status = 'playing', started_at = now(), settings = settings || $2::jsonb where id = $1`,
      [roomId, JSON.stringify(rules)]);
    await tx.query('update raid_participants set lives_left = $2 where room_id = $1 and left_at is null', [roomId, rules.lives]);
    for (const [i, id] of ids.entries()) {
      await tx.query('insert into raid_room_questions (room_id, position, question_id) values ($1, $2, $3)', [roomId, i + 1, id]);
      await tx.query(
        `insert into question_usage (question_id, used_on, context, raid_room_id) values ($1, (now() at time zone 'utc')::date, 'raid', $2)`, [id, roomId]);
    }
    await openRound(tx, roomId, 1, ids[0], rules);
    await touch(tx, roomId);
    return { started: true, rounds: ids.length };
  });
}

async function openRound(tx, roomId, position, questionId, rules) {
  const { rows: [r] } = await tx.query(
    `insert into raid_rounds (room_id, position, question_id, scoring, started_at, ends_at)
     values ($1, $2, $3, '{}', now(), now()) on conflict (room_id, position) do nothing returning id`,
    [roomId, position, questionId]);
  if (!r) return null;
  await lockRaidRoundScoringTx(tx, r.id);
  // The clock starts once the scoring is ready (the real time, not the transaction's start), so
  // a slow scoring lock can't eat into the countdown or the answer time.
  await tx.query(
    `update raid_rounds set started_at = c.t + make_interval(secs => $2), ends_at = c.t + make_interval(secs => $2 + $3)
       from (select clock_timestamp() as t) c where id = $1`, [r.id, rules.countdown_seconds, rules.seconds]);
  return Number(r.id);
}

// Closes a round: timeouts for players in the room who didn't answer, Lone Find bonuses, and the
// players' totals. Runs once; the round row lock waits for answers still being stored.
async function revealTx(tx, room, round) {
  const rules = room.settings;
  await tx.query(
    `insert into player_submissions (question_id, player_id, context, raid_round_id, raw_text, normalized, outcome, points)
     select $1, p.player_id, 'raid', $2, '', '', 'timeout', 0 from raid_participants p
      where p.room_id = $3 and p.left_at is null and coalesce(p.lives_left, 1) > 0
        and not exists (select 1 from player_submissions s where s.raid_round_id = $2 and s.player_id = p.player_id)
     on conflict do nothing`,
    [round.question_id, round.id, room.id]);
  // A Lone Find needs someone else in the round to have missed it: with one player left there is
  // nobody to compare against.
  const { rows: [n] } = await tx.query(`select count(*)::int as n from player_submissions where raid_round_id = $1 and context = 'raid'`, [round.id]);
  const bonus = Number(rules.lone_find_bonus) || 0;
  if (n.n >= 2 && bonus > 0) {
    const lone = (await raidRoundAnswers(tx, round.id)).filter(a => a.loneFind).map(a => a.submissionId);
    if (lone.length) await tx.query(`update player_submissions set bonus_points = $2 where id = any($1::bigint[])`, [`{${lone.join(',')}}`, bonus]);
  }
  await tx.query(
    `update raid_participants p set total_points = p.total_points + s.points, bonus_points = p.bonus_points + s.bonus
       from (select player_id, sum(points)::int as points, sum(bonus_points)::int as bonus
               from player_submissions where raid_round_id = $1 and context = 'raid' group by player_id) s
      where p.room_id = $2 and p.player_id = s.player_id`, [round.id, room.id]);
  // A round that scored nothing (wrong or no answer) costs a life.
  await tx.query(
    `update raid_participants p set lives_left = p.lives_left - 1
      where p.room_id = $2 and p.lives_left > 0
        and exists (select 1 from player_submissions s where s.raid_round_id = $1 and s.player_id = p.player_id and s.outcome <> 'correct')`,
    [round.id, room.id]);
  await tx.query('update raid_rounds set revealed_at = now() where id = $1', [round.id]);
}

// Moves the Raid on if it is due, records that this player is still here, and returns what they
// should see. Every player's game calls it every second or two; it is safe to call at any time.
export async function advance(db, { roomId, playerId: rawPlayerId }) {
  const playerId = checkPlayer(rawPlayerId);
  return db.transaction(async tx => {
    const { rows: [room] } = await tx.query('select * from raid_rooms where id = $1 for update', [roomId]);
    if (!room) throw new RaidError('room_not_found', 'That Raid does not exist');
    const { rows: [me] } = await tx.query(
      'select connected from raid_participants where room_id = $1 and player_id = $2 and left_at is null', [roomId, playerId]);
    if (!me) throw new RaidError('not_in_room', 'You are not in this Raid');
    const cfg = await raidConfig(tx);
    let changed = !me.connected;
    await tx.query('update raid_participants set last_seen_at = now(), connected = true where room_id = $1 and player_id = $2', [roomId, playerId]);
    const { rows: gone } = await tx.query(
      `update raid_participants set connected = false
        where room_id = $1 and connected and left_at is null and last_seen_at < now() - make_interval(secs => $2) returning player_id`,
      [roomId, cfg.stale_seconds]);
    if (gone.length) changed = true;

    if (room.status === 'playing') {
      const rules = room.settings;
      const { rows: [round] } = await tx.query(
        `select r.*, now() > r.ends_at + make_interval(secs => $2) as timed_out, now() >= r.started_at as started,
                now() >= r.revealed_at + make_interval(secs => $3) as reveal_done
           from raid_rounds r where r.room_id = $1 order by r.position desc limit 1 for update`,
        [roomId, Number(rules.grace_seconds) || 0, Number(rules.reveal_seconds) || 0]);
      if (round && !round.revealed_at) {
        let due = round.timed_out;
        if (!due && round.started) {
          const { rows: [w] } = await tx.query(
            `select count(*)::int as n from raid_participants p where p.room_id = $1 and p.left_at is null
               and coalesce(p.lives_left, 1) > 0
               and not exists (select 1 from player_submissions s where s.raid_round_id = $2 and s.player_id = p.player_id)`,
            [roomId, round.id]);
          due = w.n === 0;
        }
        if (due) { await revealTx(tx, room, round); changed = true; }
      } else if (round && round.reveal_done) {
        const { rows: [next] } = await tx.query(
          'select question_id from raid_room_questions where room_id = $1 and position = $2', [roomId, round.position + 1]);
        // Nobody left with a life: the Raid is over early.
        const { rows: [alive] } = await tx.query(
          `select count(*)::int as n from raid_participants where room_id = $1 and left_at is null and coalesce(lives_left, 1) > 0`, [roomId]);
        if (next && alive.n > 0) {
          await openRound(tx, roomId, round.position + 1, next.question_id, rules);
        } else {
          await tx.query(`update raid_rooms set status = 'finished', finished_at = now() where id = $1`, [roomId]);
          if (next) await releaseUnplayed(tx, roomId);
        }
        changed = true;
      }
    }
    if (changed) await touch(tx, roomId);
    return raidState(tx, { roomId, playerId });
  });
}

// What one player sees. Prompts only, never answers; other players' answers only once the round
// is revealed, and their wrong answers never (they could be anything).
export async function raidState(q, { roomId, playerId: rawPlayerId }) {
  const playerId = checkPlayer(rawPlayerId);
  const { rows: [room] } = await q.query(
    `select r.*, to_json(now()) as server_now,
            (select count(*)::int from raid_room_questions x where x.room_id = r.id) as question_count
       from raid_rooms r where r.id = $1`, [roomId]);
  if (!room) throw new RaidError('room_not_found', 'That Raid does not exist');
  const { rows: people } = await q.query(
    `select player_id, display_name, hero, connected, left_at, total_points, bonus_points, lives_left
       from raid_participants where room_id = $1 order by joined_at, player_id`, [roomId]);
  const { rows: [round] } = await q.query(
    `select r.id, r.position, r.question_id, q.text, to_json(r.started_at) as starts_at, to_json(r.ends_at) as ends_at,
            to_json(r.revealed_at) as revealed_at,
            case when r.revealed_at is not null then 'revealed' when now() < r.started_at then 'countdown'
                 when now() <= r.ends_at then 'open' else 'closed' end as phase
       from raid_rounds r join questions q on q.id = r.question_id
      where r.room_id = $1 order by r.position desc limit 1`, [roomId]);
  const settings = room.settings || {};
  const state = {
    roomId: room.id,
    code: room.code,
    status: room.status,
    version: room.version,
    hostId: room.host_id,
    you: playerId,
    serverNow: room.server_now,
    rules: {
      rounds: settings.rounds ?? null, seconds: settings.seconds ?? null,
      loneFindBonus: settings.lone_find_bonus ?? null, revealSeconds: settings.reveal_seconds ?? null,
      // Chosen by the host in the lobby, else the default; fixed once the Raid starts.
      lives: settings.lives ?? null,
    },
    players: people.map(p => ({
      playerId: p.player_id, name: p.display_name, hero: p.hero, connected: p.connected, left: p.left_at !== null,
      points: p.total_points, bonus: p.bonus_points, host: p.player_id === room.host_id,
      lives: p.lives_left, out: p.lives_left === 0,
    })),
    round: null,
    results: null,
  };
  if (round) {
    const { rows: subs } = await q.query(
      `select s.player_id, s.raw_text, s.outcome, s.tier, s.points, s.bonus_points, a.canonical
         from player_submissions s left join accepted_answers a on a.id = s.answer_id
        where s.raid_round_id = $1 and s.context = 'raid'`, [round.id]);
    const mine = subs.find(s => s.player_id === playerId);
    state.round = {
      roundId: Number(round.id), position: round.position, of: room.question_count,
      questionId: round.question_id, text: round.text,
      startsAt: round.starts_at, endsAt: round.ends_at, revealedAt: round.revealed_at, phase: round.phase,
      answered: subs.filter(s => s.outcome !== 'timeout').map(s => s.player_id),
      yourAnswer: mine && mine.outcome !== 'timeout' ? resultView(mine, true) : null,
    };
    if (round.phase === 'revealed') state.results = await roundResults(q, Number(round.id), playerId);
  }
  return state;
}

function resultView(s, own) {
  const correct = s.outcome === 'correct';
  return {
    // Players see the answer as the game knows it; only their own wrong answers come back as typed.
    answer: correct ? s.canonical : own ? s.raw_text || null : null,
    outcome: s.outcome,
    tier: s.tier,
    points: s.points,
    bonus: s.bonus_points,
  };
}

// Everyone's result for a revealed round, best first.
export async function roundResults(q, roundId, viewerId = null) {
  const { rows } = await q.query(
    `select s.player_id, p.display_name, s.raw_text, s.outcome, s.tier, s.points, s.bonus_points, a.canonical,
            (select count(distinct s2.player_id) from player_submissions s2
              where s2.raid_round_id = s.raid_round_id and s2.outcome = 'correct' and s2.answer_id = s.answer_id)::int as same
       from player_submissions s
       join raid_rounds r on r.id = s.raid_round_id
       join raid_participants p on p.room_id = r.room_id and p.player_id = s.player_id
       left join accepted_answers a on a.id = s.answer_id
      where s.raid_round_id = $1 and s.context = 'raid'
      order by s.points + s.bonus_points desc, p.display_name`, [roundId]);
  return rows.map(r => ({
    playerId: r.player_id, name: r.display_name, ...resultView(r, r.player_id === viewerId),
    loneFind: r.bonus_points > 0, sharedWith: r.outcome === 'correct' ? r.same - 1 : 0,
  }));
}
