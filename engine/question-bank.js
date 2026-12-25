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

// Similarity thresholds for related-question detection (findRelated). duplicateAnswers is how
// much of the smaller answer set two near-identical wordings must share to be duplicates, once
// both have at least minAnswers answers and at least idShare of each names its Wikidata item.
export const SIMILARITY = { duplicateText: 0.8, variantText: 0.5, overlapAnswers: 0.8, duplicateAnswers: 0.5, minAnswers: 3, idShare: 0.8 };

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
// Compares a question with every other question not archived, and says how each is related:
//   duplicate  the same wording, or near enough (SIMILARITY.duplicateText), unless both lists name
//              their answers by Wikidata item and have little in common (less than
//              SIMILARITY.duplicateAnswers of the smaller set): then a word or two makes them
//              different questions ("a planet" and "a dwarf planet"), and it is a variant. Lists
//              without the items may be the same answers written differently ("Titian" and
//              "Tiziano Vecellio"), so those stay duplicates, for an editor to judge
//   overlap    near enough the same answers (SIMILARITY.overlapAnswers of the larger set)
//   variant    alike: similar wording, or one's answers mostly within the other's
//   reveals    one's wording names an answer of the other ("Name a city in Burkina Faso" and
//              "Name a country in Africa"): asked on the same day or in the same Raid, the first
//              gives the second away. Only answers that score more than the commonest (Copper)
//              tier count, and only written forms of 4 letters or more: naming "France", which
//              everybody says anyway, gives nothing away. And only as a name, with a capital
//              letter: "Name a famous boxer" doesn't give away the dog breed Boxer
// Two answers are the same answer when any of their written forms read the same (an alias of
// one is another's name: "Burma" and "Myanmar") or they are the same Wikidata item.
// Duplicates and overlaps stop an approval and never share a day; variants wait a while; a
// reveal only keeps the two off the same day and out of the same Raid. Nothing is deleted.
export async function findRelated(q, id) {
  const cur = await requireQuestion(q, id);
  const mine = questionTokens(cur.text);
  const { rows: others } = await q.query(`select id, text, status from questions where id <> $1 and status <> 'archived'`, [id]);
  const { rows: overlaps } = await q.query(
    `with mine as (
       select a.id, a.canonical_norm, a.entity_id from accepted_answers a where a.question_id = $1 and a.active),
     matched as (
       select m.id as mine_id, a2.question_id from mine m
         join accepted_answers a2 on a2.canonical_norm = m.canonical_norm and a2.question_id <> $1 and a2.active
       union
       select m.id, a2.question_id from mine m join answer_aliases f1 on f1.answer_id = m.id
         join answer_aliases f2 on f2.alias_norm = f1.alias_norm and f2.question_id <> $1
         join accepted_answers a2 on a2.id = f2.answer_id and a2.active
       union
       select m.id, a2.question_id from mine m
         join accepted_answers a2 on a2.entity_id = m.entity_id and a2.question_id <> $1 and a2.active
        where m.entity_id is not null)
     select question_id, count(distinct mine_id)::int as shared from matched group by question_id`, [id]);
  const { rows: sizes } = await q.query(
    `select question_id, count(*)::int as n, count(entity_id)::int as ids from accepted_answers where active group by question_id`);
  const sizeOf = new Map(sizes.map(r => [r.question_id, r.n]));
  const idsOf = new Map(sizes.map(r => [r.question_id, r.ids]));
  const myN = sizeOf.get(id) || 0;
  // A list long enough to compare, most of it named by Wikidata item.
  const listed = qid => (sizeOf.get(qid) || 0) >= SIMILARITY.minAnswers && (idsOf.get(qid) || 0) >= (sizeOf.get(qid) || 0) * SIMILARITY.idShare;
  const shared = new Map(overlaps.map(r => [r.question_id, r.shared]));
  const named = await givenAway(q, id);

  const out = [];
  for (const o of others) {
    const textSim = jaccard(mine, questionTokens(o.text));
    const s = shared.get(o.id) || 0;
    const theirN = sizeOf.get(o.id) || 0;
    // answerOverlap: shared answers over the larger set. Near 1 means the two answer sets are
    // effectively the same. subsetOverlap: over the smaller set. Near 1 with a low answerOverlap
    // means one question is a narrower version of the other, which is fine to keep, so it is
    // recorded as a variant and doesn't block approval. (Two answers of one question can be the
    // same as one of the other's, so both are capped at 1.)
    const answerSim = s && myN && theirN ? Math.min(1, s / Math.max(myN, theirN)) : 0;
    const subsetSim = s && myN && theirN ? Math.min(1, s / Math.min(myN, theirN)) : 0;
    const different = textSim < 1 && listed(id) && listed(o.id) && subsetSim < SIMILARITY.duplicateAnswers;
    let kind = null;
    if (textSim >= SIMILARITY.duplicateText) kind = different ? 'variant' : 'duplicate';
    else if (answerSim >= SIMILARITY.overlapAnswers) kind = 'overlap';
    else if (textSim >= SIMILARITY.variantText || subsetSim >= SIMILARITY.overlapAnswers) kind = 'variant';
    else if (named.has(o.id)) kind = 'reveals';
    if (kind) {
      out.push({
        id: o.id, text: o.text, status: o.status, kind, textSimilarity: round(textSim), answerOverlap: round(answerSim), subsetOverlap: round(subsetSim),
        ...(kind === 'reveals' ? { answer: named.get(o.id) } : {}),
      });
    }
  }
  const score = r => Math.max(r.textSimilarity, r.answerOverlap, r.subsetOverlap);
  return out.sort((a, b) => score(b) - score(a));
}

