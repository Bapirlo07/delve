// The question checker bot, against a real (in-memory) Postgres with a fake AI.
import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { createTestDb, makeUser } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion, getQuestion } from '../engine/question-bank.js';
import { submitAnswer } from '../engine/validate.js';
import { listReviewItems } from '../engine/review.js';
import { handleAdmin } from '../engine/admin-api.js';
import { createIndex } from '../engine/match.js';
import { runChecker, looksLikeNonsense, spellingOf, processCheckerRuns, tierProposals, CHECK_VERSION } from '../engine/checker.js';
import { QUERY_LIMIT } from '../engine/wikidata.js';
import { SIMILAR_SCHEMA } from '../engine/repeats.js';

const tiered = (names) => names.map((canonical, k) => ({ canonical, provisionalTier: k % 4 }));
const COUNTRIES = ['Australia', 'Austria', 'Brazil', 'Canada', 'Denmark', 'Egypt', 'France', 'Germany', 'Hungary', 'Iceland', 'Japan', 'Kenya'];

async function live(db, text, names, category = 'geography') {
  const q = await createQuestion(db, { text, category, answers: tiered(names) });
  await setStatus(db, q.id, 'reviewing');
  await approveQuestion(db, q.id);
  return q.id;
}
async function answerId(db, questionId, canonical) {
  const { rows: [r] } = await db.query('select id from accepted_answers where question_id = $1 and canonical = $2', [questionId, canonical]);
  return Number(r.id);
}
async function typed(db, questionId, text, occurrences = 1) {
  const norm = text.toLowerCase().trim();
  const { rows: [r] } = await db.query(
    `insert into question_review_queue (kind, question_id, normalized, sample_text, occurrences) values ('unrecognised_answer', $1, $2, $3, $4) returning id`,
    [questionId, norm, text, occurrences]);
  return Number(r.id);
}
// The same answer typed in practice by n different players, as the game would record it.
async function typedBy(db, questionId, text, n) {
  for (let i = 0; i < n; i++) await submitAnswer(db, { questionId, playerId: crypto.randomUUID(), context: 'practice', raw: text });
}
async function item(db, id) {
  const { rows: [r] } = await db.query('select status, resolved_by from question_review_queue where id = $1', [id]);
  return r;
}
async function check(db, type, id) {
  const { rows: [r] } = await db.query('select * from bot_checks where target_type = $1 and target_id = $2', [type, String(id)]);
  return r;
}
// A fake AI: answers each call with reply(prompt), and records the calls.
// The comparison of the bank for repeats (engine/repeats.js, tested in tests/repeats.test.js)
// finds nothing here and isn't recorded, so calls are the checker's own.
function fakeAi(reply) {
  const calls = [];
  return {
    calls,
    generateJson: async (prompt, schema) => {
      if (schema === SIMILAR_SCHEMA) return { model: 'gemini-test', json: { pairs: [] } };
      calls.push({ prompt, schema });
      return { model: 'gemini-test', json: reply(prompt, calls.length) };
    },
  };
}

// ---------------------------------------------------------------- rules
Deno.test('only text that is clearly no attempt counts as nonsense', () => {
  for (const s of ['asdf', 'qwerty', 'sdfghj', '!!!', '', 'aaaa', 'hahaha', 'lololol']) assert(looksLikeNonsense(s), s);
  for (const s of ['paris', 'oslo', 'brno', 'nyc', 'x', 'rhythm', 'kyrgyzstan', 'são paulo', 'tbilisi', 'ufo', 'chad', '1234', '1066', 'msnbc', 'crwth', 'nfl']) assert(!looksLikeNonsense(s), s);
});

Deno.test('a spelling must be close to exactly one known answer', () => {
  const index = createIndex([{ id: 1, display: 'Australia' }, { id: 2, display: 'Austria' }, { id: 3, display: 'Chad', active: true }, { id: 4, display: 'Paraguay', active: false }]);
  assertEquals(spellingOf(index, 'australa')?.id, 1);
  assertEquals(spellingOf(index, 'austrlia'), null, 'one letter from both Australia and Austria');
  assertEquals(spellingOf(index, 'chda'), null, 'too short to judge');
  assertEquals(spellingOf(index, 'paraguy'), null, 'the answer is still waiting for review');
  assertEquals(spellingOf(index, 'australia'), null, 'an exact match is not a misspelling');
  // Wider than the game's own rule: any first letter, since the AI must agree before it acts.
  assertEquals(spellingOf(index, 'ustralia')?.id, 1);
  assertEquals(spellingOf(index, 'oustralia')?.id, 1);
});

// ---------------------------------------------------------------- unrecognised answers
Deno.test('a spelling is accepted by itself only when the rule and a confident AI agree', async () => {
  const db = await createTestDb();
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  const aus = await answerId(db, q, 'Australia');
  const ger = await answerId(db, q, 'Germany');
  const sure = await typed(db, q, 'Australa', 3);       // rule: Australia; AI: Australia, high
  const unsure = await typed(db, q, 'Germny');          // rule: Germany;   AI: Germany, medium
  const disagree = await typed(db, q, 'Brazl');          // rule: Brazil;    AI: Germany (!)
  const fresh = await typed(db, q, 'Lesotho');           // AI: a missing answer
  const ai = fakeAi(() => ({ results: [
    { id: sure, verdict: 'spelling', answer_id: aus, confidence: 'high', reason: 'Missing i.' },
    { id: unsure, verdict: 'spelling', answer_id: ger, confidence: 'medium', reason: 'Probably Germany.' },
    { id: disagree, verdict: 'spelling', answer_id: ger, confidence: 'high', reason: 'Confused.' },
    { id: fresh, verdict: 'new_answer', answer_id: 0, confidence: 'high', reason: 'Lesotho is a country.' },
  ] }));
  const r = await runChecker(db, { gemini: ai }, { only: 'answers' });
  assertEquals([r.status, r.answers.checked, r.answers.autoAccepted], ['succeeded', 4, 1]);

  assertEquals((await item(db, sure)).status, 'accepted');
  const { rows: subs } = await db.query(`select 1 from answer_aliases where question_id = $1 and alias_norm = 'australa'`, [q]);
  assertEquals(subs.length, 1, 'added as a spelling');
  assertEquals((await check(db, 'answer', sure)).acted, 'accepted_spelling');

  for (const id of [unsure, disagree, fresh]) assertEquals((await item(db, id)).status, 'open', 'left for an editor');
  assertEquals((await check(db, 'answer', unsure)).verdict, 'spelling');
  assertEquals((await check(db, 'answer', unsure)).details.suggestedAnswer, 'Germany');
  assertEquals((await check(db, 'answer', fresh)).verdict, 'new_answer');
  assertStringIncludes(ai.calls[0].prompt, 'Name a country in the world');
  assertStringIncludes(ai.calls[0].prompt, '"Lesotho"');
});

Deno.test('a spelling the game already counted is checked like any other, and said to have been counted', async () => {
  const db = await createTestDb();
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  await typedBy(db, q, 'Germny', 2);
  await typedBy(db, q, 'Icland', 1);
  const { rows: items } = await db.query(`select id, sample_text, occurrences, payload from question_review_queue where question_id = $1 order by id`, [q]);
  assertEquals(items.map(i => [i.sample_text, i.occurrences, i.payload.reason]), [['Germny', 2, 'accepted_as_spelling'], ['Icland', 1, 'accepted_as_spelling']]);
  const [germny, icland] = items.map(i => Number(i.id));
  const ger = await answerId(db, q, 'Germany');
  const ai = fakeAi(() => ({ results: [
    { id: germny, verdict: 'spelling', answer_id: ger, confidence: 'high', reason: 'Missing a.' },
    { id: icland, verdict: 'wrong', answer_id: 0, confidence: 'high', reason: 'Not a country.' },
  ] }));
  const r = await runChecker(db, { gemini: ai }, { only: 'answers' });
  assertEquals([r.answers.checked, r.answers.autoAccepted], [2, 1]);
  // Agreed: kept as a spelling, so it is an exact match from now on.
  assertEquals((await item(db, germny)).status, 'accepted');
  const exact = await submitAnswer(db, { questionId: q, playerId: crypto.randomUUID(), context: 'practice', raw: 'germny' });
  assertEquals([exact.outcome, exact.matchedBy], ['correct', 'exact']);
  // Disputed: left for an editor, who is told the game counts it.
  assertEquals((await item(db, icland)).status, 'open');
  const c = await check(db, 'answer', icland);
  assertEquals([c.verdict, c.details.countedAs], ['wrong', 'Iceland']);
  assertStringIncludes(c.summary, 'The game now counts this as “Iceland”.');
});

Deno.test('a wrong first letter: the game doesn\'t count it, the checker adds it when a confident AI agrees', async () => {
  const db = await createTestDb();
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  await typedBy(db, q, 'Ustralia', 1);
  const [it] = await listReviewItems(db, { kind: 'unrecognised_answer' });
  assertEquals([it.sample_text, it.payload.reason], ['Ustralia', 'close_to_known_answer'], 'not counted by the game');
  const aus = await answerId(db, q, 'Australia');
  const ai = fakeAi(() => ({ results: [{ id: Number(it.id), verdict: 'spelling', answer_id: aus, confidence: 'high', reason: 'Missing its first letter.' }] }));
  const r = await runChecker(db, { gemini: ai }, { only: 'answers' });
  assertEquals(r.answers.autoAccepted, 1);
  assertEquals((await item(db, it.id)).status, 'accepted');
  const now = await submitAnswer(db, { questionId: q, playerId: crypto.randomUUID(), context: 'practice', raw: 'ustralia' });
  assertEquals([now.outcome, now.display, now.matchedBy], ['correct', 'Australia', 'exact']);
});

