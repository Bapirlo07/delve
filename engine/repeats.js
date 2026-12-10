// Repeats the rules can't see. The rules (engine/question-bank.js, detectRelated) relate two
// questions by shared wording or shared answers, so "Name a soup" and "Name a sauce", or "Name an
// NBA team" and "Name an NHL team", pass as unrelated, and the daily could ask them on
// consecutive days. Here the AI (Gemini) reads the whole bank and names the pairs players would
// take for a repeat. They are stored as related questions (question_relations, source 'ai'):
//   same   kind 'duplicate': the same thing in other words
//   close  kind 'variant':   different things, but so alike that asking both soon feels repetitive
// The daily keeps related questions apart (engine/scheduler.js): never on one day, duplicates
// 'daily'.cooldown_days apart, variants 'daily'.variant_cooldown_days. A Raid never takes two
// related questions. Unlike the rules' duplicates, a pair the AI found never stops an approval:
// the AI can be wrong, and an editor has read both. A waiting question it calls the same as a
// live one says so in its checker verdict (engine/checker.js).
//
// Each question is compared once with the rest of the bank: when it's new, and again when its
// text or category changes (question_similarity_checks). A pair is judged when the later of its
// two questions is compared. The question checker runs this as its 'similar' part.

// The bank given to the AI at most, the new questions in one call, and calls in one run. A run
// that can't get to every new question leaves the rest for the next. The questions to compare
// always go in the bank; the others fill it up to its limit, the questions in play first.
export const SIMILAR_LIMITS = { bank: 2000, perCall: 150, calls: 4, pairs: 500 };
const KIND = { same: 'duplicate', close: 'variant' };
// How closely a pair is related, to compare with what the rules know of it.
const STRENGTH = { duplicate: 2, overlap: 2, variant: 1 };

export const SIMILAR_SCHEMA = {
  type: 'object',
  properties: {
    pairs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          a: { type: 'integer' },
          b: { type: 'integer' },
          kind: { type: 'string', enum: Object.keys(KIND) },
          reason: { type: 'string' },
        },
        required: ['a', 'b', 'kind'],
      },
    },
  },
  required: ['pairs'],
};

const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const pgArray = ids => `{${ids.join(',')}}`;

// What a question was compared as: its text and category. A short stable hash.
export function fingerprintOf(q) {
  const text = `${String(q.text).trim().toLowerCase()}|${q.category}`;
  let h1 = 2166136261, h2 = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ c, 2246822519);
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

// numbered: [{ n, text, category, isNew }]
export function similarPrompt(numbered) {
  return `Delve is a trivia game. Each prompt asks players to name ONE item from a set, for example "Name a country in Africa". Every day brings a daily challenge of seven prompts, and players notice when a prompt feels like a repeat of a recent one.

Below is every prompt in the question bank, numbered, with its category. The ones marked NEW haven't been compared with the others yet. Find the pairs, each with at least one NEW prompt, that players would take for a repeat:
- same: they ask for the same thing, or almost the same set, in other words. For example "Name a chemical element" and "Name an element on the periodic table", or "Name a car brand" and "Name a car manufacturer".
- close: they ask for different sets, but so alike that asking both within two weeks feels repetitive. For example "Name an NBA team" and "Name an NHL team", "Name a winner of the Nobel Prize in Physics" and "Name a winner of the Nobel Prize in Chemistry", or "Name a type of bread" and "Name a type of sandwich".
A shared category or a broad subject alone is not enough: "Name a river" and "Name a desert", or "Name a pope" and "Name a Roman emperor", are different prompts. Leave out any pair you aren't sure about.

Give each pair once, by the prompts' numbers (a and b), with its kind and a reason of a few words.

Prompts:
${numbered.map(q => `${q.n}. ${q.isNew ? 'NEW ' : ''}${JSON.stringify(q.text)} (${q.category})`).join('\n')}`;
}

// The pairs in the AI's reply that are about the prompts it was shown: two different prompts, at
// least one of them new, a known kind, each pair once (the first kind given wins). The AI's
// output is untrusted: anything else is dropped. Returns [{ a, b, kind, reason }] with a < b.
export function readPairs(json, numbered, { limit = SIMILAR_LIMITS.pairs } = {}) {
  const byN = new Map(numbered.map(q => [q.n, q]));
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(json?.pairs) ? json.pairs : []) {
    const x = byN.get(Number(p?.a)), y = byN.get(Number(p?.b));
    if (!x || !y || x.id === y.id || !(x.isNew || y.isNew) || !Object.hasOwn(KIND, p?.kind)) continue;
    const [a, b] = x.id < y.id ? [x.id, y.id] : [y.id, x.id];
    if (seen.has(`${a}|${b}`)) continue;
    seen.add(`${a}|${b}`);
    out.push({ a, b, kind: KIND[p.kind], reason: str(p.reason, 200) });
    if (out.length >= limit) break;
  }
  return out;
}

