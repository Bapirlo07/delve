import { assert, assertEquals, assertRejects, assertExists } from '@std/assert';
import { createTestDb, asRole, makeUser } from './helpers/db.js';
import {
  createQuestion, updateQuestion, setStatus, approveQuestion, rejectQuestion, archiveQuestion, deleteQuestion,
  addAnswers, addAnswersTx, addAlias, setAnswerActive, getQuestion, listQuestions, exportQuestions, findRelated, QuestionBankError,
} from '../engine/question-bank.js';

const PLANETS = [
  { canonical: 'Mercury', provisionalTier: 2 },
  { canonical: 'Venus', provisionalTier: 1 },
  { canonical: 'Earth', provisionalTier: 0, aliases: ['Terra', { text: 'Tellus', kind: 'language' }] },
  { canonical: 'Mars', provisionalTier: 0 },
  { canonical: 'Jupiter', provisionalTier: 0 },
  { canonical: 'Saturn', provisionalTier: 0 },
  { canonical: 'Uranus', provisionalTier: 2 },
  { canonical: 'Neptune', provisionalTier: 2 },
];

async function planetQuestion(db, extra = {}) {
  return createQuestion(db, { text: 'Name a planet in our solar system', category: 'science', difficulty: 1, answers: PLANETS, ...extra }, { actor: null });
}

async function approve(db, id) {
  await setStatus(db, id, 'reviewing');
  return approveQuestion(db, id);
}

Deno.test('creating a question stores answers, aliases, source and an audit entry', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db, { slug: 'planets', source: { kind: 'manual', reference: 'test', license: 'CC0' } });
  assertEquals(r.added, 8);
  assertEquals(r.aliasesAdded, 2);
  assertEquals(r.conflicts, []);
  const q = await getQuestion(db, r.id);
  assertEquals(q.status, 'pending');
  assertEquals(q.category, 'science');
  assertEquals(q.answer_diversity, 8);
  assertEquals(q.sources[0].license, 'CC0');
  const earth = q.answers.find(a => a.canonical === 'Earth');
  assertEquals(earth.aliases.map(a => a.text).sort(), ['Tellus', 'Terra']);
  const log = await db.query(`select action from admin_actions where target_id = $1`, [r.id]);
  assertEquals(log.rows.map(x => x.action), ['create_question']);
});

Deno.test('creating rejects bad input', async () => {
  const db = await createTestDb();
  await assertRejects(() => createQuestion(db, { text: 'Too short', category: 'science', answers: [] }), QuestionBankError, 'at least one answer');
  await assertRejects(() => createQuestion(db, { text: 'Hi', category: 'science', answers: ['x'] }), QuestionBankError, '8 to 120');
  await assertRejects(() => createQuestion(db, { text: 'Name a planet please', category: 'astrology', answers: ['x'] }), QuestionBankError, 'Unknown category');
  await assertRejects(() => createQuestion(db, { text: 'Name a planet please', category: 'science', difficulty: 5, answers: ['x'] }), QuestionBankError, 'Difficulty');
  await planetQuestion(db, { slug: 'planets' });
  await assertRejects(() => planetQuestion(db, { slug: 'planets' }), QuestionBankError, 'already used');
});

Deno.test('one written form can never belong to two answers', async () => {
  const db = await createTestDb();
  const r = await createQuestion(db, {
    text: 'Name a country in Europe',
    category: 'geography',
    answers: [
      { canonical: 'United Kingdom', aliases: ['UK', 'U.K.', 'Britain'] },
      { canonical: 'Ukraine', aliases: ['UK'] },
      { canonical: 'Britain' },
    ],
  });
  assertEquals(r.added, 2);
  // "U.K." normalises to the same form as "UK", so it is not added twice.
  assertEquals(r.aliasesAdded, 2);
  assertEquals(r.conflicts.map(c => c.form).sort(), ['Britain', 'UK']);
  const forms = await db.query(`select alias_norm, count(*)::int n from answer_aliases where question_id = $1 group by alias_norm having count(*) > 1`, [r.id]);
  assertEquals(forms.rows, []);
});