Deno.test('an answer to another question is never called a spelling by the rule, or added by itself', async () => {
  const db = await createTestDb();
  const nordic = await live(db, 'Name a Nordic country', ['Iceland', 'Norway', 'Sweden', 'Finland', 'Denmark', 'Greenland', 'Faroe Islands', 'Aland']);
  await live(db, 'Name a country in northern Europe', ['Ireland', 'United Kingdom', 'Sweden', 'Norway', 'Estonia', 'Latvia', 'Lithuania', 'Denmark']);
  const ireland = await typed(db, nordic, 'Ireland');
  const icland = await typed(db, nordic, 'Icland');
  // Without the AI: the rule alone.
  await runChecker(db, {}, { only: 'answers' });
  const c = await check(db, 'answer', ireland);
  assertEquals([c.verdict, c.details.near, c.details.suggestedAnswerId ?? null, c.details.elsewhere.answer], ['unsure', null, null, 'Iceland']);
  assertStringIncludes(c.summary, 'an answer to another question');
  assertEquals([(await check(db, 'answer', icland)).verdict, (await check(db, 'answer', icland)).details.suggestedAnswer], ['spelling', 'Iceland']);
  // With an AI that is sure it is a spelling: still not added by itself.
  const ice = await answerId(db, nordic, 'Iceland');
  const ai = fakeAi(() => ({ results: [
    { id: ireland, verdict: 'spelling', answer_id: ice, confidence: 'high', reason: 'One letter off.' },
    { id: icland, verdict: 'spelling', answer_id: ice, confidence: 'high', reason: 'Missing e.' },
  ] }));
  const r = await runChecker(db, { gemini: ai }, { only: 'answers' });
  assertEquals(r.answers.autoAccepted, 1);
  assertEquals([(await item(db, ireland)).status, (await item(db, icland)).status], ['open', 'accepted']);
  const after = await check(db, 'answer', ireland);
  assertEquals([after.verdict, after.details.suggestedAnswerId ?? null], ['unsure', null], 'not among the spellings accepted several at a time');
  assertStringIncludes(after.summary, 'it may be what the player meant');
});

Deno.test('keyboard mashing is rejected by itself; a confident AI can save a real answer from the rule', async () => {
  const db = await createTestDb();
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  const mash = await typed(db, q, 'asdfgh');
  const ai = fakeAi(() => ({ results: [{ id: mash, verdict: 'nonsense', answer_id: 0, confidence: 'high', reason: 'Random keys.' }] }));
  const r = await runChecker(db, { gemini: ai }, { only: 'answers' });
  assertEquals(r.answers.autoRejected, 1);
  assertEquals((await item(db, mash)).status, 'rejected');

  // Turned off: the verdict is still given, nothing is done.
  await db.query(`update scoring_config set value = value || '{"auto_nonsense": false}' where key = 'checker'`);
  const mash2 = await typed(db, q, 'qwerty');
  await runChecker(db, {}, { only: 'answers' });
  assertEquals((await item(db, mash2)).status, 'open');
  assertEquals((await check(db, 'answer', mash2)).verdict, 'nonsense');
});

Deno.test('the AI\'s answers are not trusted: unknown items and answers are dropped and retried later', async () => {
  const db = await createTestDb();
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  const other = await live(db, 'Name a planet of the solar system', ['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune'], 'science');
  const venus = await answerId(db, other, 'Venus');
  const a = await typed(db, q, 'Australa');
  const ai = fakeAi(() => ({ results: [
    { id: a, verdict: 'spelling', answer_id: venus, confidence: 'high', reason: 'Another question\'s answer.' },
    { id: 999999, verdict: 'wrong', confidence: 'high', reason: 'Not asked about.' },
  ] }));
  const r = await runChecker(db, { gemini: ai }, { only: 'answers' });
  assertEquals([r.answers.checked, r.answers.retried, r.answers.autoAccepted], [0, 1, 0]);
  const c = await check(db, 'answer', a);
  assertEquals([c.verdict, c.details.tries, c.fingerprint.endsWith('|rules')], ['spelling', 1, true], 'the rules still give a verdict, and it is asked again');
  assertEquals((await item(db, a)).status, 'open');

  // An AI failure (quota, outage) is reported and changes nothing: it doesn't use up a try.
  const broken = { generateJson: async () => { throw new Error('quota exceeded'); } };
  for (let i = 0; i < 4; i++) {
    const r2 = await runChecker(db, { gemini: broken }, { only: 'answers' });
    assertEquals(r2.status, 'partial');
    assertStringIncludes(r2.errors[0], 'quota exceeded');
  }
  assertEquals((await check(db, 'answer', a)).details.tries, 1);

  // A good reply that skips it does, up to three.
  const quiet = fakeAi(() => ({ results: [] }));
  await runChecker(db, { gemini: quiet }, { only: 'answers' });
  await runChecker(db, { gemini: quiet }, { only: 'answers' });
  const last = await check(db, 'answer', a);
  assertEquals([last.details.tries, last.fingerprint.endsWith('|final')], [3, true]);
  assertStringIncludes(last.summary, 'after 3 tries');
  await runChecker(db, { gemini: quiet }, { only: 'answers' });
  assertEquals(quiet.calls.length, 2, 'given up on after three tries');
});

Deno.test('what was checked without an AI key gets an AI check once there is one', async () => {
  const db = await createTestDb();
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  const a = await typed(db, q, 'Lesotho', 4);
  const waiting = await createQuestion(db, { text: 'Name a planet of the solar system', category: 'science', answers: tiered(['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune']) });
  await runChecker(db, {});
  assertEquals((await check(db, 'answer', a)).verdict, 'unsure');
  assertEquals((await check(db, 'question', waiting.id)).verdict, 'unsure');
  assertEquals((await runChecker(db, {})).answers.checked, 0, 'without a key, nothing is checked twice');

  const ai = fakeAi(prompt => prompt.includes('Typed answers')
    ? { results: [{ id: a, verdict: 'new_answer', answer_id: 0, confidence: 'high', reason: 'A country.' }] }
    : { results: [{ key: 'q1', verdict: 'approve', confidence: 'high', wrong_answers: [], missing_answers: [], reason: 'All correct.' }] });
  const r = await runChecker(db, { gemini: ai });
  assertEquals([r.answers.checked, r.questions.checked], [1, 1]);
  assertEquals((await check(db, 'answer', a)).verdict, 'new_answer');
  assertEquals((await check(db, 'question', waiting.id)).verdict, 'approve');
  await runChecker(db, { gemini: ai });
  assertEquals(ai.calls.length, 2, 'an AI verdict is final');
  await runChecker(db, {});
  assertEquals((await check(db, 'answer', a)).verdict, 'new_answer', 'a run without a key keeps the AI verdict');
});

Deno.test('questions the AI skips get the rules\' verdict and go after new ones', async () => {
  const db = await createTestDb();
  await db.query(`update scoring_config set value = value || '{"max_items": 1}' where key = 'checker'`);
  const first = await createQuestion(db, { text: 'Name a planet of the solar system', category: 'science', answers: tiered(['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune']) });
  const ai = fakeAi(() => ({ results: [] }));
  const r = await runChecker(db, { gemini: ai }, { only: 'questions' });
  assertEquals([r.questions.checked, r.questions.retried], [0, 1]);
  const c = await check(db, 'question', first.id);
  assertEquals([c.verdict, c.details.tries], ['unsure', 1]);
  assertStringIncludes(c.summary, 'tried again');
  const second = await createQuestion(db, { text: 'Name a noble gas element', category: 'science', answers: tiered(['Helium', 'Neon', 'Argon', 'Krypton', 'Xenon', 'Radon', 'Oganesson', 'Neon gas']) });
  await runChecker(db, { gemini: ai }, { only: 'questions' });
  assertStringIncludes(ai.calls[1].prompt, 'Name a noble gas element');
  assert(!ai.calls[1].prompt.includes('Name a planet'), 'the new question goes before the retry');
  assert(await check(db, 'question', second.id));
});

Deno.test('answers the AI skips are retried after new ones, so they can\'t take the whole budget', async () => {
  const db = await createTestDb();
  await db.query(`update scoring_config set value = value || '{"max_items": 1}' where key = 'checker'`);
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  const first = await typed(db, q, 'Lesotho', 9);
  const ai = fakeAi(() => ({ results: [] })); // never answers
  await runChecker(db, { gemini: ai }, { only: 'answers' });
  const second = await typed(db, q, 'Laos', 1);
  await runChecker(db, { gemini: ai }, { only: 'answers' });
  assertStringIncludes(ai.calls[1].prompt, `${second}: "Laos"`);
  assert(!ai.calls[1].prompt.includes('"Lesotho"'), 'the new answer goes before the retry');
  assertEquals((await check(db, 'answer', first)).details.tries, 1);
});

Deno.test('an answer an editor resolves while the checker runs doesn\'t stop the run', async () => {
  const db = await createTestDb();
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  const mash = await typed(db, q, 'asdfgh', 4);
  const other = await typed(db, q, 'Lesotho', 3);
  const gemini = {
    generateJson: async () => {
      // The editor rejects it from the dashboard at this very moment.
      await db.query(`update question_review_queue set status = 'rejected' where id = $1`, [mash]);
      return { model: 'gemini-test', json: { results: [
        { id: mash, verdict: 'nonsense', answer_id: 0, confidence: 'high', reason: 'Keys.' },
        { id: other, verdict: 'new_answer', answer_id: 0, confidence: 'high', reason: 'A country.' },
      ] } };
    },
  };
  const r = await runChecker(db, { gemini }, { only: 'answers' });
  assertEquals([r.status, r.answers.checked, r.answers.autoRejected], ['succeeded', 2, 0]);
  assertStringIncludes((await check(db, 'answer', mash)).details.actError, 'already');
  assertEquals((await check(db, 'answer', other)).verdict, 'new_answer');
});

