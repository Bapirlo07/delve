// Admin dashboard: what the question bank's editors see and do, beyond the question-bank
// basics (create, edit, status, answers) that engine/question-bank.js already provides.
//
//   overview         counts by status, open review items, recent AI jobs, upcoming days, and when
//                    the daily would run out of questions it hasn't asked lately
//   questionStats    how often a question is played, how players answer it, its answers'
//                    popularity and the most common unrecognised answers
//   repetitive       questions played most often lately, and related pairs that are both live
//   lowQuality       questions with signs of trouble, each with the reasons
//   resolveGenerated approve or reject an AI-generated question from its review item
//   resolveImported  switch on new Wikidata answers, add proposed spellings, apply tier changes
//   resolveReported  send a reported live question back for review, or dismiss the report
//   importDataset    add questions from a verified dataset file; each waits for review
//   listJobs, listActions
//
// Every change is written to admin_actions with who made it.

import { PLAYABLE, QuestionBankError, createQuestion, setStatus, addAnswersTx } from './question-bank.js';
import { raidConfig } from './raid.js';
import { repeatForecast } from './scheduler.js';
import { bankShortfall } from './ai-generation.js';

const one = async (q, sql, params) => (await q.query(sql, params)).rows[0];
const int = (v, d, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d));

async function logAction(q, actor, action, targetType, targetId, details = {}) {
  await q.query(
    'insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, $2, $3, $4, $5)',
    [actor || null, action, targetType, targetId == null ? null : String(targetId), JSON.stringify(details)]);
}

// ---------------------------------------------------------------- overview
export async function overview(db) {
  const { rows: statuses } = await db.query('select status, count(*)::int as n from questions group by status');
  const { rows: review } = await db.query(`select kind, count(*)::int as n from question_review_queue where status = 'open' group by kind`);
  const { rows: jobs } = await db.query(
    `select j.id, j.status, c.slug as category, j.model, j.error, j.created_at, j.finished_at,
            coalesce(jsonb_array_length(j.result->'created'), 0) as created
       from ai_content_jobs j left join categories c on c.id = j.category_id order by j.id desc limit 5`);
  const { rows: days } = await db.query(
    `select to_char(day, 'YYYY-MM-DD') as day, status, selection->'relaxed' as relaxed
       from daily_challenges where day >= (now() at time zone 'utc')::date - 1 order by day limit 6`);
  const { rows: cats } = await db.query(
    `select c.slug, c.name, count(q.id) filter (where q.status = any($1::question_status[]))::int as playable, count(q.id)::int as total
       from categories c left join questions q on q.category_id = c.id group by c.id order by c.slug`, [`{${PLAYABLE.join(',')}}`]);
  const { rows: [ai] } = await db.query(`select value from scoring_config where key = 'ai'`);
  return {
    repeats: { ...await repeatForecast(db), ...await bankShortfall(db), topUp: ai?.value?.enabled !== false && ai?.value?.top_up !== false },
    questions: Object.fromEntries(statuses.map(r => [r.status, r.n])),
    review: Object.fromEntries(review.map(r => [r.kind, r.n])),
    jobs: jobs.map(j => ({ ...j, id: Number(j.id), created: Number(j.created) })),
    days,
    categories: cats,
  };
}

