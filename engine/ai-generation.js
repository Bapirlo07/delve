// AI-assisted question generation, in controlled batches.
//
//   1. pick a category (the one with the fewest playable questions, unless one is given)
//   2. ask Gemini for new open-ended question ideas with tiered answers (JSON, schema-checked)
//   3. optionally cross-check the answers against Wikidata, if Gemini suggested a query
//   4. reject ideas that fail the quality rules or duplicate existing questions
//   5. save the rest as *pending* questions with a "generated_question" review item
// Nothing generated is ever approved or played automatically: an admin reviews every question.
// Every batch is an ai_content_jobs row with its model, results and errors. Turning AI off
// ('ai'.enabled = false) or a missing key just fails the job; the game is unaffected.
// topUpBank keeps the bank ahead of the daily: it asks for more batches when the questions in
// play and those waiting can't cover the coming weeks without a repeat.

import { normalizeAnswer, questionTokens, jaccard } from './normalize.js';
import { createQuestion, SIMILARITY, PLAYABLE } from './question-bank.js';
import { cleanRows } from './wikidata.js';
import { dailyConfig } from './scheduler.js';

const DEFAULTS = {
  enabled: true, batch_size: 5, min_answers: 30, max_answers: 400,
  top_up: true, top_up_days: 40, top_up_batches: 3, top_up_batch_size: 10,
};
const whole = (v, d, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d));

export class AiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AiError';
    this.code = code;
  }
}

async function aiConfig(q) {
  const { rows } = await q.query(`select value from scoring_config where key = 'ai'`);
  return { ...DEFAULTS, ...(rows[0]?.value || {}) };
}

export const SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          category: { type: 'string' },
          difficulty: { type: 'integer' },
          copper: { type: 'array', items: { type: 'string' } },
          silver: { type: 'array', items: { type: 'string' } },
          gold: { type: 'array', items: { type: 'string' } },
          relic: { type: 'array', items: { type: 'string' } },
          wikidata_where: { type: 'string' },
        },
        required: ['text', 'category', 'difficulty', 'copper', 'silver', 'gold', 'relic'],
      },
    },
  },
  required: ['questions'],
};

export function buildPrompt({ category, categories, count, avoid, minAnswers }) {
  return `You write prompts for Delve, a general-knowledge trivia game. Each prompt asks players to name one thing from an open category, and players type a single answer. Rarer correct answers score more.

Write ${count} new prompts for the category "${category}".

For each prompt, list every reasonable correct answer, split into four tiers by how many people would think of it:
- copper: obvious answers most people give first
- silver: well known, but not the first thing people say
- gold: answers fewer people know
- relic: correct but obscure answers that only experts or enthusiasts know

Rules:
- Start every prompt with "Name", keep it under 90 characters, and make it clear what counts.
- Each prompt needs at least ${minAnswers} correct answers in total, and every tier must have some.
- Only facts that are clearly and verifiably true. Leave out anything debatable.
- No opinions or judgements: never "best", "favourite", "greatest" or "most popular".
- Nothing time-sensitive: no current events, "current" office-holders or recent years.
- Suitable for all ages.
- Write each answer in its usual capitalisation. Put alternative names or spellings of the same answer in one string separated by "|", for example "Aubergine|Eggplant". No commas inside answers.
- difficulty: 1 easy, 2 medium, 3 hard.
- category: one of ${categories.join(', ')}.
- wikidata_where (optional): a SPARQL pattern binding ?item that lists the same things on Wikidata, for example "?item wdt:P31 wd:Q11344." Leave it out if you're not sure.
- Do not repeat or closely resemble these existing prompts:
${avoid.map(a => `  - ${a}`).join('\n') || '  (none yet)'}

Return JSON only.`;
}

const SUBJECTIVE = /\b(best|worst|favou?rites?|greatest|most popular|you think|should|underrated|overrated|beautiful|interesting|coolest|funniest)\b/i;
const TIME_SENSITIVE = /\b(current(ly)?|recent(ly)?|this year|last year|today|latest|nowadays|upcoming|20[2-9]\d)\b/i;
const UNSAFE_SPARQL = /\b(SERVICE|INSERT|DELETE|LOAD|CLEAR|DROP|CREATE)\b/i;
const TIERS = ['copper', 'silver', 'gold', 'relic'];

