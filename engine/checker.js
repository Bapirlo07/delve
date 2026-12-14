// The question checker: a scheduled bot that goes through what waits for review and leaves a
// verdict with its reasons on each item (table bot_checks), so an editor can decide quickly.
//
//   answers    unrecognised player answers: a spelling of a known answer, a new correct answer,
//              wrong, or nonsense
//   questions  questions waiting for approval (AI-made, imported or typed in): wrong or missing
//              answers, odd tiers, unclear wording, duplicates
//   health     live questions players struggle with: few correct answers, many unmatched
//              answers, everyone giving the same answer, or an answer several different players
//              typed that the bank doesn't accept
//   similar    (first, with an AI key and ai_similar) questions players would take for a repeat of
//              another, which the daily then keeps apart (engine/repeats.js)
//
// It only acts by itself in clear-cut cases, each switchable in scoring_config 'checker':
//   auto_spelling    accept a typed answer as a spelling of a known answer, when the spelling is
//                    one or two slips off exactly one answer, isn't an answer to another question,
//                    AND the AI agrees with high confidence
//   auto_nonsense    reject typed answers that aren't a real attempt (keyboard mashing, no letters);
//                    rejected answers are only not raised again, nobody loses points
//   auto_duplicates  reject a waiting question that duplicates a live one and has no more answers
//                    than it (approval would refuse it anyway); a richer duplicate is left to an editor
// It never approves a question and never takes a live question out of play. Without an AI key it
// still runs the rule checks. AI output is treated as untrusted: anything that doesn't match the
// items it was asked about is dropped.
//
// The AI's knowledge stops before today, so it is told the date, and where it calls an answer
// wrong that Wikidata lists, the verdict says the two disagree instead of calling it wrong.
// With deps.wikipedia (engine/wikidata.js's client) and checker.tier_checks, the answers of a
// waiting question are ranked by English Wikipedia page views, and a tier change is proposed for
// each answer that sits clearly in the wrong tier. What it suggests for a waiting question
// (answers to switch off or add, tier changes) an editor applies with applyCheckerFixes.

import { createIndex, closeSpellingAny, formsOf, normalizeAnswer } from './match.js';
import { answersAnotherQuestion } from './validate.js';
import { acceptAsAlias, rejectItem } from './review.js';
import { setStatus, addAnswersTx, detectRelated, PLAYABLE } from './question-bank.js';
import { lowQuality } from './admin.js';
import { tierCutoffs, QUERY_LIMIT } from './wikidata.js';
import { compareSimilar } from './repeats.js';

export const CHECKER_DEFAULTS = {
  enabled: true, auto_spelling: true, auto_nonsense: true, auto_duplicates: true, tier_checks: true, ai_similar: true, max_items: 40, missed_answer_players: 5,
};
const TIER_NAMES = ['Copper', 'Silver', 'Gold', 'Relic'];
const CONFIDENCE = ['high', 'medium', 'low'];
const ANSWER_VERDICTS = ['spelling', 'new_answer', 'wrong', 'nonsense', 'unsure'];
const QUESTION_VERDICTS = ['approve', 'fix', 'reject', 'unsure'];
const HEALTH_CODES = ['hard_to_answer', 'many_unmatched', 'one_answer', 'difficulty_off'];
const MAX_TRIES = 3; // runs an answer is asked about again when the AI gives no verdict
// Raise this when the checker learns something that makes its older verdicts worth making again
// (2: today's date, answers Wikidata lists, tiers from page views). Every waiting item whose
// verdict came from an older version is then checked once more, new items first.
export const CHECK_VERSION = 2;
const today = deps => (/^\d{4}-\d{2}-\d{2}$/.test(deps.today || '') ? deps.today : new Date().toISOString().slice(0, 10));
// Postgres array literal, so array parameters work the same with every driver.
const pgArray = list => '{' + list.map(v => '"' + String(v).replace(/["\\]/g, '\\$&') + '"').join(',') + '}';

async function checkerConfig(q) {
  const { rows } = await q.query(`select value from scoring_config where key = 'checker'`);
  return { ...CHECKER_DEFAULTS, ...(rows[0]?.value || {}) };
}

// A short stable hash, so fingerprints stay small.
function hash(text) {
  let h1 = 2166136261, h2 = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ c, 2246822519);
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

const str = (v, max = 300) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const strList = (v, max = 20) => (Array.isArray(v) ? v : []).map(x => str(x, 80)).filter(Boolean).slice(0, max);

async function previousChecks(db, type, ids) {
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `select target_id, fingerprint, verdict, confidence, summary, acted, model, details from bot_checks
      where target_type = $1 and target_id = any($2::text[])`,
    [type, `{${ids.map(i => `"${i}"`).join(',')}}`]);
  return new Map(rows.map(r => [r.target_id, r]));
}

async function saveCheck(db, { type, id, fingerprint, verdict, confidence = null, summary, details = {}, acted = null, model = null }) {
  await db.query(
    `insert into bot_checks (target_type, target_id, fingerprint, verdict, confidence, summary, details, acted, model, checked_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
     on conflict (target_type, target_id) do update set fingerprint = excluded.fingerprint, verdict = excluded.verdict,
       confidence = excluded.confidence, summary = excluded.summary, details = excluded.details, acted = excluded.acted,
       model = excluded.model, checked_at = now()`,
    [type, String(id), fingerprint, verdict, confidence, str(summary, 500), JSON.stringify({ ...details, v: CHECK_VERSION }), acted, model]);
}

// Retries. A saved fingerprint ends in "|final" when the verdict can't get better (the AI gave
// one, a rule decided, or the AI was asked MAX_TRIES times), or "|rules" when only the rules
// judged it: those are asked about again when the AI is available, after anything new, so they
// can't take the whole budget run after run. "|views" is a question with its verdict made whose
// page views couldn't be read (Wikipedia was unreachable): only its page views are read again
// (viewsOnly), when they are available; a "|rules" one waiting for page views too is checked
// again for them even without the AI.
// A verdict made by an older version of the checker (CHECK_VERSION) is made again, as if the item
// were new, except where an editor undid what the checker did: that one is left alone for good.
function stateOf(p, base, { ai = false, views = false } = {}) {
  const fresh = { state: 'fresh', tries: 0, viewTries: 0 };
  if (!p) return fresh;
  const ending = ['final', 'rules', 'views'].find(e => p.fingerprint === `${base}|${e}`);
  if (!ending) return fresh;
  if ((Number(p.details?.v) || 1) < CHECK_VERSION && p.acted !== 'undone') return fresh;
  if (ending === 'final') return null;
  const again = { state: 'retry', tries: Number(p.details?.tries) || 0, viewTries: Number(p.details?.viewTries) || 0 };
  if (ending === 'rules') return ai || (views && p.details?.viewsWaiting) ? again : null;
  return views ? { ...again, viewsOnly: true } : null;
}
// After asking the AI: an AI failure (quota, outage) doesn't use up a try; an item it skipped in
// a good reply does.
// The order items are read in, before the limit: never checked, then rules-only, then final, so
// a backlog of checked items nobody has resolved can't hide new ones.
const UNCHECKED_FIRST = `case when b.target_id is null then 0 when b.fingerprint like '%|final' then 2 else 1 end`;

function afterMiss(tries, aiError) {
  const n = aiError ? tries : tries + 1;
  return { tries: n, final: n >= MAX_TRIES };
}

// ---------------------------------------------------------------- rules
const KEYBOARD_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm']; // not digits: a number can be a real answer

// Text that is clearly not an attempt at an answer. Deliberately narrow: a rare real answer must
// never be thrown away by a rule.
export function looksLikeNonsense(norm) {
  const s = String(norm || '').replace(/\s+/g, '');
  if (!s) return true;
  if (!/[\p{L}\p{N}]/u.test(s)) return true;          // no letters or digits at all
  if (/^(\p{L})\1{3,}$/u.test(s)) return true;         // aaaa (letters only: 1111 can be a year)
  if (/^[a-z]+$/.test(s)) {
    if (s.length >= 4 && KEYBOARD_ROWS.some(r => r.includes(s))) return true; // asdf, qwerty
    if (s.length >= 6 && /^(..?)\1{2,}.?$/.test(s)) return true; // hahaha, lololol
  }
  return false;
}

// The one known answer a typed answer is a close spelling of, or null if none or several: the
// rule the game uses when it counts a spelling (match.js), without its first-letter rule. The
// game has only the rule to go by; here the AI must name the same answer before anything is
// added, so "Jokovic" can be Djokovic.
export function spellingOf(index, norm) {
  const close = closeSpellingAny(index, norm, { anyStart: true });
  return close ? { id: close.entry.id, display: close.entry.display, distance: close.distance } : null;
}

// ---------------------------------------------------------------- tiers from page views
// Answers that sit clearly in the wrong tier, going by English Wikipedia page views.
//   answers  the question's active answers: { id, canonical, provisional_tier }
//   views    Map(name -> page views); a name without a page of its own has no entry
// The tiers keep the sizes the question already has, so a question whose answers are in the right
// order gets no proposals; one that doesn't use all four tiers is measured against the usual
// split (engine/wikidata.js). An answer is moved only when it ranks further into another tier
// than the margin (a twentieth of the list), so answers near a line aren't shuffled back and
// forth. Nothing is proposed unless most answers have page views: a ranking of a few is no ranking.
export function tierProposals(answers, views, { minKnown = 8, minShare = 0.6, limit = 40 } = {}) {
  const known = answers.filter(a => views.has(a.canonical)).map(a => ({ ...a, views: views.get(a.canonical) }));
  if (known.length < minKnown || known.length < answers.length * minShare) return { changes: [], known: known.length, tierOf: () => null };
  known.sort((a, b) => b.views - a.views || a.canonical.localeCompare(b.canonical));
  const sizes = [0, 1, 2, 3].map(t => known.filter(a => a.provisional_tier === t).length);
  const usual = sizes.some(n => !n) || sizes.reduce((a, b) => a + b, 0) !== known.length;
  const cut = usual ? tierCutoffs(known.length) : [sizes[0], sizes[0] + sizes[1], sizes[0] + sizes[1] + sizes[2]];
  const tierAt = i => (i < cut[0] ? 0 : i < cut[1] ? 1 : i < cut[2] ? 2 : 3);
  const bounds = [0, ...cut, known.length];
  const margin = Math.max(1, Math.round(known.length * 0.05));
  const changes = [];
  known.forEach((a, i) => {
    const to = tierAt(i);
    const from = [0, 1, 2, 3].includes(a.provisional_tier) ? a.provisional_tier : null;
    if (from === to) return;
    if (from != null && i >= bounds[from] - margin && i < bounds[from + 1] + margin) return; // close enough to its own tier
    changes.push({ answerId: Number(a.id), answer: a.canonical, from, to, views: a.views });
  });
  // The furthest out of place first.
  changes.sort((a, b) => Math.abs(b.to - (b.from ?? b.to)) - Math.abs(a.to - (a.from ?? a.to)) || b.views - a.views);
  // The tier an answer with this many views would get, for answers the question doesn't have yet.
  const tierOf = v => tierAt(known.filter(a => a.views > v).length);
  return { changes: changes.slice(0, limit), known: known.length, tierOf };
}

// Page views by name. A name only gets a number when it has an article of its own: the views of
// a disambiguation page say nothing about any one meaning.
async function viewsFor(wikipedia, names) {
  const { views, ambiguous } = await wikipedia.pageviews(names);
  const out = new Map();
  for (const n of names) if (views.has(n) && !ambiguous?.has(n)) out.set(n, views.get(n));
  return out;
}

// ---------------------------------------------------------------- AI prompts
export const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          verdict: { type: 'string', enum: ANSWER_VERDICTS },
          answer_id: { type: 'integer' },
          confidence: { type: 'string', enum: CONFIDENCE },
          reason: { type: 'string' },
        },
        required: ['id', 'verdict', 'confidence', 'reason'],
      },
    },
  },
  required: ['results'],
};