// ---------------------------------------------------------------- one question
// Usage and how players answer: plays by context, outcomes of daily and Raid answers, each
// answer's popularity (distinct players), and the commonest answers the bank didn't recognise.
export async function questionStats(db, id, { days = 90 } = {}) {
  const window = int(days, 90, 1, 3650);
  const q = await one(db, 'select id, times_used, last_used_on, answer_diversity from questions where id = $1', [id]);
  if (!q) throw new QuestionBankError('not_found', `Question ${id} not found`);
  const { rows: usage } = await db.query(
    `select context::text, count(*)::int as n, to_char(max(used_on), 'YYYY-MM-DD') as last from question_usage where question_id = $1 group by context`, [id]);
  const { rows: outcomes } = await db.query(
    `select outcome::text, count(*)::int as n from player_submissions
      where question_id = $1 and context in ('daily', 'raid') and submitted_at > now() - make_interval(days => $2) group by outcome`, [id, window]);
  const { rows: popularity } = await db.query(
    `select a.id, a.canonical, a.provisional_tier as tier, a.active, count(distinct s.player_id)::int as players
       from accepted_answers a
       left join player_submissions s on s.answer_id = a.id and s.outcome = 'correct' and s.submitted_at > now() - make_interval(days => $2)
      where a.question_id = $1 group by a.id order by players desc, a.canonical limit 200`, [id, window]);
  const { rows: missed } = await db.query(
    `select normalized, min(raw_text) as sample, count(distinct player_id)::int as players from player_submissions
      where question_id = $1 and outcome in ('incorrect', 'unrecognised') and normalized <> '' and submitted_at > now() - make_interval(days => $2)
      group by normalized order by players desc, normalized limit 20`, [id, window]);
  const total = outcomes.reduce((a, o) => a + o.n, 0);
  const n = k => outcomes.find(o => o.outcome === k)?.n || 0;
  const correct = n('correct');
  // Out of the answers actually typed and judged: timeouts don't count. (A second try at a
  // daily or Raid prompt is never stored, so there are no duplicates to leave out. Endless
  // answers are: a player meets the same question again on every pass through the bank.)
  const judged = correct + n('incorrect') + n('unrecognised');
  const answered = popularity.reduce((a, p) => a + p.players, 0);
  return {
    windowDays: window,
    timesUsed: q.times_used,
    lastUsedOn: q.last_used_on,
    usage,
    outcomes: Object.fromEntries(outcomes.map(o => [o.outcome, o.n])),
    submissions: total,
    // Answers actually typed and judged (the same set the correct rate is out of).
    answered: judged,
    correctRate: judged ? Math.round((correct / judged) * 1000) / 10 : null,
    answersUsed: popularity.filter(p => p.players > 0).length,
    answers: popularity.map(p => ({ ...p, id: Number(p.id), share: answered ? Math.round((p.players / answered) * 1000) / 10 : 0 })),
    unrecognised: missed,
  };
}

// ---------------------------------------------------------------- insights
// Questions played most in the window, and related pairs (duplicates, variants, overlapping
// answers) where both are live, which players will notice as repeats.
export async function repetitive(db, { days = 60, limit = 20 } = {}) {
  const window = int(days, 60, 1, 3650);
  const { rows: mostUsed } = await db.query(
    `select q.id, q.text, c.slug as category, q.status, count(*)::int as uses, to_char(max(u.used_on), 'YYYY-MM-DD') as last
       from question_usage u join questions q on q.id = u.question_id join categories c on c.id = q.category_id
      where u.used_on > (now() at time zone 'utc')::date - $1::int
      group by q.id, c.slug order by uses desc, last desc limit $2`, [window, int(limit, 20, 1, 100)]);
  // Each pair once, as closely as it is related: the rules and the AI can both relate one.
  const { rows: pairs } = await db.query(
    `select * from (
       select distinct on (least(r.question_id, r.related_id), greatest(r.question_id, r.related_id))
              r.kind, r.similarity, r.source, r.note, a.id as a_id, a.text as a_text, b.id as b_id, b.text as b_text,
              case r.kind when 'duplicate' then 0 when 'overlap' then 1 when 'variant' then 2 else 3 end as rank
         from question_relations r join questions a on a.id = r.question_id join questions b on b.id = r.related_id
        where a.status = any($1::question_status[]) and b.status = any($1::question_status[])
        order by least(r.question_id, r.related_id), greatest(r.question_id, r.related_id),
                 case r.kind when 'duplicate' then 0 when 'overlap' then 1 when 'variant' then 2 else 3 end, r.source desc
     ) p order by rank, similarity desc nulls last limit 50`,
    [`{${PLAYABLE.join(',')}}`]);
  for (const p of pairs) delete p.rank;
  return { windowDays: window, mostUsed, relatedLive: pairs };
}

