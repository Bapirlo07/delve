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
//
// It only acts by itself in clear-cut cases, each switchable in scoring_config 'checker':
//   auto_spelling    accept a typed answer as a spelling of a known answer, when the spelling is
//                    one or two letters off exactly one answer AND the AI agrees with high confidence
//   auto_nonsense    reject typed answers that aren't a real attempt (keyboard mashing, no letters);
//                    rejected answers are only not raised again, nobody loses points
//   auto_duplicates  reject a waiting question that duplicates a live one and has no more answers
//                    than it (approval would refuse it anyway); a richer duplicate is left to an editor
// It never approves a question and never takes a live question out of play. Without an AI key it
// still runs the rule checks. AI output is treated as untrusted: anything that doesn't match the
// items it was asked about is dropped.

import { createIndex, nearMisses, normalizeAnswer } from './match.js';
import { acceptAsAlias, rejectItem } from './review.js';
import { setStatus, PLAYABLE } from './question-bank.js';
import { lowQuality } from './admin.js';

export const CHECKER_DEFAULTS = {
  enabled: true, auto_spelling: true, auto_nonsense: true, auto_duplicates: true, max_items: 40, missed_answer_players: 5,
};
const TIER_NAMES = ['Copper', 'Silver', 'Gold', 'Relic'];
const CONFIDENCE = ['high', 'medium', 'low'];
const ANSWER_VERDICTS = ['spelling', 'new_answer', 'wrong', 'nonsense', 'unsure'];
const QUESTION_VERDICTS = ['approve', 'fix', 'reject', 'unsure'];
const HEALTH_CODES = ['hard_to_answer', 'many_unmatched', 'one_answer'];
const MAX_TRIES = 3; // runs an answer is asked about again when the AI gives no verdict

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
    `select target_id, fingerprint, verdict, acted, details from bot_checks where target_type = $1 and target_id = any($2::text[])`,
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
    [type, String(id), fingerprint, verdict, confidence, str(summary, 500), JSON.stringify(details), acted, model]);
}