export const QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          verdict: { type: 'string', enum: ['approve', 'fix', 'reject'] },
          confidence: { type: 'string', enum: CONFIDENCE },
          wrong_answers: { type: 'array', items: { type: 'string' } },
          doubtful_answers: { type: 'array', items: { type: 'string' } },
          missing_answers: { type: 'array', items: { type: 'string' } },
          tier_notes: { type: 'string' },
          wording_notes: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['key', 'verdict', 'confidence', 'wrong_answers', 'missing_answers', 'reason'],
      },
    },
  },
  required: ['results'],
};

const RULES = `Delve is a trivia game. Each prompt asks players to name ONE item from a set (for example "Name a country in Africa"); any member of the set is correct. Rarer correct answers score more. Answers are in four tiers: Copper (the commonest answers players think of first), Silver, Gold, Relic (rare answers few players know).`;

// The AI's knowledge stops some time before the day it is asked. Without the date it calls
// recent winners and office-holders made up.
const dateNote = day => (day ? `

Today's date is ${day}. Your knowledge stops some time before that, so recent events, winners, office-holders, records and releases may be missing from what you know. Never call something wrong or made up only because you haven't heard of it, or because it is dated after your knowledge ends.` : '');

export function answerPrompt(question, answers, items, { today: day = null } = {}) {
  return `${RULES}${dateNote(day)}

You check answers players typed that the game didn't recognise.

Prompt: "${question.text}" (category: ${question.category})
Accepted answers (id: name):
${answers.slice(0, 400).map(a => `${a.id}: ${a.canonical}`).join('\n')}${answers.length > 400 ? `\n(and ${answers.length - 400} more)` : ''}

For each typed answer below choose one verdict:
- spelling: a misspelling, short form or other name of ONE accepted answer above; give its id as answer_id
- new_answer: a correct answer that is missing from the list
- wrong: a real attempt that is not correct
- nonsense: not a real attempt (random letters, a joke, an insult)
- unsure: you can't tell, or it could be correct because of something too recent for you to know
Use confidence "high" only when you are certain. Give a one-sentence reason. Use answer_id 0 when there is none.

Typed answers (id: text):
${items.map(it => `${it.id}: ${JSON.stringify(it.sample_text)}`).join('\n')}`;
}

export function questionPrompt(batch, { today: day = null } = {}) {
  return `${RULES}${dateNote(day)}

You fact-check prompts before they go live. For each prompt below:
- list accepted answers that are NOT correct, exactly as written (wrong_answers)
- list answers you are not sure about, including any that may be too recent for you to know (doubtful_answers)
- list up to 10 well-known correct answers that are missing (missing_answers)
- say if the tiers look wrong, for example a famous answer in Relic (tier_notes, empty if fine)
- say if the wording is unclear, ambiguous, subjective or will go out of date (wording_notes, empty if fine)
Then a verdict: "approve" if it is ready, "fix" if an editor can fix the problems, "reject" if the prompt itself is broken (ambiguous, subjective, a false premise, time-sensitive). Use confidence "high" only when you are certain. Answer with the prompt's key.

${batch.map(b => `Key ${b.key}: "${b.q.text}" (category: ${b.q.category})
Answers: ${b.q.answers.filter(a => a.active).slice(0, 400).map(a => `${a.canonical} [${TIER_NAMES[a.provisional_tier] ?? 'no tier'}]`).join('; ')}`).join('\n\n')}`;
}