// Signs a question needs work. Each comes with plain reasons, so an editor knows what to fix.
//   few_answers      fewer active answers than a good question needs
//   flat_tiers       all answers in one or two tiers, so rarity barely matters
//   one_answer       most players give the same answer
//   hard_to_answer   few scored answers are correct
//   many_unmatched   lots of answers the bank didn't recognise (missing answers or spellings)
//   difficulty_off   players find it much harder or easier than its difficulty says: marked easy
//                    with under 60% of answers correct, or hard with 95% or more. The daily's
//                    difficulty mix and a Raid's easiest-first order rely on it
//   ai_warnings      generated, with warnings from the quality checks
export async function lowQuality(db, { minSubmissions = 20, limit = 50 } = {}) {
  const min = int(minSubmissions, 20, 1, 100000);
  const { rows } = await db.query(
    `with subs as (
       select question_id, count(*) filter (where outcome <> 'timeout')::int as answered,
              count(*) filter (where outcome = 'correct')::int as correct,
              count(*) filter (where outcome = 'duplicate')::int as repeats,
              count(*) filter (where outcome in ('incorrect', 'unrecognised'))::int as unmatched
         from player_submissions where context in ('daily', 'raid') and submitted_at > now() - interval '90 days' group by question_id),
     top as (
       select question_id, max(n)::int as top_n, sum(n)::int as all_n from (
         select question_id, answer_id, count(distinct player_id) as n from player_submissions
          where outcome = 'correct' and context in ('daily', 'raid') and submitted_at > now() - interval '90 days'
          group by question_id, answer_id) t
        group by question_id),
     tiers as (
       select question_id, count(distinct provisional_tier)::int as tiers from accepted_answers where active group by question_id)
     select q.id, q.text, c.slug as category, q.status, q.difficulty, q.answer_diversity,
            coalesce(s.answered, 0) as answered, coalesce(s.correct, 0) as correct, coalesce(s.repeats, 0) as repeats, coalesce(s.unmatched, 0) as unmatched,
            coalesce(t.top_n, 0) as top_n, coalesce(t.all_n, 0) as all_n, coalesce(ti.tiers, 0) as tiers,
            (select r.payload->'warnings' from question_review_queue r where r.question_id = q.id and r.kind = 'generated_question' order by r.id desc limit 1) as ai_warnings
       from questions q join categories c on c.id = q.category_id
       left join subs s on s.question_id = q.id left join top t on t.question_id = q.id left join tiers ti on ti.question_id = q.id
      where q.status in ('pending', 'reviewing', 'approved', 'published')`);
  const minAnswers = Number((await one(db, `select value from scoring_config where key = 'questions'`))?.value?.min_answers_to_approve ?? 8);
  const out = [];
  for (const r of rows) {
    const reasons = [];
    if (r.answer_diversity < Math.max(minAnswers, 15)) reasons.push({ code: 'few_answers', text: `Only ${r.answer_diversity} answers` });
    if (r.answer_diversity > 0 && r.tiers <= 2) reasons.push({ code: 'flat_tiers', text: `Answers use only ${r.tiers} of the 4 tiers` });
    if (r.answered >= min) {
      const rate = r.correct / r.answered;
      if (rate < 0.4) reasons.push({ code: 'hard_to_answer', text: `${Math.round(rate * 100)}% of answers are correct` });
      if (r.unmatched / r.answered > 0.3) reasons.push({ code: 'many_unmatched', text: `${Math.round((r.unmatched / r.answered) * 100)}% of answers didn't match` });
      // Answers given again (a Raid repeat, a resent daily answer) say nothing about difficulty.
      const tried = r.answered - r.repeats;
      const fair = tried > 0 ? r.correct / tried : 0;
      if (tried >= min && r.difficulty === 1 && fair < 0.6) reasons.push({ code: 'difficulty_off', text: `Marked easy, but only ${Math.round(fair * 100)}% of answers are correct` });
      if (tried >= min && r.difficulty === 3 && fair >= 0.95) reasons.push({ code: 'difficulty_off', text: `Marked hard, but ${Math.round(fair * 100)}% of answers are correct` });
    }
    if (r.all_n >= min && r.top_n / r.all_n > 0.6) reasons.push({ code: 'one_answer', text: `${Math.round((r.top_n / r.all_n) * 100)}% of players give the same answer` });
    if (Array.isArray(r.ai_warnings) && r.ai_warnings.length) reasons.push({ code: 'ai_warnings', text: r.ai_warnings.join('; ') });
    if (reasons.length) out.push({ id: r.id, text: r.text, category: r.category, status: r.status, answered: r.answered, reasons });
  }
  out.sort((a, b) => b.reasons.length - a.reasons.length || b.answered - a.answered);
  return out.slice(0, int(limit, 50, 1, 500));
}