// The questions whose answers this one's wording names, or whose wording names one of this
// one's answers: Map(other question id -> the answer as written). See findRelated, 'reveals'.
async function givenAway(q, id) {
  const { rows } = await q.query(
    `with me as (select text, ' ' || text_norm || ' ' as words from questions where id = $1),
     forms as (
       select f.question_id, f.alias, f.alias_norm from answer_aliases f join accepted_answers a on a.id = f.answer_id
        where a.active and coalesce(a.provisional_tier, $2::int) >= 1 and length(replace(f.alias_norm, ' ', '')) >= 4)
     select f.question_id as other, f.alias, f.alias_norm, me.text from forms f, me
      where f.question_id <> $1 and position(' ' || f.alias_norm || ' ' in me.words) > 0
     union all
     select o.id, f.alias, f.alias_norm, o.text from forms f join questions o on o.id <> $1 and o.status <> 'archived'
      where f.question_id = $1 and position(' ' || f.alias_norm || ' ' in ' ' || o.text_norm || ' ') > 0`,
    [id, (await config(q, 'tiers')).default_tier ?? 1]);
  const out = new Map();
  for (const r of rows) if (!out.has(r.other) && namesIt(r.text, r.alias_norm)) out.set(r.other, r.alias);
  return out;
}

// Whether a question's wording names a normalised text as a name: written there with a capital
// letter, not as the first word ("Name a city in Ghana", not "Name a famous boxer").
export function namesIt(text, norm) {
  const words = String(text).split(/\s+/).filter(Boolean);
  for (let i = 1; i < words.length; i++) {
    if (!/^\P{L}*\p{Lu}/u.test(words[i])) continue;
    for (let end = i + 1; end <= Math.min(words.length, i + 8); end++) {
      if (normalizeAnswer(words.slice(i, end).join(' ')) === norm) return true;
    }
  }
  return false;
}