Deno.test('without an AI key a near spelling is only suggested; nothing is checked twice', async () => {
  const db = await createTestDb();
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  const a = await typed(db, q, 'Australa');
  const r = await runChecker(db, {}, { only: 'answers' });
  assertEquals([r.ai, r.answers.checked, r.answers.autoAccepted], [false, 1, 0]);
  const c = await check(db, 'answer', a);
  assertEquals([c.verdict, c.confidence, c.details.suggestedAnswer, c.model], ['spelling', 'medium', 'Australia', null]);
  assertEquals((await item(db, a)).status, 'open');

  const ai = fakeAi(() => ({ results: [] }));
  assertEquals((await runChecker(db, {}, { only: 'answers' })).answers.checked, 0, 'same text, same answers: skipped');
  // New answers on the question make it worth another look.
  await db.query(`insert into accepted_answers (question_id, canonical, canonical_norm, provisional_tier) values ($1, 'Laos', 'laos', 3)`, [q]);
  await db.query(`insert into answer_aliases (question_id, answer_id, alias, alias_norm, kind) select $1, id, 'Laos', 'laos', 'canonical' from accepted_answers where question_id = $1 and canonical = 'Laos'`, [q]);
  await runChecker(db, { gemini: ai }, { only: 'answers' });
  assertEquals(ai.calls.length, 1);
});

// ---------------------------------------------------------------- questions waiting for approval
Deno.test('waiting questions get a verdict and are never approved; a duplicate of a live one is rejected', async () => {
  const db = await createTestDb();
  await live(db, 'Name a country in Europe', ['Austria', 'Belgium', 'Croatia', 'Denmark', 'Estonia', 'France', 'Germany', 'Hungary']);
  const dup = await createQuestion(db, { text: 'Name a country in Europe', category: 'geography', answers: tiered(['Austria', 'Belgium', 'Croatia', 'Denmark', 'Estonia', 'France', 'Germany', 'Hungary']) });
  const good = await createQuestion(db, { text: 'Name a planet of the solar system', category: 'science', answers: tiered(['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune']) });
  const thin = await createQuestion(db, { text: 'Name a primary colour of light', category: 'science', answers: [{ canonical: 'Red', provisionalTier: 0 }, { canonical: 'Green', provisionalTier: 0 }, { canonical: 'Blue', provisionalTier: 1 }] });
  const ai = fakeAi(prompt => {
    const key = name => (prompt.match(new RegExp(`Key (q\\d): "${name}`)) || [])[1];
    return { results: [
      { key: key('Name a planet'), verdict: 'fix', confidence: 'high', wrong_answers: ['Pluto', 'Earth'], doubtful_answers: [], missing_answers: ['Venus', 'Ceres'], tier_notes: 'Earth should be Copper', wording_notes: '', reason: 'Tiers are off.' },
      { key: key('Name a primary colour'), verdict: 'approve', confidence: 'high', wrong_answers: [], missing_answers: [], reason: 'Fine.' },
    ] };
  });
  const r = await runChecker(db, { gemini: ai }, { only: 'questions' });
  assertEquals([r.questions.checked, r.questions.autoRejected], [3, 1]);

  assertEquals((await getQuestion(db, dup.id)).status, 'rejected');
  assertEquals((await check(db, 'question', dup.id)).acted, 'rejected');
  assertEquals((await getQuestion(db, good.id)).status, 'pending', 'never approved by the bot');

  const g = await check(db, 'question', good.id);
  assertEquals(g.verdict, 'fix');
  assertEquals(g.details.ai.wrong, ['Earth'], 'only answers really on the question count as wrong');
  assertEquals(g.details.ai.missing, ['Ceres'], 'answers it already has are not missing');
  const t = await check(db, 'question', thin.id);
  assertEquals(t.verdict, 'fix', 'the AI said approve, but it has too few answers');
  assert(t.details.rules.some(x => x.includes('Only 3 answers')));
  assertEquals(ai.calls.length, 1, 'both questions in one AI call');

  // A duplicate with more answers than the live question may be meant to replace it: an editor decides.
  const richer = await createQuestion(db, { text: 'Name a country in Europe', category: 'geography', answers: tiered(['Austria', 'Belgium', 'Croatia', 'Denmark', 'Estonia', 'France', 'Germany', 'Hungary', 'Ireland', 'Latvia', 'Malta']) });
  const ai2 = fakeAi(() => ({ results: [{ key: 'q1', verdict: 'approve', confidence: 'high', wrong_answers: [], missing_answers: [], reason: 'Fine.' }] }));
  const r2 = await runChecker(db, { gemini: ai2 }, { only: 'questions' });
  assertEquals(r2.questions.autoRejected, 0);
  assertEquals((await getQuestion(db, richer.id)).status, 'pending');
  const rc = await check(db, 'question', richer.id);
  assertEquals([rc.verdict, rc.acted], ['fix', null]);
  assert(rc.details.rules.some(x => x.includes('which has 8 answers; this one has 11')));

  assertEquals((await runChecker(db, { gemini: ai }, { only: 'questions' })).questions.checked, 0, 'unchanged questions are skipped');
});

// ---------------------------------------------------------------- live question health
Deno.test('a correct answer players keep typing is reported once; dismissing it keeps it quiet', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  await typedBy(db, q, 'Lesotho', 6);
  await typedBy(db, q, 'Laos', 3);
  // One player typing it again and again is still one player.
  const keen = crypto.randomUUID();
  for (let i = 0; i < 6; i++) await submitAnswer(db, { questionId: q, playerId: keen, context: 'practice', raw: 'Vanuatu' });
  await typedBy(db, q, 'Vanuatu', 2);
  const r = await runChecker(db, {}, { only: 'health' });
  assertEquals([r.health.flagged, r.health.reported], [1, 1]);
  const [report] = await listReviewItems(db, { kind: 'reported_question' });
  assertEquals(report.question_id, q);
  assertEquals(report.payload.reasons.length, 1);
  assertStringIncludes(report.payload.reasons[0].text, '“Lesotho” was typed by 6 players');
  assertEquals(report.bot.verdict, 'needs_work');

  assertEquals((await runChecker(db, {}, { only: 'health' })).health.reported, 0, 'not raised twice');
  assertEquals((await listReviewItems(db, { kind: 'reported_question' })).length, 1);

  const res = await handleAdmin(db, editor, { action: 'resolveReported', itemId: report.id, decision: 'dismiss' });
  assertEquals(res.status, 200);
  await runChecker(db, {}, { only: 'health' });
  assertEquals((await listReviewItems(db, { kind: 'reported_question' })).length, 0, 'a dismissed report is not raised again');

  // A problem that goes away for a run and comes back is still the one the editor dismissed.
  await db.query(`update question_review_queue set status = 'rejected' where kind = 'unrecognised_answer' and question_id = $1 and sample_text = 'Lesotho'`, [q]);
  assertEquals((await runChecker(db, {}, { only: 'health' })).health.cleared, 1);
  await db.query(`update question_review_queue set status = 'open' where kind = 'unrecognised_answer' and question_id = $1 and sample_text = 'Lesotho'`, [q]);
  assertEquals((await runChecker(db, {}, { only: 'health' })).health.reported, 0, 'not raised again');

  // A different answer players keep missing is a new report.
  await typedBy(db, q, 'Eswatini', 5);
  assertEquals((await runChecker(db, {}, { only: 'health' })).health.reported, 1);
  const [again] = await listReviewItems(db, { kind: 'reported_question' });
  assert(again.payload.reasons.some(x => x.text.includes('Eswatini')));
  await handleAdmin(db, editor, { action: 'resolveReported', itemId: again.id, decision: 'dismiss' });

  // The answers get dealt with: the question is fine again.
  await db.query(`update question_review_queue set status = 'rejected' where kind = 'unrecognised_answer' and question_id = $1`, [q]);
  const r2 = await runChecker(db, {}, { only: 'health' });
  assertEquals(r2.health.cleared, 1);
  assertEquals((await check(db, 'health', q)).verdict, 'healthy');
});

Deno.test('sending a reported question back for review takes it out of play', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  await typedBy(db, q, 'Lesotho', 6);
  await runChecker(db, {}, { only: 'health' });
  const [report] = await listReviewItems(db, { kind: 'reported_question' });
  const page = await handleAdmin(db, editor, { action: 'getQuestion', id: q });
  assertEquals(page.body.result.bot.health.verdict, 'needs_work');

  // Not while it's in today's daily challenge: players would get an error when they reach it.
  const { rows: [c] } = await db.query(`insert into daily_challenges (day) values ((now() at time zone 'utc')::date) returning id`);
  await db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, q]);
  const blocked = await handleAdmin(db, editor, { action: 'resolveReported', itemId: report.id, decision: 'review' });
  assertEquals([blocked.status, blocked.body.error.code], [409, 'scheduled']);
  assertEquals((await getQuestion(db, q)).status, 'approved');
  assertEquals((await listReviewItems(db, { kind: 'reported_question' })).length, 1, 'the report stays open');

  await db.query(`update daily_challenges set status = 'closed' where id = $1`, [c.id]);

  // Nor while a Raid in progress has it still to come.
  const { rows: [room] } = await db.query(`insert into raid_rooms (code, host_id, status) values ('KQTR', $1, 'playing') returning id`, [crypto.randomUUID()]);
  await db.query(`insert into raid_room_questions (room_id, position, question_id) values ($1, 3, $2)`, [room.id, q]);
  const inRaid = await handleAdmin(db, editor, { action: 'resolveReported', itemId: report.id, decision: 'review' });
  assertEquals([inRaid.status, inRaid.body.error.code], [409, 'scheduled']);
  assertStringIncludes(inRaid.body.error.message, 'Raid');
  // A Raid everyone walked away from doesn't count, even before anything marks it closed.
  await db.query(`update raid_rooms set updated_at = now() - interval '1 hour' where id = $1`, [room.id]);
  const res = await handleAdmin(db, editor, { action: 'resolveReported', itemId: report.id, decision: 'review' });
  assertEquals(res.status, 200);
  assertEquals((await getQuestion(db, q)).status, 'reviewing');
  const again = await handleAdmin(db, editor, { action: 'resolveReported', itemId: report.id, decision: 'review' });
  assertEquals(again.status, 409);

  // Out of play it isn't "fine again"; it just loses its health verdict until it's back.
  const r = await runChecker(db, {}, { only: 'health' });
  assertEquals(r.health.cleared, 0);
  assertEquals(await check(db, 'health', q), undefined);
});

