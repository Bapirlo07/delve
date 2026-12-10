// The daily server function's request handling, kept apart from HTTP so it runs in tests.
// supabase/functions/daily/index.ts checks who is signed in (an anonymous account is enough)
// and passes the user id in.
//
//   today   {}                                   -> today's locked challenge: prompt text only,
//                                                   plus whatever this player already answered
//   submit  { challengeId, questionId, answer }  -> the outcome, tier and points, and the rarest
//                                                   answers to show in the reveal
//   deleteMyData { confirm: true }               -> deletes the player's data and their anonymous
//                                                   account (engine/privacy.js): "Delete my data"
//                                                   in the game's Settings
//   endlessQuestions { count, holding, seen }    -> a batch of approved questions for an endless
//                                                   delve, prompt text only (engine/endless.js)
//   endlessSubmit { questionId, answer }         -> the outcome, tier and points as practice
//                                                   scores them, and the question's rarest answers
//
// Answers never leave the server before the player has answered that prompt, and every answer
// is checked and scored by engine/validate.js against the day's locked scoring, so nothing typed
// in the browser can change a score. With no locked challenge for today, `today` says so and
// the game plays its offline daily instead.
//
// The endless actions have a request limit of their own ('endless'), so a long endless delve
// can't use up what the daily delve needs, and "Delete my data" always gets through.

import { currentDay, getDailyChallenge } from './scheduler.js';
import { submitAnswer, ValidationError } from './validate.js';
import { checkRateLimit, RateLimitError } from './rate-limit.js';
import { deletePlayerData } from './privacy.js';
import { endlessPicks, endlessAnswer } from './endless.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIRST_DAY = Date.UTC(2026, 0, 1);

export class DailyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DailyError';
    this.code = code;
  }
}

const STATUS = { signed_out: 401, not_found: 404, challenge_closed: 409, wrong_question: 409, unknown_challenge: 404, not_in_play: 409, not_playable: 409 };
const ENDLESS = new Set(['endlessQuestions', 'endlessSubmit']);

// The day's number as the game shows it ("Delve #338"): days since 1 January 2026, counting from 1.
export const dayNumber = day => Math.floor((Date.parse(`${day}T00:00:00Z`) - FIRST_DAY) / 864e5) + 1;

// The player's stored answers for a challenge, as the game shows them in its results.
async function answered(db, challengeId, playerId) {
  const { rows } = await db.query(
    `select s.question_id, s.raw_text, s.outcome::text, s.tier, s.points, a.canonical
       from player_submissions s left join accepted_answers a on a.id = s.answer_id
      where s.context = 'daily' and s.challenge_id = $1 and s.player_id = $2 order by s.id`, [challengeId, playerId]);
  return rows.map(r => ({ questionId: r.question_id, answer: r.raw_text, display: r.canonical || r.raw_text, outcome: r.outcome, tier: r.tier, points: r.points }));
}

// Up to three of the rarest answers in the day's locked scoring (Relic first, then Gold), not the
// player's own. The same three for everyone that day, in a fixed order.
async function rarestFinds(db, challengeId, questionId, skipAnswerId) {
  const { rows: [dq] } = await db.query(
    'select scoring from daily_challenge_questions where challenge_id = $1 and question_id = $2', [challengeId, questionId]);
  const tiers = dq?.scoring?.tiers || {};
  const pick = t => Object.entries(tiers).filter(([id, tier]) => tier === t && Number(id) !== Number(skipAnswerId)).map(([id]) => Number(id));
  let ids = pick(3);
  let tier = 3;
  if (ids.length < 3) { ids = ids.concat(pick(2)); tier = 2; }
  if (!ids.length) return [];
  const { rows } = await db.query(
    `select id, canonical from accepted_answers where id = any($1::bigint[]) and active
      order by md5($2 || id::text) limit 3`, [`{${ids.join(',')}}`, String(challengeId)]);
  return rows.map(r => ({ answer: r.canonical, tier: tiers[String(r.id)] ?? tier }));
}

