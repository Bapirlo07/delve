// Raid Mode: 2 to 8 players around one campfire, taking turns on one question per round.
//
// A Raid goes lobby -> playing -> finished (or abandoned when everyone leaves or it goes idle).
//   - The host chooses the hearts (1 to 10, or unlimited) and starts it. Its questions are all
//     chosen then, and its rules are copied into the room, so a config change never alters a
//     Raid in progress.
//   - Each round has one question and one shared clock (60 seconds), both set by the server, and
//     its scoring is locked from the whole player population as it opens.
//   - Players answer one at a time in a turn order that cycles until the clock runs out, one
//     answer a turn. Correct scores its tier (at most round_points a round per player), wrong
//     costs a heart, a repeat of your own answer costs nothing; every answer passes the turn on.
//     A player with no hearts left watches from the fire and keeps their steps.
//   - When the clock runs out the round is revealed: everyone's answers, and Lone Finds (at most
//     one bonus per player per round, stored apart from the points).
//   - After the results have been up for reveal_seconds (or the host continues) the next round
//     opens, starting with the next player, until the last; or the Raid ends early when nobody,
//     or only one adventurer, is left standing.
// There is no server loop: every player's game calls advance() every second or two, and
// whichever call comes first moves the Raid on. Row locks make that safe to do concurrently.

import { PLAYABLE } from './question-bank.js';
import { lockRaidRoundScoringTx } from './rarity.js';
import { raidRoundAnswers, submitAnswerTx, cleanInput } from './validate.js';
import { currentDay, QUESTION_PICK_LOCK } from './scheduler.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The heroes the game can draw (js/campfire.js); anything else is refused.
export const HEROES = ['knight', 'ranger', 'mage', 'rogue', 'dwarf'];
// No I or O, which are easy to misread as 1 and 0.
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DEFAULTS = {
  seconds: 60, turn_seconds: 20, min_players: 2, max_players: 8, lone_find_bonus: 15, grace_seconds: 2, rounds: 7,
  countdown_seconds: 3, reveal_seconds: 12, lobby_minutes: 60, idle_minutes: 15, stale_seconds: 15, lives: 3, round_points: 100,
};
export const MAX_LIVES = 10;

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
    seconds: int(c.seconds, 60, 10, 180),
    turn_seconds: int(c.turn_seconds, 20, 5, 60),
    min_players: min,
    max_players: int(c.max_players, 8, min, 8),
    lone_find_bonus: int(c.lone_find_bonus, 15, 0, 100),
    grace_seconds: int(c.grace_seconds, 2, 0, 10),
    rounds: int(c.rounds, 7, 1, 7),
    countdown_seconds: int(c.countdown_seconds, 3, 0, 30),
    reveal_seconds: int(c.reveal_seconds, 12, 0, 60),
    lobby_minutes: int(c.lobby_minutes, 60, 1, 1440),
    idle_minutes: int(c.idle_minutes, 15, 1, 1440),
    stale_seconds: int(c.stale_seconds, 15, 3, 300),
    // The default number of hearts; the host can choose 1 to MAX_LIVES, or unlimited, in the lobby.
    lives: int(c.lives, 3, 1, MAX_LIVES),
    // At most 7 rounds of at most 100 points: a Raid never goes past 700 steps.
    round_points: int(c.round_points, 100, 10, 100),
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
  if (!HEROES.includes(String(hero))) throw new RaidError('invalid_hero', 'Unknown hero');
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
  return db.transaction(tx => createRoomTx(tx, { hostId, name, hero: h }));
}

async function createRoomTx(tx, { hostId, name, hero: h }) {
  {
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
  }
}

export async function joinRoom(db, { code, playerId: rawPlayerId, displayName, hero }) {
  const playerId = checkPlayer(rawPlayerId);
  const c = cleanCode(code);
  const name = cleanName(displayName);
  const h = cleanHero(hero);
  return db.transaction(tx => joinRoomTx(tx, { code: c, playerId, name, hero: h }));
}