// ---------------------------------------------------------------- unrecognised answers
async function checkAnswers(db, cfg, deps, out) {
  const { rows: items } = await db.query(
    `select r.id, r.question_id, r.normalized, r.sample_text, r.occurrences, q.text, c.slug as category, q.match_plurals,
            case when r.payload->>'reason' = 'accepted_as_spelling' then r.payload->'closest'->0->>'answer' end as counted_as
       from question_review_queue r join questions q on q.id = r.question_id join categories c on c.id = q.category_id
       left join bot_checks b on b.target_type = 'answer' and b.target_id = r.id::text
      where r.kind = 'unrecognised_answer' and r.status = 'open'
      order by ${UNCHECKED_FIRST}, coalesce(r.payload->>'reason', '') = 'accepted_as_spelling', r.occurrences desc, r.id limit 500`);
  const prev = await previousChecks(db, 'answer', items.map(i => String(i.id)));
  // Every answer of every question with open items, in one query.
  const questionIds = [...new Set(items.map(i => i.question_id))];
  const { rows: allAnswers } = questionIds.length ? await db.query(
    `select a.question_id, a.id, a.canonical, a.active, array_agg(al.alias order by al.id) as forms
       from accepted_answers a join answer_aliases al on al.answer_id = a.id
      where a.question_id = any($1::uuid[]) group by a.id order by a.id`, [`{${questionIds.join(',')}}`]) : { rows: [] };
  // Answers a Wikidata import added to a live question, switched off until an editor looks at
  // that import (Review, Wikidata changes). An answer an editor switched off is not one of them.
  const { rows: imports } = questionIds.length ? await db.query(
    `select payload->'new_answers' as added from question_review_queue
      where kind = 'imported_answers' and status = 'open' and question_id = any($1::uuid[])`, [`{${questionIds.join(',')}}`]) : { rows: [] };
  const fromImport = new Set(imports.flatMap(r => (Array.isArray(r.added) ? r.added : []).map(a => Number(a?.id))));
  const answersOf = new Map(questionIds.map(id => [id, []]));
  for (const a of allAnswers) answersOf.get(a.question_id)?.push(a);
  const bank = new Map();
  for (const [id, answers] of answersOf) {
    bank.set(id, {
      answers,
      index: createIndex(answers.map(a => ({ id: Number(a.id), display: a.canonical, active: a.active, forms: a.forms }))),
      version: hash(answers.map(a => `${a.id}:${a.active}:${a.forms.length}`).join(',')),
    });
  }

  const fresh = [], retry = [];
  for (const it of items) {
    // Typed exactly as an answer a Wikidata import added, still switched off until an editor
    // looks at that import. Part of the fingerprint, so the verdict is made again once the
    // import is dealt with.
    const hit = bank.get(it.question_id).index.forms.get(it.normalized);
    it.listedId = hit && hit.active === false && fromImport.has(hit.id) ? hit.id : null;
    it.base = `${it.normalized}|${bank.get(it.question_id).version}${it.listedId ? `|import:${it.listedId}` : ''}${it.counted_as ? '|counted' : ''}`;
    const st = stateOf(prev.get(String(it.id)), it.base, { ai: !!deps.gemini });
    if (!st) continue;
    it.tries = st.tries;
    (st.state === 'fresh' ? fresh : retry).push(it);
  }
  const chosen = [...fresh, ...retry].slice(0, cfg.max_items);
  const byQuestion = new Map();
  for (const it of chosen) {
    if (!byQuestion.has(it.question_id)) byQuestion.set(it.question_id, []);
    byQuestion.get(it.question_id).push(it);
  }

  for (const [questionId, todo] of byQuestion) {
    const { answers, index } = bank.get(questionId);
    let ai = new Map(), model = null, aiError = null;
    if (deps.gemini) {
      try {
        const live = answers.filter(a => a.active).map(a => ({ id: Number(a.id), canonical: a.canonical }));
        const r = await deps.gemini.generateJson(answerPrompt({ text: todo[0].text, category: todo[0].category }, live, todo, { today: today(deps) }), ANSWER_SCHEMA, { temperature: 0 });
        model = r.model;
        const ids = new Set(todo.map(t => Number(t.id)));
        const answerIds = new Set(live.map(a => a.id));
        for (const x of (Array.isArray(r.json?.results) ? r.json.results : [])) {
          const id = Number(x?.id);
          if (!ids.has(id) || ai.has(id) || !ANSWER_VERDICTS.includes(x.verdict)) continue;
          const answerId = answerIds.has(Number(x.answer_id)) ? Number(x.answer_id) : null;
          if (x.verdict === 'spelling' && !answerId) continue; // a spelling of nothing we know
          ai.set(id, { verdict: x.verdict, answerId, confidence: CONFIDENCE.includes(x.confidence) ? x.confidence : 'low', reason: str(x.reason) });
        }
      } catch (e) {
        aiError = e.message || String(e);
        out.errors.push(`answers for "${todo[0].text}": ${aiError}`);
        ai = new Map();
      }
    }

    for (const it of todo) {
      const id = Number(it.id);
      const fromAi = ai.get(id) || null;
      // The AI was asked but gave nothing usable: the rules still give a verdict, and it's asked again.
      const missed = !!deps.gemini && !fromAi;
      const miss = missed ? afterMiss(it.tries, aiError) : null;
      let final = !!fromAi || !!miss?.final;
      // A text that is an answer to another question is what the player meant, not a misspelling
      // of this answer (the game doesn't count it either), unless the other question has it as
      // another name of this very answer. Then the rule points at nothing.
      const answerElsewhere = answerId => {
        const entry = [...index.forms.values()].find(e => e.id === answerId);
        return answersAnotherQuestion(db, it.question_id, it.normalized, entry ? formsOf(index, entry) : []);
      };
      const close = spellingOf(index, it.normalized);
      const elsewhere = !!close && await answerElsewhere(close.id);
      const near = elsewhere ? null : close;
      const details = { near: near ? { answerId: near.id, answer: near.display, distance: near.distance } : null, ai: fromAi };
      if (elsewhere) details.elsewhere = { answerId: close.id, answer: close.display };
      if (missed) Object.assign(details, { tries: miss.tries, aiError });
      const noAi = !missed ? 'No AI check ran.'
        : miss.final ? `The AI gave no verdict after ${MAX_TRIES} tries.`
        : aiError ? 'The AI couldn\'t be reached; it will be asked again.' : 'The AI gave no verdict yet; it will be asked again.';
      let verdict = 'unsure', confidence = 'low', summary = '', acted = null;
      // Typed exactly as an answer Wikidata lists, which is switched off until an editor looks at
      // that import: not something to call wrong or nonsense.
      const listed = it.listedId ? answers.find(a => Number(a.id) === it.listedId) : null;
      if (listed) details.listed = { answerId: Number(listed.id), answer: listed.canonical };

      if (listed && !['spelling', 'new_answer'].includes(fromAi?.verdict)) {
        const said = fromAi && fromAi.verdict !== 'unsure' ? ` The AI called it ${fromAi.verdict === 'wrong' ? 'not correct' : 'not a real attempt'}: ${fromAi.reason}` : '';
        summary = fromAi && fromAi.verdict !== 'unsure'
          ? `The AI and Wikidata disagree. Wikidata lists “${listed.canonical}”, which is switched off until its import is reviewed, and the AI's knowledge may be out of date.${said}`
          : `Wikidata lists “${listed.canonical}”, which is switched off until its import is reviewed (Review, Wikidata changes). ${fromAi ? fromAi.reason : noAi}`;
        if (fromAi && fromAi.verdict !== 'unsure') details.disputed = true;
      } else if (looksLikeNonsense(it.normalized) && fromAi?.verdict !== 'spelling' && fromAi?.verdict !== 'new_answer') {
        verdict = 'nonsense'; confidence = 'high'; summary = 'Not a real attempt at an answer.';
        final = true;
        if (cfg.auto_nonsense) {
          try {
            await rejectItem(db, id, { actor: null, note: 'Question checker: not a real attempt' });
            acted = 'rejected'; out.answers.autoRejected++;
          } catch (e) {
            details.actError = e.message; // an editor got there first
          }
        }
      } else if (fromAi) {
        verdict = fromAi.verdict; confidence = fromAi.confidence; summary = fromAi.reason;
        const target = fromAi.answerId ? answers.find(a => Number(a.id) === fromAi.answerId) : null;
        const taken = verdict === 'spelling' && target
          && (close?.id === Number(target.id) ? elsewhere : await answerElsewhere(Number(target.id)));
        if (taken) {
          // For an editor to decide, and not one of the spellings accepted several at a time.
          verdict = 'unsure'; confidence = 'low';
          details.elsewhere = { answerId: Number(target.id), answer: target.canonical };
          summary = `The AI calls it a spelling of “${target.canonical}”, but it is an answer to another question, so it may be what the player meant. The AI said: ${fromAi.reason}`;
        } else if (verdict === 'spelling' && target) {
          details.suggestedAnswerId = Number(target.id);
          details.suggestedAnswer = target.canonical;
          summary = `Looks like a spelling of “${target.canonical}”. ${fromAi.reason}`;
        }
        // Clear-cut: the rule and the AI independently point at the same answer.
        if (cfg.auto_spelling && verdict === 'spelling' && confidence === 'high' && near && near.id === fromAi.answerId) {
          try {
            await acceptAsAlias(db, id, near.id, { actor: null, kind: 'spelling' });
            acted = 'accepted_spelling'; out.answers.autoAccepted++;
          } catch (e) {
            details.actError = e.message;
          }
        }
      } else if (near) {
        verdict = 'spelling'; confidence = 'medium'; details.suggestedAnswerId = near.id; details.suggestedAnswer = near.display;
        summary = `${near.distance === 1 ? 'One slip' : 'Two slips'} from “${near.display}”. ${noAi} So it wasn't added as a spelling automatically.`;
      } else if (elsewhere) {
        summary = `${noAi} It is ${close.distance === 1 ? 'one slip' : 'two slips'} from “${close.display}”, but it is an answer to another question, so it is probably what the player meant.`;
      } else {
        summary = `${noAi} It isn't a close spelling of one known answer.`;
      }
      // The game gives players this answer for it now; ones who typed it before it did, or
      // while spellings were switched off, got nothing. Said first, so a verdict of "not
      // correct" is read as a reason to stop that.
      if (it.counted_as) {
        details.countedAs = it.counted_as;
        summary = `The game now counts this as “${it.counted_as}”. ${summary}`;
      }
      await saveCheck(db, { type: 'answer', id, fingerprint: `${it.base}|${final ? 'final' : 'rules'}`, verdict, confidence, summary, details, acted, model });
      if (missed && !final) out.answers.retried++;
      else out.answers.checked++;
    }
  }
}

