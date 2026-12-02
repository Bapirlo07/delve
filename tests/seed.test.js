import { assert, assertEquals } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion } from '../engine/question-bank.js';
import { normalizeAnswer } from '../engine/normalize.js';

const SEED = new URL('../supabase/seed.sql', import.meta.url);

async function seeded() {
  const db = await createTestDb();
  await db.exec(await Deno.readTextFile(SEED));
  return db;
}

async function lookup(db, slug, typed) {
  const { rows } = await db.query(
    `select a.canonical from answer_aliases al
       join accepted_answers a on a.id = al.answer_id
       join questions q on q.id = al.question_id
      where q.slug = $1 and al.alias_norm = $2`, [slug, normalizeAnswer(typed)]);
  return rows[0]?.canonical ?? null;
}

Deno.test('seed.sql loads into a fresh database', async () => {
  const db = await seeded();
  const { rows: [c] } = await db.query(`
    select (select count(*) from questions)::int as questions,
           (select count(*) from questions where status = 'approved')::int as approved,
           (select count(*) from accepted_answers)::int as answers,
           (select count(*) from categories)::int as categories`);
  assert(c.questions >= 28, `expected the bank at least, got ${c.questions}`);
  assertEquals(c.approved, 28);
  assert(c.answers > 1000);
  assertEquals(c.categories, 8);
});

Deno.test('every approved seed question meets the approval rules', async () => {
  const db = await seeded();
  const { rows: thin } = await db.query(`select slug from questions where status = 'approved' and answer_diversity < 8`);
  assertEquals(thin, []);
  const { rows: twice } = await db.query(`select question_id, alias_norm from answer_aliases group by 1, 2 having count(*) > 1`);
  assertEquals(twice, []);
  const { rows: noSource } = await db.query(`select slug from questions q where not exists (select 1 from question_sources s where s.question_id = q.id)`);
  assertEquals(noSource, []);
});

Deno.test('seeded answers resolve through their aliases', async () => {
  const db = await seeded();
  assertEquals(await lookup(db, 'africa', 'Ivory Coast'), 'Ivory Coast');
  assertEquals(await lookup(db, 'africa', "côte d'ivoire"), 'Ivory Coast');
  assertEquals(await lookup(db, 'moons', 'the moon'), 'Moon');
  assertEquals(await lookup(db, 'bones', 'Shoulder blade'), 'Shoulder Blade');
  assertEquals(await lookup(db, 'bones', 'scapula'), 'Shoulder Blade');
  assertEquals(await lookup(db, 'africa', 'Atlantis'), null);
});

Deno.test('ids continue correctly after seeding', async () => {
  const db = await seeded();
  const r = await createQuestion(db, { text: 'Name a chess piece on the board', category: 'general-knowledge', answers: ['King', 'Queen', 'Rook'] });
  assertEquals(r.added, 3);
});