async function joinRoomTx(tx, { code: c, playerId, name, hero: h }) {
  {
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
  }
}

// After a Raid, the same party goes again: the first player to ask opens a new lobby (and hosts
// it), everyone after them joins it, with the same name and hero.
export async function raidAgain(db, { roomId, playerId: rawPlayerId }) {
  const playerId = checkPlayer(rawPlayerId);
  await expireRooms(db);
  return db.transaction(async tx => {
    const { rows: [room] } = await tx.query('select * from raid_rooms where id = $1 for update', [roomId]);
    if (!room) throw new RaidError('room_not_found', 'That Raid does not exist');
    if (room.status !== 'finished') throw new RaidError('not_finished', 'That Raid is still going');
    const { rows: [me] } = await tx.query('select display_name, hero from raid_participants where room_id = $1 and player_id = $2', [roomId, playerId]);
    if (!me) throw new RaidError('not_in_room', 'You were not in this Raid');
    const next = room.settings?.next;
    if (next) {
      const { rows: [open] } = await tx.query(`select id from raid_rooms where id = $1 and status = 'lobby'`, [next.roomId]);
      if (open) return joinRoomTx(tx, { code: next.code, playerId, name: me.display_name, hero: me.hero });
    }
    const r = await createRoomTx(tx, { hostId: playerId, name: me.display_name, hero: me.hero });
    await tx.query(`update raid_rooms set settings = settings || $2::jsonb, version = version + 1 where id = $1`,
      [roomId, JSON.stringify({ next: { roomId: r.roomId, code: r.code, by: me.display_name } })]);
    return { ...r, rejoined: false };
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
// A player has seen a question if they answered it in the last 30 days (daily, endless or Raid),
// or sat at a Raid's fire while it was asked: in turns, most players watch a round without
// answering, and one who passes or is out of hearts has still seen it.
export async function pickRaidQuestions(q, { count, playerIds }) {
  const today = await currentDay(q);
  const { rows: candidates } = await q.query(
    `select q.id, c.slug as category, q.difficulty,
            (select count(distinct x.player_id) from (
               select s.player_id from player_submissions s
                where s.question_id = q.id and s.player_id = any($2::uuid[]) and s.submitted_at > now() - interval '30 days'
               union all
               select p.player_id from raid_rounds rr join raid_participants p on p.room_id = rr.room_id
                where rr.question_id = q.id and p.player_id = any($2::uuid[]) and rr.started_at > now() - interval '30 days'
                  and (p.left_at is null or p.left_at > rr.started_at)) x)::int as seen,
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

// Hearts: the host picks 1 to MAX_LIVES, or unlimited (stored as 0 in the room's settings and
// as null lives_left once the Raid starts).
function cleanLives(lives) {
  if (lives === 'unlimited' || lives === 0 || lives === '0') return 0;
  const n = Number(lives);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIVES) throw new RaidError('invalid_lives', `Hearts are 1 to ${MAX_LIVES}, or unlimited`);
  return n;
}

// The host chooses how many hearts each player gets, in the lobby only.
export async function setLives(db, { roomId, playerId: rawPlayerId, lives }) {
  const playerId = checkPlayer(rawPlayerId);
  const n = cleanLives(lives);
  return db.transaction(async tx => {
    const { rows: [room] } = await tx.query('select host_id, status from raid_rooms where id = $1 for update', [roomId]);
    if (!room) throw new RaidError('room_not_found', 'That Raid does not exist');
    if (room.host_id !== playerId) throw new RaidError('not_host', 'Only the host can choose the hearts');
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
    const saved = room.settings?.lives;
    const lives = saved === 0 ? 0 : int(saved, cfg.lives, 1, MAX_LIVES);
    const rules = {
      rounds: cfg.rounds, seconds: cfg.seconds, turn_seconds: cfg.turn_seconds, lone_find_bonus: cfg.lone_find_bonus,
      grace_seconds: cfg.grace_seconds, countdown_seconds: cfg.countdown_seconds, reveal_seconds: cfg.reveal_seconds,
      round_points: cfg.round_points, lives, players: players.length,
    };
    await tx.query(
      `update raid_rooms set status = 'playing', started_at = now(), settings = settings || $2::jsonb where id = $1`,
      [roomId, JSON.stringify(rules)]);
    await tx.query('update raid_participants set lives_left = $2, eliminated_round = null where room_id = $1 and left_at is null',
      [roomId, lives === 0 ? null : lives]);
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

// Players who can still take turns: in the room and with a heart left (or unlimited).
const ALIVE = `left_at is null and (lives_left is null or lives_left > 0)`;

async function alivePlayers(tx, roomId) {
  const { rows } = await tx.query(
    `select player_id, connected from raid_participants where room_id = $1 and ${ALIVE} order by joined_at, player_id`, [roomId]);
  return rows;
}

async function openRound(tx, roomId, position, questionId, rules) {
  const { rows: [r] } = await tx.query(
    `insert into raid_rounds (room_id, position, question_id, scoring, started_at, ends_at)
     values ($1, $2, $3, '{}', now(), now()) on conflict (room_id, position) do nothing returning id`,
    [roomId, position, questionId]);
  if (!r) return null;
  await lockRaidRoundScoringTx(tx, r.id);
  // The order: everyone still in, starting one further along each round.
  const alive = (await alivePlayers(tx, roomId)).map(p => p.player_id);
  const shift = alive.length ? (position - 1) % alive.length : 0;
  const order = [...alive.slice(shift), ...alive.slice(0, shift)];
  // The clock starts once the scoring is ready (the real time, not the transaction's start), so
  // a slow scoring lock can't eat into the countdown or the answer time. The first turn starts
  // with the clock.
  await tx.query(
    `update raid_rounds set started_at = c.t + make_interval(secs => $2), ends_at = c.t + make_interval(secs => $2 + $3),
            turn_order = $4::uuid[], turn_player_id = $5, turn_started_at = c.t + make_interval(secs => $2), turn_no = 1
       from (select clock_timestamp() as t) c where id = $1`,
    [r.id, rules.countdown_seconds, rules.seconds, `{${order.join(',')}}`, order[0] || null]);
  return Number(r.id);
}

// Passes the turn to the next player in the round's order who can take it: still in the room,
// with a heart left, and connected. If nobody else can, the same player goes again; if nobody
// at all can, the turn is empty and the round waits for its clock (or ends, see advance).
// connectedOnly: move the turn only to a connected player; with none, it stays where it is (so a
// turn held by a dropped player doesn't hop between dropped players every second).
async function nextTurn(tx, round, from, { connectedOnly = false } = {}) {
  const order = round.turn_order || [];
  const alive = new Map((await alivePlayers(tx, round.room_id)).map(p => [p.player_id, p.connected]));
  const at = Math.max(0, order.indexOf(from));
  let next = null;
  for (let k = 1; k <= order.length && !next; k++) {
    const id = order[(at + k) % order.length];
    if (alive.get(id)) next = id; // alive and connected
  }
  if (!next && connectedOnly) return from;
  if (!next) for (let k = 1; k <= order.length && !next; k++) {
    const id = order[(at + k) % order.length];
    if (alive.has(id)) next = id; // alive, though their game isn't checking in
  }
  if (!next && !from) return null; // still nobody to take it
  await tx.query(
    `update raid_rounds set turn_player_id = $2, turn_started_at = greatest(clock_timestamp(), started_at), turn_no = turn_no + 1 where id = $1`,
    [round.id, next]);
  return next;
}

// Locks the room and the round in play, always in that order (advance does the same).
async function lockPlay(tx, roomId, roundId) {
  const { rows: [room] } = await tx.query('select * from raid_rooms where id = $1 for update', [roomId]);
  if (!room) throw new RaidError('room_not_found', 'That Raid does not exist');
  const { rows: [round] } = await tx.query(
    `select r.*, now() >= r.started_at as started, now() <= r.ends_at + make_interval(secs => $3) as in_time
       from raid_rounds r where r.id = $1 and r.room_id = $2 for update`,
    [roundId, roomId, Number(room.settings?.grace_seconds ?? 2)]);
  if (!round) throw new RaidError('unknown_round', 'That round is not part of this Raid');
  if (room.status !== 'playing' || round.revealed_at || !round.started || !round.in_time) throw new RaidError('round_closed', 'This round is not open for answers');
  return { room, round };
}

async function turnTaker(tx, room, round, playerId) {
  const { rows: [me] } = await tx.query(
    'select lives_left from raid_participants where room_id = $1 and player_id = $2 and left_at is null', [room.id, playerId]);
  if (!me) throw new RaidError('not_in_room', 'You are not in this Raid');
  if (me.lives_left === 0) throw new RaidError('out_of_lives', 'You are out of hearts; watch the rest of the Raid from the fire');
  if (round.turn_player_id !== playerId) throw new RaidError('not_your_turn', 'It is not your turn');
  return me;
}

// One answer, on the player's own turn. Judged like any other answer (engine/validate.js); then:
//   correct    its tier's points, as long as the player's round stays within round_points
//   repeat     the player's own answer again: nothing scored, no heart lost
//   wrong      a heart lost (none with unlimited hearts); at zero the player is out
// and the turn passes on, whatever the outcome. The round row stays locked throughout, so two
// answers can never be taken for one turn.
export async function raidSubmit(db, { roomId, roundId, playerId: rawPlayerId, answer }) {
  const playerId = checkPlayer(rawPlayerId);
  return db.transaction(async tx => {
    const { room, round } = await lockPlay(tx, roomId, roundId);
    const me = await turnTaker(tx, room, round, playerId);
    if (!cleanInput(answer)) throw new RaidError('empty_answer', 'Type an answer first');
    const r = await submitAnswerTx(tx, { questionId: round.question_id, playerId, context: 'raid', raidRoundId: Number(round.id), raw: answer });
    let points = r.points || 0;
    if (r.outcome === 'correct') {
      const cap = Number(room.settings?.round_points ?? 100);
      const { rows: [sum] } = await tx.query(
        `select coalesce(sum(points), 0)::int as n from player_submissions where raid_round_id = $1 and player_id = $2 and id <> $3`,
        [round.id, playerId, r.submissionId]);
      const capped = Math.max(0, Math.min(points, cap - sum.n));
      if (capped !== points) await tx.query('update player_submissions set points = $2 where id = $1', [r.submissionId, capped]);
      points = capped;
    }
    let lives = me.lives_left;
    const wrong = r.outcome === 'incorrect' || r.outcome === 'unrecognised';
    if (wrong && lives !== null) {
      lives -= 1;
      await tx.query(
        `update raid_participants set lives_left = $3::smallint, eliminated_round = case when $3::smallint = 0 then $4::smallint else eliminated_round end
          where room_id = $1 and player_id = $2`, [room.id, playerId, lives, round.position]);
    }
    await nextTurn(tx, round, playerId);
    await touch(tx, room.id);
    return {
      outcome: r.outcome === 'unrecognised' ? 'incorrect' : r.outcome,
      tier: r.outcome === 'correct' ? r.tier : null, points,
      answer: r.display ?? null, repeat: r.outcome === 'duplicate', lives, out: lives === 0,
    };
  });
}

// Ends the player's turn without answering. It costs nothing.
export async function raidPass(db, { roomId, roundId, playerId: rawPlayerId }) {
  const playerId = checkPlayer(rawPlayerId);
  return db.transaction(async tx => {
    const { room, round } = await lockPlay(tx, roomId, roundId);
    await turnTaker(tx, room, round, playerId);
    await nextTurn(tx, round, playerId);
    await touch(tx, room.id);
    return { passed: true };
  });
}

// Closes a round: Lone Finds (at most one bonus per player: their best answer nobody else gave),
// the players' totals, and the end of the turns. Runs once; the round row lock waits for an
// answer still being stored.
async function revealTx(tx, room, round) {
  const rules = room.settings;
  const bonus = Number(rules.lone_find_bonus) || 0;
  const { rows: [n] } = await tx.query(
    `select count(distinct player_id)::int as n from player_submissions where raid_round_id = $1 and context = 'raid'`, [round.id]);
  // A Lone Find needs someone else in the round to have missed it: with one player answering
  // there is nobody to compare against.
  if (n.n >= 2 && bonus > 0) {
    const best = new Map();
    for (const a of (await raidRoundAnswers(tx, round.id)).filter(a => a.loneFind)) {
      const cur = best.get(a.playerId);
      if (!cur || a.points > cur.points) best.set(a.playerId, a);
    }
    const ids = [...best.values()].map(a => a.submissionId);
    if (ids.length) await tx.query(`update player_submissions set bonus_points = $2 where id = any($1::bigint[])`, [`{${ids.join(',')}}`, bonus]);
  }
  await tx.query(
    `update raid_participants p set total_points = p.total_points + s.points, bonus_points = p.bonus_points + s.bonus
       from (select player_id, sum(points)::int as points, sum(bonus_points)::int as bonus
               from player_submissions where raid_round_id = $1 and context = 'raid' group by player_id) s
      where p.room_id = $2 and p.player_id = s.player_id`, [round.id, room.id]);
  await tx.query('update raid_rounds set revealed_at = now(), turn_player_id = null where id = $1', [round.id]);
}

// Whether the Raid is over early: nobody left with a heart, or (with limited hearts and two or
// more starters) one adventurer left standing.
async function earlyEnd(tx, room) {
  const rules = room.settings || {};
  const alive = await alivePlayers(tx, room.id);
  if (!alive.length) return 'everyone_out';
  if (Number(rules.lives) > 0 && Number(rules.players ?? 2) >= 2 && alive.length === 1) {
    const { rows: [others] } = await tx.query(
      `select count(*)::int as n from raid_participants where room_id = $1 and lives_left = 0`, [room.id]);
    if (others.n > 0) return 'last_standing';
  }
  return null;
}

async function finishTx(tx, room, why, unplayed) {
  await tx.query(`update raid_rooms set status = 'finished', finished_at = now(), settings = settings || $2::jsonb where id = $1`,
    [room.id, JSON.stringify({ ended: why })]);
  if (unplayed) await releaseUnplayed(tx, room.id);
}

// Opens the next round, or finishes the Raid after the last one or when it is over early.
async function moveOn(tx, room, round) {
  const { rows: [next] } = await tx.query(
    'select question_id from raid_room_questions where room_id = $1 and position = $2', [room.id, round.position + 1]);
  const early = await earlyEnd(tx, room);
  if (next && !early) await openRound(tx, room.id, round.position + 1, next.question_id, room.settings);
  else await finishTx(tx, room, early || 'complete', !!next);
}

// The host may end the reveal early and go straight on.
export async function continueRaid(db, { roomId, playerId: rawPlayerId }) {
  const playerId = checkPlayer(rawPlayerId);
  return db.transaction(async tx => {
    const { rows: [room] } = await tx.query('select * from raid_rooms where id = $1 for update', [roomId]);
    if (!room) throw new RaidError('room_not_found', 'That Raid does not exist');
    if (room.host_id !== playerId) throw new RaidError('not_host', 'Only the host can continue');
    const { rows: [round] } = await tx.query(
      `select * from raid_rounds where room_id = $1 order by position desc limit 1 for update`, [roomId]);
    if (room.status !== 'playing' || !round?.revealed_at) throw new RaidError('not_revealed', 'The round is still being played');
    await moveOn(tx, room, round);
    await touch(tx, roomId);
    return { continued: true };
  });
}

// Moves the Raid on if it is due, records that this player is still here, and returns what they
// should see. Every player's game calls it every second or so; it is safe to call at any time.
//   - a round ends when its clock (plus grace) runs out, or early when the Raid is over early
//   - a turn passes on when its player has left, is out, has stopped checking in, or has let
//     turn_seconds go by without answering (no heart lost in any of these)
//   - after reveal_seconds of results the next round opens, or the Raid finishes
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
                now() >= r.revealed_at + make_interval(secs => $3) as reveal_done,
                now() > r.turn_started_at + make_interval(secs => $4) as turn_over
           from raid_rounds r where r.room_id = $1 order by r.position desc limit 1 for update`,
        [roomId, Number(rules.grace_seconds) || 0, Number(rules.reveal_seconds) || 0, Number(rules.turn_seconds) || 20]);
      if (round && !round.revealed_at) {
        if (round.timed_out || (round.started && await earlyEnd(tx, room))) {
          await revealTx(tx, room, round);
          changed = true;
        } else if (round.started) {
          const { rows: [t] } = await tx.query(
            `select connected, ${ALIVE} as alive from raid_participants where room_id = $1 and player_id = $2`,
            [roomId, round.turn_player_id]);
          if (!t || !t.alive || !t.connected || round.turn_over) {
            const before = round.turn_player_id;
            // Only the holder's game has stopped checking in: wait for someone who is here.
            const connectedOnly = !!t && t.alive && !t.connected && !round.turn_over;
            const after = await nextTurn(tx, round, before, { connectedOnly });
            if (after !== before || round.turn_over) changed = true;
          }
        }
      } else if (round && round.reveal_done) {
        await moveOn(tx, room, round);
        changed = true;
      }
    }
    if (changed) await touch(tx, roomId);
    return raidState(tx, { roomId, playerId });
  });
}