// ---------------------------------------------------------------- questions waiting for approval
// Every waiting question with its answers and related questions, in three queries.
async function loadWaiting(db) {
  const { rows: qs } = await db.query(
    `select q.id, q.text, q.status::text as status, c.slug as category from questions q join categories c on c.id = q.category_id
       left join bot_checks b on b.target_type = 'question' and b.target_id = q.id::text
      where q.status in ('pending', 'reviewing') order by ${UNCHECKED_FIRST}, q.created_at, q.id limit 500`);
  if (!qs.length) return [];
  const ids = `{${qs.map(q => q.id).join(',')}}`;
  const { rows: answers } = await db.query(
    `select question_id, id, canonical, provisional_tier, active, source_id, (entity_id is not null or source_kind = 'wikidata') as wikidata
       from accepted_answers where question_id = any($1::uuid[]) order by provisional_tier nulls last, id`, [ids]);
  // The Wikidata cross-check an AI-made question got when it was written (engine/ai-generation.js).
  const { rows: verified } = await db.query(
    `select distinct on (question_id) question_id, id, details->'verification' as v from question_sources
      where question_id = any($1::uuid[]) and kind = 'ai' and jsonb_typeof(details->'verification') = 'object'
      order by question_id, id desc`, [ids]);
  const { rows: related } = await db.query(
    `select r.kind, r.source, r.note, qa.id as a_id, qa.text as a_text, qa.status::text as a_status, qa.answer_diversity as a_div,
            qb.id as b_id, qb.text as b_text, qb.status::text as b_status, qb.answer_diversity as b_div
       from question_relations r join questions qa on qa.id = r.question_id join questions qb on qb.id = r.related_id
      where r.question_id = any($1::uuid[]) or r.related_id = any($1::uuid[])
      order by r.question_id, r.related_id`, [ids]);
  const byId = new Map(qs.map(q => [q.id, { ...q, answers: [], related: [], listed: new Map() }]));
  for (const a of answers) byId.get(a.question_id)?.answers.push(a);
  // Answers Wikidata lists (normalised name -> how we know): 'wikidata' for ones imported from
  // it, 'crosscheck' for ones an AI-made question's cross-check found. A cross-check counts for
  // less: its query was written by the AI that wrote the question. It is not used at all when
  // the query was cut off at its limit (too broad to tell anything) or matched under half the
  // answers (the wrong query), or when its list of unconfirmed answers is incomplete (older ones
  // were cut short); and it only speaks for the answers the question was written with.
  for (const q of byId.values()) for (const a of q.answers) if (a.wikidata) q.listed.set(normalizeAnswer(a.canonical), 'wikidata');
  for (const { question_id: id, id: sourceId, v } of verified) {
    const q = byId.get(id);
    const unconfirmed = Array.isArray(v.unconfirmed) ? v.unconfirmed : null;
    const items = Number(v.wikidataItems);
    // Older cross-checks didn't record being cut off: a list near the limit is taken to be.
    const cutOff = v.truncated === true || items >= QUERY_LIMIT * 0.9;
    if (!q || !(items > 0) || cutOff || !(Number(v.share) >= 0.5)) continue;
    if (!unconfirmed || unconfirmed.length !== Number(v.total) - Number(v.confirmed)) continue;
    const not = new Set(unconfirmed.map(normalizeAnswer));
    for (const a of q.answers) {
      const n = normalizeAnswer(a.canonical);
      if (String(a.source_id) === String(sourceId) && !not.has(n) && !q.listed.has(n)) q.listed.set(n, 'crosscheck');
    }
  }
  for (const r of related) {
    // Each side of a relation lists the other.
    const how = { kind: r.kind, source: r.source, note: r.note };
    byId.get(r.a_id)?.related.push({ id: r.b_id, text: r.b_text, status: r.b_status, answer_diversity: r.b_div, ...how });
    byId.get(r.b_id)?.related.push({ id: r.a_id, text: r.a_text, status: r.a_status, answer_diversity: r.a_div, ...how });
  }
  return [...byId.values()];
}

function questionRules(q, minAnswers) {
  const live = q.answers.filter(a => a.active);
  const reasons = [];
  // Only the rules' duplicates are clear-cut. One the AI found is for an editor to judge: it goes
  // in `notes`, which aren't problems to fix, and makes a verdict of "ready" "not sure" instead.
  const dup = q.related.find(r => r.kind === 'duplicate' && r.source !== 'ai' && PLAYABLE.includes(r.status));
  const twin = q.related.find(r => r.kind === 'duplicate' && r.source === 'ai' && PLAYABLE.includes(r.status));
  const notes = twin
    ? [`The AI thinks it asks the same as the live question “${twin.text}”${twin.note ? ` (${twin.note})` : ''}. ` +
      'It can still be approved, and the daily keeps the two well apart, but check it isn\'t a repeat.']
    : [];
  if (live.length < minAnswers) reasons.push(`Only ${live.length} answers; approval needs ${minAnswers}`);
  const tiers = new Set(live.map(a => a.provisional_tier).filter(t => t != null));
  if (live.length && tiers.size <= 2) reasons.push(`Answers use only ${tiers.size} of the 4 tiers`);
  if (!tiers.has(3) && live.length) reasons.push('No Relic answers');
  const waiting = q.answers.length - live.length;
  if (waiting) reasons.push(`${waiting} answer${waiting === 1 ? '' : 's'} switched off, waiting for review`);
  // A duplicate is only clear-cut when it brings nothing new. One with more answers than the live
  // question may be meant to replace it, so an editor decides.
  if (dup && live.length > Number(dup.answer_diversity)) {
    reasons.push(`Same prompt as the live question “${dup.text}”, which has ${dup.answer_diversity} answers; this one has ${live.length}. ` +
      'To use this one instead, archive the live one first, or copy the extra answers across and reject this one.');
    return { reasons, notes, duplicate: null };
  }
  return { reasons, notes, duplicate: dup || null };
}