Deno.test('importing answers again merges instead of duplicating', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  const again = await addAnswers(db, r.id, [
    { canonical: 'earth', aliases: ['Blue Planet'], entityId: 'Q2' },
    { canonical: 'MARS', aliases: ['Red Planet'] },
    { canonical: 'Pluto' },
  ], { source: { kind: 'wikidata', reference: 'https://query.wikidata.org/', license: 'CC0 1.0', attribution: 'Wikidata' } });
  assertEquals(again.added, 1);
  assertEquals(again.merged, 2);
  assertEquals(again.aliasesAdded, 2);
  const q = await getQuestion(db, r.id);
  assertEquals(q.answer_diversity, 9);
  assertEquals(q.answers.find(a => a.canonical === 'Earth').entity_id, 'Q2');
  assertEquals(q.sources.length, 1);
});

Deno.test('aliases can be added later, and conflicting ones are refused', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  const q = await getQuestion(db, r.id);
  const mars = q.answers.find(a => a.canonical === 'Mars');
  const venus = q.answers.find(a => a.canonical === 'Venus');
  assertEquals((await addAlias(db, mars.id, { text: 'The Red Planet', kind: 'alias' })).added, true);
  assertEquals((await addAlias(db, mars.id, 'red planet')).added, false);
  await assertRejects(() => addAlias(db, venus.id, 'Red Planet'), QuestionBankError, 'another answer');
});

Deno.test('removing an answer deactivates it and updates the answer count', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  const q = await getQuestion(db, r.id);
  await setAnswerActive(db, q.answers[0].id, false);
  assertEquals((await getQuestion(db, r.id)).answer_diversity, 7);
  await setAnswerActive(db, q.answers[0].id, true);
  assertEquals((await getQuestion(db, r.id)).answer_diversity, 8);
});

Deno.test('review workflow: pending → reviewing → approved → published', async () => {
  const db = await createTestDb();
  const admin = await makeUser(db, 'admin');
  const r = await planetQuestion(db);
  assertEquals((await setStatus(db, r.id, 'reviewing', { actor: admin })).to, 'reviewing');
  assertEquals((await approveQuestion(db, r.id, { actor: admin })).to, 'approved');
  let q = await getQuestion(db, r.id);
  assertExists(q.approved_at);
  assertEquals(q.approved_by, admin);
  await setStatus(db, r.id, 'published', { actor: admin });
  q = await getQuestion(db, r.id);
  assertEquals(q.status, 'published');
  assertExists(q.published_at);
  const log = await db.query(`select details->>'to' as to from admin_actions where action = 'set_status' and target_id = $1 order by id`, [r.id]);
  assertEquals(log.rows.map(x => x.to), ['reviewing', 'approved', 'published']);
});

Deno.test('skipping review or reviving a rejected question directly is refused', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  await assertRejects(() => approveQuestion(db, r.id), QuestionBankError, "Can't move a pending question to approved");
  await assertRejects(() => setStatus(db, r.id, 'published'), QuestionBankError, 'pending question to published');
  await rejectQuestion(db, r.id, { note: 'too easy' });
  await assertRejects(() => setStatus(db, r.id, 'approved'), QuestionBankError, 'rejected question');
  assertEquals((await setStatus(db, r.id, 'pending')).to, 'pending');
  // The database itself also refuses an invalid change, even bypassing the module.
  await assertRejects(() => db.query(`update questions set status = 'published' where id = $1`, [r.id]), Error, 'invalid status change');
});

Deno.test('a question with too few answers cannot be approved', async () => {
  const db = await createTestDb();
  const r = await createQuestion(db, { text: 'Name a primary colour of light', category: 'science', answers: ['Red', 'Green', 'Blue'] });
  await setStatus(db, r.id, 'reviewing');
  await assertRejects(() => approveQuestion(db, r.id), QuestionBankError, 'at least 8');
});