Deno.test('a report on a new problem remembers the one the editor dismissed before', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  await typedBy(db, q, 'Lesotho', 5);
  await runChecker(db, {}, { only: 'health' });
  const [first] = await listReviewItems(db, { kind: 'reported_question' });
  await handleAdmin(db, editor, { action: 'resolveReported', itemId: first.id, decision: 'dismiss' });

  await typedBy(db, q, 'Eswatini', 5);
  assertEquals((await runChecker(db, {}, { only: 'health' })).health.reported, 1);
  assertEquals((await check(db, 'health', q)).details.dismissed, 'missed_answer:lesotho');

  // Eswatini gets dealt with; the bot closes that report. Lesotho alone was dismissed already.
  await db.query(`update question_review_queue set status = 'accepted' where kind = 'unrecognised_answer' and question_id = $1 and sample_text = 'Eswatini'`, [q]);
  await db.query(`update player_submissions set outcome = 'correct' where question_id = $1 and normalized = 'eswatini'`, [q]);
  await runChecker(db, {}, { only: 'health' });
  assertEquals((await listReviewItems(db, { kind: 'reported_question' })).length, 0);
  assertEquals((await runChecker(db, {}, { only: 'health' })).health.reported, 0, 'the dismissed report is not raised again');
});

Deno.test('a backlog of checked answers nobody resolved doesn\'t hide new ones', async () => {
  const db = await createTestDb();
  await db.query(`update scoring_config set value = value || '{"max_items": 1}' where key = 'checker'`);
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  // 500 answers already given a final verdict, each typed more often than the new one.
  await db.query(
    `insert into question_review_queue (kind, question_id, normalized, sample_text, occurrences)
     select 'unrecognised_answer', $1, 'old answer ' || n, 'Old answer ' || n, 9 from generate_series(1, 500) n`, [q]);
  await db.query(
    `insert into bot_checks (target_type, target_id, fingerprint, verdict, summary)
     select 'answer', id::text, 'old|final', 'wrong', '' from question_review_queue where kind = 'unrecognised_answer'`);
  const fresh = await typed(db, q, 'Lesotho', 1);
  await runChecker(db, {}, { only: 'answers' });
  assert(await check(db, 'answer', fresh), 'the new answer is read first and checked');
});

// ---------------------------------------------------------------- the run
Deno.test('turned off, the checker does nothing; every run is logged', async () => {
  const db = await createTestDb();
  const q = await live(db, 'Name a country in the world', COUNTRIES);
  const mash = await typed(db, q, 'asdf');
  await db.query(`update scoring_config set value = value || '{"enabled": false}' where key = 'checker'`);
  assertEquals((await runChecker(db, {})).status, 'skipped');
  assertEquals((await item(db, mash)).status, 'open');

  await db.query(`update scoring_config set value = value || '{"enabled": true}' where key = 'checker'`);
  const r = await runChecker(db, {});
  assertEquals(r.status, 'succeeded');
  const { rows } = await db.query(`select details from admin_actions where action = 'checker_run'`);
  assertEquals(rows.length, 1);
  assertEquals(rows[0].details.answers.autoRejected, 1);
  const [it] = await listReviewItems(db, { kind: 'unrecognised_answer', status: 'rejected' });
  assertEquals(it.bot.acted, 'rejected');
});

// ---------------------------------------------------------------- the dashboard's Checker page
Deno.test('a run asked for from the dashboard waits for the Action; one waiting run is enough', async () => {
  const db = await createTestDb();
  const admin = await makeUser(db, 'admin');
  const editor = await makeUser(db, 'editor');
  assertEquals((await handleAdmin(db, editor, { action: 'queueCheckerRun' })).status, 403, 'only full admins start runs');
  const a = await handleAdmin(db, admin, { action: 'queueCheckerRun' });
  const b = await handleAdmin(db, admin, { action: 'queueCheckerRun' });
  assertEquals([a.body.result.already, b.body.result.already, b.body.result.runId], [false, true, a.body.result.runId]);
  assert((await handleAdmin(db, editor, { action: 'checkerOverview' })).body.result.queued);

  const r = await processCheckerRuns(db, {}, { queuedOnly: true });
  assertEquals([r.status, r.runIds], ['succeeded', [a.body.result.runId]]);
  assertEquals(await processCheckerRuns(db, {}, { queuedOnly: true }), null, 'the hourly look finds nothing to do');

  const scheduled = await processCheckerRuns(db, {});
  assertEquals(scheduled.status, 'succeeded');
  const o = (await handleAdmin(db, editor, { action: 'checkerOverview' })).body.result;
  assertEquals(o.queued, false);
  assertEquals(o.runs.map(x => [x.trigger, x.status]), [['schedule', 'succeeded'], ['dashboard', 'succeeded']]);
  assertEquals(o.runs[1].result.status, 'succeeded');
});

Deno.test('admins change the checker settings within limits; other settings are kept', async () => {
  const db = await createTestDb();
  const admin = await makeUser(db, 'admin');
  const editor = await makeUser(db, 'editor');
  assertEquals((await handleAdmin(db, editor, { action: 'setCheckerConfig', config: { enabled: false } })).status, 403);
  const bad = await handleAdmin(db, admin, { action: 'setCheckerConfig', config: { max_items: 5000 } });
  assertEquals([bad.status, bad.body.error.code], [400, 'bad_request']);
  const ok = await handleAdmin(db, admin, { action: 'setCheckerConfig', config: { auto_nonsense: false, max_items: 10, sneaky: 'x', enabled: 'yes' } });
  assertEquals(ok.status, 200);
  const c = ok.body.result;
  assertEquals([c.auto_nonsense, c.max_items, c.enabled, c.auto_spelling, c.sneaky], [false, 10, true, true, undefined]);
  const { rows } = await db.query(`select details from admin_actions where action = 'set_checker_config'`);
  assertEquals(rows[0].details, { auto_nonsense: false, max_items: 10 });
});

Deno.test('what the checker rejected by itself can be undone, and it won\'t do it again', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  const q = await live(db, 'Name a country in Europe', ['Austria', 'Belgium', 'Croatia', 'Denmark', 'Estonia', 'France', 'Germany', 'Hungary']);
  const mash = await typed(db, q, 'asdfgh', 3);
  const dup = await createQuestion(db, { text: 'Name a country in Europe', category: 'geography', answers: tiered(['Austria', 'Belgium', 'Croatia']) });
  // It came from an AI batch, so it also has an AI review item.
  await db.query(`insert into question_review_queue (kind, question_id, payload) values ('generated_question', $1, '{}')`, [dup.id]);
  await runChecker(db, {});
  assertEquals((await listReviewItems(db, { kind: 'generated_question' })).length, 0, 'rejecting it closed its review item');
  assertEquals((await item(db, mash)).status, 'rejected');
  assertEquals((await getQuestion(db, dup.id)).status, 'rejected');

  const o = (await handleAdmin(db, editor, { action: 'checkerOverview' })).body.result;
  assertEquals(o.acted.map(a => [a.target_type, a.acted]).sort(), [['answer', 'rejected'], ['question', 'rejected']]);

  const u1 = await handleAdmin(db, editor, { action: 'undoChecker', type: 'answer', id: mash });
  const u2 = await handleAdmin(db, editor, { action: 'undoChecker', type: 'question', id: dup.id });
  assertEquals([u1.status, u2.status], [200, 200]);
  assertEquals((await item(db, mash)).status, 'open');
  assertEquals((await getQuestion(db, dup.id)).status, 'pending');
  assertEquals((await listReviewItems(db, { kind: 'generated_question' })).length, 1, 'back in Review\'s AI tab');
  assertEquals((await handleAdmin(db, editor, { action: 'undoChecker', type: 'answer', id: mash })).status, 409, 'only once');

  const r = await runChecker(db, {});
  assertEquals([r.answers.autoRejected, r.questions.autoRejected], [0, 0], 'the checker leaves them to the editor now');
  assertEquals((await item(db, mash)).status, 'open');
  const after = (await handleAdmin(db, editor, { action: 'checkerOverview' })).body.result;
  assert(after.acted.every(a => a.acted === 'undone'));
  assertEquals(after.waiting.answers, { nonsense: 1 });
});

Deno.test('undo never reverses an editor\'s own rejection', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  await live(db, 'Name a country in Europe', ['Austria', 'Belgium', 'Croatia', 'Denmark', 'Estonia', 'France', 'Germany', 'Hungary']);
  const dup = await createQuestion(db, { text: 'Name a country in Europe', category: 'geography', answers: tiered(['Austria', 'Belgium', 'Croatia']) });
  await runChecker(db, {});
  // The editor reopens it, looks, and rejects it again themselves.
  await setStatus(db, dup.id, 'pending', { actor: editor });
  await setStatus(db, dup.id, 'rejected', { actor: editor });
  const r = await handleAdmin(db, editor, { action: 'undoChecker', type: 'question', id: dup.id });
  assertEquals([r.status, r.body.error.code], [409, 'cannot_undo']);
  assertEquals((await getQuestion(db, dup.id)).status, 'rejected');
});

Deno.test('a run nobody picked up stops blocking; nothing starts while a run is going', async () => {
  const db = await createTestDb();
  const admin = await makeUser(db, 'admin');
  const { rows: [old] } = await db.query(
    `insert into checker_runs (status, trigger, created_at) values ('queued', 'dashboard', now() - interval '4 hours') returning id`);
  const o = (await handleAdmin(db, admin, { action: 'checkerOverview' })).body.result;
  assertEquals(o.queued, false);
  const failed = o.runs.find(r => r.id === Number(old.id));
  assertEquals(failed.status, 'failed');
  assertStringIncludes(failed.error, 'never started');
  assertEquals((await handleAdmin(db, admin, { action: 'queueCheckerRun' })).body.result.already, false, 'a new one can be asked for');

  // While another run is going, neither the hourly look nor the daily run starts one.
  await db.query(`insert into checker_runs (status, trigger, started_at) values ('running', 'schedule', now())`);
  assertEquals((await processCheckerRuns(db, {}, { queuedOnly: true })).status, 'busy');
  assertEquals((await processCheckerRuns(db, {})).status, 'busy');
  const { rows } = await db.query(`select status::text as status, count(*)::int as n from checker_runs group by status order by 1`);
  assertEquals(rows, [{ status: 'failed', n: 1 }, { status: 'queued', n: 1 }, { status: 'running', n: 1 }], 'the queued run still waits');
});