// Checks one idea on its own. Returns { reasons } (empty = acceptable), { warnings }, and the
// cleaned question ready for createQuestion.
export function checkIdea(idea, { category, categories, minAnswers = DEFAULTS.min_answers, maxAnswers = DEFAULTS.max_answers }) {
  const reasons = [];
  const warnings = [];
  const text = typeof idea?.text === 'string' ? idea.text.trim().replace(/\s+/g, ' ') : '';
  if (!text) reasons.push('no prompt text');
  else {
    if (!/^Name\b/i.test(text)) reasons.push('does not start with "Name"');
    if (text.length < 10 || text.length > 100) reasons.push('prompt must be 10 to 100 characters');
    if (SUBJECTIVE.test(text)) reasons.push('subjective or opinion-based wording');
    if (TIME_SENSITIVE.test(text)) reasons.push('time-sensitive wording');
  }
  let cat = idea?.category;
  if (!categories.includes(cat)) { warnings.push(`unknown category "${cat}", used "${category}"`); cat = category; }
  let difficulty = idea?.difficulty;
  if (![1, 2, 3].includes(difficulty)) { warnings.push('difficulty missing or invalid, set to 2'); difficulty = 2; }

  const seen = new Set();
  let repeated = 0;
  const answers = [];
  TIERS.forEach((tier, i) => {
    const list = Array.isArray(idea?.[tier]) ? idea[tier] : [];
    let kept = 0;
    for (const entry of list) {
      if (typeof entry !== 'string') continue;
      const names = entry.split('|').map(n => n.replace(/[,]/g, ' ').replace(/\s+/g, ' ').trim()).filter(n => n && n.length <= 80);
      const fresh = names.filter(n => { const k = normalizeAnswer(n); if (!k || seen.has(k)) { if (k) repeated++; return false; } seen.add(k); return true; });
      if (!fresh.length) continue;
      answers.push({ canonical: fresh[0], provisionalTier: i, aliases: fresh.slice(1).map(t => ({ text: t, kind: 'alias' })) });
      kept++;
    }
    if (!kept) reasons.push(`no ${tier} answers`);
  });
  if (repeated) warnings.push(`${repeated} repeated answers removed`);
  if (answers.length < minAnswers) reasons.push(`only ${answers.length} answers (needs ${minAnswers})`);
  if (answers.length > maxAnswers) reasons.push(`${answers.length} answers is more than the ${maxAnswers} allowed`);

  let wikidataWhere = null;
  if (typeof idea?.wikidata_where === 'string' && idea.wikidata_where.trim()) {
    const w = idea.wikidata_where.trim();
    if (!w.includes('?item') || w.length > 400 || UNSAFE_SPARQL.test(w) || /[{}]/.test(w.replace(/\{[^{}]*\}/g, ''))) warnings.push('Wikidata query ignored: not a simple ?item pattern');
    else wikidataWhere = w;
  }
  return { reasons, warnings, question: { text, category: cat, difficulty, answers }, wikidataWhere };
}

// Existing questions to compare against: wording tokens and answer sets.
async function existingQuestions(q) {
  const { rows: qs } = await q.query(`select id, text from questions where status <> 'archived'`);
  const { rows: ans } = await q.query(`select question_id, canonical_norm from accepted_answers where active`);
  const sets = new Map();
  for (const a of ans) { if (!sets.has(a.question_id)) sets.set(a.question_id, new Set()); sets.get(a.question_id).add(a.canonical_norm); }
  return qs.map(x => ({ id: x.id, text: x.text, tokens: questionTokens(x.text), answers: sets.get(x.id) || new Set() }));
}

// Whether a candidate is too close to something already in the bank (or earlier in the batch).
export function duplicateOf(question, existing) {
  const tokens = questionTokens(question.text);
  const norms = new Set(question.answers.map(a => normalizeAnswer(a.canonical)));
  for (const e of existing) {
    if (jaccard(tokens, e.tokens) >= SIMILARITY.duplicateText) return `same wording as "${e.text}"`;
    let shared = 0;
    for (const n of norms) if (e.answers.has(n)) shared++;
    if (shared && shared / Math.max(norms.size, e.answers.size || 1) >= SIMILARITY.overlapAnswers) return `same answers as "${e.text}"`;
  }
  return null;
}

