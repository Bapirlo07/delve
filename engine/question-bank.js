// Question management: create, edit, import answers, review workflow, duplicate detection.
//
// `db` is any object with:
//   query(sql, params) -> Promise<{ rows }>
//   transaction(async tx => ...)   where tx has the same query()
// PGlite satisfies this directly; engine/db.js adapts other drivers.

import { normalizeAnswer, normalizeQuestionText, questionTokens, jaccard } from './normalize.js';

export const STATUSES = ['pending', 'reviewing', 'approved', 'published', 'rejected', 'archived'];
export const PLAYABLE = ['approved', 'published'];
const ALIAS_KINDS = ['alias', 'spelling', 'abbreviation', 'plural', 'language'];

// Similarity thresholds for related-question detection.
export const SIMILARITY = { duplicateText: 0.8, variantText: 0.5, overlapAnswers: 0.8 };

export class QuestionBankError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'QuestionBankError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------- helpers
async function one(q, sql, params) {
  const { rows } = await q.query(sql, params);
  return rows[0];
}

async function logAction(q, actor, action, targetType, targetId, details = {}) {
  await q.query(
    'insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, $2, $3, $4, $5)',
    [actor || null, action, targetType, targetId == null ? null : String(targetId), JSON.stringify(details)],
  );
}

async function categoryId(q, slug) {
  const row = await one(q, 'select id from categories where slug = $1', [slug]);
  if (!row) throw new QuestionBankError('unknown_category', `Unknown category "${slug}"`);
  return row.id;
}

async function config(q, key) {
  const row = await one(q, 'select value from scoring_config where key = $1', [key]);
  return row ? row.value : {};
}

function checkText(text) {
  if (typeof text !== 'string') throw new QuestionBankError('invalid_text', 'Question text is required');
  const t = text.trim().replace(/\s+/g, ' ');
  if (t.length < 8 || t.length > 120) throw new QuestionBankError('invalid_text', 'Question text must be 8 to 120 characters');
  return t;
}

function checkDifficulty(d) {
  if (d == null) return 2;
  if (![1, 2, 3].includes(d)) throw new QuestionBankError('invalid_difficulty', 'Difficulty must be 1, 2 or 3');
  return d;
}

function toAnswerInput(a) {
  if (typeof a === 'string') return { canonical: a, aliases: [] };
  if (!a || typeof a.canonical !== 'string') throw new QuestionBankError('invalid_answer', 'Each answer needs a canonical name');
  return a;
}

function toAliasInput(a) {
  if (typeof a === 'string') return { text: a, kind: 'alias' };
  if (!a || typeof a.text !== 'string') throw new QuestionBankError('invalid_alias', 'Each alias needs text');
  if (a.kind && !ALIAS_KINDS.includes(a.kind)) throw new QuestionBankError('invalid_alias', `Unknown alias kind "${a.kind}"`);
  return { text: a.text, kind: a.kind || 'alias' };
}