// ---------------------------------------------------------------- up to date
// An AI-made question as engine/ai-generation.js saves it, with its Wikidata cross-check.
async function aiMade(db, text, names, verification) {
  return (await createQuestion(db, {
    text, category: 'history', answers: tiered(names),
    source: { kind: 'ai', reference: 'ai_content_jobs/1', details: { verification } },
  })).id;
}
const one = (key, extra) => ({ key, verdict: 'fix', confidence: 'high', wrong_answers: [], missing_answers: [], reason: 'It says so.', ...extra });
const keyOf = (prompt, name) => (prompt.match(new RegExp(`Key (q\\d): "${name}`)) || [])[1];

Deno.test('the AI is told today\'s date; what it calls wrong but Wikidata lists is a disagreement, not a wrong answer', async () => {
  const db = await createTestDb();
  const POPES = ['Francis', 'Benedict XVI', 'John Paul II', 'Paul VI', 'John XXIII', 'Pius XII', 'Pius XI', 'Leo XIV'];
  // A Wikidata list: every answer has its entity. One answer was typed in by an editor.
  const popes = (await createQuestion(db, {
    text: 'Name a pope since 1920', category: 'history',
    answers: [...POPES.map((canonical, k) => ({ canonical, provisionalTier: k % 4, entityId: `Q${100 + k}` })), { canonical: 'Pope Joan', provisionalTier: 3 }],
  })).id;
  // The same disagreement, and nothing else against the question. Its answers came from Wikidata
  // without their entities, as the starting questions did.
  const clean = (await createQuestion(db, {
    text: 'Name a pope of the 21st century', category: 'history', answers: tiered(POPES), source: { kind: 'wikidata', reference: 'seed' },
  })).id;
  // AI-made, cross-checked against Wikidata when it was written: all confirmed but one.
  const LAUREATES = ['Marie Curie', 'Albert Einstein', 'Niels Bohr', 'Max Planck', 'Enrico Fermi', 'Paul Dirac', 'John Clarke', 'Not A Laureate'];
  const checked = await aiMade(db, 'Name a Nobel laureate in physics', LAUREATES,
    { wikidataItems: 220, confirmed: 7, total: 8, share: 0.88, unconfirmed: ['Not A Laureate'] });
  // An older cross-check whose list of unconfirmed answers was cut short says nothing.
  const cut = await aiMade(db, 'Name a Nobel laureate in chemistry', LAUREATES,
    { wikidataItems: 200, confirmed: 2, total: 8, share: 0.25, unconfirmed: ['Not A Laureate'] });

  const ai = fakeAi(prompt => ({ results: [
    one(keyOf(prompt, 'Name a pope since 1920'), { wrong_answers: ['leo xiv', 'Pope Joan', 'Leo XIV'], doubtful_answers: ['Leo XIV', 'Pius XI'] }),
    one(keyOf(prompt, 'Name a pope of the 21st'), { verdict: 'reject', wrong_answers: ['Leo XIV'], reason: 'There is no Pope Leo XIV.' }),
    one(keyOf(prompt, 'Name a Nobel laureate in physics'), { wrong_answers: ['John Clarke', 'Not A Laureate'] }),
    one(keyOf(prompt, 'Name a Nobel laureate in chemistry'), { wrong_answers: ['John Clarke'] }),
  ] }));
  await runChecker(db, { gemini: ai, today: '2026-12-07' }, { only: 'questions' });
  assertStringIncludes(ai.calls[0].prompt, 'Today\'s date is 2026-12-07.');
  assertStringIncludes(ai.calls[0].prompt, 'Never call something wrong or made up only because you haven\'t heard of it');

  const p = await check(db, 'question', popes);
  assertEquals([p.details.ai.wrong, p.details.ai.disputed, p.details.ai.doubtful], [['Pope Joan'], ['Leo XIV'], ['Pius XI']],
    'each answer once, under the question\'s own name for it');
  assertEquals(p.verdict, 'fix', 'an answer Wikidata doesn\'t list is still wrong');
  assertStringIncludes(p.summary, 'The AI and Wikidata disagree about “Leo XIV”');

  const c = await check(db, 'question', clean);
  assertEquals([c.verdict, c.confidence, c.details.ai.wrong, c.details.ai.disputed], ['unsure', 'low', [], ['Leo XIV']],
    'its only objection is to an answer Wikidata lists, so it isn\'t "reject"');
  assertStringIncludes(c.summary, 'The AI said: There is no Pope Leo XIV.');

  const v = await check(db, 'question', checked);
  assertEquals([v.details.ai.wrong, v.details.ai.disputed], [['Not A Laureate'], ['John Clarke']], 'the cross-check confirmed John Clarke');
  const u = await check(db, 'question', cut);
  assertEquals([u.details.ai.wrong, u.details.ai.disputed], [['John Clarke'], []]);

  // Without a date from the caller it uses the real one.
  const ai2 = fakeAi(() => ({ results: [] }));
  await db.query(`update questions set text = text || ' ' where id = $1`, [cut]);
  const day = () => new Date().toISOString().slice(0, 10);
  const before = day();
  await runChecker(db, { gemini: ai2 }, { only: 'questions' });
  // Either side of the run, in case midnight (UTC) fell inside it.
  assert([before, day()].some(d => ai2.calls[0].prompt.includes(`Today's date is ${d}.`)), ai2.calls[0].prompt.slice(0, 200));
});

Deno.test('a cross-check counts only when its query was whole and fitted; the AI\'s other objections keep its verdict', async () => {
  const db = await createTestDb();
  const LAUREATES = ['Marie Curie', 'Albert Einstein', 'Niels Bohr', 'Max Planck', 'Enrico Fermi', 'Paul Dirac', 'John Clarke', 'Not A Laureate'];
  const good = { wikidataItems: 220, confirmed: 7, total: 8, share: 0.88, unconfirmed: ['Not A Laureate'] };
  const fine = await aiMade(db, 'Name a Nobel laureate in physics', LAUREATES, good);
  const ready = await aiMade(db, 'Name a Nobel laureate in economics', LAUREATES, { ...good, truncated: false });
  // A query cut off at its limit matched "everything"; one near the limit is taken to have been
  // (older cross-checks didn't say); one that found under half the answers was the wrong query.
  const cutOff = await aiMade(db, 'Name a Nobel laureate in chemistry', LAUREATES, { ...good, wikidataItems: QUERY_LIMIT, truncated: true });
  const nearLimit = await aiMade(db, 'Name a Nobel laureate in medicine', LAUREATES, { ...good, wikidataItems: Math.ceil(QUERY_LIMIT * 0.9) });
  const poorFit = await aiMade(db, 'Name a Nobel laureate in literature', LAUREATES,
    { wikidataItems: 220, confirmed: 3, total: 8, share: 0.38, unconfirmed: ['Niels Bohr', 'Max Planck', 'Enrico Fermi', 'Paul Dirac', 'Not A Laureate'] });
  // Wikidata lists: every answer came from it.
  const POPES = ['Francis', 'Benedict XVI', 'John Paul II', 'Paul VI', 'John XXIII', 'Pius XII', 'Pius XI', 'Leo XIV'];
  const wd = text => createQuestion(db, { text, category: 'history', answers: tiered(POPES), source: { kind: 'wikidata', reference: 'seed' } }).then(q => q.id);
  const more = await wd('Name a pope of the 20th century');
  const called = await wd('Name a pope of the 21st century');

  const said = { verdict: 'reject', wrong_answers: ['John Clarke'], reason: 'John Clarke is not a laureate.' };
  const ai = fakeAi(prompt => ({ results: [
    one(keyOf(prompt, 'Name a Nobel laureate in physics'), said),
    one(keyOf(prompt, 'Name a Nobel laureate in economics'), { ...said, verdict: 'approve' }),
    one(keyOf(prompt, 'Name a Nobel laureate in chemistry'), said),
    one(keyOf(prompt, 'Name a Nobel laureate in medicine'), said),
    one(keyOf(prompt, 'Name a Nobel laureate in literature'), said),
    one(keyOf(prompt, 'Name a pope of the 20th'), { verdict: 'fix', wrong_answers: ['Leo XIV'], missing_answers: ['Pius X'], reason: 'Pius X is missing.' }),
    one(keyOf(prompt, 'Name a pope of the 21st'), { verdict: 'approve', wrong_answers: ['Leo XIV'], tier_notes: 'Francis should be Copper.', reason: 'Fine otherwise.' }),
  ].filter(x => x.key) }));
  const r = await runChecker(db, { gemini: ai }, { only: 'questions' });
  assertEquals([r.errors, r.questions.checked], [[], 7]);
  const ofAi = async id => { const c = await check(db, 'question', id); return { ...c.details.ai, is: c.verdict, summary: c.summary }; };

  // The cross-check found John Clarke: a disagreement to look at, but not one that changes the
  // AI's verdict, since the AI wrote the query too.
  const f = await ofAi(fine);
  assertEquals([f.wrong, f.disputed, f.matched, f.is], [[], ['John Clarke'], ['John Clarke'], 'reject']);
  assertStringIncludes(f.summary, 'the question\'s Wikidata cross-check found it');
  assertEquals((await ofAi(ready)).is, 'fix', 'not ready with an answer the AI calls wrong');
  for (const [id, why] of [[cutOff, 'cut off'], [nearLimit, 'near the limit'], [poorFit, 'matched too few']]) {
    const x = await ofAi(id);
    assertEquals([x.wrong, x.disputed, x.matched, x.is], [['John Clarke'], [], [], 'reject'], why);
  }

  // Wikidata itself lists Leo XIV. What else the AI found still counts...
  const m = await ofAi(more);
  assertEquals([m.disputed, m.matched, m.missing, m.is], [['Leo XIV'], [], ['Pius X'], 'fix']);
  assertStringIncludes(m.summary, 'Wikidata lists it');
  // ...and "ready" with an answer it thinks is wrong is left to the editor.
  assertEquals((await ofAi(called)).is, 'unsure');
});