// Only the pairs the rules find are worked out again: what the AI found (source 'ai',
// engine/repeats.js) stays until the AI compares the question again.
export async function detectRelated(q, id) {
  const related = await findRelated(q, id);
  await q.query(`delete from question_relations where (question_id = $1 or related_id = $1) and source = 'rules'`, [id]);
  for (const r of related) {
    await q.query(
      `insert into question_relations (question_id, related_id, kind, similarity, note) values ($1, $2, $3, $4, $5)
       on conflict (question_id, related_id, source) do update set kind = excluded.kind, similarity = excluded.similarity, note = excluded.note`,
      [id, r.id, r.kind, Math.max(r.textSimilarity, r.answerOverlap, r.subsetOverlap), r.answer ? `Names “${r.answer}”` : null]);
  }
  return related;
}

// Works out every question's relations again (detectRelated), each question in a transaction of
// its own. They are found when a question or its answers change; this catches what changes them
// otherwise (answers accepted from the review queue, other questions' answers, a change to the
// rules themselves). Run every night by tools/refresh-rarity.mjs, last.
//
// Nothing is kept between runs: each goes through every question, in an order shuffled by the
// date, so the questions one night doesn't reach are spread through the next night's order rather
// than left at its end. A question's relations are replaced in its own transaction, so a run that
// is stopped (out of time, the runner killed, the connection lost) keeps every question it
// finished and nothing of the one in hand, and working a question out again replaces what it
// stored rather than adding to it.
//
// Each question's transaction first limits itself, for that transaction only (set_config with
// is_local true, the function form of SET LOCAL; no setting of the session, role or database
// changes): a statement, a wait for a lock, a pause by the client inside the transaction, and,
// from PostgreSQL 17, the transaction as a whole. A question that runs into one is rolled back
// (a lock or statement limit cancels the statement; the others end the connection, which the
// driver opens again for the next question) and listed in failures like any other.
//
// With `until` (a time in ms on the clock `now`) it starts a question only while one would still
// end before then, taking a question to last timeouts.transactionMs (from PostgreSQL 17 a limit
// the server enforces; on an older one only an estimate, which a question can outlast), or the
// slowest so far if longer, and reports how many it didn't reach (left). A question that can't be
// worked out is listed in failures, with why; the others go on. `transactionTimeout`: whether the
// server has transaction_timeout (hasTransactionTimeout, asked when not given).
export async function refreshRelations(db, { until = Infinity, now = Date.now, timeouts = RELATIONS_TIMEOUTS, transactionTimeout } = {}) {
  const { rows } = await db.query(
    `select id from questions where status <> 'archived' order by md5(id::text || (now() at time zone 'utc')::date::text), id`);
  const limit = questionLimits(timeouts, transactionTimeout ?? await hasTransactionTimeout(db));
  const report = { questions: 0, failed: 0, left: 0, failures: [] };
  let slowest = timeouts.transactionMs;
  for (const [i, { id }] of rows.entries()) {
    const started = now();
    if (started + slowest >= until) {
      report.left = rows.length - i;
      break;
    }
    try {
      await db.transaction(async tx => {
        await tx.query(limit.sql, limit.values);
        await detectRelated(tx, id);
      });
      report.questions++;
    } catch (e) {
      report.failed++;
      report.failures.push({ id, message: String(e?.message ?? e).split('\n')[0] });
    }
    slowest = Math.max(slowest, now() - started);
  }
  return report;
}

// Each question's limits. On the live database a question took 1.3 s and a statement 0.13 to
// 0.26 s; on a bank of the live size, the longest pause between statements was 8 ms on an idle
// machine and 0.2 s on an overloaded one (docs/operations.md, Rarity refresh timings).
// transactionMs is enforced only from PostgreSQL 17 (questionLimits); on an older server it is
// just how long refreshRelations takes a question to be.
export const RELATIONS_TIMEOUTS = Object.freeze({ statementMs: 15_000, lockMs: 5_000, idleMs: 15_000, transactionMs: 60_000 });