// Retries. A saved fingerprint ends in "|final" when the verdict can't get better (the AI gave
// one, a rule decided, or the AI was asked MAX_TRIES times), or "|rules" when only the rules
// judged it: those are asked about again when the AI is available, after anything new, so they
// can't take the whole budget run after run.
function stateOf(p, base, aiAvailable) {
  if (!p) return { state: 'fresh', tries: 0 };
  if (p.fingerprint === `${base}|final`) return null;
  if (p.fingerprint === `${base}|rules`) return aiAvailable ? { state: 'retry', tries: Number(p.details?.tries) || 0 } : null;
  return { state: 'fresh', tries: 0 };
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

// The one known answer a typed answer is a near spelling of, or null if none or several.
export function spellingOf(index, norm) {
  if (norm.replace(/\s+/g, '').length < 5 || index.forms.has(norm)) return null;
  const near = nearMisses(index, norm, { limit: 10 }).filter(m => m.distance > 0);
  if (!near.length) return null;
  const best = near[0].distance;
  const ids = new Set(near.filter(m => m.distance === best).map(m => m.id));
  if (ids.size !== 1) return null;
  const entry = [...index.forms.values()].find(e => e.id === near[0].id);
  if (!entry || entry.active === false) return null;
  return { id: entry.id, display: entry.display, distance: best };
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

export function answerPrompt(question, answers, items) {
  return `${RULES}

You check answers players typed that the game didn't recognise.

Prompt: "${question.text}" (category: ${question.category})
Accepted answers (id: name):
${answers.slice(0, 400).map(a => `${a.id}: ${a.canonical}`).join('\n')}${answers.length > 400 ? `\n(and ${answers.length - 400} more)` : ''}

For each typed answer below choose one verdict:
- spelling: a misspelling, short form or other name of ONE accepted answer above; give its id as answer_id
- new_answer: a correct answer that is missing from the list
- wrong: a real attempt that is not correct
- nonsense: not a real attempt (random letters, a joke, an insult)
- unsure: you can't tell
Use confidence "high" only when you are certain. Give a one-sentence reason. Use answer_id 0 when there is none.

Typed answers (id: text):
${items.map(it => `${it.id}: ${JSON.stringify(it.sample_text)}`).join('\n')}`;
}

export function questionPrompt(batch) {
  return `${RULES}

You fact-check prompts before they go live. For each prompt below:
- list accepted answers that are NOT correct, exactly as written (wrong_answers)
- list answers you are not sure about (doubtful_answers)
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
    `select r.id, r.question_id, r.normalized, r.sample_text, r.occurrences, q.text, c.slug as category, q.match_plurals
       from question_review_queue r join questions q on q.id = r.question_id join categories c on c.id = q.category_id
       left join bot_checks b on b.target_type = 'answer' and b.target_id = r.id::text
      where r.kind = 'unrecognised_answer' and r.status = 'open'
      order by ${UNCHECKED_FIRST}, r.occurrences desc, r.id limit 500`);
  const prev = await previousChecks(db, 'answer', items.map(i => String(i.id)));
  // Every answer of every question with open items, in one query.
  const questionIds = [...new Set(items.map(i => i.question_id))];
  const { rows: allAnswers } = questionIds.length ? await db.query(
    `select a.question_id, a.id, a.canonical, a.active, array_agg(al.alias order by al.id) as forms
       from accepted_answers a join answer_aliases al on al.answer_id = a.id
      where a.question_id = any($1::uuid[]) group by a.id order by a.id`, [`{${questionIds.join(',')}}`]) : { rows: [] };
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
    it.base = `${it.normalized}|${bank.get(it.question_id).version}`;
    const st = stateOf(prev.get(String(it.id)), it.base, !!deps.gemini);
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
        const r = await deps.gemini.generateJson(answerPrompt({ text: todo[0].text, category: todo[0].category }, live, todo), ANSWER_SCHEMA, { temperature: 0 });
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
      const near = spellingOf(index, it.normalized);
      const details = { near: near ? { answerId: near.id, answer: near.display, distance: near.distance } : null, ai: fromAi };
      if (missed) Object.assign(details, { tries: miss.tries, aiError });
      const noAi = !missed ? 'No AI check ran.'
        : miss.final ? `The AI gave no verdict after ${MAX_TRIES} tries.`
        : aiError ? 'The AI couldn\'t be reached; it will be asked again.' : 'The AI gave no verdict yet; it will be asked again.';
      let verdict = 'unsure', confidence = 'low', summary = '', acted = null;

      if (looksLikeNonsense(it.normalized) && fromAi?.verdict !== 'spelling' && fromAi?.verdict !== 'new_answer') {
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
        if (verdict === 'spelling' && target) {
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
        summary = `${near.distance === 1 ? 'One letter' : 'Two letters'} off “${near.display}”. ${noAi} So it wasn't accepted automatically.`;
      } else {
        summary = `${noAi} It isn't close to a known answer.`;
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
    `select q.id, q.text, q.status, c.slug as category from questions q join categories c on c.id = q.category_id
       left join bot_checks b on b.target_type = 'question' and b.target_id = q.id::text
      where q.status in ('pending', 'reviewing') order by ${UNCHECKED_FIRST}, q.created_at, q.id limit 500`);
  if (!qs.length) return [];
  const ids = `{${qs.map(q => q.id).join(',')}}`;
  const { rows: answers } = await db.query(
    `select question_id, id, canonical, provisional_tier, active from accepted_answers
      where question_id = any($1::uuid[]) order by provisional_tier nulls last, id`, [ids]);
  const { rows: related } = await db.query(
    `select r.kind, qa.id as a_id, qa.text as a_text, qa.status as a_status, qa.answer_diversity as a_div,
            qb.id as b_id, qb.text as b_text, qb.status as b_status, qb.answer_diversity as b_div
       from question_relations r join questions qa on qa.id = r.question_id join questions qb on qb.id = r.related_id
      where r.question_id = any($1::uuid[]) or r.related_id = any($1::uuid[])
      order by r.question_id, r.related_id`, [ids]);
  const byId = new Map(qs.map(q => [q.id, { ...q, answers: [], related: [] }]));
  for (const a of answers) byId.get(a.question_id)?.answers.push(a);
  for (const r of related) {
    // Each side of a relation lists the other.
    byId.get(r.a_id)?.related.push({ id: r.b_id, text: r.b_text, status: r.b_status, answer_diversity: r.b_div, kind: r.kind });
    byId.get(r.b_id)?.related.push({ id: r.a_id, text: r.a_text, status: r.a_status, answer_diversity: r.a_div, kind: r.kind });
  }
  return [...byId.values()];
}

function questionRules(q, minAnswers) {
  const live = q.answers.filter(a => a.active);
  const reasons = [];
  const dup = q.related.find(r => r.kind === 'duplicate' && PLAYABLE.includes(r.status));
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
    return { reasons, duplicate: null };
  }
  return { reasons, duplicate: dup || null };
}