// ---------------------------------------------------------------- review decisions
async function openItem(tx, id, kind) {
  const item = await one(tx, 'select * from question_review_queue where id = $1 for update', [id]);
  if (!item) throw new QuestionBankError('not_found', `Review item ${id} not found`);
  if (item.kind !== kind) throw new QuestionBankError('wrong_kind', `Review item ${id} is not a ${kind.replace('_', ' ')} item`);
  if (item.status !== 'open') throw new QuestionBankError('already_resolved', `Review item ${id} was already ${item.status}`);
  return item;
}

async function closeItem(tx, id, status, actor) {
  await tx.query('update question_review_queue set status = $2, resolved_at = now(), resolved_by = $3 where id = $1', [id, status, actor || null]);
}

// An AI-generated question: approve (pending -> reviewing -> approved) or reject. Approval uses
// the same checks as any question (enough answers, no live duplicate). Moving the question to
// approved or rejected closes its review item (setStatus does that), so the item is only closed
// here when the question was already in that state. A question that is already live is never
// rejected from here: taking a live question out of play is done from its own page.
export async function resolveGenerated(db, itemId, decision, { actor, note } = {}) {
  if (!['approve', 'reject'].includes(decision)) throw new QuestionBankError('invalid_decision', 'Choose approve or reject');
  const item = await db.transaction(tx => openItem(tx, itemId, 'generated_question'));
  const { status } = await one(db, 'select status from questions where id = $1', [item.question_id]) || {};
  if (decision === 'approve') {
    if (!status) throw new QuestionBankError('not_found', 'That question no longer exists');
    if (status === 'pending') await setStatus(db, item.question_id, 'reviewing', { actor, note });
    if (!PLAYABLE.includes(status)) await setStatus(db, item.question_id, 'approved', { actor, note });
  } else {
    if (PLAYABLE.includes(status)) {
      throw new QuestionBankError('already_live', 'This question is already live. To take it out of play, archive it from its page.');
    }
    if (status && !['rejected', 'archived'].includes(status)) await setStatus(db, item.question_id, 'rejected', { actor, note });
  }
  return db.transaction(async tx => {
    await tx.query(
      `update question_review_queue set status = $2::review_status, resolved_at = now(), resolved_by = $3 where id = $1 and status = 'open'`,
      [itemId, decision === 'approve' ? 'accepted' : 'rejected', actor || null]);
    await logAction(tx, actor, decision === 'approve' ? 'approve_generated' : 'reject_generated', 'review_item', itemId, { questionId: item.question_id, note: note || null });
    return { questionId: item.question_id, decision };
  });
}

// New answers, spellings and tier changes a Wikidata re-import proposed for a live question.
// Only what the editor ticks is applied; the item is then closed (later imports only raise
// things not seen before).
//   activate: answer ids to switch on   aliases: indexes into proposed_aliases
//   tiers: [{ answerId, to }] as shown to the editor; a change a newer import replaced since is
//          not applied and comes back in `changedMeanwhile`
export async function resolveImported(db, itemId, { activate = [], aliases = [], tiers = [], actor } = {}) {
  return db.transaction(async tx => {
    const item = await openItem(tx, itemId, 'imported_answers');
    const p = item.payload || {};
    const newIds = new Set((p.new_answers || []).map(a => Number(a.id)));
    const on = activate.map(Number).filter(id => newIds.has(id));
    if (on.length) {
      await tx.query('update accepted_answers set active = true where question_id = $1 and id = any($2::bigint[])', [item.question_id, `{${on.join(',')}}`]);
    }
    const proposals = p.proposed_aliases || [];
    const chosen = [...new Set(aliases.map(Number))].filter(i => Number.isInteger(i) && proposals[i]).map(i => proposals[i]);
    // All the chosen names are written together, in the order chosen: addAnswersTx reads the
    // question's answers and names once per call, however many it is given.
    const conflicts = [];
    let aliasesAdded = 0;
    const answerIds = [...new Set(chosen.map(a => Number(a.answer_id)).filter(Number.isInteger))];
    if (answerIds.length) {
      const { rows } = await tx.query('select id, canonical from accepted_answers where question_id = $1 and id = any($2::bigint[])', [item.question_id, `{${answerIds.join(',')}}`]);
      const canonical = new Map(rows.map(r => [Number(r.id), r.canonical]));
      const naming = chosen.filter(a => canonical.has(Number(a.answer_id)))
        .map(a => ({ canonical: canonical.get(Number(a.answer_id)), aliases: [{ text: a.alias, kind: a.kind || 'alias' }] }));
      if (naming.length) {
        const r = await addAnswersTx(tx, item.question_id, naming, { sourceKind: 'wikidata' });
        aliasesAdded = r.aliasesAdded;
        conflicts.push(...r.conflicts.map(c => c.form));
      }
    }
    const proposed = new Map((p.proposed_tiers || []).map(t => [Number(t.answer_id), t]));
    const tierChanges = [];
    const changedMeanwhile = [];
    for (const want of tiers) {
      const t = proposed.get(Number(want?.answerId));
      if (!t) continue;
      if (Number(want.to) === Number(t.to)) tierChanges.push(t);
      else changedMeanwhile.push({ answerId: Number(t.answer_id), canonical: t.canonical, shown: Number(want.to), now: t.to });
    }
    for (const t of tierChanges) {
      await tx.query('update accepted_answers set provisional_tier = $3 where id = $1 and question_id = $2', [t.answer_id, item.question_id, t.to]);
    }
    // If a newer import changed a proposal the editor ticked, the item stays open so they can see it.
    if (!changedMeanwhile.length) await closeItem(tx, itemId, 'accepted', actor);
    await logAction(tx, actor, 'resolve_import', 'review_item', itemId,
      { questionId: item.question_id, activated: on.length, aliases: aliasesAdded, tiers: tierChanges.length });
    return { activated: on.length, aliases: aliasesAdded, conflicts, tiers: tierChanges.length, changedMeanwhile };
  });
}