// Answers Wikidata confirms, using Gemini's suggested query. Only reported, never decisive.
// `unconfirmed` is every answer it didn't confirm (a question has at most max_answers): the
// question checker reads the rest as answers Wikidata's list has, unless the list was cut off at
// the query's limit (`truncated`), which a query too broad for the question is.
async function crossCheck(wikidata, where, answers) {
  const { rows, truncated } = await wikidata.items({ where });
  const { items } = cleanRows(rows, {});
  const known = new Set();
  for (const it of items) for (const n of [it.label, ...it.aliases]) known.add(normalizeAnswer(n));
  let confirmed = 0;
  const unconfirmed = [];
  for (const a of answers) {
    const forms = [a.canonical, ...a.aliases.map(x => x.text)].map(normalizeAnswer);
    if (forms.some(f => known.has(f))) confirmed++;
    else unconfirmed.push(a.canonical);
  }
  return { wikidataItems: items.length, confirmed, total: answers.length, share: answers.length ? Math.round((confirmed / answers.length) * 100) / 100 : 0, unconfirmed, truncated };
}

// The category with the fewest playable questions; with waiting, counting the ones waiting for
// approval too, so batches one after another don't all go to the same category.
export async function pickCategory(db, { waiting = false } = {}) {
  const statuses = waiting ? [...PLAYABLE, 'pending', 'reviewing'] : PLAYABLE;
  const { rows } = await db.query(
    `select c.slug, count(q.id) filter (where q.status = any($1::question_status[]))::int as playable
       from categories c left join questions q on q.category_id = c.id
      group by c.slug order by playable, c.slug limit 1`, [`{${statuses.join(',')}}`]);
  return rows[0].slug;
}

// Records a batch for later (for example from the admin dashboard); processQueuedJobs runs it.
export async function queueBatch(db, { category = null, count = null, actor = null } = {}) {
  const { rows: [j] } = await db.query(
    `insert into ai_content_jobs (kind, status, category_id, params, created_by)
     values ('generate_questions', 'queued', (select id from categories where slug = $1), $2, $3) returning id`,
    [category, JSON.stringify({ category, count }), actor]);
  return Number(j.id);
}

// Runs one batch. deps: { gemini } (required unless AI is off), { wikidata } (optional).
// Returns the job's result; failures are recorded on the job and returned, not thrown.
// topUp marks a batch topUpBank asked for.
export async function runBatch(db, { category = null, count = null, actor = null, jobId = null, topUp = false } = {}, deps = {}) {
  const cfg = await aiConfig(db);
  // With AI switched off nothing is touched: no job is created, and queued batches stay queued
  // until it's switched back on.
  if (!cfg.enabled) return { jobId, status: 'skipped', code: 'disabled', error: 'AI generation is turned off (scoring_config ai.enabled)', created: [], rejected: [] };
  const cat = category || await pickCategory(db);
  const n = Math.max(1, Math.min(20, Math.trunc(Number(count ?? cfg.batch_size)) || 5));
  let id = jobId;
  if (id) {
    // Claim the batch: only one runner can move it from queued to running.
    const { rows } = await db.query(
      `update ai_content_jobs set status = 'running', started_at = now() where id = $1 and status = 'queued' returning id`, [id]);
    if (!rows.length) return { jobId: id, status: 'skipped', code: 'already_claimed', error: 'Another run already took this batch', created: [], rejected: [] };
  } else {
    const { rows: [j] } = await db.query(
      `insert into ai_content_jobs (kind, status, category_id, params, created_by, started_at)
       values ('generate_questions', 'running', (select id from categories where slug = $1), $2, $3, now()) returning id`,
      [cat, JSON.stringify({ category: cat, count: n, ...(topUp ? { top_up: true } : {}) }), actor]);
    id = Number(j.id);
  }
  const fail = async (code, message) => {
    await db.query(`update ai_content_jobs set status = 'failed', error = $2, finished_at = now() where id = $1`, [id, `${code}: ${message}`]);
    return { jobId: id, status: 'failed', error: message, code, created: [], rejected: [] };
  };

  try {
    return await generate(db, { id, cat, n, actor, cfg, fail }, deps);
  } catch (e) {
    // Anything unexpected still finishes the job, so it never sits as "running".
    return fail('error', e.message || String(e));
  }
}

