// Admin dashboard actions and access rules, against a real (in-memory) Postgres.
import { assert, assertEquals } from '@std/assert';
import { createTestDb, makeUser } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';
import { submitAnswer } from '../engine/validate.js';
import { handleAdmin } from '../engine/admin-api.js';

const answers = (n, word = 'thing', tiers = [0, 1, 2, 3]) =>
  Array.from({ length: n }, (_, k) => ({ canonical: `${word} ${k}`, provisionalTier: tiers[k % tiers.length] }));

async function setup() {
  const db = await createTestDb();
  const admin = await makeUser(db, 'admin');
  const editor = await makeUser(db, 'editor');
  const player = await makeUser(db, 'player');
  const call = (who, action, fields = {}) => handleAdmin(db, who, { action, ...fields });
  const ok = async (who, action, fields) => {
    const r = await call(who, action, fields);
    if (r.status !== 200) throw new Error(`${action}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.result;
  };
  return { db, admin, editor, player, call, ok };
}

async function live(db, text, n = 20, word = text.split(' ').at(-1), category = 'science') {
  const q = await createQuestion(db, { text, category, answers: answers(n, word) });
  await setStatus(db, q.id, 'reviewing');
  await approveQuestion(db, q.id);
  return q.id;
}

Deno.test('players and strangers can use nothing; editors and admins get in', async () => {
  const s = await setup();
  for (const action of ['me', 'overview', 'listQuestions', 'exportQuestions', 'listReview', 'deleteQuestion', 'importDataset']) {
    const r = await s.call(s.player, action);
    assertEquals([action, r.status, r.body.error.code], [action, 403, 'forbidden']);
  }
  assertEquals((await s.call(crypto.randomUUID(), 'overview')).status, 403, 'a user with no profile is a player');
  assertEquals((await s.call(null, 'overview')).status, 401);
  assertEquals((await s.call(s.editor, 'nope')).body.error.code, 'unknown_action');
  assertEquals((await s.call(s.editor, 'constructor')).body.error.code, 'unknown_action');
  assertEquals((await s.ok(s.editor, 'me')).role, 'editor');
  assertEquals((await s.ok(s.admin, 'me')).role, 'admin');
});

Deno.test('editors can\'t delete, import or start AI batches; admins can', async () => {
  const s = await setup();
  const q = await createQuestion(s.db, { text: 'Name a test thing', category: 'science', answers: answers(3, 'x') });
  for (const [action, fields] of [['deleteQuestion', { id: q.id }], ['importDataset', { questions: [] }], ['queueBatch', {}]]) {
    const r = await s.call(s.editor, action, fields);
    assertEquals([action, r.status, r.body.error.code], [action, 403, 'admin_only']);
  }
  assertEquals((await s.ok(s.admin, 'deleteQuestion', { id: q.id })).deleted, true);
  const job = await s.ok(s.admin, 'queueBatch', { category: 'science', count: 5 });
  assert(job.jobId > 0);
  const jobs = await s.ok(s.editor, 'listJobs');
  assertEquals([jobs[0].status, jobs[0].category], ['queued', 'science']);
  assertEquals((await s.call(s.admin, 'queueBatch', { count: 50 })).body.error.message, 'Ask for 1 to 20 questions');
  assertEquals((await s.call(s.admin, 'queueBatch', { category: 'nope' })).body.error.message, 'Unknown category');
});

Deno.test('browse: search by text, filter by category, difficulty and status', async () => {
  const s = await setup();
  await live(s.db, 'Name a planet');
  await createQuestion(s.db, { text: 'Name a river in Europe', category: 'geography', difficulty: 3, answers: answers(3, 'river') });
  const all = await s.ok(s.editor, 'listQuestions');
  assertEquals(all.total, 2);
  assertEquals((await s.ok(s.editor, 'listQuestions', { search: 'PLANET' })).questions.map(q => q.text), ['Name a planet']);
  assertEquals((await s.ok(s.editor, 'listQuestions', { category: 'geography' })).total, 1);
  assertEquals((await s.ok(s.editor, 'listQuestions', { difficulty: 3 })).total, 1);
  assertEquals((await s.ok(s.editor, 'listQuestions', { status: 'approved' })).total, 1);
  assertEquals((await s.ok(s.editor, 'listQuestions', { status: 'bogus' })).total, 2, 'an unknown status filter is ignored');
});

Deno.test('the approval workflow: pending → reviewing → approved, with every step logged by who did it', async () => {
  const s = await setup();
  const q = await s.ok(s.editor, 'createQuestion', { text: 'Name a type of cloud', category: 'science', answers: answers(10, 'cloud').map(a => a.canonical) });
  assertEquals((await s.ok(s.editor, 'getQuestion', { id: q.id })).status, 'pending');
  const skip = await s.call(s.editor, 'setStatus', { id: q.id, status: 'published' });
  assertEquals([skip.status, skip.body.error.code], [409, 'invalid_transition']);
  await s.ok(s.editor, 'setStatus', { id: q.id, status: 'reviewing' });
  await s.ok(s.editor, 'setStatus', { id: q.id, status: 'approved' });
  // Changing the wording of a live question sends it back for review.
  const edit = await s.ok(s.editor, 'updateQuestion', { id: q.id, text: 'Name a kind of cloud' });
  assertEquals(edit.status, 'reviewing');
  const history = await s.ok(s.editor, 'questionHistory', { id: q.id });
  assertEquals(history.map(h => h.action).reverse(), ['create_question', 'set_status', 'set_status', 'update_question']);
  assert(history.every(h => h.actor_id === s.editor));
});

Deno.test('a move made from what the editor saw is refused if someone else moved the question since', async () => {
  const s = await setup();
  const q = await s.ok(s.editor, 'createQuestion', { text: 'Name a type of rock', category: 'science', answers: answers(10, 'rock').map(a => a.canonical) });
  // The editor's list says pending; meanwhile another editor takes it through to approved.
  await s.ok(s.editor, 'setStatus', { id: q.id, status: 'reviewing' });
  await s.ok(s.editor, 'setStatus', { id: q.id, status: 'approved' });
  const stale = await s.call(s.editor, 'setStatus', { id: q.id, status: 'reviewing', from: 'pending' });
  assertEquals([stale.status, stale.body.error.code], [409, 'status_changed']);
  assertEquals((await s.ok(s.editor, 'getQuestion', { id: q.id })).status, 'approved', 'the live question stays in play');
  // With the status it really has, the same move goes ahead.
  await s.ok(s.editor, 'setStatus', { id: q.id, status: 'reviewing', from: 'approved' });
  assertEquals((await s.ok(s.editor, 'getQuestion', { id: q.id })).status, 'reviewing');
  const bogus = await s.call(s.editor, 'setStatus', { id: q.id, status: 'approved', from: 'live' });
  assertEquals(bogus.body.error.code, 'invalid_status');
});

Deno.test('answers and aliases: add, alias, switch off', async () => {
  const s = await setup();
  const id = await live(s.db, 'Name a planet');
  const added = await s.ok(s.editor, 'addAnswers', { id, answers: ['Neptune'] });
  assertEquals(added.added, 1);
  const q = await s.ok(s.editor, 'getQuestion', { id });
  const nep = q.answers.find(a => a.canonical === 'Neptune');
  await s.ok(s.editor, 'addAlias', { answerId: nep.id, text: 'Neptun', kind: 'spelling' });
  const clash = await s.call(s.editor, 'addAlias', { answerId: q.answers[0].id, text: 'Neptun' });
  assertEquals([clash.status, clash.body.error.code], [409, 'alias_conflict']);
  await s.ok(s.editor, 'setAnswerActive', { answerId: nep.id, active: false });
  const after = await s.ok(s.editor, 'getQuestion', { id });
  assertEquals(after.answers.find(a => a.canonical === 'Neptune').active, false);
  assertEquals((await s.call(s.editor, 'addAlias', { answerId: 'x', text: 'y' })).status, 400);
});

Deno.test('question stats: plays, outcomes of daily and Raid answers, answer popularity by distinct player, common misses', async () => {
  const s = await setup();
  const id = await live(s.db, 'Name a planet');
  const say = (raw, p = crypto.randomUUID()) => submitAnswer(s.db, { questionId: id, playerId: p, context: 'practice', raw });
  const p1 = crypto.randomUUID();
  await say('planet 0', p1); await say('planet 0', p1); // the same player twice counts once
  await say('planet 0'); await say('planet 1');
  await say('pluto'); await say('pluto'); await say('pluto');
  // The outcomes count daily and Raid answers only: endless (practice) answers come again on
  // every pass through the bank.
  const { rows: [c] } = await s.db.query(`insert into daily_challenges (day) values ((now() at time zone 'utc')::date) returning id`);
  await s.db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, id]);
  const { lockDailyScoring } = await import('../engine/rarity.js');
  await lockDailyScoring(s.db, Number(c.id));
  const daily = raw => submitAnswer(s.db, { questionId: id, playerId: crypto.randomUUID(), context: 'daily', challengeId: Number(c.id), raw });
  await daily('planet 1'); await daily('');
  const st = await s.ok(s.editor, 'questionStats', { id });
  assertEquals([st.submissions, st.outcomes], [2, { correct: 1, timeout: 1 }]);
  assertEquals(st.answers[0].canonical, 'planet 0');
  assertEquals([st.answers[0].players, st.answers[1].players], [2, 2]);
  assertEquals(st.answersUsed, 2);
  assertEquals([st.unrecognised[0].normalized, st.unrecognised[0].players], ['pluto', 3]);
});

Deno.test('insights: repeated questions, live related pairs and low-quality flags with reasons', async () => {
  const s = await setup();
  const a = await live(s.db, 'Name a planet');
  const b = await live(s.db, 'Name a moon of Jupiter', 20, 'moon', 'nature');
  await s.db.query(`insert into question_relations (question_id, related_id, kind, similarity) values ($1, $2, 'overlap', 0.9)`, [a, b]);
  for (let i = 0; i < 3; i++) await s.db.query(`insert into question_usage (question_id, used_on, context) values ($1, current_date - $2::int, 'daily')`, [a, i]);
  const rep = await s.ok(s.editor, 'repetitive');
  assertEquals([rep.mostUsed[0].id, rep.mostUsed[0].uses], [a, 3]);
  assertEquals(rep.relatedLive[0].kind, 'overlap');

  const thin = await createQuestion(s.db, { text: 'Name a primary colour', category: 'general-knowledge', answers: answers(3, 'colour', [0]) });
  const low = await s.ok(s.editor, 'lowQuality');
  const flagged = low.find(q => q.id === thin.id);
  assertEquals(flagged.reasons.map(r => r.code), ['few_answers', 'flat_tiers']);
  assert(!low.some(q => q.id === a), 'a healthy question is not flagged');
});

Deno.test('generated questions: approve sends them live, reject removes them, each only once', async () => {
  const s = await setup();
  const q1 = await createQuestion(s.db, { text: 'Name a sea creature', category: 'nature', answers: answers(12, 'sea') });
  const q2 = await createQuestion(s.db, { text: 'Name a kind of bridge', category: 'general-knowledge', answers: answers(12, 'bridge') });
  const item = async qid => Number((await s.db.query(
    `insert into question_review_queue (kind, question_id, payload) values ('generated_question', $1, '{"warnings": []}') returning id`, [qid])).rows[0].id);
  const i1 = await item(q1.id), i2 = await item(q2.id);
  const open = await s.ok(s.editor, 'listReview', { kind: 'generated_question' });
  assertEquals(open.length, 2);
  await s.ok(s.editor, 'resolveGenerated', { itemId: i1, decision: 'approve' });
  await s.ok(s.editor, 'resolveGenerated', { itemId: i2, decision: 'reject' });
  assertEquals((await s.ok(s.editor, 'getQuestion', { id: q1.id })).status, 'approved');
  assertEquals((await s.ok(s.editor, 'getQuestion', { id: q2.id })).status, 'rejected');
  const again = await s.call(s.editor, 'resolveGenerated', { itemId: i1, decision: 'approve' });
  assertEquals([again.status, again.body.error.code], [409, 'already_resolved']);
  assertEquals((await s.ok(s.editor, 'listReview', { kind: 'generated_question' })).length, 0);
  assertEquals((await s.call(s.editor, 'resolveGenerated', { itemId: i2, decision: 'maybe' })).status, 400);
});

Deno.test('imported answers: only what the editor ticks goes live', async () => {
  const s = await setup();
  const id = await live(s.db, 'Name a planet');
  const { rows: added } = await s.db.query(
    `insert into accepted_answers (question_id, canonical, canonical_norm, provisional_tier, active, source_kind)
     values ($1, 'Vulcan', 'vulcan', 3, false, 'wikidata'), ($1, 'Nibiru', 'nibiru', 3, false, 'wikidata') returning id`, [id]);
  const { rows: [first] } = await s.db.query('select id, canonical, provisional_tier from accepted_answers where question_id = $1 order by id limit 1', [id]);
  const payload = {
    new_answers: added.map(r => ({ id: Number(r.id) })),
    proposed_aliases: [{ answer_id: Number(first.id), alias: 'First planet', kind: 'alias' }],
    proposed_tiers: [{ answer_id: Number(first.id), canonical: first.canonical, from: first.provisional_tier, to: 2 }],
  };
  const { rows: [it] } = await s.db.query(`insert into question_review_queue (kind, question_id, payload) values ('imported_answers', $1, $2) returning id`, [id, JSON.stringify(payload)]);
  const r = await s.ok(s.editor, 'resolveImported', { itemId: Number(it.id), activate: [Number(added[0].id)], aliases: [0], tiers: [{ answerId: Number(first.id), to: 2 }] });
  assertEquals([r.activated, r.aliases, r.tiers, r.changedMeanwhile], [1, 1, 1, []]);
  const q = await s.ok(s.editor, 'getQuestion', { id });
  assertEquals(q.answers.find(a => a.canonical === 'Vulcan').active, true);
  assertEquals(q.answers.find(a => a.canonical === 'Nibiru').active, false);
  assertEquals(q.answers.find(a => a.id === first.id).provisional_tier, 2);
  assert(q.answers.find(a => a.id === first.id).aliases.some(al => al.text === 'First planet'));
});

Deno.test('unrecognised answers can be accepted from the dashboard', async () => {
  const s = await setup();
  const id = await live(s.db, 'Name a planet');
  await submitAnswer(s.db, { questionId: id, playerId: crypto.randomUUID(), context: 'practice', raw: 'planet 00' });
  const [item] = await s.ok(s.editor, 'listReview', { kind: 'unrecognised_answer' });
  const q = await s.ok(s.editor, 'getQuestion', { id });
  const r = await s.ok(s.editor, 'acceptAsAlias', { itemId: item.id, answerId: q.answers.find(a => a.canonical === 'planet 0').id });
  assertEquals(r.regraded, 1);
});

Deno.test('datasets: each question is created for review with its source; bad ones are reported', async () => {
  const s = await setup();
  const data = [
    { text: 'Name a noble gas', category: 'science', difficulty: 2, answers: [{ canonical: 'Helium', tier: 0, aliases: ['He'] }, 'Neon', 'Argon', 'Krypton', 'Xenon', 'Radon', 'Oganesson', 'Argon'] },
    { text: 'Too', category: 'science', answers: ['x'] },
    { text: 'Name a thing in space', category: 'no-such-category', answers: ['star'] },
  ];
  const missing = await s.call(s.admin, 'importDataset', { questions: data });
  assertEquals(missing.body.error.code, 'no_source');
  const r = await s.ok(s.admin, 'importDataset', { questions: data, reference: 'https://example.org/gases.json', license: 'CC0' });
  assertEquals(r.created.length, 1);
  assertEquals(r.failed.map(f => f.index), [1, 2]);
  const q = await s.ok(s.editor, 'getQuestion', { id: r.created[0].id });
  assertEquals(q.status, 'reviewing');
  assertEquals(q.answers.length, 7, 'the repeated answer is merged');
  assertEquals([q.sources[0].kind, q.sources[0].license], ['import', 'CC0']);
  assert(q.answers.find(a => a.canonical === 'Helium').aliases.some(a => a.text === 'He'));
  assertEquals((await s.call(s.admin, 'importDataset', { questions: Array(501).fill(data[0]), reference: 'x' })).body.error.code, 'dataset_too_large');
});

Deno.test('export round-trips through import', async () => {
  const s = await setup();
  await live(s.db, 'Name a planet');
  const exported = await s.ok(s.editor, 'exportQuestions');
  assertEquals(exported.length, 1);
  const other = await setup();
  const r = await other.ok(other.admin, 'importDataset', { questions: exported, reference: 'export from another copy' });
  assertEquals(r.created.length, 1);
  const q = await other.ok(other.editor, 'getQuestion', { id: r.created[0].id });
  assertEquals(q.answers.length, 20);
  assertEquals(q.answers.filter(a => a.provisional_tier === 3).length, 5, 'tiers come across');
});

Deno.test('overview and activity log', async () => {
  const s = await setup();
  await live(s.db, 'Name a planet');
  await createQuestion(s.db, { text: 'Name a pending thing', category: 'science', answers: answers(2, 'p') });
  const o = await s.ok(s.editor, 'overview');
  assertEquals([o.questions.approved, o.questions.pending], [1, 1]);
  assert(o.categories.some(c => c.slug === 'science' && c.playable === 1 && c.total === 2));
  await s.ok(s.admin, 'queueBatch', {});
  const log = await s.ok(s.editor, 'listActions');
  assert(log.length >= 3);
});

Deno.test('an AI question decided on its own page leaves Review; a live one can\'t be rejected from there', async () => {
  const s = await setup();
  const q = await createQuestion(s.db, { text: 'Name a sea creature', category: 'nature', answers: answers(12, 'sea') });
  const { rows: [it] } = await s.db.query(`insert into question_review_queue (kind, question_id, payload) values ('generated_question', $1, '{}') returning id`, [q.id]);
  await s.ok(s.editor, 'setStatus', { id: q.id, status: 'reviewing' });
  assertEquals((await s.ok(s.editor, 'listReview', { kind: 'generated_question' })).length, 1, 'still waiting while in review');
  await s.ok(s.editor, 'setStatus', { id: q.id, status: 'approved' });
  assertEquals((await s.ok(s.editor, 'listReview', { kind: 'generated_question' })).length, 0);
  const { rows: [closed] } = await s.db.query('select status, resolved_by from question_review_queue where id = $1', [it.id]);
  assertEquals([closed.status, closed.resolved_by], ['accepted', s.editor]);

  // An item left open on a question that went live some other way: Reject refuses.
  const q2 = await createQuestion(s.db, { text: 'Name a kind of bridge', category: 'general-knowledge', answers: answers(12, 'bridge') });
  await s.db.query(`update questions set status = 'reviewing' where id = $1`, [q2.id]);
  await s.db.query(`update questions set status = 'approved' where id = $1`, [q2.id]);
  const { rows: [it2] } = await s.db.query(`insert into question_review_queue (kind, question_id, payload) values ('generated_question', $1, '{}') returning id`, [q2.id]);
  const r = await s.call(s.editor, 'resolveGenerated', { itemId: Number(it2.id), decision: 'reject' });
  assertEquals([r.status, r.body.error.code], [409, 'already_live']);
  assertEquals((await s.ok(s.editor, 'getQuestion', { id: q2.id })).status, 'approved');
  // Approving it just closes the item.
  await s.ok(s.editor, 'resolveGenerated', { itemId: Number(it2.id), decision: 'approve' });
  assertEquals((await s.ok(s.editor, 'listReview', { kind: 'generated_question' })).length, 0);
});

Deno.test('the correct rate leaves out timeouts and repeat attempts; practice doesn\'t count as "same answer"', async () => {
  const s = await setup();
  const id = await live(s.db, 'Name a planet');
  const { rows: [c] } = await s.db.query(`insert into daily_challenges (day) values ((now() at time zone 'utc')::date) returning id`);
  await s.db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, id]);
  const { lockDailyScoring } = await import('../engine/rarity.js');
  await lockDailyScoring(s.db, Number(c.id));
  const daily = (raw, p = crypto.randomUUID()) => submitAnswer(s.db, { questionId: id, playerId: p, context: 'daily', challengeId: Number(c.id), raw });
  const p = crypto.randomUUID();
  await daily('planet 0', p); await daily('planet 1', p); // the second is a duplicate
  await daily(''); await daily(''); // timeouts
  await daily('planet 2');
  const st = await s.ok(s.editor, 'questionStats', { id });
  assertEquals([st.correctRate, st.answered, st.submissions], [100, 2, 4]);
  for (let i = 0; i < 30; i++) await submitAnswer(s.db, { questionId: id, playerId: crypto.randomUUID(), context: 'practice', raw: 'planet 0' });
  // Practice (endless) answers change none of it.
  const again = await s.ok(s.editor, 'questionStats', { id });
  assertEquals([again.correctRate, again.answered, again.submissions], [100, 2, 4]);
  const low = await s.ok(s.editor, 'lowQuality', { minSubmissions: 2 });
  assert(!(low.find(q => q.id === id)?.reasons || []).some(r => r.code === 'one_answer'));
});

Deno.test('a question added without a source records none; spellings already there aren\'t counted as added', async () => {
  const s = await setup();
  const q = await s.ok(s.editor, 'createQuestion', { text: 'Name a type of cloud', category: 'science', answers: ['Cirrus', 'Cumulus'] });
  assertEquals((await s.ok(s.editor, 'getQuestion', { id: q.id })).sources, []);
  const withSource = await s.ok(s.editor, 'createQuestion', { text: 'Name a kind of rain', category: 'science', answers: ['Drizzle'], sourceReference: 'Met Office glossary' });
  assertEquals((await s.ok(s.editor, 'getQuestion', { id: withSource.id })).sources[0].reference, 'Met Office glossary');

  const id = await live(s.db, 'Name a planet');
  const { rows: [first] } = await s.db.query('select id, canonical from accepted_answers where question_id = $1 order by id limit 1', [id]);
  await s.ok(s.editor, 'addAlias', { answerId: Number(first.id), text: 'Old spelling' });
  const payload = { proposed_aliases: [{ answer_id: Number(first.id), alias: 'Old spelling' }, { answer_id: Number(first.id), alias: 'New spelling' }] };
  const { rows: [it] } = await s.db.query(`insert into question_review_queue (kind, question_id, payload) values ('imported_answers', $1, $2) returning id`, [id, JSON.stringify(payload)]);
  const r = await s.ok(s.editor, 'resolveImported', { itemId: Number(it.id), aliases: [0, 1] });
  assertEquals(r.aliases, 1);

  // Names for two answers, accepted together: one already belongs to the first answer, and one
  // is for an answer the question doesn't have.
  const { rows: [second] } = await s.db.query('select id from accepted_answers where question_id = $1 order by id offset 1 limit 1', [id]);
  const more = { proposed_aliases: [
    { answer_id: Number(second.id), alias: 'Second planet' }, { answer_id: Number(first.id), alias: 'First planet' },
    { answer_id: Number(second.id), alias: 'Old spelling' }, { answer_id: 987654321, alias: 'Nobody\'s name' }, { answer_id: Number(second.id), alias: 'Next planet', kind: 'spelling' },
  ] };
  const { rows: [it2] } = await s.db.query(`insert into question_review_queue (kind, question_id, payload) values ('imported_answers', $1, $2) returning id`, [id, JSON.stringify(more)]);
  const r2 = await s.ok(s.editor, 'resolveImported', { itemId: Number(it2.id), aliases: [0, 1, 2, 3, 4] });
  assertEquals([r2.aliases, r2.conflicts], [3, ['Old spelling']]);
  const { rows: names } = await s.db.query(`select answer_id, alias, kind::text as kind from answer_aliases where question_id = $1 and alias like '%planet' and kind <> 'canonical' order by id`, [id]);
  assertEquals(names.map(n => [Number(n.answer_id), n.alias, n.kind]), [
    [Number(second.id), 'Second planet', 'alias'], [Number(first.id), 'First planet', 'alias'], [Number(second.id), 'Next planet', 'spelling'],
  ]);
});

Deno.test('a tier change a newer import replaced is not applied, and the item stays open', async () => {
  const s = await setup();
  const id = await live(s.db, 'Name a planet');
  const { rows: [first] } = await s.db.query('select id, canonical, provisional_tier from accepted_answers where question_id = $1 order by id limit 1', [id]);
  const payload = { proposed_tiers: [{ answer_id: Number(first.id), canonical: first.canonical, from: first.provisional_tier, to: 3 }] };
  const { rows: [it] } = await s.db.query(`insert into question_review_queue (kind, question_id, payload) values ('imported_answers', $1, $2) returning id`, [id, JSON.stringify(payload)]);
  // The editor saw "→ Gold" (2), but the latest import now proposes Relic (3).
  const r = await s.ok(s.editor, 'resolveImported', { itemId: Number(it.id), tiers: [{ answerId: Number(first.id), to: 2 }] });
  assertEquals([r.tiers, r.changedMeanwhile.length], [0, 1]);
  const { rows: [a] } = await s.db.query('select provisional_tier from accepted_answers where id = $1', [first.id]);
  assertEquals(a.provisional_tier, first.provisional_tier);
  assertEquals((await s.ok(s.editor, 'listReview', { kind: 'imported_answers' })).length, 1);
});