// ---------------------------------------------------------------- answers
// Adds answers to a question. Re-importing the same answer merges its aliases instead of
// duplicating it. A written form already claimed by a different answer is reported as a
// conflict and skipped, so one typed answer can never match two answers.
// With activeNew = false, new answers are stored switched off until an admin reviews them.
// Runs inside the caller's transaction (q).
//
// The work is done in a fixed number of queries however long the list is: what the question
// already holds is read once, the answers are worked through in order in memory, and everything
// new is written in one statement per table. A list of several hundred answers used to take
// several thousand queries, each a round trip to the database.
export async function addAnswersTx(q, questionId, answers, { sourceKind = 'manual', sourceId = null, activeNew = true } = {}) {
  const report = { added: 0, merged: 0, aliasesAdded: 0, conflicts: [], skipped: [], addedAnswers: [] };
  const { rows: haveAnswers } = await q.query('select id, canonical_norm from accepted_answers where question_id = $1', [questionId]);
  const { rows: haveForms } = await q.query('select answer_id, alias_norm from answer_aliases where question_id = $1', [questionId]);
  // One object per answer, so "the same answer" is the same object whether it is stored or new.
  const byId = new Map(haveAnswers.map(r => [Number(r.id), { id: Number(r.id) }]));
  const answerOf = new Map(haveAnswers.map(r => [r.canonical_norm, byId.get(Number(r.id))]));
  const ownerOf = new Map(haveForms.map(r => [r.alias_norm, byId.get(Number(r.answer_id)) || { id: Number(r.answer_id) }]));

  const fresh = []; // answers to store, in the order given
  const forms = []; // written forms to store: { owner, text, norm, kind, attempted }
  const entities = new Map(); // stored answer id -> entity id to give it, if it has none
  const conflicts = []; // { form, owner, attempted }; the owner's id is known once it is stored
  for (const raw of answers) {
    const a = toAnswerInput(raw);
    const canonical = a.canonical.trim().replace(/\s+/g, ' ');
    const canonicalNorm = normalizeAnswer(canonical);
    if (!canonicalNorm || canonical.length > 80) { report.skipped.push(canonical); continue; }
    if (a.provisionalTier != null && ![0, 1, 2, 3].includes(a.provisionalTier)) {
      throw new QuestionBankError('invalid_answer', `Provisional tier must be 0 to 3 for "${canonical}"`);
    }

    let answer = answerOf.get(canonicalNorm);
    if (answer) {
      report.merged++;
      if (a.entityId && answer.id == null) answer.entityId = answer.entityId || a.entityId;
      else if (a.entityId && !entities.has(answer.id)) entities.set(answer.id, a.entityId);
    } else {
      // A form owned by another answer blocks this canonical name entirely.
      const owner = ownerOf.get(canonicalNorm);
      if (owner) { conflicts.push({ form: canonical, owner, attempted: canonical }); continue; }
      answer = { id: null, canonical, canonicalNorm, entityId: a.entityId || null, tier: a.provisionalTier ?? null, prior: a.priorScore ?? null };
      fresh.push(answer);
      answerOf.set(canonicalNorm, answer);
      ownerOf.set(canonicalNorm, answer);
      forms.push({ owner: answer, text: canonical, norm: canonicalNorm, kind: 'canonical', attempted: canonical });
    }

    for (const rawAlias of a.aliases || []) {
      const al = toAliasInput(rawAlias);
      const text = al.text.trim().replace(/\s+/g, ' ');
      const norm = normalizeAnswer(text);
      if (!norm || text.length > MAX_FORM_LENGTH) continue;
      const owner = ownerOf.get(norm);
      if (!owner) { ownerOf.set(norm, answer); forms.push({ owner: answer, text, norm, kind: al.kind, attempted: canonical }); }
      else if (owner !== answer) conflicts.push({ form: text, owner, attempted: canonical });
    }
  }

  if (fresh.length) {
    const { rows } = await q.query(
      `insert into accepted_answers (question_id, canonical, canonical_norm, entity_id, source_kind, source_id, provisional_tier, prior_score, active)
       select $1::uuid, x.canonical, x.canonical_norm, x.entity_id, $2::text::content_source, $3::bigint, x.tier, x.prior, $4::boolean
         from jsonb_to_recordset($5::jsonb) as x(ord int, canonical text, canonical_norm text, entity_id text, tier smallint, prior real)
        order by x.ord
       on conflict (question_id, canonical_norm) do nothing returning id, canonical_norm`,
      [questionId, sourceKind, sourceId, activeNew, JSON.stringify(fresh.map((f, ord) => (
        { ord, canonical: f.canonical, canonical_norm: f.canonicalNorm, entity_id: f.entityId, tier: f.tier, prior: f.prior })))]);
    const stored = new Map(rows.map(r => [r.canonical_norm, Number(r.id)]));
    // An answer that isn't among the stored rows was added by someone else a moment ago: merge into theirs.
    const theirs = stored.size < fresh.length
      ? await idsByNorm(q, 'accepted_answers', 'id', 'canonical_norm', questionId, fresh.filter(f => !stored.has(f.canonicalNorm)).map(f => f.canonicalNorm))
      : new Map();
    for (const f of fresh) {
      f.id = stored.get(f.canonicalNorm) ?? theirs.get(f.canonicalNorm);
      if (stored.has(f.canonicalNorm)) { report.added++; report.addedAnswers.push({ id: f.id, canonical: f.canonical }); } else report.merged++;
    }
  }

  if (forms.length) {
    // Safe when two imports run at once: the unique index decides, and the loser learns which
    // answer owns the form instead of failing with a database error.
    const { rows } = await q.query(
      `insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind)
       select x.answer_id, $1::uuid, x.alias, x.alias_norm, x.kind::alias_kind
         from jsonb_to_recordset($2::jsonb) as x(ord int, answer_id bigint, alias text, alias_norm text, kind text)
        order by x.ord
       on conflict (question_id, alias_norm) do nothing returning alias_norm`,
      [questionId, JSON.stringify(forms.map((f, ord) => ({ ord, answer_id: f.owner.id, alias: f.text, alias_norm: f.norm, kind: f.kind })))]);
    const claimed = new Set(rows.map(r => r.alias_norm));
    report.aliasesAdded = forms.filter(f => f.kind !== 'canonical' && claimed.has(f.norm)).length;
    const lost = forms.filter(f => !claimed.has(f.norm));
    if (lost.length) {
      const owners = await idsByNorm(q, 'answer_aliases', 'answer_id', 'alias_norm', questionId, lost.map(f => f.norm));
      for (const f of lost) if (owners.get(f.norm) !== f.owner.id) conflicts.push({ form: f.text, owner: { id: owners.get(f.norm) ?? null }, attempted: f.attempted });
    }
  }

  if (entities.size) {
    await q.query(
      `update accepted_answers a set entity_id = x.entity_id
         from jsonb_to_recordset($1::jsonb) as x(id bigint, entity_id text)
        where a.id = x.id and a.entity_id is null`,
      [JSON.stringify([...entities].map(([id, entity_id]) => ({ id, entity_id })))]);
  }

  report.conflicts = conflicts.map(c => ({ form: c.form, ownedBy: c.owner.id, attempted: c.attempted }));
  return report;
}