async function checkQuestions(db, cfg, deps, out) {
  const waiting = await loadWaiting(db);
  const prev = await previousChecks(db, 'question', waiting.map(q => q.id));
  const { rows: [qc] } = await db.query(`select value from scoring_config where key = 'questions'`);
  const minAnswers = Number(qc?.value?.min_answers_to_approve ?? 8);

  const fresh = [], retry = [];
  for (const q of waiting) {
    const base = hash(JSON.stringify([q.text, q.category, q.answers.map(a => [a.canonical, a.provisional_tier, a.active]), q.related.map(x => [x.id, x.status, x.kind])]));
    const st = stateOf(prev.get(q.id), base, !!deps.gemini);
    if (!st) continue;
    (st.state === 'fresh' ? fresh : retry).push({ q, base, tries: st.tries });
  }
  const todo = [...fresh, ...retry].slice(0, cfg.max_items);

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

  for (let i = 0; i < rest.length; i += 4) {
    const batch = rest.slice(i, i + 4).map((t, j) => ({ ...t, key: `q${j + 1}` }));
    const ai = new Map();
    let model = null, aiError = null;
    if (deps.gemini) {
      try {
        const r = await deps.gemini.generateJson(questionPrompt(batch), QUESTION_SCHEMA, { temperature: 0 });
        model = r.model;
        for (const x of (Array.isArray(r.json?.results) ? r.json.results : [])) {
          const b = batch.find(b => b.key === x?.key);
          if (!b || ai.has(b.key) || !QUESTION_VERDICTS.includes(x.verdict)) continue;
          // Only answers that are really on the question count as wrong or doubtful.
          const names = new Set(b.q.answers.map(a => normalizeAnswer(a.canonical)));
          const own = list => strList(list).filter(n => names.has(normalizeAnswer(n)));
          ai.set(b.key, {
            verdict: x.verdict, confidence: CONFIDENCE.includes(x.confidence) ? x.confidence : 'low',
            wrong: own(x.wrong_answers), doubtful: own(x.doubtful_answers),
            missing: strList(x.missing_answers, 10).filter(n => !names.has(normalizeAnswer(n))),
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
        summary = fromAi.reason;
      } else {
        verdict = b.rules.reasons.length ? 'fix' : 'unsure';
        confidence = b.rules.reasons.length ? 'high' : 'low';
        summary = `${b.rules.reasons.length ? 'The rule checks found problems.' : 'The rule checks passed.'} ${noAi}`;
      }
      await saveCheck(db, {
        type: 'question', id: b.q.id, fingerprint: `${b.base}|${final ? 'final' : 'rules'}`, verdict, confidence, summary,
        details: { rules: b.rules.reasons, ai: fromAi || null, ...(missed ? { tries: miss.tries, aiError } : {}) }, model,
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

// ---------------------------------------------------------------- the run
// deps.gemini (optional): { generateJson(prompt, schema, opts) -> { model, json } }
export async function runChecker(db, deps = {}, { only = null } = {}) {
  const cfg = await checkerConfig(db);
  cfg.max_items = Math.max(1, Math.min(500, Math.trunc(Number(cfg.max_items)) || CHECKER_DEFAULTS.max_items));
  const out = {
    status: 'succeeded', ai: !!deps.gemini,
    answers: { checked: 0, autoAccepted: 0, autoRejected: 0, retried: 0 },
    questions: { checked: 0, autoRejected: 0, retried: 0 },
    health: { flagged: 0, reported: 0, cleared: 0 },
    errors: [],
  };
  if (!cfg.enabled) return { ...out, status: 'skipped', reason: 'The question checker is turned off (scoring_config checker.enabled)' };
  const parts = only ? [only] : ['answers', 'questions', 'health'];
  for (const part of parts) {
    try {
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
    [JSON.stringify({ ai: out.ai, answers: out.answers, questions: out.questions, health: out.health, errors: out.errors.slice(0, 20) })]);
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

export async function processCheckerRuns(db, deps = {}, { queuedOnly = false, only = null, staleMinutes = 60 } = {}) {
  await failStaleRuns(db, { staleMinutes });
  // Nothing starts while another run is going: two runs at once would check the same items twice.
  // The running one does a full check; queued runs wait for the next look.
  const { rows: busy } = await db.query(`select 1 from checker_runs where status = 'running' limit 1`);
  if (busy.length) return { status: 'busy', runIds: [] };
  const { rows: claimed } = await db.query(
    `update checker_runs set status = 'running', started_at = now() where status = 'queued' returning id`);
  if (!claimed.length && queuedOnly) return null;
  let ids = claimed.map(r => Number(r.id));
  if (!ids.length) {
    const { rows: [r] } = await db.query(
      `insert into checker_runs (status, trigger, started_at) values ('running', 'schedule', now()) returning id`);
    ids = [Number(r.id)];
  }
  const list = `{${ids.join(',')}}`;
  try {
    // A run someone asked for always checks everything.
    const r = await runChecker(db, deps, { only: claimed.length ? null : only });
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
export async function checkerOverview(db) {
  await failStaleRuns(db);
  const config = await checkerConfig(db);
  const { rows: runs } = await db.query(
    `select r.id, r.status, r.trigger, r.result, r.error, r.created_at, r.started_at, r.finished_at, p.display_name as requested_by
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
            r.sample_text, r.status as item_status, q.status as question_status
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

const SWITCHES = ['enabled', 'auto_spelling', 'auto_nonsense', 'auto_duplicates'];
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
export async function queueCheckerRun(db, { actor } = {}) {
  await failStaleRuns(db);
  const { rows: [waiting] } = await db.query(`select id from checker_runs where status = 'queued' order by id limit 1`);
  if (waiting) return { runId: Number(waiting.id), already: true };
  const { rows: [r] } = await db.query(
    `insert into checker_runs (status, trigger, requested_by) values ('queued', 'dashboard', $1) returning id`, [actor || null]);
  await db.query(
    `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'queue_checker_run', 'checker', $2, '{}')`,
    [actor || null, String(r.id)]);
  return { runId: Number(r.id), already: false };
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