// Whether the server can limit a whole transaction: transaction_timeout came in PostgreSQL 17, and
// an older server refuses to set a setting it doesn't know (current_setting(name, true) is null
// for one).
export async function hasTransactionTimeout(db) {
  const { rows } = await db.query(`select current_setting('transaction_timeout', true) is not null as has`);
  return rows[0].has;
}

// The statement that sets a question's limits, for its transaction only. set_config(name, value,
// true) is PostgreSQL's function form of SET LOCAL (is_local true: until the transaction ends),
// used rather than a SET LOCAL statement per setting so that all of them take one statement, not
// four, and their values are passed as parameters.
export function questionLimits(timeouts, transactionTimeout) {
  const settings = [
    ['statement_timeout', timeouts.statementMs],
    ['lock_timeout', timeouts.lockMs],
    ['idle_in_transaction_session_timeout', timeouts.idleMs],
    ...transactionTimeout ? [['transaction_timeout', timeouts.transactionMs]] : [],
  ];
  return {
    sql: `select ${settings.map(([name], i) => `set_config('${name}', $${i + 1}, true)`).join(', ')}`,
    values: settings.map(([, ms]) => `${ms}ms`),
  };
}

// When the nightly run (tools/refresh-rarity.mjs) stops starting questions: RELATIONS_BUDGET_MS
// after the step starts, however long the steps before it took, but never past the end of the run
// as a whole (runDeadline).
export const RELATIONS_BUDGET_MS = 20 * 60 * 1000;
export const relationsDeadline = (start, runDeadline, budgetMs = RELATIONS_BUDGET_MS) => Math.min(start + budgetMs, runDeadline);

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
              case r.kind when 'duplicate' then 0 when 'overlap' then 1 when 'variant' then 2 else 3 end as rank
         from question_relations r join questions q2 on q2.id = case when r.question_id = $1 then r.related_id else r.question_id end
        where r.question_id = $1 or r.related_id = $1
        order by q2.id, case r.kind when 'duplicate' then 0 when 'overlap' then 1 when 'variant' then 2 else 3 end, r.source desc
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