async function checkQuestions(db, cfg, deps, out) {
  const waiting = await loadWaiting(db);
  const prev = await previousChecks(db, 'question', waiting.map(q => q.id));
  const { rows: [qc] } = await db.query(`select value from scoring_config where key = 'questions'`);
  const minAnswers = Number(qc?.value?.min_answers_to_approve ?? 8);

  const fresh = [], retry = [];
  for (const q of waiting) {
    const base = hash(JSON.stringify([q.text, q.category, q.answers.map(a => [a.canonical, a.provisional_tier, a.active]), q.related.map(x => (x.source === 'ai' ? [x.id, x.status, x.kind, 'ai'] : [x.id, x.status, x.kind]))]));
    const st = stateOf(prev.get(q.id), base, { ai: !!deps.gemini, views: !!deps.wikipedia && cfg.tier_checks });
    if (!st) continue;
    (st.state === 'fresh' ? fresh : retry).push({ q, base, tries: st.tries, viewTries: st.viewTries, viewsOnly: !!st.viewsOnly, kept: prev.get(q.id) });
  }
  const todo = [...fresh, ...retry].slice(0, cfg.max_items);
  // Tiers by page views for one question. A Wikidata list got its tiers that way already, from
  // each answer's own article rather than its name, so it is left alone. Returns
  //   tiers      the proposals, or null when they weren't worked out
  //   viewTries  how many lookups of this question's own have failed so far
  //   waiting    wanted but not read, and worth trying on a later run
  // After one failed lookup Wikipedia is taken to be unreachable for the rest of the run: the
  // questions not asked about wait for the next run, which costs them no try. Only a question
  // whose own lookup fails MAX_TRIES times goes without, so an outage can't keep one waiting for
  // good, and can't use up the tries of questions that were never asked about.
  const lookups = { on: !!deps.wikipedia && cfg.tier_checks, failed: null };
  async function compareTiers(q, missing, viewTries) {
    const active = q.answers.filter(a => a.active);
    const wikidataList = active.filter(a => a.wikidata).length * 2 >= active.length;
    if (!deps.wikipedia || !cfg.tier_checks || wikidataList || !active.length) return { tiers: null, viewTries: 0, waiting: false };
    if (!lookups.on) return { tiers: null, viewTries, waiting: true };
    try {
      const views = await viewsFor(deps.wikipedia, [...active.map(a => a.canonical), ...missing]);
      const t = tierProposals(active, views);
      out.questions.tierChanges += t.changes.length;
      return {
        tiers: {
          changes: t.changes, known: t.known, of: active.length,
          // The tier each missing answer would get, where it has a page of its own.
          missing: Object.fromEntries(missing.filter(n => views.has(n)).map(n => [n, { views: views.get(n), tier: t.tierOf(views.get(n)) }])),
        },
        viewTries: 0, waiting: false,
      };
    } catch (e) {
      // Not an error of the run: the verdicts stand, and the tiers are compared next time.
      lookups.on = false;
      lookups.failed = e.message || String(e);
      out.warnings.push(`Wikipedia page views couldn't be read (${lookups.failed}); tiers will be compared on a later run`);
      return { tiers: null, viewTries: viewTries + 1, waiting: viewTries + 1 < MAX_TRIES };
    }
  }
  const viewNotes = t => ({
    ...(t.viewTries ? { viewTries: t.viewTries } : {}),
    ...(t.waiting || t.viewTries ? { viewsError: lookups.failed } : {}), ...(t.waiting ? { viewsWaiting: true } : {}),
  });

  // Clear-cut duplicates first: they need no AI.
  const rest = [];
  for (const t of todo) {
    const rules = questionRules(t.q, minAnswers);
    t.rules = rules;
    if (rules.duplicate) {
      let acted = null, failed = false;
      if (cfg.auto_duplicates) {
        try {
          await setStatus(db, t.q.id, 'rejected', { actor: null, note: `Question checker: duplicates the live question "${rules.duplicate.text}"` });
          acted = 'rejected'; out.questions.autoRejected++;
        } catch (e) {
          rules.reasons.push(`Couldn't reject automatically: ${e.message}`);
          failed = true; // tried again next run
        }
      }
      await saveCheck(db, {
        type: 'question', id: t.q.id, fingerprint: failed ? `${t.base}|retry` : `${t.base}|final`, verdict: 'reject', confidence: 'high',
        summary: `Duplicates the live question “${rules.duplicate.text}” and adds no answers to it.`, details: { rules: rules.reasons, duplicateOf: rules.duplicate.id }, acted,
      });
      out.questions.checked++;
    } else {
      rest.push(t);
    }
  }

  // Questions with their verdict made and only page views still to read: the verdict stays as it
  // is (the AI isn't asked again, and a run where it can't be reached can't lose its verdict).
  for (const t of rest.filter(t => t.viewsOnly)) {
    const { viewTries: _tries, viewsError: _error, viewsWaiting: _waiting, ...kept } = t.kept.details || {};
    const r = await compareTiers(t.q, kept.ai?.missing || [], t.viewTries);
    await saveCheck(db, {
      type: 'question', id: t.q.id, fingerprint: `${t.base}|${r.waiting ? 'views' : 'final'}`,
      verdict: t.kept.verdict, confidence: t.kept.confidence, summary: t.kept.summary, acted: t.kept.acted, model: t.kept.model,
      details: { ...kept, tiers: r.tiers, ...viewNotes(r) },
    });
    if (!r.waiting) out.questions.checked++;
  }

  const asking = rest.filter(t => !t.viewsOnly);
  for (let i = 0; i < asking.length; i += 4) {
    const batch = asking.slice(i, i + 4).map((t, j) => ({ ...t, key: `q${j + 1}` }));
    const ai = new Map();
    let model = null, aiError = null;
    if (deps.gemini) {
      try {
        const r = await deps.gemini.generateJson(questionPrompt(batch, { today: today(deps) }), QUESTION_SCHEMA, { temperature: 0 });
        model = r.model;
        for (const x of (Array.isArray(r.json?.results) ? r.json.results : [])) {
          const b = batch.find(b => b.key === x?.key);
          if (!b || ai.has(b.key) || !QUESTION_VERDICTS.includes(x.verdict)) continue;
          // Only answers that are really on the question (and in play) count as wrong or doubtful,
          // under the name the question has them by, each once.
          const names = new Set(b.q.answers.map(a => normalizeAnswer(a.canonical)));
          const inPlay = new Map(b.q.answers.filter(a => a.active).map(a => [normalizeAnswer(a.canonical), a.canonical]));
          const own = list => [...new Set(strList(list, 100).map(n => inPlay.get(normalizeAnswer(n))).filter(Boolean))];
          const suggested = new Map(strList(x.missing_answers, 10).map(n => [normalizeAnswer(n), n]));
          const said = own(x.wrong_answers);
          // What it calls wrong but Wikidata lists is a disagreement, not a wrong answer.
          // `matched` are the disputed ones only a cross-check vouches for.
          const disputed = said.filter(n => b.q.listed.has(normalizeAnswer(n)));
          const matched = disputed.filter(n => b.q.listed.get(normalizeAnswer(n)) === 'crosscheck');
          const wrong = said.filter(n => !disputed.includes(n));
          ai.set(b.key, {
            verdict: x.verdict, confidence: CONFIDENCE.includes(x.confidence) ? x.confidence : 'low',
            wrong, disputed, matched, doubtful: own(x.doubtful_answers).filter(n => !said.includes(n)),
            missing: [...suggested].filter(([n]) => n && !names.has(n)).map(([, name]) => name),
            tiers: str(x.tier_notes), wording: str(x.wording_notes), reason: str(x.reason),
          });
        }
      } catch (e) {
        aiError = e.message || String(e);
        out.errors.push(`questions: ${aiError}`);
      }
    }
    for (const b of batch) {
      const fromAi = ai.get(b.key);
      // The AI was asked but gave nothing usable: the rules still give a verdict, and it's asked again.
      const missed = !!deps.gemini && !fromAi;
      const miss = missed ? afterMiss(b.tries, aiError) : null;
      const final = !!fromAi || !!miss?.final;
      const noAi = !missed ? 'No AI fact-check ran, so check the answers yourself.'
        : miss.final ? `The AI gave no verdict after ${MAX_TRIES} tries, so check the answers yourself.`
        : 'The AI fact-check will be tried again.';
      let verdict, confidence, summary;
      if (fromAi) {
        verdict = fromAi.verdict; confidence = fromAi.confidence;
        // Problems the rules found mean it can't be approved as it is, whatever the AI says.
        if (verdict === 'approve' && b.rules.reasons.length) verdict = 'fix';
        if (verdict === 'approve' && (fromAi.wrong.length || fromAi.wording)) verdict = 'fix';
        if (verdict === 'approve' && b.rules.notes.length) verdict = 'unsure';
        summary = fromAi.reason;
        if (fromAi.disputed.length) {
          const n = fromAi.disputed.length;
          const them = n === 1 ? 'it' : 'them';
          // "Not sure", for an editor to decide, only when Wikidata itself lists every one of
          // them and the AI has nothing else against the question (or called it ready, with an
          // answer it thinks is wrong). Anything else it found keeps its verdict, and so does a
          // dispute that rests on a cross-check.
          const nothingElse = !fromAi.wrong.length && !fromAi.doubtful.length && !fromAi.missing.length && !fromAi.tiers && !fromAi.wording && !b.rules.reasons.length;
          if (!fromAi.matched.length && (nothingElse || verdict === 'approve')) { verdict = 'unsure'; confidence = 'low'; }
          else if (verdict === 'approve') verdict = 'fix';
          const how = fromAi.matched.length === n ? `the question's Wikidata cross-check found ${them}` : `Wikidata lists ${them}`;
          summary = `The AI and Wikidata disagree about ${n === 1 ? `“${fromAi.disputed[0]}”` : `${n} answers`}: ${how}, ` +
            `and the AI's knowledge may be out of date, so check ${them} yourself. The AI said: ${fromAi.reason}`;
        }
      } else {
        verdict = b.rules.reasons.length ? 'fix' : 'unsure';
        confidence = b.rules.reasons.length ? 'high' : 'low';
        summary = `${b.rules.reasons.length ? 'The rule checks found problems.' : 'The rule checks passed.'} ${noAi}`;
      }

      const t = await compareTiers(b.q, fromAi?.missing || [], b.viewTries);
      const state = !final ? 'rules' : t.waiting ? 'views' : 'final';
      await saveCheck(db, {
        type: 'question', id: b.q.id, fingerprint: `${b.base}|${state}`, verdict, confidence, summary,
        details: { rules: b.rules.reasons, ...(b.rules.notes.length ? { notes: b.rules.notes } : {}), ai: fromAi || null, tiers: t.tiers, ...(missed ? { tries: miss.tries, aiError } : b.tries && !fromAi ? { tries: b.tries } : {}), ...viewNotes(t) }, model,
      });
      if (missed && !final) out.questions.retried++;
      else out.questions.checked++;
    }
  }
}

