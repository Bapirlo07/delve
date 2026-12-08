// Writes Wikidata answer lists into the question bank.
//
// First import of a category: creates the question (slug "wd-<key>") and sends it for review.
// Later imports refresh it. Answers are matched by Wikidata entity id first, so a renamed entity
// keeps its answer and the new name becomes an alternative name instead of a second answer.
//
// What happens next depends on whether players can already get the question:
//   - still in review (pending, reviewing, ...): new answers, new alternative names and new
//     provisional tiers are written directly, since the whole question is being checked anyway
//   - playable (approved, published): nothing that changes what counts as correct or how many
//     points it earns goes live. New answers are stored switched off, and new alternative names
//     and tier changes are only proposed. All of it is listed in one open "imported_answers"
//     review item per question, which later imports update instead of repeating.
// Answers Wikidata no longer returns are reported once, never deleted.
// One thing is set on a playable question too: the difficulty its list states, once, when the
// list states a new one. It decides which days the question can be picked for, not what counts
// as correct, and it is recorded with the import.
// Every import records its source, licence and counts in question_sources.

import { normalizeAnswer } from './normalize.js';
import {
  createQuestion, setStatus, addAnswersTx, insertSource, detectRelated, PLAYABLE, QuestionBankError,
} from './question-bank.js';
import { buildSelection, difficultyOf, SPARQL_ENDPOINT, SOURCE_LICENSE, SOURCE_ATTRIBUTION } from './wikidata.js';

export const slugFor = def => `wd-${def.key}`;

const slugArray = defs => `{${defs.map(d => `"${slugFor(d)}"`).join(',')}}`;

// The order to import lists in: those never tried first (as listed), then the one tried longest
// ago. A try is an import, or a run that had to skip the list. A run that stops early, at its
// time limit or on a fault, has then done the lists that needed it most, and the next run starts
// with the ones it didn't reach. A skip counts so that a list that fails every time waits its
// turn like the others: going first on every run, it would cost each run minutes of retries.
export async function importOrder(db, defs) {
  const { rows } = await db.query(
    `select slug, max(tried_at) as tried_at from (
       select q.slug, s.fetched_at as tried_at from questions q
         join question_sources s on s.question_id = q.id and s.kind = 'wikidata'
        where q.slug = any($1::text[])
       union all
       select a.target_id, a.created_at from admin_actions a
        where a.action = 'wikidata_import_skipped' and a.target_type = 'list' and a.target_id = any($1::text[])
     ) tries group by slug`, [slugArray(defs)]);
  const last = new Map(rows.map(r => [r.slug, new Date(r.tried_at).getTime()]));
  const at = d => last.get(slugFor(d)) ?? -Infinity;
  return defs.map((d, i) => ({ d, i })).sort((a, b) => at(a.d) - at(b.d) || a.i - b.i).map(x => x.d);
}

// Notes that a run had to skip a list and why: importOrder counts it as a try, and the
// dashboard's activity log shows it, so a list that has stopped importing does not go unnoticed.
export async function recordSkipped(db, def, code, message) {
  await db.query(
    `insert into admin_actions (actor_id, action, target_type, target_id, details) values (null, 'wikidata_import_skipped', 'list', $1, $2)`,
    [slugFor(def), JSON.stringify({ code: code || 'error', message: String(message || '').slice(0, 300) })]);
}

// The keys of the lists whose question an admin deleted. A run of every list leaves them out:
// a question deleted on purpose would otherwise be created again each week. Importing the list
// by name (--only) brings it back, and then it is no longer among these.
export async function deletedLists(db, defs) {
  const { rows } = await db.query(
    `select distinct a.details->>'slug' as slug from admin_actions a
      where a.action = 'delete_question' and a.details->>'slug' = any($1::text[])
        and not exists (select 1 from questions q where q.slug = a.details->>'slug')`, [slugArray(defs)]);
  const gone = new Set(rows.map(r => r.slug));
  return new Set(defs.filter(d => gone.has(slugFor(d))).map(d => d.key));
}