// What one player sees. The prompt, whose turn it is and everyone's hearts; their own answers
// this round; other players' answers only once the round is revealed.
export async function raidState(q, { roomId, playerId: rawPlayerId }) {
  const playerId = checkPlayer(rawPlayerId);
  const { rows: [room] } = await q.query(
    `select r.*, to_json(now()) as server_now,
            (select count(*)::int from raid_room_questions x where x.room_id = r.id) as question_count
       from raid_rooms r where r.id = $1`, [roomId]);
  if (!room) throw new RaidError('room_not_found', 'That Raid does not exist');
  const { rows: people } = await q.query(
    `select player_id, display_name, hero, connected, left_at, total_points, bonus_points, lives_left, eliminated_round
       from raid_participants where room_id = $1 order by joined_at, player_id`, [roomId]);
  const { rows: [round] } = await q.query(
    `select r.id, r.position, r.question_id, q.text, to_json(r.started_at) as starts_at, to_json(r.ends_at) as ends_at,
            to_json(r.revealed_at) as revealed_at, r.turn_order, r.turn_player_id, to_json(r.turn_started_at) as turn_started_at, r.turn_no,
            case when r.revealed_at is not null then 'revealed' when now() < r.started_at then 'countdown'
                 when now() <= r.ends_at then 'open' else 'closed' end as phase
       from raid_rounds r join questions q on q.id = r.question_id
      where r.room_id = $1 order by r.position desc limit 1`, [roomId]);
  const settings = room.settings || {};
  const lives = settings.lives ?? null;
  const state = {
    roomId: room.id,
    code: room.code,
    status: room.status,
    version: room.version,
    hostId: room.host_id,
    you: playerId,
    serverNow: room.server_now,
    ended: settings.ended ?? null,
    next: settings.next ?? null,
    rules: {
      rounds: settings.rounds ?? null, seconds: settings.seconds ?? null, turnSeconds: settings.turn_seconds ?? null,
      loneFindBonus: settings.lone_find_bonus ?? null, revealSeconds: settings.reveal_seconds ?? null,
      roundPoints: settings.round_points ?? null,
      // Chosen by the host in the lobby (0: unlimited); fixed once the Raid starts.
      lives, unlimited: lives === 0,
    },
    players: people.map(p => ({
      playerId: p.player_id, name: p.display_name, hero: p.hero, connected: p.connected, left: p.left_at !== null,
      points: p.total_points, bonus: p.bonus_points, host: p.player_id === room.host_id,
      lives: p.lives_left, out: p.lives_left === 0, eliminatedRound: p.eliminated_round,
    })),
    round: null,
    results: null,
    final: null,
  };
  if (round) {
    const { rows: mine } = await q.query(
      `select s.raw_text, s.outcome, s.tier, s.points, a.canonical from player_submissions s left join accepted_answers a on a.id = s.answer_id
        where s.raid_round_id = $1 and s.context = 'raid' and s.player_id = $2 order by s.id`, [round.id, playerId]);
    state.round = {
      roundId: Number(round.id), position: round.position, of: room.question_count,
      questionId: round.question_id, text: round.text,
      startsAt: round.starts_at, endsAt: round.ends_at, revealedAt: round.revealed_at, phase: round.phase,
      order: round.turn_order || [], turn: round.revealed_at ? null : round.turn_player_id,
      turnStartedAt: round.turn_started_at, turnNo: round.turn_no,
      yours: mine.map(s => answerView(s, true)),
    };
    if (round.phase === 'revealed') state.results = await roundResults(q, Number(round.id), room.id);
  }
  if (room.status === 'finished') state.final = await finalStats(q, room.id);
  return state;
}

