// The Raid server function's request handling, kept apart from HTTP so it runs in tests.
// supabase/functions/raid/index.ts checks who the player is and passes their id in; nothing in
// the request body can name another player.
//
// Requests are JSON objects with an "action":
//   create  { name, hero? }                  -> { roomId, code, state }
//   join    { code, name, hero? }            -> { roomId, code, rejoined, state }
//   leave   { roomId }                       -> { left }
//   lives   { roomId, lives }                -> { state }        host only, in the lobby (1 to 5)
//   start   { roomId }                       -> { state }        host only
//   tick    { roomId }                       -> { state }        every second or two while in a Raid
//   submit  { roomId, roundId, answer }      -> { result, state }
// Errors come back as { error: { code, message } } with a 4xx status.

import { RaidError, createRoom, joinRoom, leaveRoom, startRaid, setLives, advance } from './raid.js';
import { submitAnswer, ValidationError } from './validate.js';
import { checkRateLimit, RateLimitError } from './rate-limit.js';

const STATUS = {
  invalid_player: 401, not_in_room: 403, not_host: 403,
  room_not_found: 404, unknown_round: 404,
  room_full: 409, name_taken: 409, already_started: 409, round_closed: 409, out_of_lives: 409,
};

function fail(e) {
  if (e instanceof RateLimitError) {
    return { status: 429, body: { error: { code: e.code, message: e.message, retryAfter: e.retryAfter } } };
  }
  if (e instanceof RaidError || e instanceof ValidationError) {
    return { status: STATUS[e.code] || 400, body: { error: { code: e.code, message: e.message } } };
  }
  throw e;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function roomIdOf(body) {
  if (!UUID.test(String(body.roomId || ''))) throw new RaidError('invalid_room', 'A valid room id is required');
  return String(body.roomId).toLowerCase();
}

export async function handleRaid(db, playerId, body) {
  try {
    if (!body || typeof body !== 'object') throw new RaidError('bad_request', 'Send a JSON object');
    const player = String(playerId || '').toLowerCase();
    if (!UUID.test(player)) throw new RaidError('invalid_player', 'A valid player id is required');
    await checkRateLimit(db, 'raid', player);
    switch (body.action) {
      case 'create': {
        const r = await createRoom(db, { hostId: player, displayName: body.name, hero: body.hero });
        return { status: 200, body: { ...r, state: await advance(db, { roomId: r.roomId, playerId: player }) } };
      }
      case 'join': {
        const r = await joinRoom(db, { code: body.code, playerId: player, displayName: body.name, hero: body.hero });
        return { status: 200, body: { ...r, state: await advance(db, { roomId: r.roomId, playerId: player }) } };
      }
      case 'leave':
        return { status: 200, body: await leaveRoom(db, { roomId: roomIdOf(body), playerId: player }) };
      case 'lives': {
        const roomId = roomIdOf(body);
        await setLives(db, { roomId, playerId: player, lives: body.lives });
        return { status: 200, body: { state: await advance(db, { roomId, playerId: player }) } };
      }
      case 'start': {
        const roomId = roomIdOf(body);
        await startRaid(db, { roomId, playerId: player });
        return { status: 200, body: { state: await advance(db, { roomId, playerId: player }) } };
      }
      case 'tick':
        return { status: 200, body: { state: await advance(db, { roomId: roomIdOf(body), playerId: player }) } };
      case 'submit': {
        const roomId = roomIdOf(body);
        const roundId = Number(body.roundId);
        if (!Number.isSafeInteger(roundId) || roundId < 1) throw new RaidError('invalid_round', 'A valid round id is required');
        // The question comes from the round, never from the request.
        const { rows: [round] } = await db.query('select question_id from raid_rounds where id = $1 and room_id = $2', [roundId, roomId]);
        if (!round) throw new RaidError('unknown_round', 'That round is not part of this Raid');
        const { rows: [me] } = await db.query(
          'select lives_left from raid_participants where room_id = $1 and player_id = $2 and left_at is null', [roomId, player]);
        if (me && me.lives_left === 0) throw new RaidError('out_of_lives', 'You are out of lives; watch the rest of the Raid');
        const r = await submitAnswer(db, { questionId: round.question_id, playerId: player, context: 'raid', raidRoundId: roundId, raw: body.answer });
        // Only what the player may know now: their own outcome and points, never other answers.
        const result = { outcome: r.outcome, tier: r.tier ?? null, points: r.points, answer: r.display ?? null };
        await db.query('update raid_rooms set version = version + 1, updated_at = now() where id = $1', [roomId]);
        return { status: 200, body: { result, state: await advance(db, { roomId, playerId: player }) } };
      }
      default:
        throw new RaidError('unknown_action', 'Unknown action');
    }
  } catch (e) {
    return fail(e);
  }
}