Deno.test('verdicts made before the checker changed are made again once; what an editor undid is left alone', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  const europe = await live(db, 'Name a country in Europe', ['Austria', 'Belgium', 'Croatia', 'Denmark', 'Estonia', 'France', 'Germany', 'Hungary']);
  const mash = await typed(db, europe, 'asdfgh', 3);
  const word = await typed(db, europe, 'Atlantis');
  const POPES = ['Francis', 'Benedict XVI', 'John Paul II', 'Paul VI', 'John XXIII', 'Pius XII', 'Pius XI', 'Leo XIV'];
  const popes = (await createQuestion(db, { text: 'Name a pope since 1920', category: 'history', answers: POPES.map((canonical, k) => ({ canonical, provisionalTier: k % 4, entityId: `Q${100 + k}` })) })).id;
  // The checker throws the keyboard mashing away; an editor puts it back.
  await runChecker(db, {});
  assertEquals((await handleAdmin(db, editor, { action: 'undoChecker', type: 'answer', id: mash })).status, 200);

  const ai = fakeAi(prompt => ({ results: [
    { id: word, verdict: 'wrong', answer_id: 0, confidence: 'high', reason: 'Not a country.' },
    one(keyOf(prompt, 'Name a pope since 1920'), { wrong_answers: ['Leo XIV'] }),
  ] }));
  await runChecker(db, { gemini: ai });
  const calls = ai.calls.length;
  for (const [type, id] of [['answer', word], ['question', popes]]) assertEquals((await check(db, type, id)).details.v, CHECK_VERSION);
  assertEquals((await runChecker(db, { gemini: ai })).answers.checked, 0);
  assertEquals(ai.calls.length, calls, 'nothing is checked twice');

  // As an older checker left them: no version, and the answer Wikidata lists called wrong.
  await db.query(`update bot_checks set details = details - 'v'`);
  await db.query(`update bot_checks set details = jsonb_set(details #- '{ai,disputed}', '{ai,wrong}', '["Leo XIV"]') where target_type = 'question'`);
  const again = await runChecker(db, { gemini: ai });
  assertEquals([again.answers.checked, again.answers.autoRejected, again.questions.checked, ai.calls.length], [1, 0, 1, calls + 2]);
  const p = await check(db, 'question', popes);
  assertEquals([p.details.ai.wrong, p.details.ai.disputed, p.details.v], [[], ['Leo XIV'], CHECK_VERSION]);
  const undone = await check(db, 'answer', mash);
  assertEquals([undone.acted, undone.details.v, (await item(db, mash)).status], ['undone', undefined, 'open'], 'not looked at again, and not rejected again');

  assertEquals((await runChecker(db, { gemini: ai })).questions.checked, 0);
  assertEquals(ai.calls.length, calls + 2, 'once is enough');
});

Deno.test('a typed answer Wikidata lists, switched off until its import is reviewed, isn\'t called wrong or thrown away', async () => {
  const db = await createTestDb();
  const q = (await createQuestion(db, {
    text: 'Name a country in the world', category: 'geography',
    answers: [...tiered(COUNTRIES), { canonical: 'Lesotho', provisionalTier: 3, entityId: 'Q1013' }, { canonical: 'Aaaa', provisionalTier: 3, entityId: 'Q1' }, { canonical: 'Narnia', provisionalTier: 3, entityId: 'Q2' }],
  })).id;
  await setStatus(db, q, 'reviewing');
  await approveQuestion(db, q);
  await db.query(`update accepted_answers set active = false where question_id = $1 and canonical in ('Lesotho', 'Aaaa', 'Narnia')`, [q]);
  // Lesotho and Aaaa wait in an open Wikidata import; Narnia was switched off by an editor.
  await db.query(`insert into question_review_queue (kind, question_id, payload) values ('imported_answers', $1, $2)`, [q, JSON.stringify({
    new_answers: [{ id: await answerId(db, q, 'Lesotho'), canonical: 'Lesotho' }, { id: await answerId(db, q, 'Aaaa'), canonical: 'Aaaa' }],
  })]);
  const lesotho = await typed(db, q, 'Lesotho');
  const mash = await typed(db, q, 'aaaa');     // looks like keyboard mashing, but Wikidata lists it
  const narnia = await typed(db, q, 'Narnia');
  const ai = fakeAi(() => ({ results: [
    { id: lesotho, verdict: 'wrong', answer_id: 0, confidence: 'high', reason: 'Not a country.' },
    { id: narnia, verdict: 'wrong', answer_id: 0, confidence: 'high', reason: 'Fictional.' },
  ] }));
  const r = await runChecker(db, { gemini: ai, today: '2026-12-07' }, { only: 'answers' });
  assertEquals(r.answers.autoRejected, 0);
  assertStringIncludes(ai.calls[0].prompt, 'Today\'s date is 2026-12-07.');

  const l = await check(db, 'answer', lesotho);
  assertEquals([l.verdict, l.details.disputed, l.details.listed.answer], ['unsure', true, 'Lesotho']);
  assertStringIncludes(l.summary, 'The AI and Wikidata disagree');
  const m = await check(db, 'answer', mash);
  assertEquals([m.verdict, m.acted, (await item(db, mash)).status], ['unsure', null, 'open'], 'not rejected as nonsense');
  assertStringIncludes(m.summary, 'Wikidata lists “Aaaa”');
  assertEquals((await check(db, 'answer', narnia)).verdict, 'wrong', 'an answer an editor switched off gets no benefit of the doubt');

  // The editor turns the import down, so its answers stay off: Wikidata's word no longer stands
  // behind what was typed, and it is judged again like anything else.
  await db.query(`update question_review_queue set status = 'rejected' where kind = 'imported_answers'`);
  const after = await runChecker(db, { gemini: ai, today: '2026-12-07' }, { only: 'answers' });
  assertEquals([after.answers.checked, after.answers.autoRejected], [2, 1], 'Narnia\'s verdict stands');
  const l2 = await check(db, 'answer', lesotho);
  assertEquals([l2.verdict, l2.details.listed, l2.details.disputed, l2.summary], ['wrong', undefined, undefined, 'Not a country.']);
  assertEquals([(await check(db, 'answer', mash)).verdict, (await item(db, mash)).status], ['nonsense', 'rejected']);
});

// ---------------------------------------------------------------- tiers from page views
Deno.test('tier proposals: only answers clearly in the wrong tier, and only with enough page views to rank by', () => {
  // 20 answers in view order, five per tier: nothing to propose.
  const ordered = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, canonical: `A${i}`, provisional_tier: Math.floor(i / 5) }));
  const views = new Map(ordered.map((a, i) => [a.canonical, 100_000 - i * 1000]));
  assertEquals(tierProposals(ordered, views).changes, []);

  // The most viewed answer filed under Relic, and one just over a line (inside the margin of 1).
  const mixed = ordered.map(a => ({ ...a }));
  mixed[0].provisional_tier = 3;   // rank 1, belongs in Copper
  mixed[19].provisional_tier = 0;  // rank 20, belongs in Relic
  mixed[5].provisional_tier = 0;   // rank 6: Copper now has six, so it is on the line
  const t = tierProposals(mixed, views);
  assertEquals(t.changes.map(c => [c.answer, c.from, c.to]), [['A0', 3, 0], ['A19', 0, 3]]);
  assertEquals(t.changes[0].views, 100_000);
  assertEquals([t.tierOf(200_000), t.tierOf(50)], [0, 3], 'where a new answer with those views would go');

  // A question that doesn't use every tier is measured against the usual split.
  const flat = ordered.map(a => ({ ...a, provisional_tier: 0 }));
  const usual = tierProposals(flat, views).changes;
  assert(usual.length >= 14 && usual.every(c => c.from === 0 && c.to > 0), 'most of an all-Copper list moves down');
  assert(usual[0].to === 3, 'the furthest out of place first');

  // Too few answers with a page of their own: no ranking, no proposals.
  const few = new Map([...views].slice(0, 7));
  assertEquals([tierProposals(mixed, few).changes, tierProposals(mixed, few).tierOf(5)], [[], null]);
  assertEquals(tierProposals(mixed, new Map([...views].slice(0, 11))).changes, [], '11 of 20 is under the share needed');
});

// A stand-in for engine/wikidata.js's client: page views by name.
function fakeWikipedia(byName, { ambiguous = [], fail = null } = {}) {
  const calls = [];
  return {
    calls,
    pageviews: (names) => {
      calls.push(names);
      if (fail) return Promise.reject(new Error(fail));
      return Promise.resolve({ views: new Map(names.filter(n => n in byName).map(n => [n, byName[n]])), resolved: new Map(), ambiguous: new Set(ambiguous) });
    },
  };
}
const PLANETS = ['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune', 'Pluto', 'Ceres', 'Eris', 'Makemake'];
const PLANET_VIEWS = Object.fromEntries(PLANETS.map((n, i) => [n, 900_000 - i * 50_000]));