const MAX_FORM_LENGTH = 80;

// Map(normalised text -> id) for the given normalised texts of one question.
async function idsByNorm(q, table, idCol, normCol, questionId, norms) {
  const { rows } = await q.query(`select ${idCol} as id, ${normCol} as norm from ${table} where question_id = $1 and ${normCol} = any($2::text[])`, [questionId, pgArray(norms)]);
  return new Map(rows.map(r => [r.norm, Number(r.id)]));
}

async function formOwner(q, questionId, norm) {
  const row = await one(q, 'select answer_id from answer_aliases where question_id = $1 and alias_norm = $2', [questionId, norm]);
  return row ? Number(row.answer_id) : null;
}

// Gives a typed form to an answer. Safe when two imports run at once: the unique index decides,
// and the loser learns which answer owns the form instead of failing with a database error.
// Returns { added: true }, { added: false } (already this answer's) or { ownedBy: <answer id> }.
async function claimForm(q, questionId, answerId, text, norm, kind) {
  const row = await one(q,
    `insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind) values ($1, $2, $3, $4, $5)
     on conflict (question_id, alias_norm) do nothing returning id`,
    [answerId, questionId, text, norm, kind]);
  if (row) return { added: true };
  const owner = await formOwner(q, questionId, norm);
  return owner === Number(answerId) ? { added: false } : { ownedBy: owner };
}

export async function addAnswers(db, questionId, answers, { source, actor } = {}) {
  return db.transaction(async tx => {
    await requireQuestion(tx, questionId);
    const sourceId = source ? await insertSource(tx, questionId, source) : null;
    const report = await addAnswersTx(tx, questionId, answers, { sourceKind: source?.kind || 'manual', sourceId });
    await logAction(tx, actor, 'add_answers', 'question', questionId, { added: report.added, merged: report.merged, conflicts: report.conflicts.length });
    report.related = await detectRelated(tx, questionId);
    return report;
  });
}