Deno.test('editing the wording of a playable question sends it back for review', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  await approve(db, r.id);
  const noop = await updateQuestion(db, r.id, { difficulty: 1 });
  assertEquals(noop.changed, {});
  const diff = await updateQuestion(db, r.id, { difficulty: 2 });
  assertEquals(diff.status, 'approved');
  const edited = await updateQuestion(db, r.id, { text: 'Name a planet that orbits the Sun' });
  assertEquals(edited.status, 'reviewing');
  assertEquals((await getQuestion(db, r.id)).text, 'Name a planet that orbits the Sun');
});

Deno.test('duplicate wording is detected and blocks approval', async () => {
  const db = await createTestDb();
  const a = await createQuestion(db, { text: 'Name a dog breed', category: 'nature', answers: dogs(10) });
  await approve(db, a.id);
  const b = await createQuestion(db, { text: 'Name any breed of dog', category: 'nature', answers: dogs(10, 5) });
  assertEquals(b.related[0].id, a.id);
  assertEquals(b.related[0].kind, 'duplicate');
  await setStatus(db, b.id, 'reviewing');
  await assertRejects(() => approveQuestion(db, b.id), QuestionBankError, 'Too similar');
  // An admin can still approve it deliberately.
  assertEquals((await approveQuestion(db, b.id, { force: true })).to, 'approved');
});

Deno.test('questions with the same answer set are flagged as overlapping', async () => {
  const db = await createTestDb();
  const a = await planetQuestion(db);
  const b = await createQuestion(db, { text: 'Name one of the eight major worlds orbiting the Sun', category: 'science', answers: PLANETS.map(p => p.canonical) });
  const rel = b.related.find(x => x.id === a.id);
  assertEquals(rel.kind, 'overlap');
  assertEquals(rel.answerOverlap, 1);
  // Unrelated questions are not flagged.
  const c = await createQuestion(db, { text: 'Name a musical instrument', category: 'general-knowledge', answers: ['Guitar', 'Piano', 'Violin'] });
  assertEquals(c.related, []);
  assertEquals((await findRelated(db, a.id)).map(x => x.id), [b.id]);
});

Deno.test('played questions cannot be deleted, only archived', async () => {
  const db = await createTestDb();
  const fresh = await planetQuestion(db);
  assertEquals((await deleteQuestion(db, fresh.id)).deleted, true);
  assertEquals(await getQuestion(db, fresh.id), null);

  const used = await planetQuestion(db);
  await db.query(`insert into question_usage (question_id, used_on, context) values ($1, current_date, 'practice')`, [used.id]);
  await assertRejects(() => deleteQuestion(db, used.id), QuestionBankError, 'Archive it instead');
  assertEquals((await archiveQuestion(db, used.id)).to, 'archived');
});

Deno.test('listing filters by text, category, difficulty and status', async () => {
  const db = await createTestDb();
  const p = await planetQuestion(db);
  await createQuestion(db, { text: 'Name a dog breed', category: 'nature', difficulty: 2, answers: dogs(9) });
  await createQuestion(db, { text: 'Name a programming language', category: 'computing', difficulty: 3, answers: ['Python', 'Rust'] });
  await approve(db, p.id);
  assertEquals((await listQuestions(db)).total, 3);
  assertEquals((await listQuestions(db, { search: 'PLANET' })).questions.map(q => q.text), ['Name a planet in our solar system']);
  assertEquals((await listQuestions(db, { category: 'computing' })).total, 1);
  assertEquals((await listQuestions(db, { difficulty: 2 })).total, 1);
  assertEquals((await listQuestions(db, { status: ['approved', 'published'] })).total, 1);
  const page = await listQuestions(db, { limit: 2, offset: 2 });
  assertEquals(page.total, 3);
  assertEquals(page.questions.length, 1);
});