// ---------------------------------------------------------------- live question health
async function checkHealth(db, cfg, out) {
  const flagged = new Map();
  for (const q of await lowQuality(db, { minSubmissions: 20, limit: 500 })) {
    if (!PLAYABLE.includes(q.status)) continue;
    const reasons = q.reasons.filter(r => HEALTH_CODES.includes(r.code));
    if (reasons.length) flagged.set(q.id, { text: q.text, reasons });
  }
  // Distinct players, not submissions: one player retrying in practice counts once.
  const { rows: missed } = await db.query(
    `select r.question_id, r.normalized, r.sample_text, q.text, count(distinct s.player_id)::int as players
       from question_review_queue r join questions q on q.id = r.question_id
       join player_submissions s on s.question_id = r.question_id and s.normalized = r.normalized and s.outcome in ('incorrect', 'unrecognised')
      where r.kind = 'unrecognised_answer' and r.status = 'open' and q.status = any($2::question_status[])
      group by r.id, q.text having count(distinct s.player_id) >= $1
      order by players desc, r.id`, [Math.max(2, Number(cfg.missed_answer_players) || 5), `{${PLAYABLE.join(',')}}`]);
  for (const m of missed) {
    const f = flagged.get(m.question_id) || { text: m.text, reasons: [] };
    f.reasons.push({ code: 'missed_answer', answer: m.normalized, text: `“${m.sample_text}” was typed by ${m.players} players and isn't accepted. Check whether it's correct.` });
    flagged.set(m.question_id, f);
  }

  const { rows: before } = await db.query(`select target_id, fingerprint, verdict, acted, details from bot_checks where target_type = 'health'`);
  const prev = new Map(before.filter(r => r.verdict === 'needs_work').map(r => [r.target_id, r]));
  // Reports an editor dealt with, kept through a "fine again" run, so a problem that flickers
  // around a threshold doesn't raise the same report again.
  const dismissed = new Map(before.filter(r => r.details?.dismissed).map(r => [r.target_id, r.details.dismissed]));

  for (const [id, f] of flagged) {
    // Which problems, and which missed answers: a new missed answer is a new report even after the
    // editor dismissed one about another answer.
    const fingerprint = f.reasons.map(r => r.answer ? `${r.code}:${r.answer}` : r.code).sort().join(',');
    const { rows: [open] } = await db.query(
      `select id from question_review_queue where kind = 'reported_question' and question_id = $1 and status = 'open' and payload->>'source' = 'bot' limit 1`, [id]);
    const payload = JSON.stringify({ source: 'bot', reasons: f.reasons });
    let acted = prev.get(id)?.acted || null;
    if (open && dismissed.get(id) === fingerprint) {
      // What's left is exactly what an editor dismissed before: close the report.
      await db.query(`update question_review_queue set status = 'accepted', resolved_at = now() where id = $1`, [open.id]);
      acted = null;
    } else if (open) {
      await db.query('update question_review_queue set payload = $2 where id = $1', [open.id, payload]);
    } else if (prev.get(id)?.fingerprint === fingerprint || dismissed.get(id) === fingerprint) {
      continue; // an editor already dealt with this same report; don't raise it again
    } else {
      await db.query(`insert into question_review_queue (kind, question_id, payload) values ('reported_question', $1, $2)`, [id, payload]);
      acted = 'reported'; out.health.reported++;
      // The last report had no open item, so an editor dismissed it: remember what they dismissed.
      if (prev.get(id)?.fingerprint) dismissed.set(id, prev.get(id).fingerprint);
    }
    await saveCheck(db, {
      type: 'health', id, fingerprint, verdict: 'needs_work', confidence: 'high',
      summary: f.reasons.map(r => r.text).join(' '), details: { reasons: f.reasons, dismissed: dismissed.get(id) || null }, acted,
    });
    out.health.flagged++;
  }

  // Questions that were flagged and aren't now: close the bot's open report. Only a question still
  // in play is "fine again"; one taken out of play just loses its health verdict, so it is judged
  // afresh if it comes back.
  const gone = [...prev.keys()].filter(id => !flagged.has(id));
  const { rows: statuses } = gone.length
    ? await db.query('select id::text, status from questions where id = any($1::uuid[])', [`{${gone.join(',')}}`]) : { rows: [] };
  const statusOf = new Map(statuses.map(r => [r.id, r.status]));
  for (const id of gone) {
    const { rows: closed } = await db.query(
      `update question_review_queue set status = 'accepted', resolved_at = now()
        where kind = 'reported_question' and question_id = $1 and status = 'open' and payload->>'source' = 'bot' returning id`, [id]);
    if (PLAYABLE.includes(statusOf.get(id))) {
      // No open report means an editor had already dismissed it: remember what they dismissed.
      const keep = closed.length ? dismissed.get(id) || null : prev.get(id).fingerprint;
      await saveCheck(db, { type: 'health', id, fingerprint: '', verdict: 'healthy', confidence: 'high', summary: 'Players are doing fine with it again.', details: { dismissed: keep } });
      out.health.cleared++;
    } else {
      await db.query(`delete from bot_checks where target_type = 'health' and target_id = $1`, [id]);
    }
  }
}

// ---------------------------------------------------------------- repeats
// Asks the AI which questions players would take for a repeat of another (engine/repeats.js).
// Needs an AI key: the rules' own comparison runs whenever a question changes.
// Without a key it only counts the questions waiting to be compared.
async function checkSimilar(db, cfg, deps, out) {
  if (!cfg.ai_similar) return;
  const r = await compareSimilar(db, deps);
  const { model: _model, error, ...counts } = r;
  Object.assign(out.similar, counts);
  if (error) out.errors.push(`similar: ${error}`);
}

// ---------------------------------------------------------------- the run
// deps.gemini (optional): { generateJson(prompt, schema, opts) -> { model, json } }
export async function runChecker(db, deps = {}, { only = null } = {}) {
  const cfg = await checkerConfig(db);
  cfg.max_items = Math.max(1, Math.min(500, Math.trunc(Number(cfg.max_items)) || CHECKER_DEFAULTS.max_items));
  const out = {
    status: 'succeeded', ai: !!deps.gemini, pageViews: !!deps.wikipedia && !!cfg.tier_checks,
    answers: { checked: 0, autoAccepted: 0, autoRejected: 0, retried: 0 },
    questions: { checked: 0, autoRejected: 0, retried: 0, tierChanges: 0 },
    health: { flagged: 0, reported: 0, cleared: 0 },
    similar: { compared: 0, pairs: 0, same: 0, close: 0, waiting: 0 },
    errors: [], warnings: [],
  };
  if (!cfg.enabled) return { ...out, status: 'skipped', reason: 'The question checker is turned off (scoring_config checker.enabled)' };
  // Repeats first, so a new question's verdict already knows what it repeats.
  const parts = only ? [only] : ['similar', 'answers', 'questions', 'health'];
  for (const part of parts) {
    try {
      if (part === 'similar') await checkSimilar(db, cfg, deps, out);
      if (part === 'answers') await checkAnswers(db, cfg, deps, out);
      if (part === 'questions') await checkQuestions(db, cfg, deps, out);
      if (part === 'health') await checkHealth(db, cfg, out);
    } catch (e) {
      out.errors.push(`${part}: ${e.message || e}`);
    }
  }
  if (out.errors.length) out.status = 'partial';
  await db.query(
    `insert into admin_actions (actor_id, action, target_type, target_id, details) values (null, 'checker_run', 'checker', null, $1)`,
    [JSON.stringify({ ai: out.ai, pageViews: out.pageViews, answers: out.answers, questions: out.questions, health: out.health, similar: out.similar, errors: out.errors.slice(0, 20), warnings: out.warnings.slice(0, 5) })]);
  return out;
}