export async function addAlias(db, answerId, alias, { actor } = {}) {
  return db.transaction(async tx => {
    const ans = await one(tx, 'select id, question_id, canonical from accepted_answers where id = $1', [answerId]);
    if (!ans) throw new QuestionBankError('not_found', `Answer ${answerId} not found`);
    const al = toAliasInput(alias);
    const text = al.text.trim().replace(/\s+/g, ' ');
    const norm = normalizeAnswer(text);
    if (!norm) throw new QuestionBankError('invalid_alias', 'Alias is empty after normalisation');
    if (text.length > MAX_FORM_LENGTH) throw new QuestionBankError('invalid_alias', `Alias must be at most ${MAX_FORM_LENGTH} characters`);
    const claim = await claimForm(tx, ans.question_id, answerId, text, norm, al.kind);
    if (claim.ownedBy) throw new QuestionBankError('alias_conflict', `"${text}" already belongs to another answer`, { ownedBy: claim.ownedBy });
    if (claim.added) await logAction(tx, actor, 'add_alias', 'answer', answerId, { alias: text, kind: al.kind });
    return { added: !!claim.added };
  });
}

// Answers are deactivated rather than deleted so past submissions keep their meaning.
export async function setAnswerActive(db, answerId, active, { actor } = {}) {
  return db.transaction(async tx => {
    const row = await one(tx, 'update accepted_answers set active = $2 where id = $1 returning question_id', [answerId, !!active]);
    if (!row) throw new QuestionBankError('not_found', `Answer ${answerId} not found`);
    await logAction(tx, actor, active ? 'restore_answer' : 'remove_answer', 'answer', answerId);
    return { questionId: row.question_id };
  });
}

export async function insertSource(q, questionId, source) {
  const row = await one(q,
    `insert into question_sources (question_id, kind, reference, license, attribution, details)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [questionId, source.kind || 'manual', source.reference || null, source.license || null, source.attribution || null, JSON.stringify(source.details || {})]);
  return row.id;
}

// ---------------------------------------------------------------- questions
async function requireQuestion(q, id, { lock = false } = {}) {
  const row = await one(q, `select * from questions where id = $1${lock ? ' for update' : ''}`, [id]);
  if (!row) throw new QuestionBankError('not_found', `Question ${id} not found`);
  return row;
}

export async function createQuestion(db, input, { actor } = {}) {
  const text = checkText(input.text);
  const difficulty = checkDifficulty(input.difficulty);
  if (!Array.isArray(input.answers) || !input.answers.length) throw new QuestionBankError('no_answers', 'A question needs at least one answer');
  if (input.slug != null && !/^[a-z0-9][a-z0-9-]*$/.test(input.slug)) throw new QuestionBankError('invalid_slug', 'Slug must be lowercase letters, digits and dashes');

  return db.transaction(async tx => {
    const catId = await categoryId(tx, input.category);
    if (input.slug) {
      const taken = await one(tx, 'select id from questions where slug = $1', [input.slug]);
      if (taken) throw new QuestionBankError('slug_taken', `Slug "${input.slug}" is already used`, { questionId: taken.id });
    }
    const q = await one(tx,
      `insert into questions (slug, text, text_norm, category_id, difficulty, notes, created_by)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [input.slug || null, text, normalizeQuestionText(text), catId, difficulty, input.notes || null, actor || null]);
    const sourceId = input.source ? await insertSource(tx, q.id, input.source) : null;
    const report = await addAnswersTx(tx, q.id, input.answers, { sourceKind: input.source?.kind || 'manual', sourceId });
    if (!report.added) throw new QuestionBankError('no_answers', 'None of the answers were usable');
    await logAction(tx, actor, 'create_question', 'question', q.id, { text, answers: report.added });
    const related = await detectRelated(tx, q.id);
    return { id: q.id, ...report, related };
  });
}