async function generate(db, { id, cat, n, actor, cfg, fail }, deps) {
  if (!deps.gemini) return fail('no_key', 'No Gemini API key is configured');

  const { rows: catRows } = await db.query('select slug from categories order by slug');
  const categories = catRows.map(r => r.slug);
  if (!categories.includes(cat)) return fail('unknown_category', `Unknown category "${cat}"`);
  const { rows: avoidRows } = await db.query(
    `select q.text from questions q join categories c on c.id = q.category_id where c.slug = $1 and q.status <> 'rejected' order by q.created_at desc limit 150`, [cat]);

  let model, json;
  try {
    ({ model, json } = await deps.gemini.generateJson(buildPrompt({ category: cat, categories, count: n, avoid: avoidRows.map(r => r.text), minAnswers: cfg.min_answers }), SCHEMA));
  } catch (e) {
    return fail(e.code || 'gemini_error', e.message);
  }
  if (!json || !Array.isArray(json.questions)) return fail('bad_response', 'Gemini response has no questions list');

  const existing = await existingQuestions(db);
  const created = [];
  const rejected = [];
  for (const idea of json.questions.slice(0, n)) {
    const check = checkIdea(idea, { category: cat, categories, minAnswers: cfg.min_answers, maxAnswers: cfg.max_answers });
    const dup = check.reasons.length ? null : duplicateOf(check.question, existing);
    if (dup) check.reasons.push(dup);
    if (check.reasons.length) { rejected.push({ text: check.question.text || String(idea?.text || ''), reasons: check.reasons }); continue; }

    let verification = null;
    if (check.wikidataWhere && deps.wikidata) {
      try {
        verification = await crossCheck(deps.wikidata, check.wikidataWhere, check.question.answers);
        if (verification.share < 0.5) check.warnings.push(`Wikidata confirms only ${Math.round(verification.share * 100)}% of the answers`);
      } catch (e) {
        check.warnings.push(`Wikidata cross-check failed: ${e.message}`);
      }
    }

    try {
      const q = await createQuestion(db, {
        ...check.question,
        source: {
          kind: 'ai',
          reference: `ai_content_jobs/${id}`,
          license: 'Generated by AI; checked by an admin before use',
          attribution: `Google Gemini (${model})`,
          details: { model, job_id: id, warnings: check.warnings, verification, wikidata_where: check.wikidataWhere },
        },
        notes: 'Generated by AI. Check every answer and tier before approving.',
      }, { actor });
      await db.query(
        `insert into question_review_queue (kind, question_id, payload) values ('generated_question', $1, $2)`,
        [q.id, JSON.stringify({ job_id: id, model, warnings: check.warnings, verification, related: q.related.map(r => ({ id: r.id, kind: r.kind, text: r.text })) })]);
      created.push({ id: q.id, text: check.question.text, answers: q.added, warnings: check.warnings });
      existing.push({ id: q.id, text: check.question.text, tokens: questionTokens(check.question.text), answers: new Set(check.question.answers.map(a => normalizeAnswer(a.canonical))) });
    } catch (e) {
      rejected.push({ text: check.question.text, reasons: [e.message] });
    }
  }
  const result = { category: cat, requested: n, created, rejected };
  await db.query(
    `update ai_content_jobs set status = 'succeeded', model = $2, result = $3, finished_at = now() where id = $1`,
    [id, model, JSON.stringify(result)]);
  return { jobId: id, status: 'succeeded', model, ...result };
}

// Runs every queued batch, oldest first.
// Batches left "running" by a run that crashed are marked failed after staleMinutes.
export async function failStaleJobs(db, { staleMinutes = 60 } = {}) {
  const { rows } = await db.query(
    `update ai_content_jobs set status = 'failed', finished_at = now(),
            error = coalesce(error, 'stale: still running after ' || $1 || ' minutes; the run that started it stopped')
      where status = 'running' and started_at < now() - make_interval(mins => $1) returning id`, [staleMinutes]);
  return rows.map(r => Number(r.id));
}

export async function processQueuedJobs(db, deps = {}, { limit = 5, staleMinutes = 60 } = {}) {
  await failStaleJobs(db, { staleMinutes });
  if (!(await aiConfig(db)).enabled) return [];
  const { rows } = await db.query(
    `select j.id, j.params, c.slug from ai_content_jobs j left join categories c on c.id = j.category_id
      where j.status = 'queued' and j.kind = 'generate_questions' order by j.created_at, j.id limit $1`, [limit]);
  const out = [];
  for (const j of rows) {
    out.push(await runBatch(db, { jobId: Number(j.id), category: j.slug || j.params?.category || null, count: j.params?.count ?? null, actor: null }, deps));
  }
  return out;
}