function answerView(s, own) {
  const correct = s.outcome === 'correct';
  return {
    answer: correct ? s.canonical : (own || s.show) ? s.raw_text || null : null,
    outcome: s.outcome === 'unrecognised' ? 'incorrect' : s.outcome,
    tier: correct ? s.tier : null,
    points: s.points,
    bonus: s.bonus_points || 0,
  };
}

// Everyone's answers in a revealed round, by player, best round first. Shown to everyone once
// the round is over: correct answers by their accepted name, wrong ones as typed.
export async function roundResults(q, roundId, roomId) {
  const { rows } = await q.query(
    `select s.player_id, s.raw_text, s.outcome, s.tier, s.points, s.bonus_points, a.canonical, true as show,
            (select count(distinct s2.player_id) from player_submissions s2
              where s2.raid_round_id = s.raid_round_id and s2.outcome = 'correct' and s2.answer_id = s.answer_id)::int as same
       from player_submissions s left join accepted_answers a on a.id = s.answer_id
      where s.raid_round_id = $1 and s.context = 'raid' order by s.id`, [roundId]);
  const { rows: people } = await q.query(
    `select player_id, display_name from raid_participants where room_id = $1 order by joined_at, player_id`, [roomId]);
  const byPlayer = new Map(people.map(p => [p.player_id, { playerId: p.player_id, name: p.display_name, answers: [], points: 0, bonus: 0 }]));
  for (const r of rows) {
    const e = byPlayer.get(r.player_id);
    if (!e) continue;
    e.answers.push({ ...answerView(r, false), loneFind: r.bonus_points > 0, sharedWith: r.outcome === 'correct' ? r.same - 1 : 0 });
    e.points += r.points; e.bonus += r.bonus_points;
  }
  return [...byPlayer.values()].sort((a, b) => (b.points + b.bonus) - (a.points + a.bonus) || a.name.localeCompare(b.name));
}

// The Deep Vault: every player's whole Raid.
export async function finalStats(q, roomId) {
  const { rows } = await q.query(
    `select s.player_id, count(*) filter (where s.outcome = 'correct')::int as finds,
            count(*) filter (where s.bonus_points > 0)::int as lone,
            max(s.tier) filter (where s.outcome = 'correct') as best_tier,
            (array_agg(a.canonical order by s.tier desc nulls last, s.points desc, s.id) filter (where s.outcome = 'correct'))[1] as best_answer
       from player_submissions s join raid_rounds r on r.id = s.raid_round_id left join accepted_answers a on a.id = s.answer_id
      where r.room_id = $1 and s.context = 'raid' group by s.player_id`, [roomId]);
  return Object.fromEntries(rows.map(r => [r.player_id, {
    finds: r.finds, loneFinds: r.lone, bestTier: r.best_tier, bestAnswer: r.best_answer,
  }]));
}
