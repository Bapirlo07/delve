// The question checker bot, against a real (in-memory) Postgres with a fake AI.
import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { createTestDb, makeUser } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion, getQuestion } from '../engine/question-bank.js';
import { submitAnswer } from '../engine/validate.js';
import { listReviewItems } from '../engine/review.js';
import { handleAdmin } from '../engine/admin-api.js';
import { createIndex } from '../engine/match.js';
import { runChecker, looksLikeNonsense, spellingOf, processCheckerRuns } from '../engine/checker.js';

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
function fakeAi(reply) {
  const calls = [];
  return { calls, generateJson: async (prompt, schema) => { calls.push({ prompt, schema }); return { model: 'gemini-test', json: reply(prompt, calls.length) }; } };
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