export async function handleDaily(db, playerId, body) {
  try {
    if (!UUID.test(String(playerId || ''))) throw new DailyError('signed_out', 'Sign in first');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new DailyError('bad_request', 'Send a JSON object');
    const player = String(playerId).toLowerCase();
    await checkRateLimit(db, ENDLESS.has(body.action) ? 'endless' : 'daily', player);

    if (body.action === 'today') {
      const day = await currentDay(db);
      const c = await getDailyChallenge(db, day);
      // Only a locked challenge is played: its scoring is fixed, so every player gets the same.
      if (!c || c.status === 'scheduled') return { status: 200, body: { available: false, day } };
      return {
        status: 200,
        body: {
          available: true, day, number: dayNumber(day), challengeId: c.challengeId,
          prompts: c.prompts.map(p => ({ position: p.position, questionId: p.questionId, text: p.text })),
          answered: await answered(db, c.challengeId, player),
        },
      };
    }

    if (body.action === 'submit') {
      const challengeId = Number(body.challengeId);
      if (!Number.isSafeInteger(challengeId) || challengeId < 1) throw new DailyError('bad_request', 'A valid challenge id is required');
      if (!UUID.test(String(body.questionId || ''))) throw new DailyError('bad_request', 'A valid question id is required');
      if (body.answer != null && typeof body.answer !== 'string') throw new DailyError('bad_request', 'The answer must be text');
      const questionId = String(body.questionId).toLowerCase();
      const r = await submitAnswer(db, { questionId, playerId: player, context: 'daily', challengeId, raw: body.answer ?? '' });
      // A second answer to the same prompt changes nothing: send back the first one as it stands.
      let result;
      if (r.outcome === 'duplicate') {
        const { rows: [first] } = await db.query(
          `select s.raw_text, s.outcome::text, s.tier, s.points, s.answer_id, a.canonical from player_submissions s
             left join accepted_answers a on a.id = s.answer_id where s.id = $1`, [r.submissionId]);
        result = { outcome: first.outcome, tier: first.tier, points: first.points, display: first.canonical || first.raw_text, answerId: first.answer_id, repeated: true };
      } else {
        result = { outcome: r.outcome, tier: r.tier ?? null, points: r.points, display: r.display ?? null, answerId: r.answerId, repeated: false };
      }
      const finds = await rarestFinds(db, challengeId, questionId, result.answerId);
      delete result.answerId;
      return { status: 200, body: { result, finds } };
    }

    if (body.action === 'deleteMyData') {
      // Asked for in so many words, so no other request can delete anything by mistake.
      if (body.confirm !== true) throw new DailyError('bad_request', 'Confirm the deletion first');
      const done = await deletePlayerData(db, player);
      return { status: 200, body: { deleted: true, account: done.account } };
    }

    if (body.action === 'endlessQuestions') {
      for (const [field, ok] of [['holding', Array.isArray], ['seen', v => typeof v === 'object' && !Array.isArray(v)]]) {
        if (body[field] != null && !ok(body[field])) throw new DailyError('bad_request', `"${field}" has the wrong shape`);
      }
      if (body.count != null && !Number.isInteger(body.count)) throw new DailyError('bad_request', 'The count must be a whole number');
      const picks = await endlessPicks(db, { playerId: player, count: body.count ?? undefined, holding: body.holding ?? [], seen: body.seen ?? {} });
      return {
        status: 200,
        body: { questions: picks.questions.map(q => ({ questionId: q.questionId, slug: q.slug, text: q.text })), bank: picks.bank },
      };
    }

    if (body.action === 'endlessSubmit') {
      if (!UUID.test(String(body.questionId || ''))) throw new DailyError('bad_request', 'A valid question id is required');
      if (body.answer != null && typeof body.answer !== 'string') throw new DailyError('bad_request', 'The answer must be text');
      const r = await endlessAnswer(db, { playerId: player, questionId: String(body.questionId).toLowerCase(), raw: body.answer ?? '' });
      return { status: 200, body: r };
    }

    throw new DailyError('unknown_action', 'Unknown action');
  } catch (e) {
    if (e instanceof RateLimitError) {
      return { status: 429, body: { error: { code: e.code, message: e.message, retryAfter: e.retryAfter } } };
    }
    if (e instanceof DailyError || e instanceof ValidationError) {
      return { status: STATUS[e.code] || 400, body: { error: { code: e.code, message: e.message } } };
    }
    throw e;
  }
}