// Editing the wording or category of a playable question sends it back for review, so
// changed text can't reach players without being checked.
export async function updateQuestion(db, id, patch, { actor } = {}) {
  return db.transaction(async tx => {
    const cur = await requireQuestion(tx, id);
    const sets = [];
    const params = [id];
    const changed = {};
    const add = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if (patch.text != null) {
      const text = checkText(patch.text);
      if (text !== cur.text) { add('text', text); add('text_norm', normalizeQuestionText(text)); changed.text = text; }
    }
    if (patch.category != null) {
      const catId = await categoryId(tx, patch.category);
      if (catId !== cur.category_id) { add('category_id', catId); changed.category = patch.category; }
    }
    if (patch.difficulty != null) { const d = checkDifficulty(patch.difficulty); if (d !== cur.difficulty) { add('difficulty', d); changed.difficulty = d; } }
    if (patch.notes !== undefined && patch.notes !== cur.notes) { add('notes', patch.notes); changed.notes = true; }
    if (!sets.length) return { changed: {}, status: cur.status };
    let status = cur.status;
    if ((changed.text || changed.category) && PLAYABLE.includes(cur.status)) { add('status', 'reviewing'); status = 'reviewing'; }
    await tx.query(`update questions set ${sets.join(', ')} where id = $1`, params);
    await logAction(tx, actor, 'update_question', 'question', id, { changed, status });
    const related = changed.text ? await detectRelated(tx, id) : [];
    return { changed, status, related };
  });
}

// Moves a question through the review workflow. The database trigger enforces which moves are
// allowed; this adds the content checks that need more than one row.
// from: the status the editor saw. If the question has moved since (someone else acted on it),
// nothing changes: a move meant for a pending question must never pull a live one out of play.
export async function setStatus(db, id, status, { actor, note, force = false, from } = {}) {
  if (!STATUSES.includes(status)) throw new QuestionBankError('invalid_status', `Unknown status "${status}"`);
  if (from !== undefined && !STATUSES.includes(from)) throw new QuestionBankError('invalid_status', `Unknown status "${from}"`);
  return db.transaction(async tx => {
    // Locked, so nobody else can move it between this check and the update.
    const cur = await requireQuestion(tx, id, { lock: true });
    if (from !== undefined && cur.status !== from) {
      throw new QuestionBankError('status_changed', `It's ${cur.status} now, not ${from}: someone else changed it`);
    }
    if (status === 'approved') {
      const min = (await config(tx, 'questions')).min_answers_to_approve ?? 8;
      if (cur.answer_diversity < min) {
        throw new QuestionBankError('too_few_answers', `Needs at least ${min} accepted answers to be approved (has ${cur.answer_diversity})`);
      }
      // Only the rules' duplicates stop an approval. A pair the AI found only keeps the two
      // apart in the daily: the AI can be wrong, and an editor has read both.
      if (!force) {
        const dup = await one(tx,
          `select q.id, q.text from question_relations r
             join questions q on q.id = case when r.question_id = $1 then r.related_id else r.question_id end
            where (r.question_id = $1 or r.related_id = $1) and r.kind in ('duplicate', 'overlap') and r.source = 'rules'
              and q.status in ('approved', 'published') limit 1`, [id]);
        if (dup) throw new QuestionBankError('duplicate', `Too similar to an approved question: "${dup.text}"`, { questionId: dup.id });
      }
    }
    try {
      await tx.query(
        `update questions set status = $2::question_status,
                approved_by = case when $2::question_status = 'approved' then $3::uuid else approved_by end
          where id = $1`, [id, status, actor || null]);
    } catch (e) {
      if (/invalid status change/.test(e.message)) throw new QuestionBankError('invalid_transition', `Can't move a ${cur.status} question to ${status}`);
      throw e;
    }
    // An AI question decided from its own page no longer waits in Review.
    if (['approved', 'published', 'rejected', 'archived'].includes(status)) {
      await tx.query(
        `update question_review_queue set status = $2::review_status, resolved_at = now(), resolved_by = $3
          where question_id = $1 and kind = 'generated_question' and status = 'open'`,
        [id, ['approved', 'published'].includes(status) ? 'accepted' : 'rejected', actor || null]);
    }
    await logAction(tx, actor, 'set_status', 'question', id, { from: cur.status, to: status, note: note || null, force });
    return { from: cur.status, to: status };
  });
}

export const approveQuestion = (db, id, opts) => setStatus(db, id, 'approved', opts);
export const rejectQuestion = (db, id, opts) => setStatus(db, id, 'rejected', opts);
export const archiveQuestion = (db, id, opts) => setStatus(db, id, 'archived', opts);

