// Writes Wikidata answer lists into the question bank.
//
// First import of a category: creates the question (slug "wd-<key>") and sends it for review.
// Later imports update it:
//   - answers are matched by Wikidata entity id first, so a renamed entity keeps its answer and
//     the new name becomes an alternative name instead of a second answer
//   - new answers for a question players can already get are stored switched off, and an
//     "imported_answers" review item lists them for an admin; for questions still in review
//     they are added directly, since the whole question is being checked anyway
//   - provisional tiers and page-view scores are refreshed
//   - answers that Wikidata no longer returns are reported, never deleted automatically
// Every import records its source, licence and counts in question_sources.

import { normalizeAnswer } from './normalize.js';
import {
  createQuestion, setStatus, addAnswersTx, insertSource, detectRelated, PLAYABLE, QuestionBankError,
} from './question-bank.js';
import { buildQuery, difficultyOf, SPARQL_ENDPOINT, SOURCE_LICENSE, SOURCE_ATTRIBUTION } from './wikidata.js';

export const slugFor = def => `wd-${def.key}`;

function sourceFor(def, stats) {
  return {
    kind: 'wikidata',
    reference: `${SPARQL_ENDPOINT} (category "${def.key}")`,
    license: SOURCE_LICENSE,
    attribution: SOURCE_ATTRIBUTION,
    details: {
      query: buildQuery(def),
      rarity_prior: 'English Wikipedia page views over the last 60 days',
      fetched: stats?.fetched ?? null,
      kept: stats?.kept ?? null,
      dropped: (stats?.dropped || []).slice(0, 50),
      folded: (stats?.folded || []).length,
    },
  };
}

export async function importCategory(db, def, built, { actor = null } = {}) {
  if (!def?.category) throw new QuestionBankError('invalid_category', `Category definition "${def?.key}" has no database category`);
  const { answers, stats } = built;
  const slug = slugFor(def);
  const source = sourceFor(def, stats);
  const { rows: [existing] } = await db.query('select id, status from questions where slug = $1', [slug]);

  if (!existing) {
    const r = await createQuestion(db, {
      slug, text: def.q, category: def.category, difficulty: difficultyOf(answers), answers, source,
      notes: 'Imported from Wikidata. Check the answers and tiers before approving.',
    }, { actor });
    await setStatus(db, r.id, 'reviewing', { actor, note: 'Wikidata import awaiting review' });
    return { slug, questionId: r.id, created: true, added: r.added, merged: 0, aliasesAdded: r.aliasesAdded, conflicts: r.conflicts, waitingReview: 0, missing: [], related: r.related };
  }

  return db.transaction(async tx => {
    const questionId = existing.id;
    const playable = PLAYABLE.includes(existing.status);
    const { rows: known } = await tx.query(
      'select id, canonical, canonical_norm, entity_id, active from accepted_answers where question_id = $1', [questionId]);
    const byEntity = new Map(known.filter(k => k.entity_id).map(k => [k.entity_id, k]));

    // Keep the existing name for a known entity; a changed label becomes an alias.
    const prepared = answers.map(a => {
      const k = a.entityId && byEntity.get(a.entityId);
      if (!k || k.canonical_norm === normalizeAnswer(a.canonical)) return a;
      return { ...a, canonical: k.canonical, aliases: [{ text: a.canonical, kind: 'alias' }, ...a.aliases] };
    });

    const sourceId = await insertSource(tx, questionId, source);
    const report = await addAnswersTx(tx, questionId, prepared, { sourceKind: 'wikidata', sourceId, activeNew: !playable });

    for (const a of prepared) {
      await tx.query(
        `update accepted_answers set provisional_tier = $3, prior_score = $4, entity_id = coalesce(entity_id, $5)
          where question_id = $1 and canonical_norm = $2`,
        [questionId, normalizeAnswer(a.canonical), a.provisionalTier, a.priorScore ?? null, a.entityId || null]);
    }

    const seen = new Set(prepared.map(a => a.entityId).filter(Boolean));
    const missing = known.filter(k => k.entity_id && k.active && !seen.has(k.entity_id)).map(k => ({ id: Number(k.id), canonical: k.canonical, entityId: k.entity_id }));

    const waitingReview = playable ? report.addedAnswers.length : 0;
    if (playable && (report.addedAnswers.length || missing.length)) {
      await tx.query(
        `insert into question_review_queue (kind, question_id, payload) values ('imported_answers', $1, $2)`,
        [questionId, JSON.stringify({ source_id: Number(sourceId), new_answers: report.addedAnswers, no_longer_returned: missing })]);
    }
    await tx.query(
      `update question_sources set details = details || $2::jsonb where id = $1`,
      [sourceId, JSON.stringify({ added: report.added, waiting_review: waitingReview, no_longer_returned: missing.length })]);
    await tx.query(
      `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'wikidata_import', 'question', $2, $3)`,
      [actor, questionId, JSON.stringify({ added: report.added, merged: report.merged, waiting_review: waitingReview, missing: missing.length })]);
    const related = await detectRelated(tx, questionId);
    return {
      slug, questionId, created: false, added: report.added, merged: report.merged, aliasesAdded: report.aliasesAdded,
      conflicts: report.conflicts, waitingReview, missing, related,
    };
  });
}