// ---------------------------------------------------------------- datasets
// A verified dataset: an array of questions in the export format,
//   [{ text, category, difficulty?, answers: [{ canonical, tier?, aliases?: [] } | "name"] }]
// with the dataset's source (where it came from, licence, attribution). Each question is
// created and sent for review; none goes live without approval. Problems are reported per
// question and the rest still import.
export async function importDataset(db, items, { source = {}, actor } = {}) {
  if (!Array.isArray(items) || !items.length) throw new QuestionBankError('empty_dataset', 'The dataset has no questions');
  if (items.length > 500) throw new QuestionBankError('dataset_too_large', 'Import at most 500 questions at a time');
  if (!source.reference || typeof source.reference !== 'string') throw new QuestionBankError('no_source', 'Say where the dataset comes from');
  const src = {
    kind: 'import',
    reference: String(source.reference).slice(0, 500),
    license: source.license ? String(source.license).slice(0, 200) : null,
    attribution: source.attribution ? String(source.attribution).slice(0, 500) : null,
    details: { dataset: true },
  };
  const created = [];
  const failed = [];
  for (const [i, it] of items.entries()) {
    try {
      if (!it || typeof it !== 'object') throw new QuestionBankError('invalid_item', 'Not a question object');
      const answers = (Array.isArray(it.answers) ? it.answers : []).map(a => typeof a === 'string' ? { canonical: a } : {
        canonical: a?.canonical,
        provisionalTier: Number.isInteger(a?.tier) && a.tier >= 0 && a.tier <= 3 ? a.tier : undefined,
        aliases: Array.isArray(a?.aliases) ? a.aliases.filter(x => typeof x === 'string').map(x => ({ text: x, kind: 'alias' })) : [],
      });
      const q = await createQuestion(db, { text: it.text, category: it.category, difficulty: it.difficulty ?? undefined, answers, source: src, notes: 'Imported from a dataset.' }, { actor });
      await setStatus(db, q.id, 'reviewing', { actor, note: 'dataset import' });
      created.push({ index: i, id: q.id, text: String(it.text).trim(), answers: q.added, related: q.related.filter(r => r.kind !== 'variant').map(r => ({ kind: r.kind, text: r.text })) });
    } catch (e) {
      if (!(e instanceof QuestionBankError)) throw e;
      failed.push({ index: i, text: typeof it?.text === 'string' ? it.text.slice(0, 120) : null, error: e.message });
    }
  }
  await logAction(db, actor, 'import_dataset', 'dataset', null, { reference: src.reference, created: created.length, failed: failed.length });
  return { created, failed };
}