Deno.test('export returns approved questions in tiered form', async () => {
  const db = await createTestDb();
  const p = await planetQuestion(db, { slug: 'planets' });
  await createQuestion(db, { text: 'Name a dog breed', category: 'nature', answers: dogs(9) });
  await approve(db, p.id);
  const out = await exportQuestions(db);
  assertEquals(out.length, 1);
  assertEquals(out[0].slug, 'planets');
  assertEquals(out[0].answers.length, 8);
  assertEquals(out[0].answers.find(a => a.canonical === 'Earth').aliases, ['Terra', 'Tellus']);
});

Deno.test('row-level security: anonymous players see published question text only, never answers', async () => {
  const db = await createTestDb();
  const p = await planetQuestion(db);
  await approve(db, p.id);
  await createQuestion(db, { text: 'Name a dog breed', category: 'nature', answers: dogs(9) });
  await asRole(db, 'anon', null, async () => {
    assertEquals((await db.query('select count(*)::int n from questions')).rows[0].n, 0);
    assertEquals((await db.query('select count(*)::int n from categories')).rows[0].n, 8);
    await assertRejects(() => db.query('select * from accepted_answers'), Error, 'permission denied');
    await assertRejects(() => db.query('select * from answer_aliases'), Error, 'permission denied');
  });
  await setStatus(db, p.id, 'published');
  await asRole(db, 'anon', null, async () => {
    assertEquals((await db.query('select text from questions')).rows.map(r => r.text), ['Name a planet in our solar system']);
    // No policy lets anonymous users write, so the update matches no rows.
    const upd = await db.query(`update questions set text = 'hacked question' where id = $1`, [p.id]);
    assertEquals(upd.affectedRows ?? 0, 0);
  });
  assertEquals((await getQuestion(db, p.id)).text, 'Name a planet in our solar system');
});

Deno.test('row-level security: players cannot manage questions, admins can', async () => {
  const db = await createTestDb();
  const player = await makeUser(db, 'player');
  const admin = await makeUser(db, 'admin');
  const p = await planetQuestion(db);
  await asRole(db, 'authenticated', player, async () => {
    assertEquals((await db.query('select count(*)::int n from accepted_answers')).rows[0].n, 0);
    const upd = await db.query(`update questions set difficulty = 3 where id = $1`, [p.id]);
    assertEquals(upd.affectedRows ?? 0, 0);
    await assertRejects(() => db.query(`insert into categories (slug, name) values ('cheats', 'Cheats')`), Error);
  });
  await asRole(db, 'authenticated', admin, async () => {
    assertEquals((await db.query('select count(*)::int n from accepted_answers')).rows[0].n, 8);
    await db.query(`insert into categories (slug, name) values ('mythology', 'Mythology')`);
  });
  assertEquals((await db.query(`select count(*)::int n from categories where slug = 'mythology'`)).rows[0].n, 1);
});

Deno.test('a question scheduled in a challenge cannot be deleted, only archived', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  const { rows: [c] } = await db.query(`insert into daily_challenges (day) values ('2027-01-01') returning id`);
  await db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, r.id]);
  await assertRejects(() => deleteQuestion(db, r.id), QuestionBankError, 'scheduled');
  assertEquals((await archiveQuestion(db, r.id)).to, 'archived');
});

Deno.test('a narrower question is a variant of a broader one and can still be approved', async () => {
  const db = await createTestDb();
  const broad = await createQuestion(db, { text: 'Name a colour', category: 'general-knowledge', answers: colours(20) });
  await approve(db, broad.id);
  const narrow = await createQuestion(db, { text: 'Name a colour of the rainbow', category: 'general-knowledge', answers: colours(8) });
  const rel = narrow.related.find(x => x.id === broad.id);
  assertEquals(rel.kind, 'variant');
  assertEquals(rel.subsetOverlap, 1);
  assertEquals(rel.answerOverlap, 0.4);
  await setStatus(db, narrow.id, 'reviewing');
  assertEquals((await approveQuestion(db, narrow.id)).to, 'approved');
});