// Questions that have been played are archived, never deleted, so history stays intact.
export async function deleteQuestion(db, id, { actor } = {}) {
  return db.transaction(async tx => {
    const cur = await requireQuestion(tx, id);
    const used = await one(tx,
      `select (select count(*) from player_submissions where question_id = $1)
            + (select count(*) from question_usage where question_id = $1) as played,
              (select count(*) from daily_challenge_questions where question_id = $1)
            + (select count(*) from raid_rounds where question_id = $1) as scheduled`, [id]);
    if (cur.times_used > 0 || Number(used.played) > 0) throw new QuestionBankError('in_use', 'This question has been played. Archive it instead.');
    if (Number(used.scheduled) > 0) throw new QuestionBankError('in_use', 'This question is scheduled in a daily challenge or Raid. Archive it instead.');
    await tx.query('delete from questions where id = $1', [id]);
    await logAction(tx, actor, 'delete_question', 'question', id, { text: cur.text, slug: cur.slug });
    return { deleted: true };
  });
}

// ---------------------------------------------------------------- related questions
// Compares a question with every other live question: wording (token overlap) and answer sets
// (shared canonical answers over the smaller set). Results are stored in question_relations.
export async function findRelated(q, id) {
  const cur = await requireQuestion(q, id);
  const mine = questionTokens(cur.text);
  const { rows: others } = await q.query(`select id, text, status from questions where id <> $1 and status <> 'archived'`, [id]);
  const { rows: overlaps } = await q.query(
    `select a2.question_id, count(*)::int as shared
       from accepted_answers a1
       join accepted_answers a2 on a2.canonical_norm = a1.canonical_norm and a2.question_id <> a1.question_id and a2.active
      where a1.question_id = $1 and a1.active
      group by a2.question_id`, [id]);
  const { rows: sizes } = await q.query(`select question_id, count(*)::int as n from accepted_answers where active group by question_id`);
  const sizeOf = new Map(sizes.map(r => [r.question_id, r.n]));
  const myN = sizeOf.get(id) || 0;
  const shared = new Map(overlaps.map(r => [r.question_id, r.shared]));

  const out = [];
  for (const o of others) {
    const textSim = jaccard(mine, questionTokens(o.text));
    const s = shared.get(o.id) || 0;
    const theirN = sizeOf.get(o.id) || 0;
    // answerOverlap: shared answers over the larger set. Near 1 means the two answer sets are
    // effectively the same. subsetOverlap: over the smaller set. Near 1 with a low answerOverlap
    // means one question is a narrower version of the other, which is fine to keep, so it is
    // recorded as a variant and doesn't block approval.
    const answerSim = s && myN && theirN ? s / Math.max(myN, theirN) : 0;
    const subsetSim = s && myN && theirN ? s / Math.min(myN, theirN) : 0;
    let kind = null;
    if (textSim >= SIMILARITY.duplicateText) kind = 'duplicate';
    else if (answerSim >= SIMILARITY.overlapAnswers) kind = 'overlap';
    else if (textSim >= SIMILARITY.variantText || subsetSim >= SIMILARITY.overlapAnswers) kind = 'variant';
    if (kind) {
      out.push({ id: o.id, text: o.text, status: o.status, kind, textSimilarity: round(textSim), answerOverlap: round(answerSim), subsetOverlap: round(subsetSim) });
    }
  }
  const score = r => Math.max(r.textSimilarity, r.answerOverlap, r.subsetOverlap);
  return out.sort((a, b) => score(b) - score(a));
}

// Only the pairs the rules find are worked out again: what the AI found (source 'ai',
// engine/repeats.js) stays until the AI compares the question again.
export async function detectRelated(q, id) {
  const related = await findRelated(q, id);
  await q.query(`delete from question_relations where (question_id = $1 or related_id = $1) and source = 'rules'`, [id]);
  for (const r of related) {
    await q.query(
      `insert into question_relations (question_id, related_id, kind, similarity) values ($1, $2, $3, $4)
       on conflict (question_id, related_id, source) do update set kind = excluded.kind, similarity = excluded.similarity`,
      [id, r.id, r.kind, Math.max(r.textSimilarity, r.answerOverlap, r.subsetOverlap)]);
  }
  return related;
}