Deno.test('page views propose tier changes on waiting questions, but not on Wikidata lists', async () => {
  const db = await createTestDb();
  // Makemake (least viewed) filed under Copper, Mercury (most viewed) under Relic.
  const tiersOf = n => (n === 'Makemake' ? 0 : n === 'Mercury' ? 3 : Math.min(3, Math.floor(PLANETS.indexOf(n) / 3)));
  const q = (await createQuestion(db, { text: 'Name a planet or dwarf planet', category: 'science', answers: PLANETS.map(n => ({ canonical: n, provisionalTier: tiersOf(n) })) })).id;
  const wd = (await createQuestion(db, {
    text: 'Name a moon of Jupiter', category: 'science',
    answers: PLANETS.map((n, i) => ({ canonical: `${n} moon`, provisionalTier: 3 - Math.floor(i / 3), entityId: `Q${i + 1}` })),
  })).id;
  const ai = fakeAi(prompt => ({ results: [
    one(keyOf(prompt, 'Name a planet or dwarf'), { verdict: 'approve', missing_answers: ['Haumea', 'Sedna', 'Vulcan'] }),
    one(keyOf(prompt, 'Name a moon of Jupiter'), { verdict: 'approve' }),
  ] }));
  const wiki = fakeWikipedia({ ...PLANET_VIEWS, Haumea: 500_000, Sedna: 10, Vulcan: 999_999 }, { ambiguous: ['Vulcan'] });
  const r = await runChecker(db, { gemini: ai, wikipedia: wiki }, { only: 'questions' });
  assertEquals([r.pageViews, r.questions.tierChanges, r.warnings], [true, 2, []]);
  assertEquals(wiki.calls.length, 1, 'the Wikidata list is not looked up: its tiers came from page views already');
  assertEquals([...wiki.calls[0]].sort(), [...PLANETS, 'Haumea', 'Sedna', 'Vulcan'].sort(), 'asked about every answer in play and the missing ones');

  const c = await check(db, 'question', q);
  assertEquals(c.details.tiers.changes.map(x => [x.answer, x.from, x.to, x.views]), [['Mercury', 3, 0, 900_000], ['Makemake', 0, 3, 350_000]]);
  assertEquals([c.details.tiers.known, c.details.tiers.of], [12, 12]);
  assertEquals(c.details.tiers.missing, { Haumea: { views: 500_000, tier: 2 }, Sedna: { views: 10, tier: 3 } },
    'a missing answer gets the tier its views would give it; a disambiguation page tells nothing');
  assertEquals(c.fingerprint.endsWith('|final'), true);
  assertEquals((await check(db, 'question', wd)).details.tiers, null);

  // Switched off in the settings: no lookups.
  await db.query(`update scoring_config set value = value || '{"tier_checks": false}' where key = 'checker'`);
  await db.query(`update questions set text = 'Name a planet or a dwarf planet' where id = $1`, [q]);
  const off = await runChecker(db, { gemini: ai, wikipedia: wiki }, { only: 'questions' });
  assertEquals([off.pageViews, wiki.calls.length, (await check(db, 'question', q)).details.tiers], [false, 1, null]);
});

Deno.test('when Wikipedia can\'t be reached the verdict stands, and tiers are compared on a later run', async () => {
  const db = await createTestDb();
  const q = (await createQuestion(db, { text: 'Name a planet or dwarf planet', category: 'science', answers: PLANETS.map((n, i) => ({ canonical: n, provisionalTier: 3 - Math.floor(i / 3) })) })).id;
  const other = (await createQuestion(db, { text: 'Name a gas giant or ice giant', category: 'science', answers: tiered(PLANETS.slice(0, 8)) })).id;
  const ai = fakeAi(prompt => ({ results: [
    one(keyOf(prompt, 'Name a planet or dwarf'), { verdict: 'approve' }), one(keyOf(prompt, 'Name a gas giant'), { verdict: 'approve' }),
  ].filter(x => x.key) }));
  const down = fakeWikipedia({}, { fail: 'HTTP 503 after 3 tries' });
  const r = await runChecker(db, { gemini: ai, wikipedia: down }, { only: 'questions' });
  assertEquals([r.status, r.errors, r.questions.checked, down.calls.length], ['succeeded', [], 2, 1], 'one failed lookup is enough for this run');
  assertStringIncludes(r.warnings[0], 'HTTP 503');
  const c = await check(db, 'question', q);
  assertEquals([c.verdict, c.details.tiers, c.details.viewTries, c.fingerprint.endsWith('|views')], ['approve', null, 1, true]);
  assertEquals((await check(db, 'question', other)).fingerprint.endsWith('|views'), true);

  // Without page views next time, nothing is checked again; with them, both are.
  assertEquals((await runChecker(db, { gemini: ai }, { only: 'questions' })).questions.checked, 0);
  const up = fakeWikipedia(PLANET_VIEWS);
  const again = await runChecker(db, { gemini: ai, wikipedia: up }, { only: 'questions' });
  assertEquals([again.questions.checked, again.warnings], [2, []]);
  const fixed = await check(db, 'question', q);
  assertEquals([fixed.details.tiers.changes.length > 0, fixed.details.viewTries, fixed.fingerprint.endsWith('|final')], [true, undefined, true]);

  // It gives up after three failed runs, so an outage can't keep a question in the queue for good.
  await db.query(`update questions set text = text || ' ' where id = $1`, [q]);
  for (let i = 1; i <= 3; i++) {
    await runChecker(db, { gemini: ai, wikipedia: down }, { only: 'questions' });
    assertEquals((await check(db, 'question', q)).fingerprint.endsWith(i < 3 ? '|views' : '|final'), true, `run ${i}`);
  }
});

Deno.test('reading page views later keeps the verdict and doesn\'t ask the AI again; a failed lookup costs only its own question', async () => {
  const db = await createTestDb();
  const q = (await createQuestion(db, { text: 'Name a planet or dwarf planet', category: 'science', answers: PLANETS.map((n, i) => ({ canonical: n, provisionalTier: 3 - Math.floor(i / 3) })) })).id;
  const other = (await createQuestion(db, { text: 'Name a gas giant or ice giant', category: 'science', answers: tiered(PLANETS.slice(0, 8)) })).id;
  const ai = fakeAi(prompt => ({ results: [
    one(keyOf(prompt, 'Name a planet or dwarf'), { wrong_answers: ['Pluto'], missing_answers: ['Haumea'], reason: 'Pluto is a dwarf planet.' }),
    one(keyOf(prompt, 'Name a gas giant'), { verdict: 'approve' }),
  ].filter(x => x.key) }));
  const down = fakeWikipedia({}, { fail: 'HTTP 503 after 3 tries' });
  // Three runs with Wikipedia down. Each one finds that out on the first question and stops asking.
  for (let i = 1; i <= 3; i++) {
    await runChecker(db, { gemini: ai, wikipedia: down }, { only: 'questions' });
    const a = await check(db, 'question', q), b = await check(db, 'question', other);
    assertEquals([a.details.viewTries, a.fingerprint.endsWith(i < 3 ? '|views' : '|final')], [i, true], `run ${i}`);
    assertEquals([b.details.viewTries, b.details.viewsWaiting, b.fingerprint.endsWith('|views')], [undefined, true, true], 'never asked about, so none of its tries are used');
  }
  assertEquals([down.calls.length, ai.calls.length], [3, 1], 'one lookup a run, and the AI was asked once');
  const first = await check(db, 'question', q);
  assertEquals([first.verdict, first.model, first.details.ai.wrong, first.details.ai.missing, first.details.tiers], ['fix', 'gemini-test', ['Pluto'], ['Haumea'], null]);
  assertStringIncludes(first.details.viewsError, 'HTTP 503');

  // Wikipedia is back and the AI is not: the question still waiting gets its tiers, with the
  // verdict it had.
  const broken = { generateJson: () => Promise.reject(new Error('AI down')) };
  const up = fakeWikipedia(PLANET_VIEWS);
  const r = await runChecker(db, { gemini: broken, wikipedia: up }, { only: 'questions' });
  assertEquals([r.errors, r.questions.checked, up.calls.length], [[], 1, 1]);
  const b = await check(db, 'question', other);
  assertEquals([b.verdict, b.model, b.summary, b.fingerprint.endsWith('|final')], ['approve', 'gemini-test', 'It says so.', true]);
  assertEquals([!!b.details.tiers, b.details.viewsWaiting, b.details.viewsError, b.details.v], [true, undefined, undefined, CHECK_VERSION]);
});

Deno.test('without an AI key, tiers that couldn\'t be read are still compared on a later run', async () => {
  const db = await createTestDb();
  const q = (await createQuestion(db, { text: 'Name a planet or dwarf planet', category: 'science', answers: PLANETS.map((n, i) => ({ canonical: n, provisionalTier: 3 - Math.floor(i / 3) })) })).id;
  await runChecker(db, { wikipedia: fakeWikipedia({}, { fail: 'HTTP 503' }) }, { only: 'questions' });
  let c = await check(db, 'question', q);
  assertEquals([c.fingerprint.endsWith('|rules'), c.details.viewsWaiting, c.details.viewTries, c.details.tiers], [true, true, 1, null]);

  const up = fakeWikipedia(PLANET_VIEWS);
  const r = await runChecker(db, { wikipedia: up }, { only: 'questions' });
  c = await check(db, 'question', q);
  assertEquals([r.questions.checked, c.details.tiers.changes.length > 0, c.details.viewsWaiting, c.fingerprint.endsWith('|rules')], [1, true, undefined, true]);
  // Read now, so there is nothing more to do until there is an AI key.
  assertEquals([(await runChecker(db, { wikipedia: up }, { only: 'questions' })).questions.checked, up.calls.length], [0, 1]);
  const ai = fakeAi(() => ({ results: [one('q1', { verdict: 'approve' })] }));
  assertEquals([(await runChecker(db, { gemini: ai, wikipedia: up }, { only: 'questions' })).questions.checked, ai.calls.length], [1, 1]);
  assertEquals((await check(db, 'question', q)).fingerprint.endsWith('|final'), true);
});