Deno.test('the listing total is right on a page past the end, and bad paging input is tolerated', async () => {
  const db = await createTestDb();
  await planetQuestion(db);
  await createQuestion(db, { text: 'Name a dog breed', category: 'nature', answers: dogs(9) });
  const past = await listQuestions(db, { limit: 10, offset: 50 });
  assertEquals(past.total, 2);
  assertEquals(past.questions, []);
  const loose = await listQuestions(db, { limit: 'lots', offset: '1' });
  assertEquals(loose.total, 2);
  assertEquals(loose.questions.length, 1);
});

Deno.test('an over-long alias is refused with a clear error', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  const q = await getQuestion(db, r.id);
  await assertRejects(() => addAlias(db, q.answers[0].id, 'x'.repeat(81)), QuestionBankError, 'at most 80');
});

Deno.test('a form claimed by another answer in the meantime is reported, not thrown', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  const q = await getQuestion(db, r.id);
  const venus = q.answers.find(a => a.canonical === 'Venus');
  // Another writer claims "Morning Star" for Venus first.
  await db.query(`insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind) values ($1, $2, 'Morning Star', 'morning star', 'alias')`, [venus.id, r.id]);
  const rep = await addAnswers(db, r.id, [{ canonical: 'Mercury', aliases: ['Morning Star'] }]);
  assertEquals(rep.conflicts.map(c => c.form), ['Morning Star']);
});

// The same database, counting the queries sent to it, those inside transactions included.
function counting(db) {
  const seen = { n: 0 };
  const wrap = q => ({ query: (...args) => { seen.n++; return q.query(...args); } });
  return { ...wrap(db), transaction: fn => db.transaction(tx => fn(wrap(tx))), seen };
}

Deno.test('adding answers takes the same few queries however long the list is', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  const moons = n => Array.from({ length: n }, (_, i) => (
    { canonical: `Moon ${n} ${i}`, aliases: [`Satellite ${n} ${i}`], entityId: `Q${n}-${i}`, provisionalTier: i % 4, priorScore: 5000 - i }));
  const few = counting(db);
  await addAnswers(few, r.id, moons(3));
  const many = counting(db);
  const rep = await addAnswers(many, r.id, moons(300));
  assertEquals([rep.added, rep.merged, rep.aliasesAdded, rep.conflicts], [300, 0, 300, []]);
  assertEquals(many.seen.n, few.seen.n);
  // Stored in the order given, with what each was given.
  assertEquals(rep.addedAnswers.map(a => a.canonical), moons(300).map(a => a.canonical));
  assert(rep.addedAnswers.every((a, i, all) => i === 0 || a.id > all[i - 1].id));
  const q = await getQuestion(db, r.id);
  const last = q.answers.find(a => a.canonical === 'Moon 300 299');
  assertEquals([last.entity_id, last.provisional_tier, last.prior_score, last.aliases], ['Q300-299', 3, 4701, [{ text: 'Satellite 300 299', kind: 'alias' }]]);
  // Again: everything is already there, and nothing is written twice.
  const again = await addAnswers(db, r.id, moons(300));
  assertEquals([again.added, again.merged, again.aliasesAdded, again.conflicts], [0, 300, 0, []]);
  assertEquals((await getQuestion(db, r.id)).answer_diversity, 8 + 3 + 300);
});

Deno.test('answers that meet within one list are settled in the order given', async () => {
  const db = await createTestDb();
  const r = await createQuestion(db, {
    text: 'Name a big cat',
    category: 'nature',
    answers: [
      { canonical: 'Cougar', aliases: ['Puma', 'Mountain lion'] },
      { canonical: 'Puma' }, // already the cougar's name: left out whole
      { canonical: 'Leopard', aliases: ['Panther'] },
      { canonical: 'Jaguar', aliases: ['Panther', 'Onca'] }, // "Panther" stays with the leopard
      { canonical: 'cougar', aliases: ['Catamount'], entityId: 'Q35255' }, // the cougar again: merged into it
    ],
  });
  assertEquals([r.added, r.merged, r.aliasesAdded], [3, 1, 5]);
  const q = await getQuestion(db, r.id);
  const id = name => Number(q.answers.find(a => a.canonical === name).id);
  // The answers that own the forms were new in this same list.
  assertEquals(r.conflicts, [
    { form: 'Puma', ownedBy: id('Cougar'), attempted: 'Puma' },
    { form: 'Panther', ownedBy: id('Leopard'), attempted: 'Jaguar' },
  ]);
  assertEquals(q.answers.map(a => a.canonical), ['Cougar', 'Leopard', 'Jaguar']);
  const cougar = q.answers.find(a => a.canonical === 'Cougar');
  assertEquals([cougar.entity_id, cougar.aliases.map(a => a.text)], ['Q35255', ['Puma', 'Mountain lion', 'Catamount']]);
});

