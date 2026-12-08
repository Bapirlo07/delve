// The endless delve on the server: which questions a run is handed, and how its answers are
// checked. The daily function (engine/daily-api.js) calls both; the game asks for a batch of
// questions at a time and sends each answer as it is typed (js/game.js, js/online.js).
//
//   endlessPicks    a batch of approved questions for one player: prompt text only, in the order
//                   to ask them, following the rules of the game's own dealer (js/deal.js)
//   endlessAnswer   checks an answer as practice (engine/validate.js) and returns it with up to
//                   three of the question's rarest answers for the reveal
//
// An endless delve is not ranked: its answers are stored as 'practice', never count for rarity,
// and are deleted after 90 days (engine/privacy.js). But its reveal shows answers, so a question
// in ranked play is never part of it: see HELD_BACK.

import { PLAYABLE } from './question-bank.js';
import { currentDay } from './scheduler.js';
import { submitAnswer, tierFor, ValidationError } from './validate.js';
import { scoringFor } from './rarity.js';

export const BATCH = 12;
export const MAX_BATCH = 20;
export const MAX_HOLDING = 40;
export const MAX_SEEN = 80;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Written into the SQL, not sent as a parameter: the statuses come from the code, and a list of
// them as a parameter is one the driver has to look up (see tests/db-driver.test.js).
const LIVE = `q.status in (${PLAYABLE.map(s => `'${s}'`).join(', ')}) and q.answer_diversity > 0`;

// Questions held back from endless delves, for player $1 on challenge day $2:
//   - the prompts of today's daily challenge and of every day already scheduled after it
//   - the questions of a Raid in progress that this player is in (also one they left and can
//     still come back to)
//   - any question that is a duplicate of one of those, or accepts nearly the same answers
// Both the picks and the answer check use it, so an endless answer can never be used to try out
// answers to a ranked prompt.
const HELD_BACK = `
  ranked as (
    select dq.question_id as id from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id
     where d.day >= $2::date
    union
    select rq.question_id from raid_room_questions rq join raid_rooms r on r.id = rq.room_id
      join raid_participants p on p.room_id = r.id
     where p.player_id = $1 and r.status = 'playing'),
  held_back as (
    select id from ranked
    union
    select rel.related_id from question_relations rel join ranked k on k.id = rel.question_id where rel.kind in ('duplicate', 'overlap')
    union
    select rel.question_id from question_relations rel join ranked k on k.id = rel.related_id where rel.kind in ('duplicate', 'overlap'))`;

// What the game says it has shown from its own files, { [question slug]: when, in ms }: only
// well-formed entries, the most recent MAX_SEEN of them, and never a time in the future.
function cleanSeen(seen) {
  if (!seen || typeof seen !== 'object' || Array.isArray(seen)) return {};
  const now = Date.now();
  const entries = Object.entries(seen)
    .filter(([slug, at]) => SLUG.test(slug) && typeof at === 'number' && Number.isFinite(at) && at > 0)
    .map(([slug, at]) => [slug, Math.min(Math.trunc(at), now)])
    .sort((a, b) => b[1] - a[1]).slice(0, MAX_SEEN);
  return Object.fromEntries(entries);
}