// A report on a live question (raised by the question checker): send the question back for
// review, which takes it out of play until it's approved again, or dismiss the report. The
// checker doesn't raise the same report again; a different problem raises a new one.
export async function resolveReported(db, itemId, decision, { actor, note } = {}) {
  if (!['review', 'dismiss'].includes(decision)) throw new QuestionBankError('invalid_decision', 'Choose review or dismiss');
  const item = await db.transaction(tx => openItem(tx, itemId, 'reported_question'));
  if (decision === 'review') {
    const { status } = await one(db, 'select status from questions where id = $1', [item.question_id]) || {};
    if (!status) throw new QuestionBankError('not_found', 'That question no longer exists');
    if (PLAYABLE.includes(status)) {
      // A question in today's or an upcoming daily challenge must stay in play, or players get an
      // error when they reach it. The report stays open for after that day.
      const reset = Math.min(23, Math.max(0, Math.trunc(Number((await one(db, `select value from scoring_config where key = 'daily'`))?.value?.reset_utc_hour)) || 0));
      const day = await one(db,
        `select to_char(c.day, 'YYYY-MM-DD') as day from daily_challenges c join daily_challenge_questions dq on dq.challenge_id = c.id
          where dq.question_id = $1 and c.status <> 'closed' and c.day >= ((now() at time zone 'utc') - make_interval(hours => $2))::date
          order by c.day desc limit 1`, [item.question_id, reset]);
      if (day) {
        throw new QuestionBankError('scheduled', `This question is in the daily challenge for ${day.day}, so it has to stay in play until that day is over. Fix its answers now, or send it back for review after ${day.day}.`);
      }
      // Likewise a Raid in progress that hasn't played it yet: that round would fail for everyone.
      // A Raid idle longer than raid.idle_minutes is abandoned (expireRooms would close it), so it
      // doesn't count even if nothing has marked it closed yet.
      const idle = Math.max(1, Number((await raidConfig(db)).idle_minutes) || 15);
      const raid = await one(db,
        `select 1 from raid_room_questions rq join raid_rooms rm on rm.id = rq.room_id
          where rq.question_id = $1 and rm.status = 'playing' and rm.updated_at >= now() - make_interval(mins => $2)
            and not exists (select 1 from raid_rounds rr where rr.room_id = rq.room_id and rr.question_id = rq.question_id and rr.revealed_at is not null)
          limit 1`, [item.question_id, idle]);
      if (raid) {
        throw new QuestionBankError('scheduled', 'A Raid in progress is about to play this question, so it has to stay in play for a few minutes. Try again shortly.');
      }
      await setStatus(db, item.question_id, 'reviewing', { actor, note: note || 'Reported by the question checker' });
    }
  }
  return db.transaction(async tx => {
    await tx.query(
      `update question_review_queue set status = $2::review_status, resolved_at = now(), resolved_by = $3 where id = $1 and status = 'open'`,
      [itemId, decision === 'review' ? 'accepted' : 'rejected', actor || null]);
    await logAction(tx, actor, decision === 'review' ? 'review_reported' : 'dismiss_reported', 'question', item.question_id, { itemId, note: note || null });
    return { questionId: item.question_id, decision };
  });
}

// ---------------------------------------------------------------- lists
export async function listJobs(db, { limit = 20 } = {}) {
  const { rows } = await db.query(
    `select j.id, j.kind, j.status, c.slug as category, j.params, j.model, j.error, j.created_at, j.started_at, j.finished_at,
            coalesce(jsonb_array_length(j.result->'created'), 0) as created, coalesce(jsonb_array_length(j.result->'rejected'), 0) as rejected
       from ai_content_jobs j left join categories c on c.id = j.category_id order by j.id desc limit $1`, [int(limit, 20, 1, 100)]);
  return rows.map(r => ({ ...r, id: Number(r.id), created: Number(r.created), rejected: Number(r.rejected) }));
}

export async function listActions(db, { limit = 50, targetType = null, targetId = null } = {}) {
  const { rows } = await db.query(
    `select a.id, a.actor_id, p.display_name as actor, a.action, a.target_type, a.target_id, a.details, a.created_at
       from admin_actions a left join profiles p on p.id = a.actor_id
      where ($2::text is null or a.target_type = $2) and ($3::text is null or a.target_id = $3)
      order by a.id desc limit $1`, [int(limit, 50, 1, 200), targetType, targetId == null ? null : String(targetId)]);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}
