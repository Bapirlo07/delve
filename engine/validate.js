// Server-side answer validation and submission.
//
// Stages for every typed answer:
//   1. clean and normalise the text
//   2. look it up as an exact stored form (canonical names and approved aliases)
//   3. try singular/plural forms, still as exact lookups, if the question allows it
//   4. otherwise it scores nothing. It is "unrecognised" (saved for admin review) when it is
//      close to a known answer, matches an answer still waiting for review, or several
//      different players have typed it; else it is plain "incorrect"
// Every submission is stored, so wrong answers can improve the question bank later.
// A near miss is never accepted. AI is never involved.

import { normalizeAnswer } from './normalize.js';
import { createIndex, nearMisses, singularCandidates } from './match.js';
import { PLAYABLE } from './question-bank.js';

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

// Looks up a normalised answer for a question. Returns the matched active answer, or the
// pending (switched-off) answer it belongs to, or nothing.
export async function findAnswer(q, question, norm) {
  if (!norm) return { answer: null, matchedBy: null };
  const candidates = [norm, ...(question.match_plurals ? singularCandidates(norm) : [])];
  const { rows } = await q.query(
    `select al.alias_norm, a.id, a.canonical, a.provisional_tier, a.active
       from answer_aliases al join accepted_answers a on a.id = al.answer_id
      where al.question_id = $1 and al.alias_norm = any($2::text[])`,
    [question.id, pgArray(candidates)]);
  const byForm = new Map(rows.map(r => [r.alias_norm, r]));
  const exact = byForm.get(norm);
  if (exact) return exact.active ? { answer: exact, matchedBy: 'exact' } : { answer: null, pending: exact, matchedBy: 'inactive' };
  for (const c of candidates.slice(1)) {
    const r = byForm.get(c);
    if (r && r.active) return { answer: r, matchedBy: 'plural' };
  }
  return { answer: null, matchedBy: null };
}

async function loadIndex(q, questionId) {
  const { rows } = await q.query(
    `select a.id, a.canonical, a.active, array_agg(al.alias) as forms
       from accepted_answers a join answer_aliases al on al.answer_id = a.id
      where a.question_id = $1 group by a.id`, [questionId]);
  return createIndex(rows.map(r => ({ id: Number(r.id), display: r.canonical, active: r.active, forms: r.forms })));
}