// A batch of questions for an endless delve, in the order to ask them.
//
// The bank is every approved question with answers that isn't held back (above), each question
// once: of two live questions that are duplicates or accept nearly the same answers, only the
// one with more answers (the older, if they have as many) is asked.
//
// The order follows js/deal.js, kept on the server so it holds across devices and sittings:
//   - every question once: a question this player has been asked in an endless delve waits until
//     all the others have been asked as often
//   - questions the player has never seen come first, in a random order
//   - then the others, also at random, but a question returns only after half of the others:
//     those among the most recently seen half of the bank come last
// "Seen" is any answer of the player's to the question (endless, daily or Raid) in what is kept
// of their history, and what the game says it showed from its own files:
//   seen     { [slug]: ms } the questions the device asked from its own files, and when
//   holding  ids of questions the run was handed and hasn't asked yet: never handed again, and
//            counted as asked
// Returns { questions: [{ questionId, slug, text, seenBefore }], bank }, bank being how many
// questions the player's bank holds. Never an answer.
export async function endlessPicks(db, { playerId, count = BATCH, holding = [], seen = {} }) {
  if (!UUID.test(String(playerId || ''))) throw new ValidationError('invalid_player', 'A valid player id is required');
  const n = Math.min(MAX_BATCH, Math.max(1, Math.trunc(Number(count)) || BATCH));
  const held = [...new Set((Array.isArray(holding) ? holding : []).filter(id => UUID.test(String(id || ''))).map(id => String(id).toLowerCase()))].slice(0, MAX_HOLDING);
  const { rows } = await db.query(
    `with ${HELD_BACK},
     hints as (
       select key as slug, to_timestamp(value::double precision / 1000) as at from jsonb_each_text($3::jsonb)),
     mine as (
       select question_id, (count(*) filter (where context = 'practice'))::int as asked, max(submitted_at) as last_seen
         from player_submissions where player_id = $1 group by question_id),
     bank as (
       select q.id, q.slug, q.text,
              coalesce(m.asked, 0) + (q.id = any($4::uuid[]))::int as asked,
              case when q.id = any($4::uuid[]) then now() else greatest(m.last_seen, h.at) end as last_seen
         from questions q
         left join mine m on m.question_id = q.id
         left join hints h on h.slug = q.slug
        where ${LIVE}
          and q.id not in (select id from held_back)
          and not exists (
            select 1 from question_relations rel
              join questions o on o.id = case when rel.question_id = q.id then rel.related_id else rel.question_id end
             where (rel.question_id = q.id or rel.related_id = q.id) and rel.kind in ('duplicate', 'overlap')
               and ${LIVE.replaceAll('q.', 'o.')}
               and (o.answer_diversity > q.answer_diversity
                    or (o.answer_diversity = q.answer_diversity and (o.created_at, o.id) < (q.created_at, q.id))))),
     dealt as (
       select b.*, min(b.asked) over () as pass, (count(*) over ())::int as size,
              row_number() over (order by b.last_seen desc nulls last, b.id) as recency
         from bank b)
     select id, slug, text, last_seen is not null as seen_before, size
       from dealt
      where asked = pass and id <> all($4::uuid[])
      order by (last_seen is null) desc, (recency > size / 2) desc, random()
      limit $5`,
    [playerId, await currentDay(db), JSON.stringify(cleanSeen(seen)), `{${held.join(',')}}`, n]);
  return {
    questions: rows.map(r => ({ questionId: r.id, slug: r.slug, text: r.text, seenBefore: r.seen_before })),
    bank: rows[0]?.size ?? 0,
  };
}

// Whether a question is held back from this player's endless delves right now.
export async function heldBack(db, { playerId, questionId }) {
  const { rows } = await db.query(
    `with ${HELD_BACK} select 1 from held_back where id = $3 limit 1`, [playerId, await currentDay(db), questionId]);
  return rows.length > 0;
}

// A small hash of a string, to put answers in an order that is fixed for a day.
function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// Up to three of a question's rarest answers (Relic first, then Gold), not the player's own, at
// the tiers practice scores them: the latest rarity snapshot, else the provisional tiers. The
// same three all day, so answering a question again shows nothing new.
export async function endlessFinds(db, questionId, skipAnswerId = null) {
  const table = await scoringFor(db, { context: 'practice', questionId });
  const { rows: [cfg] } = await db.query(`select value from scoring_config where key = 'tiers'`);
  const { rows } = await db.query(
    'select id, canonical, provisional_tier from accepted_answers where question_id = $1 and active', [questionId]);
  const day = await currentDay(db);
  const answers = rows
    .filter(a => Number(a.id) !== Number(skipAnswerId))
    .map(a => ({ answer: a.canonical, tier: tierFor(a, table, cfg?.value || {}), at: hash(`${day}:${a.id}`) }))
    .sort((a, b) => a.at - b.at);
  const rare = tier => answers.filter(a => a.tier === tier);
  let out = rare(3).slice(0, 3);
  if (out.length < 3) out = out.concat(rare(2).slice(0, 3 - out.length));
  return out.map(({ answer, tier }) => ({ answer, tier }));
}

// Checks one endless answer. The question must be one a run could have been handed: live, and
// not held back. Returns the result and the finds for the reveal.
export async function endlessAnswer(db, { playerId, questionId, raw }) {
  if (!UUID.test(String(playerId || ''))) throw new ValidationError('invalid_player', 'A valid player id is required');
  if (!UUID.test(String(questionId || ''))) throw new ValidationError('invalid_question', 'A valid question id is required');
  if (await heldBack(db, { playerId, questionId })) {
    throw new ValidationError('not_in_play', 'This question is not part of endless delves right now');
  }
  const r = await submitAnswer(db, { questionId, playerId, context: 'practice', raw });
  return {
    result: { outcome: r.outcome, tier: r.tier ?? null, points: r.points, display: r.display ?? null },
    finds: await endlessFinds(db, questionId, r.answerId),
  };
}