// The latest verdict for each target, for the dashboard.
export async function botChecks(db, type, ids) {
  if (!ids.length) return {};
  const { rows } = await db.query(
    `select target_id, verdict, confidence, summary, details, acted, model, checked_at from bot_checks
      where target_type = $1 and target_id = any($2::text[])`, [type, `{${ids.map(i => `"${i}"`).join(',')}}`]);
  return Object.fromEntries(rows.map(r => [r.target_id, r]));
}

// ---------------------------------------------------------------- runs and the dashboard
// Every run is a checker_runs row. Runs asked for from the dashboard wait as 'queued'; the
// Question checker Action claims all of them at once (one run serves them all). A scheduled run
// with nothing queued records its own row.
// Runs left 'running' by a run that crashed, and runs asked for that the Action never picked up
// (it may be switched off or broken), are marked failed, so they don't block new ones.
export const QUEUED_HOURS = 3;
export async function failStaleRuns(db, { staleMinutes = 60, queuedHours = QUEUED_HOURS } = {}) {
  const { rows } = await db.query(
    `update checker_runs set status = 'failed', finished_at = now(),
            error = coalesce(error, case when status = 'running'
              then 'stale: still running after ' || $1 || ' minutes; the run that started it stopped'
              else 'never started: the Question checker Action didn''t pick it up within ' || $2 || ' hours' end)
      where (status = 'running' and started_at < now() - make_interval(mins => $1))
         or (status = 'queued' and created_at < now() - make_interval(hours => $2)) returning id`, [staleMinutes, queuedHours]);
  return rows.map(r => Number(r.id));
}

// Any number; it only has to be the same wherever a run is started.
const RUN_LOCK = 727274;
export async function processCheckerRuns(db, deps = {}, { queuedOnly = false, only = null, staleMinutes = 60 } = {}) {
  await failStaleRuns(db, { staleMinutes });
  // Nothing starts while another run is going: two runs at once would check the same items twice.
  // The running one does a full check; queued runs wait for the next look. Looking and starting
  // happen under one lock, so two processes that begin together can't both find nothing running.
  const begun = await db.transaction(async tx => {
    await tx.query(`select 1 as locked from (select pg_advisory_xact_lock(${RUN_LOCK})) l`);
    const { rows: busy } = await tx.query(`select 1 from checker_runs where status = 'running' limit 1`);
    if (busy.length) return { busy: true };
    const { rows: claimed } = await tx.query(
      `update checker_runs set status = 'running', started_at = now() where status = 'queued' returning id`);
    if (claimed.length) return { ids: claimed.map(r => Number(r.id)), asked: true };
    if (queuedOnly) return { ids: [] };
    const { rows: [r] } = await tx.query(
      `insert into checker_runs (status, trigger, started_at) values ('running', 'schedule', now()) returning id`);
    return { ids: [Number(r.id)], asked: false };
  });
  if (begun.busy) return { status: 'busy', runIds: [] };
  if (!begun.ids.length) return null;
  const { ids } = begun;
  const list = `{${ids.join(',')}}`;
  try {
    // A run someone asked for always checks everything.
    const r = await runChecker(db, deps, { only: begun.asked ? null : only });
    await db.query(
      `update checker_runs set status = 'succeeded', result = $2, error = $3, finished_at = now() where id = any($1::bigint[])`,
      [list, JSON.stringify(r), r.errors?.length ? r.errors.slice(0, 5).join('; ') : r.reason || null]);
    return { ...r, runIds: ids };
  } catch (e) {
    await db.query(`update checker_runs set status = 'failed', error = $2, finished_at = now() where id = any($1::bigint[])`, [list, e.message || String(e)]);
    return { status: 'failed', error: e.message || String(e), runIds: ids };
  }
}

// What the dashboard's Checker page shows: the settings, recent runs, verdicts still waiting for
// an editor, and what the checker did by itself.
// instant: whether a run asked for here starts right away (the admin function has a GitHub token
// to start the Action with) or waits for the Action's hourly look.
export async function checkerOverview(db, { instant = false } = {}) {
  await failStaleRuns(db);
  const config = await checkerConfig(db);
  const { rows: runs } = await db.query(
    `select r.id, r.status::text as status, r.trigger, r.result, r.error, r.created_at, r.started_at, r.finished_at, r.dispatched_at,
            p.display_name as requested_by
       from checker_runs r left join profiles p on p.id = r.requested_by order by r.id desc limit 15`);
  const { rows: answers } = await db.query(
    `select b.verdict, count(*)::int as n from bot_checks b join question_review_queue r on r.id::text = b.target_id
      where b.target_type = 'answer' and r.status = 'open' group by b.verdict`);
  const { rows: questions } = await db.query(
    `select b.verdict, count(*)::int as n from bot_checks b join questions q on q.id::text = b.target_id
      where b.target_type = 'question' and q.status in ('pending', 'reviewing') group by b.verdict`);
  const { rows: [live] } = await db.query(
    `select count(*)::int as n from question_review_queue where kind = 'reported_question' and status = 'open' and payload->>'source' = 'bot'`);
  const { rows: acted } = await db.query(
    `select b.target_type, b.target_id, b.verdict, b.summary, b.acted, b.checked_at,
            coalesce(r.question_id, q.id) as question_id, coalesce(rq.text, q.text) as question,
            r.sample_text, r.status::text as item_status, q.status::text as question_status
       from bot_checks b
       left join question_review_queue r on b.target_type = 'answer' and r.id::text = b.target_id
       left join questions rq on rq.id = r.question_id
       left join questions q on b.target_type = 'question' and q.id::text = b.target_id
      where b.acted in ('accepted_spelling', 'rejected', 'undone') and b.target_type in ('answer', 'question')
      order by b.checked_at desc limit 50`);
  const byVerdict = rows => Object.fromEntries(rows.map(r => [r.verdict, r.n]));
  return {
    config,
    runs: runs.map(r => ({ ...r, id: Number(r.id) })),
    queued: runs.some(r => r.status === 'queued'),
    running: runs.some(r => r.status === 'running'),
    instant: !!instant,
    waiting: { answers: byVerdict(answers), questions: byVerdict(questions), liveProblems: live.n },
    acted,
  };
}

export class CheckerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CheckerError';
    this.code = code;
  }
}

const SWITCHES = ['enabled', 'auto_spelling', 'auto_nonsense', 'auto_duplicates', 'tier_checks', 'ai_similar'];
const NUMBERS = { max_items: [1, 200], missed_answer_players: [2, 100] };

