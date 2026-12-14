// Server-side answer validation and submission.
//
// Stages for every typed answer:
//   1. clean and normalise the text
//   2. look it up as an exact stored form (canonical names and approved aliases)
//   3. try singular/plural forms and other ways to write its numbers ("World War 2" for "World
//      War II"), still as exact lookups (match.js, exactCandidates), plurals if the question
//      allows them
//   4. see whether it is a close spelling of exactly one answer (match.js, closeSpellingAny): then
//      it counts as that answer, and is saved for admin review so a spelling that should not
//      count can be stopped. Not if an admin rejected that text before, and not if the text is
//      itself an answer to another question (unless it is another name of this very answer
//      there): then it is what the player meant
//   5. otherwise it scores nothing. It is "unrecognised" (saved for admin review) when it is
//      close to a known answer, matches an answer still waiting for review, or several
//      different players have typed it; else it is plain "incorrect"
// Every submission is stored, so wrong answers can improve the question bank later.
// AI is never involved.

import { normalizeAnswer } from './normalize.js';
import { createIndex, nearMisses, closeSpellingAny, formsOf, exactCandidates } from './match.js';
import { PLAYABLE } from './question-bank.js';
import { scoringFor, pointsTable } from './rarity.js';

export const CONTEXTS = ['daily', 'practice', 'raid'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

const pgArray = list => '{' + list.map(v => '"' + String(v).replace(/["\\]/g, '\\$&') + '"').join(',') + '}';

async function config(q, key) {
  const { rows } = await q.query('select value from scoring_config where key = $1', [key]);
  return rows[0]?.value || {};
}

// Strips control characters and squeezes spaces. What gets stored as the player's raw text.
export function cleanInput(raw) {
  if (raw == null) return '';
  return String(raw).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Looks up a normalised answer for a question: the same texts, in the same order, as the game's
// lookup (match.js, exactCandidates). Returns the matched active answer, or the pending
// (switched-off) answer the text itself belongs to, or nothing.
export async function findAnswer(q, question, norm) {
  if (!norm) return { answer: null, matchedBy: null };
  const candidates = exactCandidates(norm, { plurals: question.match_plurals !== false });
  const { rows } = await q.query(
    `select al.alias_norm, a.id, a.canonical, a.provisional_tier, a.active
       from answer_aliases al join accepted_answers a on a.id = al.answer_id
      where al.question_id = $1 and al.alias_norm = any($2::text[])`,
    [question.id, pgArray(candidates.map(c => c.form))]);
  const byForm = new Map(rows.map(r => [r.alias_norm, r]));
  const exact = byForm.get(norm);
  if (exact) return exact.active ? { answer: exact, matchedBy: 'exact' } : { answer: null, pending: exact, matchedBy: 'inactive' };
  for (const c of candidates.slice(1)) {
    const r = byForm.get(c.form);
    if (r && r.active) return { answer: r, matchedBy: c.by };
  }
  return { answer: null, matchedBy: null };
}

async function loadIndex(q, question) {
  const { rows } = await q.query(
    `select a.id, a.canonical, a.provisional_tier, a.active, array_agg(al.alias) as forms
       from accepted_answers a join answer_aliases al on al.answer_id = a.id
      where a.question_id = $1 group by a.id`, [question.id]);
  const index = createIndex(rows.map(r => ({ id: Number(r.id), display: r.canonical, active: r.active, forms: r.forms, row: r })));
  index.plurals = question.match_plurals;
  return index;
}

// The same lookup as findAnswer, in the question's index (loadIndex), which normalises every form
// from what was written each time. Stored forms keep the text they were normalised to when saved
// until the nightly job brings them in line (refreshStoredForms), so after a change to
// normalisation is deployed this still finds an answer typed as written ("P. A. M. Dirac" while
// its stored form still reads "p a m dirac"). { entry, by } for an active answer, { pending } for
// one waiting for review typed exactly, or null.
function exactInIndex(index, norm) {
  const candidates = exactCandidates(norm, { plurals: index.plurals !== false });
  const first = index.forms.get(norm);
  if (first && first.active === false) return { pending: first.row };
  for (const c of candidates) {
    const e = index.forms.get(c.form);
    if (e && e.active !== false) return { entry: e, by: c.by };
  }
  return null;
}

// Whether a text is, as typed, an answer to some other question: a real thing of its own
// ("Zambia"), so not a misspelling of an answer to this one ("Gambia"). Two things are not:
// a misspelling stored for another question's answer, and another name of the very answer the
// text is close to here. `names` are that answer's forms in this question; where the other
// question files the text under an answer that goes by one of them, it is the same thing
// ("Tchaikovski" stored there for Tchaikovsky). `texts` is one text or several (the text as
// typed and the one with its numbers written another way that was close: closeSpellingAny).
export async function answersAnotherQuestion(q, questionId, texts, names = []) {
  const { rows } = await q.query(
    `select 1 from answer_aliases al
      where al.alias_norm = any($2::text[]) and al.question_id <> $1 and al.kind <> 'spelling'
        and not exists (select 1 from answer_aliases same where same.answer_id = al.answer_id and same.alias_norm = any($3::text[]))
      limit 1`, [questionId, pgArray([...new Set([].concat(texts))]), pgArray(names)]);
  return rows.length > 0;
}

async function previousSubmission(q, { questionId, playerId, context, challengeId, raidRoundId }) {
  if (context === 'daily') {
    const { rows } = await q.query(
      `select * from player_submissions where context = 'daily' and challenge_id = $1 and question_id = $2 and player_id = $3`,
      [challengeId, questionId, playerId]);
    return rows[0] || null;
  }
  // raid: players answer many times a round; a repeat of their own answer is caught after the
  // answer is judged (raidRepeat), since it depends on which answer it is.
  return null; // practice: players may try a prompt again
}

function resultOf(row, extra = {}) {
  return {
    submissionId: Number(row.id),
    outcome: row.outcome,
    answerId: row.answer_id == null ? null : Number(row.answer_id),
    tier: row.tier,
    points: row.points,
    ...extra,
  };
}

async function wasRejected(q, questionId, norm) {
  const { rows } = await q.query(
    `select 1 from question_review_queue where kind = 'unrecognised_answer' and question_id = $1 and normalized = $2 and status = 'rejected' limit 1`,
    [questionId, norm]);
  return rows.length > 0;
}

// Saves an unmatched answer for admin review, merging repeats into one open item.
async function queueForReview(q, questionId, norm, sample, payload) {
  const { rows: [row] } = await q.query(
    `insert into question_review_queue (kind, question_id, normalized, sample_text, payload)
     values ('unrecognised_answer', $1, $2, $3, $4)
     on conflict (question_id, normalized) where kind = 'unrecognised_answer' and status = 'open'
     do update set occurrences = question_review_queue.occurrences + 1, payload = excluded.payload
     returning id`,
    [questionId, norm, sample, JSON.stringify(payload)]);
  return Number(row.id);
}

// The prompt a submission answers must really be in play for that player, right now:
//   daily: the question is part of that challenge, and the challenge is today's (UTC)
//   raid:  the question is that round's, the round is open (plus a small grace for network
//          delay), the room is playing, and the player is in the room
// The server never trusts the question id on its own.
async function checkPrompt(q, { questionId, playerId, context, challengeId, raidRoundId }) {
  if (context === 'daily') {
    // "Today" follows the same reset hour as the scheduler.
    const reset = Math.min(23, Math.max(0, Math.trunc(Number((await config(q, 'daily')).reset_utc_hour)) || 0));
    const { rows: [c] } = await q.query(
      `select c.status, c.day = ((now() at time zone 'utc') - make_interval(hours => $3))::date as is_today,
              exists (select 1 from daily_challenge_questions dq where dq.challenge_id = c.id and dq.question_id = $2) as has_question
         from daily_challenges c where c.id = $1`, [challengeId, questionId, reset]);
    if (!c) throw new ValidationError('unknown_challenge', 'That daily challenge does not exist');
    if (!c.has_question) throw new ValidationError('wrong_question', 'That question is not part of this daily challenge');
    if (!c.is_today || c.status === 'closed') throw new ValidationError('challenge_closed', 'That daily challenge is not open');
  }
  if (context === 'raid') {
    // The grace fixed when the Raid started; the current config only for rooms without one.
    const grace = Number((await config(q, 'raid')).grace_seconds ?? 2);
    // The round row is share-locked until this answer is stored, so closing the round (which
    // takes an update lock) waits for answers already being checked, and none can land after it.
    const { rows: [r] } = await q.query(
      `select r.question_id, rm.status as room_status,
              now() >= r.started_at as started,
              now() <= r.ends_at + make_interval(secs => coalesce((rm.settings->>'grace_seconds')::numeric, $3)) and r.revealed_at is null as open,
              exists (select 1 from raid_participants p where p.room_id = r.room_id and p.player_id = $2 and p.left_at is null) as is_member
         from raid_rounds r join raid_rooms rm on rm.id = r.room_id where r.id = $1
          for share of r`, [raidRoundId, playerId, grace]);
    if (!r) throw new ValidationError('unknown_round', 'That raid round does not exist');
    if (r.question_id !== questionId) throw new ValidationError('wrong_question', 'That question is not this round\'s prompt');
    if (!r.is_member) throw new ValidationError('not_in_room', 'Only players in this raid can answer');
    if (r.room_status !== 'playing' || !r.started || !r.open) throw new ValidationError('round_closed', 'This round is not open for answers');
  }
}

// The tier an answer scores at: the locked tier for this prompt if a valid one is given, else
// the answer's provisional tier, else the configured default for answers without a tier.
export function tierFor(answer, scoring, tiersCfg) {
  const locked = scoring?.tiers?.[String(answer.id)];
  if (Number.isInteger(locked) && locked >= 0 && locked <= 3) return locked;
  if (Number.isInteger(answer.provisional_tier)) return answer.provisional_tier;
  const d = tiersCfg.default_tier;
  return Number.isInteger(d) && d >= 0 && d <= 3 ? d : 1;
}

// scoring (optional, practice only): a scoring table { tiers: { [answerId]: tier }, points }.
// Points per tier come from scoring_config and never exceed 100.
export async function submitAnswer(db, input, opts = {}) {
  return db.transaction(tx => submitAnswerTx(tx, input, opts));
}

// A Raid answer this player already gave this round: the same accepted answer (any spelling of
// it) or the same text. It scores nothing and costs nothing.
async function raidRepeat(q, { raidRoundId, playerId, answerId, norm }) {
  const { rows } = await q.query(
    `select * from player_submissions where context = 'raid' and raid_round_id = $1 and player_id = $2
        and ((answer_id is not null and answer_id = $3) or normalized = $4) order by id limit 1`,
    [raidRoundId, playerId, answerId, norm]);
  return rows[0] || null;
}

// The same, inside a transaction the caller holds (Raid turns lock the round first).
export async function submitAnswerTx(tx, input, { scoring = null } = {}) {
  const { questionId, playerId, context, challengeId = null, raidRoundId = null } = input;
  if (!CONTEXTS.includes(context)) throw new ValidationError('invalid_context', `Unknown context "${context}"`);
  if (!UUID.test(String(playerId || ''))) throw new ValidationError('invalid_player', 'A valid player id is required');
  if (!UUID.test(String(questionId || ''))) throw new ValidationError('invalid_question', 'A valid question id is required');
  if (context === 'daily' && challengeId == null) throw new ValidationError('missing_challenge', 'Daily answers need their challenge');
  if (context === 'raid' && raidRoundId == null) throw new ValidationError('missing_round', 'Raid answers need their round');
  if (context !== 'daily' && challengeId != null) throw new ValidationError('unexpected_challenge', 'Only daily answers name a challenge');
  if (context !== 'raid' && raidRoundId != null) throw new ValidationError('unexpected_round', 'Only raid answers name a round');
  const raw = cleanInput(input.raw);

  {
    const vcfg = await config(tx, 'validation');
    if (raw.length > (vcfg.max_answer_length ?? 80)) throw new ValidationError('too_long', `Answers can be at most ${vcfg.max_answer_length ?? 80} characters`);
    const { rows: [question] } = await tx.query('select id, status, match_plurals from questions where id = $1', [questionId]);
    if (!question) throw new ValidationError('not_found', 'Question not found');
    if (!PLAYABLE.includes(question.status)) throw new ValidationError('not_playable', 'This question is not in play');
    await checkPrompt(tx, { questionId, playerId, context, challengeId, raidRoundId });
    // Daily prompts and raid rounds always score against their locked table: a caller can't
    // replace it. Practice uses a caller-supplied table if given (tools, tests), else the latest
    // rarity snapshot.
    const table = context === 'practice' && scoring ? scoring : await scoringFor(tx, { context, questionId, challengeId, raidRoundId });
    if (!table && context !== 'practice') throw new ValidationError('scoring_not_locked', 'Scoring for this prompt has not been locked yet');

    const prev = await previousSubmission(tx, { questionId, playerId, context, challengeId, raidRoundId });
    if (prev) return { ...resultOf(prev), outcome: 'duplicate', points: 0, previousOutcome: prev.outcome };

    const norm = normalizeAnswer(raw);
    let outcome, answer = null, tier = null, points = 0, matchedBy = null, review = null;
    if (!raw) {
      outcome = 'timeout';
    } else {
      const found = await findAnswer(tx, question, norm);
      matchedBy = found.matchedBy;
      const credit = async a => {
        answer = a;
        const tiersCfg = await config(tx, 'tiers');
        const pts = Array.isArray(table?.points) && table.points.length === 4 ? pointsTable({ points: table.points }) : pointsTable(tiersCfg);
        tier = tierFor(answer, table, tiersCfg);
        points = pts[tier];
        outcome = 'correct';
      };
      if (found.answer) {
        await credit(found.answer);
      } else if (!norm || await wasRejected(tx, questionId, norm)) {
        outcome = 'incorrect';
      } else {
        const index = await loadIndex(tx, question);
        const closest = nearMisses(index, norm).map(m => ({ answerId: m.id, answer: m.display, form: m.form, distance: m.distance }));
        const current = exactInIndex(index, norm);
        // Typed exactly as an answer that is waiting for review: that is what was meant.
        const pending = found.pending || current?.pending || null;
        const spelt = current?.entry || pending || vcfg.accept_spellings === false ? null : closeSpellingAny(index, norm);
        if (current?.entry) {
          await credit(current.entry.row);
          matchedBy = current.by;
        } else if (spelt && !(await answersAnotherQuestion(tx, questionId, [norm, spelt.text], formsOf(index, spelt.entry)))) {
          await credit(spelt.entry.row);
          matchedBy = 'spelling';
          const counted = { answerId: spelt.entry.id, answer: spelt.entry.display, form: spelt.form, distance: spelt.distance };
          review = { reason: 'accepted_as_spelling', closest: [counted, ...closest.filter(c => c.answerId !== counted.answerId)], players: null, pending_answer: null };
        } else {
          const { rows: [crowd] } = await tx.query(
            `select count(distinct player_id)::int as n from player_submissions
              where question_id = $1 and normalized = $2 and outcome in ('incorrect', 'unrecognised') and player_id <> $3`,
            [questionId, norm, playerId]);
          const players = crowd.n + 1;
          const reason = pending ? 'answer_pending_review' : closest.length ? 'close_to_known_answer' : players >= (vcfg.crowd_min_players ?? 3) ? 'given_by_several_players' : null;
          if (reason) review = { reason, closest, players, pending_answer: pending ? { id: Number(pending.id), canonical: pending.canonical } : null };
          outcome = review ? 'unrecognised' : 'incorrect';
        }
      }
    }

    if (context === 'raid' && raw) {
      const again = await raidRepeat(tx, { raidRoundId, playerId, answerId: answer ? answer.id : null, norm });
      if (again) return { ...resultOf(again), outcome: 'duplicate', points: 0, previousOutcome: again.outcome, display: answer ? answer.canonical : null };
    }

    const { rows: [row] } = await tx.query(
      `insert into player_submissions (question_id, player_id, context, challenge_id, raid_round_id, raw_text, normalized, answer_id, outcome, tier, points)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict do nothing returning *`,
      [questionId, playerId, context, challengeId, raidRoundId, raw, norm, answer ? answer.id : null, outcome, tier, points]);
    if (!row) {
      // Another submission from this player landed first. Nothing else is recorded for this one.
      const first = await previousSubmission(tx, { questionId, playerId, context, challengeId, raidRoundId });
      return { ...resultOf(first), outcome: 'duplicate', points: 0, previousOutcome: first.outcome };
    }
    // Queued only once the submission is really stored, so review counts match real answers.
    const reviewId = review ? await queueForReview(tx, questionId, norm, raw, review) : null;
    return { ...resultOf(row), display: answer ? answer.canonical : null, matchedBy, reviewId };
  }
}

// Answers given in a raid round, counted per answer (spelling variants of one answer count as
// one). Run when the round closes, so every player's answer is in: the result doesn't depend on
// who answered first. loneFind marks correct answers that exactly one player gave.
export async function raidRoundAnswers(db, raidRoundId) {
  const { rows } = await db.query(
    `with correct as (
       select player_id, answer_id, id, points from player_submissions
        where raid_round_id = $1 and context = 'raid' and outcome = 'correct')
     select c.id as submission_id, c.player_id, c.answer_id, c.points,
            (select count(distinct c2.player_id) from correct c2 where c2.answer_id = c.answer_id)::int as players
       from correct c order by c.id`, [raidRoundId]);
  return rows.map(r => ({ submissionId: Number(r.submission_id), playerId: r.player_id, answerId: Number(r.answer_id), points: r.points, players: r.players, loneFind: r.players === 1 }));
}