// ---------------------------------------------------------------- applying its suggestions
Deno.test('an editor applies what the checker suggested in one go, and only that', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  const player = await makeUser(db, 'player');
  const tiersOf = n => (n === 'Makemake' ? 0 : n === 'Mercury' ? 3 : Math.min(3, Math.floor(PLANETS.indexOf(n) / 3)));
  const q = (await createQuestion(db, {
    text: 'Name a planet or dwarf planet', category: 'science',
    answers: [...PLANETS.map(n => ({ canonical: n, provisionalTier: tiersOf(n) })), { canonical: 'Vulcan', provisionalTier: 3 }, { canonical: 'Nibiru', provisionalTier: 3 }, { canonical: 'Planet Nine', provisionalTier: 3 }],
  })).id;
  const ai = fakeAi(() => ({ results: [one('q1', { wrong_answers: ['Vulcan', 'Nibiru'], doubtful_answers: ['Planet Nine'], missing_answers: ['Haumea', 'Sedna'] })] }));
  await runChecker(db, { gemini: ai, wikipedia: fakeWikipedia({ ...PLANET_VIEWS, Haumea: 500_000 }) }, { only: 'questions' });
  const mercury = await answerId(db, q, 'Mercury');
  const makemake = await answerId(db, q, 'Makemake');
  const fix = (who, fields) => handleAdmin(db, who, { action: 'applyCheckerFixes', id: q, ...fields });

  assertEquals((await fix(player, { switchOff: ['Vulcan'] })).status, 403);
  assertEquals((await fix(editor, {})).body.error.code, 'bad_request', 'nothing ticked');
  assertEquals((await fix(editor, { add: [{ name: 'Haumea' }] })).body.error.code, 'bad_request', 'a new answer needs a tier');

  const r = await fix(editor, {
    switchOff: ['vulcan', 'Earth', 'Planet Nine'],                                   // Earth wasn't suggested
    add: [{ name: 'Haumea', tier: 2 }, { name: 'Tatooine', tier: 0 }],                // nor was Tatooine
    tiers: [{ answerId: mercury, to: 0 }, { answerId: makemake, to: 1 }, { answerId: 999999, to: 0 }], // Makemake was proposed for Relic, not Silver
  });
  assertEquals(r.status, 200);
  assertEquals(r.body.result, { off: 2, added: 1, merged: 0, conflicts: 0, tiers: 1 });

  const { answers } = await getQuestion(db, q);
  const by = n => answers.find(a => a.canonical === n);
  assertEquals([by('Vulcan').active, by('Planet Nine').active, by('Earth').active, by('Nibiru').active], [false, false, true, true]);
  assertEquals([by('Haumea').provisional_tier, by('Haumea').source_kind, by('Haumea').prior_score, by('Tatooine')], [2, 'ai', 500_000, undefined]);
  assertEquals([by('Mercury').provisional_tier, by('Mercury').prior_score, by('Makemake').provisional_tier], [0, 900_000, 0]);

  // What was dealt with is off the verdict; the rest still waits.
  const c = await check(db, 'question', q);
  assertEquals([c.details.ai.wrong, c.details.ai.doubtful, c.details.ai.missing], [['Nibiru'], [], ['Sedna']]);
  assertEquals(c.details.tiers.changes.map(x => x.answer), ['Makemake']);
  assertEquals([c.details.applied.off, c.details.applied.added, c.details.applied.tiers], [2, 1, 1]);
  const { rows: [log] } = await db.query(`select actor_id, details from admin_actions where action = 'apply_checker_fixes'`);
  assertEquals([log.actor_id, log.details], [editor, { off: ['Vulcan', 'Planet Nine'], added: ['Haumea'], tiers: 1 }]);

  // Asking for the same again changes nothing; the next run looks at the changed question afresh.
  assertEquals((await fix(editor, { switchOff: ['Vulcan'], tiers: [{ answerId: mercury, to: 0 }] })).body.result, { off: 0, added: 0, merged: 0, conflicts: 0, tiers: 0 });
  const ai2 = fakeAi(() => ({ results: [one('q1', { verdict: 'approve' })] }));
  assertEquals((await runChecker(db, { gemini: ai2 }, { only: 'questions' })).questions.checked, 1);
  assertEquals((await check(db, 'question', q)).details.applied, undefined);

  // Once the question is live its answers are changed on its page, not from an old verdict.
  await db.query(`update bot_checks set details = jsonb_set(details, '{ai,wrong}', '["Nibiru"]') where target_id = $1`, [q]);
  await setStatus(db, q, 'reviewing');
  await approveQuestion(db, q);
  const live = await fix(editor, { switchOff: ['Nibiru'] });
  assertEquals([live.status, live.body.error.code], [409, 'already_live']);
  assertEquals((await handleAdmin(db, editor, { action: 'applyCheckerFixes', id: crypto.randomUUID(), switchOff: ['x'] })).status, 404);
});

Deno.test('suggestions are applied only while the question waits for approval, and never with a tier left out', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  const q = (await createQuestion(db, {
    text: 'Name a planet or dwarf planet', category: 'science',
    answers: [...PLANETS.map((n, i) => ({ canonical: n, provisionalTier: n === 'Mercury' ? 3 : Math.min(3, Math.floor(i / 3)) })), { canonical: 'Vulcan', provisionalTier: 3 }],
  })).id;
  const ai = fakeAi(() => ({ results: [one('q1', { wrong_answers: ['Vulcan'], missing_answers: ['Haumea'] })] }));
  await runChecker(db, { gemini: ai, wikipedia: fakeWikipedia(PLANET_VIEWS) }, { only: 'questions' });
  const mercury = await answerId(db, q, 'Mercury');
  assertEquals((await check(db, 'question', q)).details.tiers.changes.map(t => [t.answer, t.to]), [['Mercury', 0]]);
  const fix = fields => handleAdmin(db, editor, { action: 'applyCheckerFixes', id: q, ...fields });
  const state = async () => { const { answers } = await getQuestion(db, q); const by = n => answers.find(a => a.canonical === n); return [by('Vulcan').active, by('Mercury').provisional_tier, !!by('Haumea')]; };

  // No tier is not Copper, for a new answer or for a move.
  for (const tier of [null, '', '0', 4, 1.5]) assertEquals((await fix({ add: [{ name: 'Haumea', tier }] })).body.error.code, 'bad_request', JSON.stringify(tier));
  for (const to of [null, '', '0']) assertEquals((await fix({ tiers: [{ answerId: mercury, to }] })).body.result.tiers, 0, JSON.stringify(to));
  assertEquals(await state(), [true, 3, false]);

  // Rejected or archived since the page was loaded: its answers are left as they are.
  for (const status of ['rejected', 'archived']) {
    await db.query(`update questions set status = $2::question_status where id = $1`, [q, status]);
    const r = await fix({ switchOff: ['Vulcan'], add: [{ name: 'Haumea', tier: 2 }], tiers: [{ answerId: mercury, to: 0 }] });
    assertEquals([r.status, r.body.error.code], [409, 'not_waiting'], status);
    assertStringIncludes(r.body.error.message, status);
  }
  assertEquals(await state(), [true, 3, false]);

  await db.query(`update questions set status = 'reviewing' where id = $1`, [q]);
  assertEquals((await fix({ switchOff: ['Vulcan'], add: [{ name: 'Haumea', tier: 2 }], tiers: [{ answerId: mercury, to: 0 }] })).body.result, { off: 1, added: 1, merged: 0, conflicts: 0, tiers: 1 });
  assertEquals(await state(), [false, 0, true]);
});

// ---------------------------------------------------------------- run now
Deno.test('Run now starts the Action when the function can; if GitHub refuses, the run waits for the hourly look', async () => {
  const db = await createTestDb();
  const admin = await makeUser(db, 'admin');
  const editor = await makeUser(db, 'editor');
  let starts = 0, fail = null;
  const startChecker = () => { starts++; return fail ? Promise.reject(Object.assign(new Error(fail), { name: 'GithubError' })) : Promise.resolve(); };
  const ask = (who = admin) => handleAdmin(db, who, { action: 'queueCheckerRun' }, { startChecker });
  const run = async id => (await db.query('select status::text as status, dispatched_at, error from checker_runs where id = $1', [id])).rows[0];

  assertEquals((await handleAdmin(db, editor, { action: 'checkerOverview' })).body.result.instant, false);
  assertEquals((await handleAdmin(db, editor, { action: 'checkerOverview' }, { startChecker })).body.result.instant, true);
  assertEquals([(await ask(editor)).status, starts], [403, 0], 'only full admins start runs');

  const a = (await ask()).body.result;
  assertEquals([a.already, a.instant, a.started, a.startError, starts], [false, true, true, null, 1]);
  assert((await run(a.runId)).dispatched_at);
  // Asked again straight away: the same run, and GitHub isn't asked twice.
  const b = (await ask()).body.result;
  assertEquals([b.runId, b.already, b.started, starts], [a.runId, true, true, 1]);
  // Still waiting a few minutes later (GitHub lost it, say): asking again starts it again.
  await db.query(`update checker_runs set dispatched_at = now() - interval '3 minutes' where id = $1`, [a.runId]);
  assertEquals([(await ask()).body.result.started, starts], [true, 2]);
  await processCheckerRuns(db, {}, { queuedOnly: true });
  assertEquals((await run(a.runId)).status, 'succeeded');

  // GitHub refuses: the run is still asked for, says why, and the hourly look picks it up.
  fail = 'the GitHub token is wrong or has expired';
  const c = (await ask()).body.result;
  assertEquals([c.already, c.started, c.startError, starts], [false, false, fail, 3]);
  assertStringIncludes((await run(c.runId)).error, 'the GitHub token is wrong or has expired');
  assertEquals((await handleAdmin(db, editor, { action: 'checkerOverview' }, { startChecker })).body.result.queued, true);
  // Fixed since: asking again starts it at once (it was never started) and clears the note.
  fail = null;
  assertEquals([(await ask()).body.result.started, starts, (await run(c.runId)).error], [true, 4, null]);

  // An error that isn't the starter's own message is never passed on.
  await processCheckerRuns(db, {}, { queuedOnly: true });
  const leaky = () => Promise.reject(new Error('request to https://api.github.com with Bearer ghp_secret failed'));
  const d = (await handleAdmin(db, admin, { action: 'queueCheckerRun' }, { startChecker: leaky })).body.result;
  assertEquals([d.started, d.startError], [false, 'GitHub couldn\'t be asked to start it']);
  assert(!JSON.stringify(await run(d.runId)).includes('ghp_secret'));
});
