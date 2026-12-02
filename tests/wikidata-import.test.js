import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { importCategory } from '../engine/wikidata-import.js';
import { getQuestion, setStatus, approveQuestion, QuestionBankError } from '../engine/question-bank.js';

const DEF = { key: 'planets', q: 'Name a planet in our solar system', category: 'science', where: '?item wdt:P31 wd:Q634.' };

function built(names, extra = {}) {
  const answers = names.map(([canonical, entityId, tier, aliases = []], i) => ({
    canonical, entityId, provisionalTier: tier, priorScore: 1000 - i, aliases: aliases.map(text => ({ text, kind: 'alias' })),
  }));
  return { answers, stats: { fetched: answers.length, kept: answers.length, dropped: [{ entityId: 'Q0', label: 'Q0', reason: 'no English label' }], folded: [] }, ...extra };
}

const PLANETS = [
  ['Mercury', 'Q308', 2], ['Venus', 'Q313', 1], ['Earth', 'Q2', 0, ['Terra']], ['Mars', 'Q111', 0],
  ['Jupiter', 'Q319', 0], ['Saturn', 'Q193', 0], ['Uranus', 'Q324', 2], ['Neptune', 'Q332', 2],
];

async function approved(db, id) {
  await approveQuestion(db, id);
  return getQuestion(db, id);
}

Deno.test('the first import creates a question that waits for review, with sources and entity ids', async () => {
  const db = await createTestDb();
  const r = await importCategory(db, DEF, built(PLANETS));
  assertEquals(r.created, true);
  assertEquals(r.slug, 'wd-planets');
  const q = await getQuestion(db, r.questionId);
  assertEquals(q.status, 'reviewing');
  assertEquals(q.answer_diversity, 8);
  assertEquals(q.answers.find(a => a.canonical === 'Earth').entity_id, 'Q2');
  assertEquals(q.answers.find(a => a.canonical === 'Earth').aliases.map(a => a.text), ['Terra']);
  assertEquals(q.sources[0].kind, 'wikidata');
  assert(q.sources[0].license.startsWith('CC0'));
  assertEquals(q.sources[0].details.dropped[0].reason, 'no English label');
});

Deno.test('importing the same data again changes nothing', async () => {
  const db = await createTestDb();
  await importCategory(db, DEF, built(PLANETS));
  const again = await importCategory(db, DEF, built(PLANETS));
  assertEquals(again.created, false);
  assertEquals(again.added, 0);
  assertEquals(again.merged, 8);
  assertEquals(again.missing, []);
  assertEquals((await db.query(`select count(*)::int n from question_review_queue`)).rows[0].n, 0);
});

Deno.test('while a question is in review, new answers are added directly and tiers refresh', async () => {
  const db = await createTestDb();
  const first = await importCategory(db, DEF, built(PLANETS));
  const next = PLANETS.map(p => (p[0] === 'Mercury' ? ['Mercury', 'Q308', 0] : p)).concat([['Pluto', 'Q339', 3]]);
  const r = await importCategory(db, DEF, built(next));
  assertEquals(r.added, 1);
  assertEquals(r.waitingReview, 0);
  const q = await getQuestion(db, first.questionId);
  assertEquals(q.answer_diversity, 9);
  assertEquals(q.answers.find(a => a.canonical === 'Mercury').provisional_tier, 0);
  assertEquals(q.sources.length, 2);
});

Deno.test('for an approved question, new answers stay switched off and go to review', async () => {
  const db = await createTestDb();
  const first = await importCategory(db, DEF, built(PLANETS));
  await approved(db, first.questionId);
  const r = await importCategory(db, DEF, built(PLANETS.concat([['Pluto', 'Q339', 3], ['Ceres', 'Q596', 3]])));
  assertEquals(r.added, 2);
  assertEquals(r.waitingReview, 2);
  const q = await getQuestion(db, first.questionId);
  assertEquals(q.status, 'approved');
  assertEquals(q.answer_diversity, 8);
  const pluto = q.answers.find(a => a.canonical === 'Pluto');
  assertEquals(pluto.active, false);
  const { rows: [item] } = await db.query(`select kind, status, payload from question_review_queue where question_id = $1`, [first.questionId]);
  assertEquals(item.kind, 'imported_answers');
  assertEquals(item.status, 'open');
  assertEquals(item.payload.new_answers.map(a => a.canonical).sort(), ['Ceres', 'Pluto']);
});

Deno.test('a renamed entity keeps its answer and the new name becomes an alias', async () => {
  const db = await createTestDb();
  const first = await importCategory(db, DEF, built(PLANETS));
  const renamed = PLANETS.map(p => (p[1] === 'Q2' ? ['Planet Earth', 'Q2', 0] : p));
  const r = await importCategory(db, DEF, built(renamed));
  assertEquals(r.added, 0);
  const q = await getQuestion(db, first.questionId);
  assertEquals(q.answer_diversity, 8);
  const earth = q.answers.find(a => a.entity_id === 'Q2');
  assertEquals(earth.canonical, 'Earth');
  assert(earth.aliases.some(a => a.text === 'Planet Earth'));
});

Deno.test('answers Wikidata stops returning are reported, never deleted', async () => {
  const db = await createTestDb();
  const first = await importCategory(db, DEF, built(PLANETS));
  await approved(db, first.questionId);
  const r = await importCategory(db, DEF, built(PLANETS.filter(p => p[0] !== 'Neptune')));
  assertEquals(r.missing.map(m => m.canonical), ['Neptune']);
  const q = await getQuestion(db, first.questionId);
  assertEquals(q.answers.find(a => a.canonical === 'Neptune').active, true);
  const { rows: [item] } = await db.query(`select payload from question_review_queue where question_id = $1`, [first.questionId]);
  assertEquals(item.payload.no_longer_returned.map(m => m.canonical), ['Neptune']);
});

Deno.test('a definition without a database category is refused', async () => {
  const db = await createTestDb();
  await assertRejects(() => importCategory(db, { key: 'x', q: 'Name a thing please' }, built(PLANETS)), QuestionBankError, 'no database category');
});

Deno.test('every shared category definition is complete and uses a real category', async () => {
  const { CATEGORIES } = await import('../engine/wikidata-categories.js');
  const db = await createTestDb();
  const slugs = new Set((await db.query('select slug from categories')).rows.map(r => r.slug));
  const keys = new Set();
  for (const c of CATEGORIES) {
    assert(/^[a-z0-9-]+$/.test(c.key), c.key);
    assert(!keys.has(c.key), `duplicate key ${c.key}`);
    keys.add(c.key);
    assert(slugs.has(c.category), `${c.key}: unknown category ${c.category}`);
    assert(c.q.length >= 8 && c.q.length <= 120, c.key);
    assert(/\?item/.test(c.where), c.key);
  }
});
