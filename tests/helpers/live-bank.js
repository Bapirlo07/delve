// A question bank the size of the live one, for measuring the nightly relations refresh
// (tests/relations-timeouts.test.js): the seed's real questions and answers, the real wordings of the
// Wikidata lists, and generated ones up to the live counts. Everything is worked out from fixed
// numbers, so it is the same bank every time.

import { CATEGORIES } from '../../engine/wikidata-categories.js';
import { normalizeAnswer, normalizeQuestionText } from '../../engine/normalize.js';

// What the Question bank backup Action counted on 20 Dec 2026.
export const LIVE_SIZE = Object.freeze({ questions: 289, answers: 19200, aliases: 43837 });

const PLACES = ['France', 'Japan', 'Brazil', 'Egypt', 'Canada', 'Italy', 'Kenya', 'India', 'Mexico', 'Norway', 'Spain', 'Australia', 'Germany', 'Peru', 'Turkey'];
const ABOUT = [p => `Name a city in ${p}`, p => `Name a famous person born in ${p}`, p => `Name a dish that comes from ${p}`, p => `Name a river that flows through ${p}`,
  p => `Name a football club based in ${p}`, p => `Name something ${p} is known for around the world`, p => `Name an animal that lives in the wild in ${p}`, p => `Name a company founded in ${p}`,
  p => `Name a film set in ${p}`, p => `Name a mountain or volcano in ${p}`];
const SYLLABLES = ['ka', 'ro', 'mi', 'ten', 'sol', 'va', 'dri', 'el', 'no', 'shu', 'bar', 'li', 'que', 'or', 'fen', 'tas'];

// The nth made-up name, two capitalised words, no two the same.
function madeUp(n) {
  const word = k => { let w = ''; for (let i = 0; i < 3; i++) { w += SYLLABLES[k % 16]; k = Math.floor(k / 16); } return w[0].toUpperCase() + w.slice(1); };
  return `${word(n * 7 + 1)} ${word(Math.floor(n / 512) * 11 + (n % 512))}`;
}

// Fills a database that has every migration. `exec(sql)` runs SQL of several statements. `size`
// can be a multiple of the live one. Returns the counts.
export async function liveBank(db, exec, size = LIVE_SIZE) {
  await db.query('truncate categories cascade');
  await exec(await Deno.readTextFile(new URL('../../supabase/seed.sql', import.meta.url)));
  const count = async () => (await db.query(`select (select count(*)::int from questions where status <> 'archived') as questions,
    (select count(*)::int from accepted_answers) as answers, (select count(*)::int from answer_aliases) as aliases`)).rows[0];
  const have = await count();
  const texts = new Set((await db.query('select text from questions')).rows.map(r => r.text));
  const known = (await db.query(`select distinct on (canonical_norm) canonical from accepted_answers order by canonical_norm, id`)).rows.map(r => r.canonical);
  const category = (await db.query('select id from categories order by id limit 1')).rows[0].id;

  // Wordings: the Wikidata lists' own, then generated ones, half of them naming a place that is an
  // answer elsewhere in the bank (relations of the kind 'reveals').
  const add = [];
  const want = size.questions - have.questions;
  const take = text => { if (add.length < want && !texts.has(text)) { texts.add(text); add.push(text); } };
  for (const c of CATEGORIES) take(c.q);
  for (let i = 0; add.length < want; i++) {
    if (i % 2) take(`Name a kind of ${madeUp(i).toLowerCase()}`);
    else take(ABOUT[(i / 2) % ABOUT.length](PLACES[Math.floor(i / 2 / ABOUT.length) % PLACES.length]) + (i >= 2 * ABOUT.length * PLACES.length ? ` (${i})` : ''));
  }

  // Answers: lists from about a fifth to four times the average length, together exactly the
  // count; one in five is an answer another question has too.
  const weights = add.map((_, i) => 0.2 + 3.8 * ((i * 37) % 100 / 100) ** 3);
  const total = weights.reduce((a, b) => a + b, 0);
  const answers = size.answers - have.answers;
  const extra = size.aliases - have.aliases - answers;
  const rows = [];
  let given = 0;
  let upTo = 0;
  add.forEach((_, i) => {
    upTo += weights[i];
    const last = i === add.length - 1 ? answers : Math.round(answers * upTo / total);
    for (let j = 0; given < last; given++, j++) {
      const name = given % 5 === 0 ? known[(given * 13 + i) % known.length] : madeUp(given);
      rows.push({ q: i, name });
    }
  });
  // A question may not have an answer twice: a repeat gets a made-up name instead.
  const seen = new Set();
  rows.forEach((r, n) => {
    let norm = normalizeAnswer(r.name);
    if (!norm || seen.has(`${r.q} ${norm}`)) { r.name = madeUp(n + 40_000); norm = normalizeAnswer(r.name); }
    seen.add(`${r.q} ${norm}`);
    r.norm = norm;
    // Its other spellings, as many as bring the bank to its count.
    r.forms = Array.from({ length: Math.floor((n + 1) * extra / answers) - Math.floor(n * extra / answers) }, (_, k) => `${r.name} ${SYLLABLES[k]}x${n}`);
  });

  // The diversity trigger counts a question's answers again for each one added; once is enough.
  await exec(`alter table accepted_answers disable trigger accepted_answers_diversity;
    create table live_bank (n int, data jsonb)`);
  const put = (n, data) => db.query('insert into live_bank values ($1, $2::text::jsonb)', [n, JSON.stringify(data)]);
  await put(0, add.map((text, i) => ({ i, text, norm: normalizeQuestionText(text) })));
  for (let i = 0; i < rows.length; i += 5000) await put(1, rows.slice(i, i + 5000));
  await exec(`insert into questions (slug, text, text_norm, category_id)
      select 'live-bank-' || (e->>'i'), e->>'text', e->>'norm', ${category} from live_bank, jsonb_array_elements(data) e where n = 0;
    insert into accepted_answers (question_id, canonical, canonical_norm, provisional_tier)
      select q.id, e->>'name', e->>'norm', 1 from live_bank, jsonb_array_elements(data) e join questions q on q.slug = 'live-bank-' || (e->>'q') where n = 1;
    insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind)
      select a.id, a.question_id, a.canonical, a.canonical_norm, 'canonical' from accepted_answers a join questions q on q.id = a.question_id where q.slug like 'live-bank-%';
    insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind)
      select a.id, a.question_id, f, lower(f), 'alias' from live_bank, jsonb_array_elements(data) e
        join questions q on q.slug = 'live-bank-' || (e->>'q') join accepted_answers a on a.question_id = q.id and a.canonical_norm = e->>'norm',
        jsonb_array_elements_text(e->'forms') f where n = 1;
    drop table live_bank;
    alter table accepted_answers enable trigger accepted_answers_diversity;
    analyze`);
  return await count();
}