const round = x => Math.round(x * 1000) / 1000;

// Postgres array literal, so array parameters work the same with every driver.
const pgArray = list => '{' + list.map(v => '"' + String(v).replace(/["\\]/g, '\\$&') + '"').join(',') + '}';

// ---------------------------------------------------------------- reading
export async function getQuestion(db, id) {
  const q = await one(db,
    `select q.*, c.slug as category from questions q join categories c on c.id = q.category_id where q.id = $1`, [id]);
  if (!q) return null;
  const { rows: answers } = await db.query(
    `select a.id, a.canonical, a.entity_id, a.source_kind, a.provisional_tier, a.prior_score, a.active,
            coalesce(json_agg(json_build_object('text', al.alias, 'kind', al.kind) order by al.id)
                     filter (where al.kind <> 'canonical'), '[]') as aliases
       from accepted_answers a left join answer_aliases al on al.answer_id = a.id
      where a.question_id = $1 group by a.id order by a.provisional_tier nulls last, a.id`, [id]);
  const { rows: sources } = await db.query('select kind, reference, license, attribution, details, fetched_at from question_sources where question_id = $1 order by id', [id]);
  // Each related question once, as closely as it is related: the rules and the AI can both
  // relate it (on a tie, as the rules have it).
  const { rows: related } = await db.query(
    `select id, kind, similarity, source, note, text from (
       select distinct on (q2.id) q2.id, r.kind, r.similarity, r.source, r.note, q2.text,
              case r.kind when 'duplicate' then 0 when 'overlap' then 1 else 2 end as rank
         from question_relations r join questions q2 on q2.id = case when r.question_id = $1 then r.related_id else r.question_id end
        where r.question_id = $1 or r.related_id = $1
        order by q2.id, case r.kind when 'duplicate' then 0 when 'overlap' then 1 else 2 end, r.source desc
     ) x order by rank, similarity desc nulls last, text`, [id]);
  return { ...q, answers, sources, related };
}

export async function listQuestions(db, { search, category, difficulty, status, limit = 50, offset = 0 } = {}) {
  const where = [];
  const params = [];
  const add = v => { params.push(v); return `$${params.length}`; };
  if (search) where.push(`q.text_norm like ${add('%' + normalizeQuestionText(search) + '%')}`);
  if (category) where.push(`c.slug = ${add(category)}`);
  if (difficulty) where.push(`q.difficulty = ${add(difficulty)}`);
  if (status) where.push(Array.isArray(status) ? `q.status = any(${add(pgArray(status))}::question_status[])` : `q.status = ${add(status)}`);
  const from = `from questions q join categories c on c.id = q.category_id ${where.length ? 'where ' + where.join(' and ') : ''}`;
  // The total is counted separately so it stays right on a page past the end.
  const total = Number((await one(db, `select count(*) as n ${from}`, params)).n);
  const lim = Math.min(200, Math.max(1, Math.trunc(Number(limit)) || 50));
  const off = Math.max(0, Math.trunc(Number(offset)) || 0);
  const { rows } = await db.query(
    `select q.id, q.slug, q.text, c.slug as category, q.difficulty, q.status, q.answer_diversity, q.times_used, q.last_used_on, q.created_at
     ${from} order by q.created_at desc, q.id limit ${add(lim)} offset ${add(off)}`, params);
  return { total, questions: rows };
}

// Export in the same tiered format the game and the daily files already use.
export async function exportQuestions(db, { status = PLAYABLE } = {}) {
  const { rows } = await db.query(
    `select q.id, q.slug, q.text, c.slug as category, q.difficulty, q.status,
            json_agg(json_build_object('canonical', a.canonical, 'tier', a.provisional_tier, 'entity', a.entity_id,
              'aliases', (select coalesce(json_agg(al.alias order by al.id), '[]') from answer_aliases al where al.answer_id = a.id and al.kind <> 'canonical'))
              order by a.id) as answers
       from questions q join categories c on c.id = q.category_id
       join accepted_answers a on a.question_id = q.id and a.active
      where q.status = any($1::question_status[])
      group by q.id, c.slug order by q.slug nulls last, q.id`, [pgArray([].concat(status))]);
  return rows;
}