// ---------------------------------------------------------------- keeping the bank ahead
// The daily asks 'daily'.questions questions a day and waits 'daily'.cooldown_days before asking
// one again, so it needs a steady supply (engine/scheduler.js, repeatForecast). The questions in
// play and those waiting for approval should cover 'ai'.top_up_days days of dailies between them;
// `short` is how many questions are missing. Waiting questions count, so an editor who hasn't got
// round to them yet isn't sent more; but not those that won't be approved as they are: a
// duplicate (by the rules) of a question in play, which approval refuses, or one the question
// checker says to reject.
export async function bankShortfall(db) {
  const cfg = await aiConfig(db);
  const daily = await dailyConfig(db);
  const { rows: [r] } = await db.query(
    `select count(*) filter (where q.status = any($1::question_status[]) and q.answer_diversity > 0)::int as playable,
            count(*) filter (where q.status in ('pending', 'reviewing')
              and not exists (
                select 1 from question_relations rel
                  join questions o on o.id = case when rel.question_id = q.id then rel.related_id else rel.question_id end
                 where (rel.question_id = q.id or rel.related_id = q.id) and rel.source = 'rules'
                   and rel.kind in ('duplicate', 'overlap') and o.status = any($1::question_status[]))
              and not exists (
                select 1 from bot_checks b where b.target_type = 'question' and b.target_id = q.id::text and b.verdict = 'reject'))::int as waiting
       from questions q`, [`{${PLAYABLE.join(',')}}`]);
  const days = whole(cfg.top_up_days, DEFAULTS.top_up_days, 1, 365);
  const target = daily.questions * days;
  return { playable: r.playable, waiting: r.waiting, days, target, short: Math.max(0, target - r.playable - r.waiting) };
}

// Asks for more questions while the bank is short: up to 'ai'.top_up_batches batches of
// 'ai'.top_up_batch_size (or fewer, if fewer are missing), each for the category with the fewest
// questions in play or waiting. Stops at a failed batch: the next would fail the same way. What
// it creates waits for an editor like any batch. 'ai'.top_up = false turns it off.
// Returns { status, before, after, batches }: before and after are bankShortfall's.
export async function topUpBank(db, deps = {}, { actor = null } = {}) {
  const cfg = await aiConfig(db);
  if (!cfg.enabled) return { status: 'skipped', reason: 'AI generation is turned off (scoring_config ai.enabled)', batches: [] };
  if (!cfg.top_up) return { status: 'skipped', reason: 'Topping up the bank is turned off (scoring_config ai.top_up)', batches: [] };
  const most = whole(cfg.top_up_batches, DEFAULTS.top_up_batches, 0, 10);
  const size = whole(cfg.top_up_batch_size, DEFAULTS.top_up_batch_size, 1, 20);
  const before = await bankShortfall(db);
  let now = before;
  const batches = [];
  for (let i = 0; i < most && now.short > 0; i++) {
    const r = await runBatch(db, { category: await pickCategory(db, { waiting: true }), count: Math.min(size, now.short), actor, topUp: true }, deps);
    batches.push(r);
    if (r.status !== 'succeeded') break;
    now = await bankShortfall(db);
  }
  return { status: 'done', before, after: now, batches };
}

// What one run of the AI batches does (tools/generate-questions.mjs, and the Action):
//   queuedOnly  the batches queued from the dashboard, nothing else (hourly)
//   topUp       the queued batches, then as many as the bank is short (daily, topUpBank)
//   otherwise   the queued batches, then one new batch, for `category` (or the thinnest) (weekly)
// Returns { queued: [batch], batch, topUp }: batch and topUp are null when not run.
export async function runAiBatches(db, deps = {}, { queuedOnly = false, topUp = false, category = null, count = null } = {}) {
  const out = { queued: await processQueuedJobs(db, deps), batch: null, topUp: null };
  if (topUp) out.topUp = await topUpBank(db, deps);
  else if (!queuedOnly) out.batch = await runBatch(db, { category, count }, deps);
  return out;
}