// Stores what the AI found for `chunk` (the questions it compared), in one transaction:
//   - what it said about them before goes, except pairs with a question compared earlier in this
//     same run (`done`), which that comparison just found
//   - a pair the rules already relate as closely, or more, isn't stored again
//   - each of them is marked compared, as it is now
function savePairs(db, chunk, pairs, { model, done }) {
  return db.transaction(async tx => {
    const ids = pgArray(chunk.map(q => q.id));
    await tx.query(
      `delete from question_relations where source = 'ai' and (question_id = any($1::uuid[]) or related_id = any($1::uuid[]))
          and not (question_id = any($2::uuid[]) or related_id = any($2::uuid[]))`, [ids, pgArray(done)]);
    const { rows: ruled } = await tx.query(
      `select question_id, related_id, kind from question_relations
        where source = 'rules' and (question_id = any($1::uuid[]) or related_id = any($1::uuid[]))`, [ids]);
    const known = new Map();
    for (const r of ruled) {
      const key = [r.question_id, r.related_id].sort().join('|');
      known.set(key, Math.max(known.get(key) || 0, STRENGTH[r.kind] || 0));
    }
    const kept = [];
    for (const p of pairs) {
      if ((known.get(`${p.a}|${p.b}`) || 0) >= STRENGTH[p.kind]) continue;
      await tx.query(
        `insert into question_relations (question_id, related_id, kind, source, note) values ($1, $2, $3, 'ai', $4)
         on conflict (question_id, related_id, source) do update set kind = excluded.kind, note = excluded.note`,
        [p.a, p.b, p.kind, p.reason || null]);
      kept.push(p);
    }
    for (const q of chunk) {
      await tx.query(
        `insert into question_similarity_checks (question_id, fingerprint, model, pairs, checked_at) values ($1, $2, $3, $4, now())
         on conflict (question_id) do update set fingerprint = excluded.fingerprint, model = excluded.model, pairs = excluded.pairs, checked_at = now()`,
        [q.id, q.fingerprint, model || null, kept.filter(p => p.a === q.id || p.b === q.id).length]);
    }
    return kept;
  });
}

// Compares the questions not compared yet (or changed since) with the whole bank: the questions
// waiting for approval and those in play. deps.gemini: { generateJson(prompt, schema, opts) }.
// Returns { compared, pairs, same, close, waiting, model, error }: waiting is how many are left
// for the next run, error why the AI couldn't be asked (those questions are tried next run).
export async function compareSimilar(db, deps = {}, { limits = SIMILAR_LIMITS } = {}) {
  const out = { compared: 0, pairs: 0, same: 0, close: 0, waiting: 0, model: null, error: null };
  const { rows: all } = await db.query(
    `select q.id, q.text, c.slug as category, s.fingerprint as compared
       from questions q join categories c on c.id = q.category_id
       left join question_similarity_checks s on s.question_id = q.id
      where q.status in ('pending', 'reviewing', 'approved', 'published')
      order by q.status in ('approved', 'published') desc, q.created_at, q.id`);
  for (const q of all) q.fingerprint = fingerprintOf(q);
  const fresh = all.filter(q => q.compared !== q.fingerprint);
  const todo = fresh.slice(0, Math.min(limits.perCall * limits.calls, limits.bank));
  out.waiting = fresh.length - todo.length;
  if (!todo.length) return out;
  if (!deps.gemini) return { ...out, waiting: fresh.length };
  const comparing = new Set(todo.map(q => q.id));
  let room = limits.bank - todo.length;
  const bank = all.filter(q => {
    if (comparing.has(q.id)) return true;
    if (room <= 0) return false;
    room--;
    return true;
  });
  const done = [];
  for (let i = 0; i < todo.length; i += limits.perCall) {
    const chunk = todo.slice(i, i + limits.perCall);
    const isNew = new Set(chunk.map(q => q.id));
    const numbered = bank.map((q, k) => ({ id: q.id, n: k + 1, text: q.text, category: q.category, isNew: isNew.has(q.id) }));
    let pairs;
    if (bank.length < 2) {
      pairs = []; // nothing to compare with yet
    } else {
      try {
        const r = await deps.gemini.generateJson(similarPrompt(numbered), SIMILAR_SCHEMA, { temperature: 0 });
        if (!Array.isArray(r?.json?.pairs)) throw new Error('the reply has no list of pairs');
        out.model = r.model || out.model;
        pairs = readPairs(r.json, numbered, { limit: limits.pairs });
      } catch (e) {
        // The rest wait for the next run, as they are.
        out.error = e.message || String(e);
        out.waiting += todo.length - i;
        break;
      }
    }
    const kept = await savePairs(db, chunk, pairs, { model: out.model, done });
    done.push(...chunk.map(q => q.id));
    out.compared += chunk.length;
    out.pairs += kept.length;
    out.same += kept.filter(p => p.kind === 'duplicate').length;
    out.close += kept.filter(p => p.kind === 'variant').length;
  }
  return out;
}