async function previousSubmission(q, { questionId, playerId, context, challengeId, raidRoundId }) {
  if (context === 'daily') {
    const { rows } = await q.query(
      `select * from player_submissions where context = 'daily' and challenge_id = $1 and question_id = $2 and player_id = $3`,
      [challengeId, questionId, playerId]);
    return rows[0] || null;
  }
  if (context === 'raid') {
    const { rows } = await q.query(`select * from player_submissions where context = 'raid' and raid_round_id = $1 and player_id = $2`, [raidRoundId, playerId]);
    return rows[0] || null;
  }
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

// Saves an unmatched answer for admin review, merging repeats into one open item.
// Text an admin has already rejected for this question is not raised again.
async function queueForReview(q, questionId, norm, sample, payload) {
  const { rows: rejected } = await q.query(
    `select 1 from question_review_queue where kind = 'unrecognised_answer' and question_id = $1 and normalized = $2 and status = 'rejected' limit 1`,
    [questionId, norm]);
  if (rejected.length) return null;
  const { rows: [row] } = await q.query(
    `insert into question_review_queue (kind, question_id, normalized, sample_text, payload)
     values ('unrecognised_answer', $1, $2, $3, $4)
     on conflict (question_id, normalized) where kind = 'unrecognised_answer' and status = 'open'
     do update set occurrences = question_review_queue.occurrences + 1, payload = excluded.payload
     returning id`,
    [questionId, norm, sample, JSON.stringify(payload)]);
  return Number(row.id);
}

// scoring (optional): a locked scoring table for this prompt, { tiers: { [answerId]: tier } }.
// Without it the answer's provisional tier is used. Points per tier come from scoring_config.
export async function submitAnswer(db, input, { scoring = null } = {}) {
  const { questionId, playerId, context, challengeId = null, raidRoundId = null } = input;
  if (!CONTEXTS.includes(context)) throw new ValidationError('invalid_context', `Unknown context "${context}"`);
  if (!UUID.test(String(playerId || ''))) throw new ValidationError('invalid_player', 'A valid player id is required');
  if (!UUID.test(String(questionId || ''))) throw new ValidationError('invalid_question', 'A valid question id is required');
  if (context === 'daily' && challengeId == null) throw new ValidationError('missing_challenge', 'Daily answers need their challenge');
  if (context === 'raid' && raidRoundId == null) throw new ValidationError('missing_round', 'Raid answers need their round');
  if (context !== 'daily' && challengeId != null) throw new ValidationError('unexpected_challenge', 'Only daily answers name a challenge');
  if (context !== 'raid' && raidRoundId != null) throw new ValidationError('unexpected_round', 'Only raid answers name a round');
  const raw = cleanInput(input.raw);

  return db.transaction(async tx => {
    const vcfg = await config(tx, 'validation');
    if (raw.length > (vcfg.max_answer_length ?? 80)) throw new ValidationError('too_long', `Answers can be at most ${vcfg.max_answer_length ?? 80} characters`);
    const { rows: [question] } = await tx.query('select id, status, match_plurals from questions where id = $1', [questionId]);
    if (!question) throw new ValidationError('not_found', 'Question not found');
    if (!PLAYABLE.includes(question.status)) throw new ValidationError('not_playable', 'This question is not in play');

    const prev = await previousSubmission(tx, { questionId, playerId, context, challengeId, raidRoundId });
    if (prev) return { ...resultOf(prev), outcome: 'duplicate', points: 0, previousOutcome: prev.outcome };

    const norm = normalizeAnswer(raw);
    let outcome, answer = null, tier = null, points = 0, matchedBy = null, reviewId = null, closest = [];
    if (!raw) {
      outcome = 'timeout';
    } else {
      const found = await findAnswer(tx, question, norm);
      matchedBy = found.matchedBy;
      if (found.answer) {
        answer = found.answer;
        const tiersCfg = await config(tx, 'tiers');
        const pts = tiersCfg.points || [10, 30, 60, 100];
        const locked = scoring?.tiers?.[String(answer.id)];
        tier = locked ?? answer.provisional_tier ?? 0;
        points = Math.min(100, Math.max(0, Number(pts[tier]) || 0));
        outcome = 'correct';
      } else if (!norm) {
        outcome = 'incorrect';
      } else {
        closest = nearMisses(await loadIndex(tx, questionId), norm).map(m => ({ answerId: m.id, answer: m.display, form: m.form, distance: m.distance }));
        const { rows: [crowd] } = await tx.query(
          `select count(distinct player_id)::int as n from player_submissions
            where question_id = $1 and normalized = $2 and outcome in ('incorrect', 'unrecognised') and player_id <> $3`,
          [questionId, norm, playerId]);
        const players = crowd.n + 1;
        const reason = found.pending ? 'answer_pending_review' : closest.length ? 'close_to_known_answer' : players >= (vcfg.crowd_min_players ?? 3) ? 'given_by_several_players' : null;
        if (reason) {
          reviewId = await queueForReview(tx, questionId, norm, raw, {
            reason, closest, players, pending_answer: found.pending ? { id: Number(found.pending.id), canonical: found.pending.canonical } : null,
          });
        }
        outcome = reason && reviewId ? 'unrecognised' : 'incorrect';
      }
    }

    const { rows: [row] } = await tx.query(
      `insert into player_submissions (question_id, player_id, context, challenge_id, raid_round_id, raw_text, normalized, answer_id, outcome, tier, points)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict do nothing returning *`,
      [questionId, playerId, context, challengeId, raidRoundId, raw, norm, answer ? answer.id : null, outcome, tier, points]);
    if (!row) {
      // Another submission from this player landed first.
      const first = await previousSubmission(tx, { questionId, playerId, context, challengeId, raidRoundId });
      return { ...resultOf(first), outcome: 'duplicate', points: 0, previousOutcome: first.outcome };
    }

    let sharedWith = null;
    if (context === 'raid' && answer) {
      const { rows: [s] } = await tx.query(
        `select count(distinct player_id)::int as n from player_submissions
          where raid_round_id = $1 and answer_id = $2 and player_id <> $3 and outcome = 'correct'`,
        [raidRoundId, answer.id, playerId]);
      sharedWith = s.n;
    }
    return {
      ...resultOf(row),
      display: answer ? answer.canonical : null,
      matchedBy,
      reviewId,
      ...(context === 'raid' ? { sharedWith } : {}),
    };
  });
}