Deno.test('an answer someone else stores in the same moment is merged into theirs', async () => {
  const db = await createTestDb();
  const r = await planetQuestion(db);
  const venus = Number((await getQuestion(db, r.id)).answers.find(a => a.canonical === 'Venus').id);
  let pluto;
  const rep = await db.transaction(tx => {
    // Just before the new answers are written, another writer adds Pluto and two names.
    const racing = {
      query: async (sql, params) => {
        if (pluto == null && /^\s*insert into accepted_answers/.test(sql)) {
          pluto = Number((await tx.query(`insert into accepted_answers (question_id, canonical, canonical_norm) values ($1, 'Pluto', 'pluto') returning id`, [r.id])).rows[0].id);
          await tx.query(
            `insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind)
             values ($1, $3, 'Pluto', 'pluto', 'canonical'), ($1, $3, 'Ninth planet', 'ninth planet', 'alias'), ($2, $3, 'Evening Star', 'evening star', 'alias')`,
            [pluto, venus, r.id]);
        }
        return tx.query(sql, params);
      },
    };
    return addAnswersTx(racing, r.id, [
      { canonical: 'Pluto', aliases: ['Ninth planet', 'Evening Star', 'Dwarf planet'] },
      { canonical: 'Ceres' },
    ]);
  });
  assertEquals([rep.added, rep.merged, rep.aliasesAdded], [1, 1, 1]);
  assertEquals(rep.addedAnswers.map(a => a.canonical), ['Ceres']);
  assertEquals(rep.conflicts, [{ form: 'Evening Star', ownedBy: venus, attempted: 'Pluto' }]);
  const q = await getQuestion(db, r.id);
  assertEquals(q.answers.filter(a => a.canonical === 'Pluto').length, 1);
  assertEquals(q.answers.find(a => a.canonical === 'Pluto').aliases.map(a => a.text), ['Ninth planet', 'Dwarf planet']);
});

Deno.test('new accounts get a player profile and cannot promote themselves', async () => {
  const db = await createTestDb();
  const player = await makeUser(db, 'player');
  assertEquals((await db.query('select role from profiles where id = $1', [player])).rows[0].role, 'player');
  await asRole(db, 'authenticated', player, async () => {
    await db.query(`update profiles set display_name = 'Delver' where id = $1`, [player]);
    await assertRejects(() => db.query(`update profiles set role = 'admin' where id = $1`, [player]), Error, 'only admins');
  });
  const row = (await db.query('select role, display_name from profiles where id = $1', [player])).rows[0];
  assertEquals(row, { role: 'player', display_name: 'Delver' });
});

function colours(n) {
  const all = ['Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Indigo', 'Violet', 'Purple', 'Pink', 'Brown', 'Black', 'White', 'Grey', 'Gold', 'Silver', 'Teal', 'Navy', 'Maroon', 'Beige', 'Cyan'];
  return all.slice(0, n);
}

function dogs(n, offset = 0) {
  const all = ['Beagle', 'Poodle', 'Boxer', 'Pug', 'Husky', 'Dachshund', 'Rottweiler', 'Corgi', 'Dalmatian', 'Whippet', 'Akita', 'Basenji', 'Borzoi', 'Vizsla', 'Saluki'];
  return all.slice(offset, offset + n);
}