// Changes the checker's settings. Only the known switches and numbers, within their limits.
export async function setCheckerConfig(db, patch, { actor } = {}) {
  const clean = {};
  for (const k of SWITCHES) if (typeof patch?.[k] === 'boolean') clean[k] = patch[k];
  for (const [k, [lo, hi]] of Object.entries(NUMBERS)) {
    if (patch?.[k] == null) continue;
    const n = Number(patch[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new CheckerError('bad_request', `${k.replace(/_/g, ' ')} must be a whole number from ${lo} to ${hi}`);
    clean[k] = n;
  }
  if (!Object.keys(clean).length) throw new CheckerError('bad_request', 'Nothing to change');
  // The row normally exists (migration); if not, start from the defaults. Then merge only the change.
  await db.query(`insert into scoring_config (key, value) values ('checker', $1) on conflict (key) do nothing`, [JSON.stringify(CHECKER_DEFAULTS)]);
  await db.query(`update scoring_config set value = value || $1 where key = 'checker'`, [JSON.stringify(clean)]);
  await db.query(
    `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'set_checker_config', 'checker', null, $2)`,
    [actor || null, JSON.stringify(clean)]);
  return checkerConfig(db);
}

// Asks for a run. One waiting run is enough: asking again returns it.
// start (optional) starts the Question checker Action now (engine/github.js), so the run begins
// within a minute; without it, or when starting fails, the run waits for the Action's hourly look
// and `started` is false. Asking again for a run that is still waiting tries to start it again,
// at most once every START_AGAIN_MINUTES.
export const START_AGAIN_MINUTES = 2;
export async function queueCheckerRun(db, { actor, start = null } = {}) {
  await failStaleRuns(db);
  const { rows: [waiting] } = await db.query(
    `select id, coalesce(dispatched_at > now() - make_interval(mins => $1), false) as just_started
       from checker_runs where status = 'queued' order by id limit 1`, [START_AGAIN_MINUTES]);
  let runId = waiting ? Number(waiting.id) : null;
  if (!waiting) {
    const { rows: [r] } = await db.query(
      `insert into checker_runs (status, trigger, requested_by) values ('queued', 'dashboard', $1) returning id`, [actor || null]);
    runId = Number(r.id);
    await db.query(
      `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'queue_checker_run', 'checker', $2, '{}')`,
      [actor || null, String(runId)]);
  }
  const out = { runId, already: !!waiting, instant: !!start, started: false, startError: null };
  if (!start) return out;
  if (waiting?.just_started) return { ...out, started: true };
  try {
    await start();
    await db.query(`update checker_runs set dispatched_at = now(), error = null where id = $1 and status = 'queued'`, [runId]);
    out.started = true;
  } catch (e) {
    // Never the raw error: it could quote a request. engine/github.js writes its own messages.
    out.startError = e?.name === 'GithubError' ? e.message : 'GitHub couldn\'t be asked to start it';
    await db.query(`update checker_runs set error = $2 where id = $1 and status = 'queued'`,
      [runId, `Couldn't start it on GitHub (${out.startError}), so it waits for the hourly look.`]);
  }
  return out;
}

// Applies what the checker suggested for a question waiting for approval, as an editor ticked it:
//   switchOff  names of answers to switch off (only ones it called wrong, doubtful or disputed)
//   add        [{ name, tier }] missing answers to add (only ones it suggested)
//   tiers      [{ answerId, to }] tier changes as shown (only ones it proposed, and only if the
//              proposal is still the one shown)
// Anything else in the request is ignored, so this can only do what the checker suggested.
// What was dealt with comes off the verdict; the next run checks the changed question afresh.
export async function applyCheckerFixes(db, questionId, { switchOff = [], add = [], tiers = [] } = {}, { actor } = {}) {
  const asked = [switchOff, add, tiers].reduce((n, x) => n + (Array.isArray(x) ? x.length : 0), 0);
  if (!asked) throw new CheckerError('bad_request', 'Tick at least one suggestion');
  return await db.transaction(async tx => {
    const { rows: [q] } = await tx.query('select status::text as status from questions where id = $1 for update', [questionId]);
    if (!q) throw new CheckerError('not_found', 'Question not found');
    if (PLAYABLE.includes(q.status)) throw new CheckerError('already_live', 'This question is live now; change its answers on its page');
    if (!['pending', 'reviewing'].includes(q.status)) throw new CheckerError('not_waiting', `This question is ${q.status} now, not waiting for approval`);
    const { rows: [b] } = await tx.query(
      `select details from bot_checks where target_type = 'question' and target_id = $1 for update`, [questionId]);
    if (!b) throw new CheckerError('not_found', 'The checker has no suggestions for this question');
    const d = b.details || {};
    const ai = d.ai || {};

    const mayGo = new Set([...(ai.wrong || []), ...(ai.disputed || []), ...(ai.doubtful || [])].map(normalizeAnswer));
    const going = [...new Set(strList(switchOff, 500).map(normalizeAnswer))].filter(n => mayGo.has(n));
    const { rows: off } = going.length ? await tx.query(
      `update accepted_answers set active = false where question_id = $1 and canonical_norm = any($2::text[]) and active
       returning id, canonical`, [questionId, pgArray(going)]) : { rows: [] };

    const suggested = new Map((ai.missing || []).map(n => [normalizeAnswer(n), n]));
    const adding = [];
    for (const a of (Array.isArray(add) ? add : []).slice(0, 50)) {
      const name = suggested.get(normalizeAnswer(str(a?.name, 80)));
      if (!name || adding.some(x => x.canonical === name)) continue;
      // A number as it is: null or an empty string must not pass for Copper.
      const tier = a?.tier;
      if (![0, 1, 2, 3].includes(tier)) throw new CheckerError('bad_request', `Choose a tier for “${name}”`);
      adding.push({ canonical: name, provisionalTier: tier, priorScore: d.tiers?.missing?.[name]?.views ?? null });
    }
    const report = adding.length ? await addAnswersTx(tx, questionId, adding, { sourceKind: 'ai' }) : { added: 0, merged: 0, conflicts: [], addedAnswers: [] };

    const proposed = new Map((d.tiers?.changes || []).map(t => [Number(t.answerId), t]));
    const moved = [];
    for (const want of (Array.isArray(tiers) ? tiers : []).slice(0, 500)) {
      const t = proposed.get(Number(want?.answerId));
      if (!t || !Number.isInteger(want.to) || want.to !== Number(t.to) || moved.includes(t)) continue;
      const { rows } = await tx.query(
        'update accepted_answers set provisional_tier = $3, prior_score = $4 where id = $1 and question_id = $2 returning id',
        [t.answerId, questionId, t.to, t.views ?? null]);
      if (rows.length) moved.push(t);
    }

    // Taken off the verdict: what was asked for (done now, or already so) and proposals for
    // answers that are switched off now.
    const gone = new Set(going);
    const added = new Set(adding.map(a => normalizeAnswer(a.canonical)));
    const offIds = new Set(off.map(r => Number(r.id)));
    const keep = list => (list || []).filter(n => !gone.has(normalizeAnswer(n)));
    const next = {
      ...d,
      ai: d.ai ? { ...ai, wrong: keep(ai.wrong), disputed: keep(ai.disputed), matched: keep(ai.matched), doubtful: keep(ai.doubtful), missing: (ai.missing || []).filter(n => !added.has(normalizeAnswer(n))) } : null,
      tiers: d.tiers ? { ...d.tiers, changes: (d.tiers.changes || []).filter(t => !moved.includes(t) && !offIds.has(Number(t.answerId))) } : null,
      applied: {
        off: (Number(d.applied?.off) || 0) + off.length, added: (Number(d.applied?.added) || 0) + report.added,
        tiers: (Number(d.applied?.tiers) || 0) + moved.length, at: new Date().toISOString(),
      },
    };
    await tx.query(`update bot_checks set details = $2 where target_type = 'question' and target_id = $1`, [questionId, JSON.stringify(next)]);
    await tx.query(
      `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'apply_checker_fixes', 'question', $2, $3)`,
      [actor || null, questionId, JSON.stringify({ off: off.map(r => r.canonical), added: report.addedAnswers.map(a => a.canonical), tiers: moved.length })]);
    if (report.added) await detectRelated(tx, questionId);
    return { off: off.length, added: report.added, merged: report.merged, conflicts: report.conflicts.length, tiers: moved.length };
  });
}

// Undoes something the checker rejected by itself: a typed answer goes back to Review, a
// duplicate question back to pending. Its verdict stays final, so the checker won't do it again.
// Spellings it accepted are undone from the question's page (switch the spelling's answer off or
// edit it), since they already re-scored past answers.
export async function undoCheckerAction(db, { type, id }, { actor } = {}) {
  if (!['answer', 'question'].includes(type)) throw new CheckerError('bad_request', 'Choose an answer or a question');
  const { rows: [b] } = await db.query(`select acted from bot_checks where target_type = $1 and target_id = $2`, [type, String(id)]);
  if (b?.acted !== 'rejected') throw new CheckerError('cannot_undo', 'The checker didn\'t reject this by itself, or it was already undone');
  if (type === 'answer') {
    const { rows } = await db.query(
      `update question_review_queue set status = 'open', resolved_at = null, resolved_by = null
        where id = $1 and kind = 'unrecognised_answer' and status = 'rejected' and resolved_by is null returning question_id`, [Number(id)]);
    if (!rows.length) throw new CheckerError('cannot_undo', 'This answer was changed since; open it in Review instead');
    await db.query(
      `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'undo_checker', 'review_item', $2, '{}')`,
      [actor || null, String(id)]);
  } else {
    const { rows: [q] } = await db.query('select status from questions where id = $1', [String(id)]);
    // The rejection must still be the checker's: an editor who reopened and rejected it again decided.
    const { rows: [last] } = await db.query(
      `select actor_id, details->>'to' as status from admin_actions
        where action = 'set_status' and target_type = 'question' and target_id = $1 order by id desc limit 1`, [String(id)]);
    if (q?.status !== 'rejected' || last?.status !== 'rejected' || last.actor_id) {
      throw new CheckerError('cannot_undo', 'This question was changed since; open its page instead');
    }
    await setStatus(db, String(id), 'pending', { actor, note: 'Undid the question checker\'s rejection' });
    // An AI-made question goes back into Review's AI tab too.
    await db.query(
      `update question_review_queue set status = 'open', resolved_at = null, resolved_by = null
        where id = (select id from question_review_queue where question_id = $1 and kind = 'generated_question'
                     and status = 'rejected' and resolved_by is null order by id desc limit 1)`, [String(id)]);
  }
  await db.query(`update bot_checks set acted = 'undone' where target_type = $1 and target_id = $2`, [type, String(id)]);
  return { undone: true };
}