// ---------------------------------------------------------------- stored forms
// A lookup compares the normalised text of what a player typed with the normalised text each
// form was saved with. When normalisation changes (engine/normalize.js), the saved texts are
// worked out again here from what was written. Run every night by tools/refresh-rarity.mjs; when
// nothing changed it only reads.
//   - a form whose text now normalises differently gets the new text
//   - two forms of one answer that now read the same ("J. R. R. Tolkien" and "JRR Tolkien")
//     become one, keeping the canonical name's
//   - a form that would now read the same as another answer's form stays as it was and is
//     reported: one typed text never matches two answers, so an editor decides
//   - answers' canonical names, question texts and typed answers in the review queue likewise
//     (an open review item that would now read the same as another open one stays as it is)
// Each question's forms change in a transaction of their own, so one that fails (an editor
// adding a form at that moment) leaves the others done; the next run picks it up.
export async function refreshStoredForms(db) {
  const report = { forms: 0, merged: 0, answers: 0, questions: 0, reviews: 0, conflicts: [], failed: 0 };
  const { rows: forms } = await db.query(
    'select id, question_id, answer_id, alias, alias_norm, kind::text as kind from answer_aliases order by question_id, id');
  const byQuestion = new Map();
  for (const f of forms) {
    if (!byQuestion.has(f.question_id)) byQuestion.set(f.question_id, []);
    byQuestion.get(f.question_id).push({ ...f, answer_id: Number(f.answer_id) });
  }
  for (const [questionId, list] of byQuestion) {
    const stale = list.filter(f => { const n = normalizeAnswer(f.alias); return n && n !== f.alias_norm; });
    if (!stale.length) continue;
    try {
      const done = await db.transaction(async tx => {
        const counts = { forms: 0, merged: 0, conflicts: [] };
        const holder = new Map(list.map(f => [f.alias_norm, f]));
        const nextOf = f => normalizeAnswer(f.alias) || f.alias_norm;
        const settled = new Set(list.filter(f => !stale.includes(f)));
        const gone = new Set();
        // A form whose new text another stale form still holds waits until that one has moved,
        // so the order they come in never decides which goes. Two that would swap are left.
        let pending = stale;
        while (pending.length) {
          const later = [];
          for (const f of pending) {
            if (gone.has(f)) continue;
            const next = nextOf(f);
            const other = holder.get(next);
            if (other && other !== f && !settled.has(other) && nextOf(other) !== next) { later.push(f); continue; }
            settled.add(f);
            if (other && other !== f && other.answer_id !== f.answer_id) {
              counts.conflicts.push({ questionId, form: f.alias, answerId: f.answer_id, ownedBy: other.answer_id });
              continue;
            }
            if (other && other !== f) {
              // The answer already has this form: one of the two goes, the canonical name's stays.
              const drop = other.kind !== 'canonical' && f.kind === 'canonical' ? other : f;
              await tx.query('delete from answer_aliases where id = $1', [drop.id]);
              holder.delete(drop.alias_norm);
              gone.add(drop);
              counts.merged++;
              if (drop === f) continue;
            }
            await tx.query('update answer_aliases set alias_norm = $2 where id = $1', [f.id, next]);
            if (holder.get(f.alias_norm) === f) holder.delete(f.alias_norm);
            f.alias_norm = next;
            holder.set(next, f);
            counts.forms++;
          }
          if (later.length === pending.length) {
            for (const f of later) counts.conflicts.push({ questionId, form: f.alias, answerId: f.answer_id, ownedBy: holder.get(nextOf(f))?.answer_id ?? null });
            break;
          }
          pending = later;
        }
        return counts;
      });
      report.forms += done.forms;
      report.merged += done.merged;
      report.conflicts.push(...done.conflicts);
    } catch {
      report.failed++;
    }
  }

  const { rows: answers } = await db.query('select id, question_id, canonical, canonical_norm from accepted_answers');
  const taken = new Set(answers.map(a => `${a.question_id}:${a.canonical_norm}`));
  for (const a of answers) {
    const next = normalizeAnswer(a.canonical);
    if (!next || next === a.canonical_norm) continue;
    if (taken.has(`${a.question_id}:${next}`)) {
      report.conflicts.push({ questionId: a.question_id, form: a.canonical, answerId: Number(a.id), ownedBy: null });
      continue;
    }
    try {
      await db.query('update accepted_answers set canonical_norm = $2 where id = $1', [a.id, next]);
    } catch {
      report.failed++;
      continue;
    }
    taken.delete(`${a.question_id}:${a.canonical_norm}`);
    taken.add(`${a.question_id}:${next}`);
    report.answers++;
  }

  const { rows: questions } = await db.query('select id, text, text_norm from questions');
  for (const q of questions) {
    const next = normalizeQuestionText(q.text);
    if (next === q.text_norm) continue;
    try {
      await db.query('update questions set text_norm = $2 where id = $1', [q.id, next]);
      report.questions++;
    } catch {
      report.failed++;
    }
  }

  const { rows: items } = await db.query(
    `select id, question_id, normalized, sample_text, status::text as status from question_review_queue
      where kind = 'unrecognised_answer' and sample_text is not null`);
  const open = new Set(items.filter(i => i.status === 'open').map(i => `${i.question_id}:${i.normalized}`));
  for (const i of items) {
    const next = normalizeAnswer(i.sample_text);
    if (!next || next === i.normalized) continue;
    if (i.status === 'open' && open.has(`${i.question_id}:${next}`)) continue;
    try {
      await db.query('update question_review_queue set normalized = $2 where id = $1', [i.id, next]);
    } catch {
      report.failed++;
      continue;
    }
    if (i.status === 'open') {
      open.delete(`${i.question_id}:${i.normalized}`);
      open.add(`${i.question_id}:${next}`);
    }
    report.reviews++;
  }
  return report;
}