function sourceFor(def, stats) {
  return {
    kind: 'wikidata',
    reference: `${SPARQL_ENDPOINT} (category "${def.key}")`,
    license: SOURCE_LICENSE,
    attribution: SOURCE_ATTRIBUTION,
    details: {
      query: buildSelection(def),
      difficulty: def.difficulty ?? null,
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
  const { rows: [existing] } = await db.query('select id, status, difficulty from questions where slug = $1', [slug]);

  if (!existing) {
    const r = await createQuestion(db, {
      slug, text: def.q, category: def.category, difficulty: def.difficulty ?? difficultyOf(answers), answers, source,
      notes: 'Imported from Wikidata. Check the answers and tiers before approving.',
    }, { actor });
    await setStatus(db, r.id, 'reviewing', { actor, note: 'Wikidata import awaiting review' });
    return {
      slug, questionId: r.id, created: true, added: r.added, merged: 0, aliasesAdded: r.aliasesAdded, conflicts: r.conflicts,
      waitingReview: 0, proposedAliases: 0, proposedTiers: 0, missing: [], related: r.related, difficulty: null,
    };
  }

  return db.transaction(async tx => {
    const questionId = existing.id;
    const playable = PLAYABLE.includes(existing.status);
    const { rows: known } = await tx.query(
      'select id, canonical, canonical_norm, entity_id, provisional_tier, active from accepted_answers where question_id = $1', [questionId]);
    const byEntity = new Map(known.filter(k => k.entity_id).map(k => [k.entity_id, k]));
    const byNorm = new Map(known.map(k => [k.canonical_norm, k]));

    // Keep the existing name for a known entity; a changed label becomes an alias.
    const prepared = answers.map(a => {
      const k = a.entityId && byEntity.get(a.entityId);
      if (!k || k.canonical_norm === normalizeAnswer(a.canonical)) return a;
      return { ...a, canonical: k.canonical, aliases: [{ text: a.canonical, kind: 'alias' }, ...a.aliases] };
    });
    const knownFor = a => byNorm.get(normalizeAnswer(a.canonical));

    // On a playable question, aliases for answers players can already give are only proposed.
    const proposedAliases = [];
    let toWrite = prepared;
    if (playable) {
      const { rows: forms } = await tx.query('select alias_norm from answer_aliases where question_id = $1', [questionId]);
      const claimed = new Set(forms.map(f => f.alias_norm));
      toWrite = prepared.map(a => {
        const k = knownFor(a);
        if (!k) return a; // a new answer: added switched off, with its aliases
        for (const al of a.aliases) {
          const n = normalizeAnswer(al.text);
          if (n && !claimed.has(n)) { claimed.add(n); proposedAliases.push({ answer_id: Number(k.id), canonical: k.canonical, alias: al.text }); }
        }
        return { ...a, aliases: [] };
      });
    }

    // The difficulty a list states is given to its question once each time the list states a
    // new one (the last import recorded another, or none). After that the question keeps what
    // it has, so a change an editor makes is not undone by the next import. Imports from before
    // lists stated a difficulty recorded none: there, one an editor has set by hand stands too.
    let difficulty = null;
    if (def.difficulty != null && existing.difficulty !== def.difficulty) {
      const { rows: [last] } = await tx.query(
        `select details->>'difficulty' as stated from question_sources
          where question_id = $1 and kind = 'wikidata' order by id desc limit 1`, [questionId]);
      const setByHand = last?.stated == null && (await tx.query(
        `select 1 from admin_actions
          where action = 'update_question' and target_type = 'question' and target_id = $1
            and details->'changed'->>'difficulty' is not null limit 1`, [String(questionId)])).rows.length > 0;
      if (Number(last?.stated) !== def.difficulty && !setByHand) {
        await tx.query('update questions set difficulty = $2 where id = $1', [questionId, def.difficulty]);
        difficulty = { from: existing.difficulty, to: def.difficulty };
      }
    }

    const sourceId = await insertSource(tx, questionId, source);
    const report = await addAnswersTx(tx, questionId, toWrite, { sourceKind: 'wikidata', sourceId, activeNew: !playable });

    // Page-view scores are data and always refresh. Tiers change scoring, so on a playable
    // question they are only proposed. One statement for the whole list.
    const proposedTiers = [];
    const scores = new Map(); // by typed form of the name, so an answer listed twice is written once
    for (const a of prepared) {
      const k = knownFor(a);
      const keepTier = playable && !!k;
      if (keepTier && k.provisional_tier !== a.provisionalTier) proposedTiers.push({ answer_id: Number(k.id), canonical: k.canonical, from: k.provisional_tier, to: a.provisionalTier });
      scores.set(normalizeAnswer(a.canonical), { norm: normalizeAnswer(a.canonical), tier: keepTier ? null : a.provisionalTier, prior: a.priorScore ?? null, entity_id: a.entityId || null });
    }
    await tx.query(
      `update accepted_answers a
          set provisional_tier = coalesce(x.tier, a.provisional_tier), prior_score = x.prior,
              entity_id = coalesce(a.entity_id, x.entity_id)
         from jsonb_to_recordset($2::jsonb) as x(norm text, tier smallint, prior real, entity_id text)
        where a.question_id = $1 and a.canonical_norm = x.norm`,
      [questionId, JSON.stringify([...scores.values()])]);

    const seen = new Set(prepared.map(a => a.entityId).filter(Boolean));
    const missing = known.filter(k => k.entity_id && k.active && !seen.has(k.entity_id)).map(k => ({ id: Number(k.id), canonical: k.canonical, entityId: k.entity_id }));

    let reviewItem = null;
    if (playable) {
      reviewItem = await recordForReview(tx, questionId, Number(sourceId), {
        new_answers: report.addedAnswers, proposed_aliases: proposedAliases, proposed_tiers: proposedTiers, no_longer_returned: missing,
      });
    }
    const waitingReview = playable ? report.addedAnswers.length : 0;
    await tx.query(`update question_sources set details = details || $2::jsonb where id = $1`, [sourceId, JSON.stringify({
      added: report.added, waiting_review: waitingReview, proposed_aliases: proposedAliases.length, proposed_tiers: proposedTiers.length,
      no_longer_returned: missing.length, review_item: reviewItem,
    })]);
    await tx.query(
      `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'wikidata_import', 'question', $2, $3)`,
      [actor, questionId, JSON.stringify({ added: report.added, merged: report.merged, waiting_review: waitingReview, missing: missing.length, ...(difficulty ? { difficulty } : {}) })]);
    const related = await detectRelated(tx, questionId);
    return {
      slug, questionId, created: false, added: report.added, merged: report.merged, aliasesAdded: report.aliasesAdded,
      conflicts: report.conflicts, waitingReview, proposedAliases: proposedAliases.length, proposedTiers: proposedTiers.length,
      missing, related, reviewItem, difficulty,
    };
  });
}

// Keeps one open "imported_answers" item per question. New findings are merged into it; things
// an admin has already seen in any earlier item (open or resolved) are not raised again.
// Proposed tiers always reflect the latest import. Returns the item id, or null if nothing to say.
async function recordForReview(tx, questionId, sourceId, found) {
  const { rows: items } = await tx.query(
    `select id, status, payload from question_review_queue
      where kind = 'imported_answers' and question_id = $1 order by id`, [questionId]);
  const reported = { missing: new Set(), aliases: new Set(), answers: new Set() };
  for (const it of items) {
    for (const m of it.payload.no_longer_returned || []) reported.missing.add(m.id);
    for (const a of it.payload.proposed_aliases || []) reported.aliases.add(`${a.answer_id}:${normalizeAnswer(a.alias)}`);
    for (const a of it.payload.new_answers || []) reported.answers.add(a.id);
  }
  const fresh = {
    new_answers: found.new_answers.filter(a => !reported.answers.has(a.id)),
    proposed_aliases: found.proposed_aliases.filter(a => !reported.aliases.has(`${a.answer_id}:${normalizeAnswer(a.alias)}`)),
    no_longer_returned: found.no_longer_returned.filter(m => !reported.missing.has(m.id)),
  };
  const open = items.filter(i => i.status === 'open').at(-1);
  const hasNews = fresh.new_answers.length || fresh.proposed_aliases.length || fresh.no_longer_returned.length;
  const tiersChanged = open
    ? JSON.stringify(open.payload.proposed_tiers || []) !== JSON.stringify(found.proposed_tiers)
    : found.proposed_tiers.length > 0;

  if (open) {
    if (!hasNews && !tiersChanged) return Number(open.id);
    const p = open.payload;
    const payload = {
      ...p,
      source_id: sourceId,
      new_answers: [...(p.new_answers || []), ...fresh.new_answers],
      proposed_aliases: [...(p.proposed_aliases || []), ...fresh.proposed_aliases],
      no_longer_returned: [...(p.no_longer_returned || []), ...fresh.no_longer_returned],
      proposed_tiers: found.proposed_tiers,
    };
    await tx.query('update question_review_queue set payload = $2, occurrences = occurrences + 1 where id = $1', [open.id, JSON.stringify(payload)]);
    return Number(open.id);
  }
  if (!hasNews && !tiersChanged) return null;
  const { rows: [row] } = await tx.query(
    `insert into question_review_queue (kind, question_id, payload) values ('imported_answers', $1, $2) returning id`,
    [questionId, JSON.stringify({ source_id: sourceId, ...fresh, proposed_tiers: found.proposed_tiers })]);
  return Number(row.id);
}
