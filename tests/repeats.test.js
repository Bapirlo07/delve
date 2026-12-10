// Fewer repeats in the daily: the AI's comparison of the bank (engine/repeats.js), the forecast of
// when the daily runs short (engine/scheduler.js, repeatForecast) and topping the bank up
// (engine/ai-generation.js, topUpBank), against a real (in-memory) Postgres with a fake AI.
import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion, updateQuestion, getQuestion, detectRelated } from '../engine/question-bank.js';
import { compareSimilar, readPairs, SIMILAR_SCHEMA } from '../engine/repeats.js';
import { runChecker, setCheckerConfig, QUESTION_SCHEMA } from '../engine/checker.js';
import { scheduleDay, repeatForecast } from '../engine/scheduler.js';
import { bankShortfall, topUpBank, runAiBatches } from '../engine/ai-generation.js';
import { overview, repetitive } from '../engine/admin.js';
import { createBackup, restoreBackup } from '../engine/backup.js';

const CATS = ['geography', 'science', 'history', 'sport', 'entertainment', 'computing', 'nature', 'general-knowledge'];
const WORDS = ['river', 'mountain', 'island', 'desert', 'planet', 'element', 'emperor', 'battle', 'stadium', 'trophy', 'film', 'album',
  'language', 'browser', 'mammal', 'bird', 'fruit', 'gemstone', 'instrument', 'dance', 'cheese', 'bridge', 'volcano', 'treaty',
  'opera', 'compiler', 'insect', 'spice', 'castle', 'comet', 'tribe', 'glacier', 'canyon', 'galaxy', 'dynasty', 'sculpture'];

// n questions with distinct wording and answers (so the rules relate none of them), approved
// unless approve is false. Returns [{ id, text }].
async function bank(db, n, { approve = true, from = 0 } = {}) {
  const out = [];
  for (let i = from; i < from + n; i++) {
    const w = WORDS[i];
    const answers = Array.from({ length: 8 }, (_, k) => ({ canonical: `${w} ${k} ${i}`, provisionalTier: k % 4 }));
    const text = `Name a famous ${w}`;
    const q = await createQuestion(db, { text, category: CATS[i % CATS.length], difficulty: (i % 3) + 1, answers });
    await setStatus(db, q.id, 'reviewing');
    if (approve) await approveQuestion(db, q.id);
    out.push({ id: q.id, text });
  }
  return out;
}

// The prompts in a comparison prompt: text -> { n, isNew }.
function promptsIn(prompt) {
  const at = new Map();
  for (const line of prompt.split('\n')) {
    const m = line.match(/^(\d+)\. (NEW )?(".*") \([a-z-]+\)$/);
    if (m) at.set(JSON.parse(m[3]), { n: Number(m[1]), isNew: !!m[2] });
  }
  return at;
}
// A fake AI that names these pairs ([text, text, kind, reason]) whenever both are in the prompt,
// and answers any other prompt with other(prompt, schema). Records every call.
function similarAi(pairs, other = () => ({})) {
  const calls = [];
  const reply = (prompt, schema) => {
    if (schema !== SIMILAR_SCHEMA) return other(prompt, schema);
    const at = promptsIn(prompt);
    return { pairs: pairs.filter(([a, b]) => at.has(a) && at.has(b)).map(([a, b, kind, reason]) => ({ a: at.get(a).n, b: at.get(b).n, kind, reason })) };
  };
  return {
    calls,
    generateJson: (prompt, schema) => {
      calls.push({ prompt, schema });
      return Promise.resolve({ model: 'gemini-test', json: reply(prompt, schema) });
    },
  };
}
const aiRows = async db => (await db.query(
  `select q1.text as a, q2.text as b, r.kind, r.note from question_relations r join questions q1 on q1.id = r.question_id join questions q2 on q2.id = r.related_id
    where r.source = 'ai' order by r.kind, r.note`)).rows.map(r => [[r.a, r.b].sort().join(' / '), r.kind, r.note]);
const pair = (a, b) => [a, b].sort().join(' / ');

// ---------------------------------------------------------------- the AI's comparison
Deno.test('the AI compares every question with the bank once, and its pairs are stored as related questions', async () => {
  const db = await createTestDb();
  const qs = await bank(db, 10);
  const t = qs.map(q => q.text);
  const ai = similarAi([[t[0], t[1], 'same', 'Both ask for rivers.'], [t[2], t[3], 'close', 'Two kinds of landform.']]);
  const r = await compareSimilar(db, { gemini: ai });
  assertEquals([r.compared, r.pairs, r.same, r.close, r.waiting, r.error], [10, 2, 1, 1, 0, null]);
  assertEquals(ai.calls.length, 1, 'the whole bank in one call');
  const shown = promptsIn(ai.calls[0].prompt);
  assertEquals([shown.size, [...shown.values()].every(x => x.isNew)], [10, true], 'every question, each marked new');
  assertEquals(await aiRows(db), [[pair(t[0], t[1]), 'duplicate', 'Both ask for rivers.'], [pair(t[2], t[3]), 'variant', 'Two kinds of landform.']]);

  const related = (await getQuestion(db, qs[0].id)).related;
  assertEquals(related.map(x => [x.text, x.kind, x.source, x.note]), [[t[1], 'duplicate', 'ai', 'Both ask for rivers.']]);

  const again = await compareSimilar(db, { gemini: ai });
  assertEquals([again.compared, ai.calls.length], [0, 1], 'nothing new: the AI isn\'t asked');
  const [fresh] = await bank(db, 1, { from: 10 });
  await compareSimilar(db, { gemini: ai });
  const asked = promptsIn(ai.calls[1].prompt);
  assertEquals([asked.size, [...asked].filter(([, x]) => x.isNew).map(([text]) => text)], [11, [fresh.text]], 'a new question, against the whole bank');
});

Deno.test('a changed question is compared again, and what the AI said about it before goes', async () => {
  const db = await createTestDb();
  const qs = await bank(db, 6);
  const t = qs.map(q => q.text);
  await compareSimilar(db, { gemini: similarAi([[t[0], t[1], 'same', 'Rivers.'], [t[2], t[3], 'close', 'Landforms.']]) });
  await updateQuestion(db, qs[0].id, { text: 'Name a famous lake' });
  const ai = similarAi([[t[2], t[3], 'close', 'Something else.'], ['Name a famous lake', t[4], 'close', 'Water.']]);
  const r = await compareSimilar(db, { gemini: ai });
  assertEquals(r.compared, 1);
  const asked = promptsIn(ai.calls[0].prompt);
  assertEquals([...asked].filter(([, x]) => x.isNew).map(([text]) => text), ['Name a famous lake']);
  assertEquals(await aiRows(db), [[pair(t[2], t[3]), 'variant', 'Landforms.'], [pair('Name a famous lake', t[4]), 'variant', 'Water.']],
    'its old pair is gone; pairs of questions not compared again stay as they were');
});

Deno.test('a pair the rules know as closely isn\'t stored twice, and working the rules out again keeps the AI\'s pairs', async () => {
  const db = await createTestDb();
  const qs = await bank(db, 6);
  const t = qs.map(q => q.text);
  await db.query(`insert into question_relations (question_id, related_id, kind) values ($1, $2, 'overlap'), ($3, $4, 'variant')`, [qs[0].id, qs[1].id, qs[2].id, qs[3].id]);
  await compareSimilar(db, { gemini: similarAi([[t[0], t[1], 'close', 'Rivers.'], [t[2], t[3], 'same', 'Landforms.']]) });
  assertEquals(await aiRows(db), [[pair(t[2], t[3]), 'duplicate', 'Landforms.']], 'only what adds to the rules');
  await detectRelated(db, qs[2].id);
  const { rows } = await db.query(`select source, kind from question_relations where question_id = any($1::uuid[]) and related_id = any($1::uuid[]) order by source`, [`{${qs[2].id},${qs[3].id}}`]);
  assertEquals(rows, [{ source: 'ai', kind: 'duplicate' }], 'the rules no longer relate them; the AI\'s pair stays');
});

Deno.test('the AI\'s reply is untrusted: only pairs of prompts it was shown, with a new one, once each', () => {
  const numbered = [{ id: 'a', n: 1, isNew: true }, { id: 'b', n: 2, isNew: false }, { id: 'c', n: 3, isNew: false }, { id: 'd', n: 4, isNew: true }];
  const json = { pairs: [
    { a: 1, b: 2, kind: 'same', reason: '  Both   rivers. ' },
    { a: 2, b: 1, kind: 'close', reason: 'Again, reversed.' },
    { a: 2, b: 3, kind: 'same', reason: 'Neither is new.' },
    { a: 4, b: 4, kind: 'same', reason: 'Itself.' },
    { a: 4, b: 9, kind: 'same', reason: 'Not shown.' },
    { a: '3', b: 4, kind: 'close' },
    { a: 1, b: 3, kind: 'identical', reason: 'Unknown kind.' },
    null, 'junk',
  ] };
  assertEquals(readPairs(json, numbered), [
    { a: 'a', b: 'b', kind: 'duplicate', reason: 'Both rivers.' },
    { a: 'c', b: 'd', kind: 'variant', reason: '' },
  ]);
  assertEquals(readPairs({ pairs: 'none' }, numbered), []);
  assertEquals(readPairs(json, numbered, { limit: 1 }).length, 1);
});

Deno.test('when the AI can\'t be reached nothing is marked, and the next run asks again', async () => {
  const db = await createTestDb();
  await bank(db, 4);
  const down = { generateJson: () => Promise.reject(new Error('Gemini unavailable after 4 tries: HTTP 503')) };
  const r = await compareSimilar(db, { gemini: down });
  assertEquals([r.compared, r.waiting, r.error], [0, 4, 'Gemini unavailable after 4 tries: HTTP 503']);
  const junk = { generateJson: () => Promise.resolve({ model: 'gemini-test', json: { results: [] } }) };
  assertEquals((await compareSimilar(db, { gemini: junk })).error, 'the reply has no list of pairs');
  assertEquals((await compareSimilar(db, {})).waiting, 4, 'without a key nothing is compared');
  const up = similarAi([]);
  assertEquals((await compareSimilar(db, { gemini: up })).compared, 4);
});

Deno.test('a run compares at most its limit of new questions, and the rest wait for the next', async () => {
  const db = await createTestDb();
  const qs = await bank(db, 7);
  const t = qs.map(q => q.text);
  // Questions 0 and 5 land in different calls of the same run: the pair the first call found stays.
  const ai = similarAi([[t[0], t[5], 'close', 'Found once.']]);
  const r = await compareSimilar(db, { gemini: ai }, { limits: { bank: 2000, perCall: 3, calls: 2, pairs: 500 } });
  assertEquals([r.compared, r.waiting, ai.calls.length], [6, 1, 2]);
  assertEquals(await aiRows(db), [[pair(t[0], t[5]), 'variant', 'Found once.']]);
  assertEquals((await compareSimilar(db, { gemini: ai })).compared, 1);
});

Deno.test('the questions to compare always go to the AI, however large the bank', async () => {
  const db = await createTestDb();
  const old = await bank(db, 5);
  await compareSimilar(db, { gemini: similarAi([]) });
  const fresh = await bank(db, 2, { approve: false, from: 5 });
  const ai = similarAi([]);
  const r = await compareSimilar(db, { gemini: ai }, { limits: { bank: 4, perCall: 150, calls: 4, pairs: 500 } });
  assertEquals(r.compared, 2);
  const shown = promptsIn(ai.calls[0].prompt);
  assertEquals([...shown].filter(([, x]) => x.isNew).map(([text]) => text).sort(), fresh.map(q => q.text).sort(), 'the newest, though the bank is full');
  assertEquals([...shown].filter(([, x]) => !x.isNew).map(([text]) => text), old.slice(0, 2).map(q => q.text), 'the rest of the room goes to the oldest in play');
});

// ---------------------------------------------------------------- what the pairs do
Deno.test('a pair the AI found never stops an approval; the rules\' duplicates still do', async () => {
  const db = await createTestDb();
  const [live] = await bank(db, 1);
  const [waiting, other] = await bank(db, 2, { approve: false, from: 1 });
  await db.query(`insert into question_relations (question_id, related_id, kind, source, note) values ($1, $2, 'duplicate', 'ai', 'Same thing.')`, [live.id, waiting.id]);
  await approveQuestion(db, waiting.id);
  await db.query(`insert into question_relations (question_id, related_id, kind) values ($1, $2, 'duplicate')`, [live.id, other.id]);
  await assertRejects(() => setStatus(db, other.id, 'approved'), Error, 'Too similar to an approved question');
});

Deno.test('the daily never puts two questions the AI paired on one day', async () => {
  const db = await createTestDb();
  const qs = await bank(db, 8);
  const t = qs.map(q => q.text);
  await compareSimilar(db, { gemini: similarAi([[t[0], t[1], 'close', 'Alike.']]) });
  const day = await scheduleDay(db, '2027-03-01');
  assertEquals(day.questions.length, 7);
  assert(!(day.questions.includes(qs[0].id) && day.questions.includes(qs[1].id)), 'one of the pair is left out');
});

Deno.test('the checker asks about repeats first; a waiting question the AI calls the same as a live one says so and isn\'t rejected', async () => {
  const db = await createTestDb();
  const [live] = await bank(db, 1);
  const [waiting] = await bank(db, 1, { approve: false, from: 1 });
  const ai = similarAi([[live.text, waiting.text, 'same', 'Both ask for the same thing.']],
    (_prompt, schema) => (schema === QUESTION_SCHEMA ? { results: [{ key: 'q1', verdict: 'approve', confidence: 'high', wrong_answers: [], missing_answers: [], reason: 'Fine.' }] } : { results: [] }));
  const r = await runChecker(db, { gemini: ai });
  assertEquals(ai.calls[0].schema, SIMILAR_SCHEMA, 'repeats first');
  assertEquals([r.status, r.similar.compared, r.similar.pairs, r.similar.same, r.questions.autoRejected], ['succeeded', 2, 1, 1, 0]);
  const { rows: [q] } = await db.query('select status from questions where id = $1', [waiting.id]);
  assertEquals(q.status, 'reviewing', 'left for an editor, though auto_duplicates is on');
  const { rows: [b] } = await db.query(`select verdict, details from bot_checks where target_type = 'question' and target_id = $1`, [waiting.id]);
  assertEquals(b.verdict, 'unsure', 'ready by the AI\'s fact-check, but for an editor to judge: not "needs fixing first"');
  assertEquals(b.details.rules, [], 'not a problem to fix');
  assertStringIncludes(b.details.notes.join(' '), `The AI thinks it asks the same as the live question “${live.text}” (Both ask for the same thing.)`);
});

Deno.test('without an AI key, or with the switch off, the checker compares nothing', async () => {
  const db = await createTestDb();
  await bank(db, 3);
  const keyless = await runChecker(db, {});
  assertEquals([keyless.similar.compared, keyless.similar.waiting], [0, 3], 'it says how many wait for a key');
  await setCheckerConfig(db, { ai_similar: false }, { actor: null });
  const ai = similarAi([]);
  const r = await runChecker(db, { gemini: ai });
  assertEquals([r.similar.compared, ai.calls.filter(c => c.schema === SIMILAR_SCHEMA).length], [0, 0]);
  await setCheckerConfig(db, { ai_similar: true }, { actor: null });
  assertEquals((await runChecker(db, { gemini: ai }, { only: 'similar' })).similar.compared, 3);
});

Deno.test('Insights lists a pair the rules and the AI both relate once, as closely as it is related', async () => {
  const db = await createTestDb();
  const qs = await bank(db, 3);
  await db.query(`insert into question_relations (question_id, related_id, kind, similarity) values ($1, $2, 'variant', 0.5)`, [qs[0].id, qs[1].id]);
  await db.query(`insert into question_relations (question_id, related_id, kind, source, note) values ($2, $1, 'duplicate', 'ai', 'Same thing.')`, [qs[0].id, qs[1].id]);
  const { relatedLive } = await repetitive(db);
  assertEquals(relatedLive.map(r => [r.kind, r.source, r.note]), [['duplicate', 'ai', 'Same thing.']]);
  // So does each question's page.
  const { related } = await getQuestion(db, qs[0].id);
  assertEquals(related.map(r => [r.text, r.kind, r.source]), [[qs[1].text, 'duplicate', 'ai']]);
});

Deno.test('backups keep the AI\'s pairs and comparisons, and a backup from before them still restores', async () => {
  const src = await createTestDb();
  const qs = await bank(src, 3);
  await relateSome(src, qs);
  const backup = JSON.parse(JSON.stringify(await createBackup(src)));
  const dst = await createTestDb();
  const restored = await restoreBackup(dst, backup);
  assertEquals([restored.question_relations, restored.question_similarity_checks], [2, 3]);
  assertEquals((await compareSimilar(dst, { gemini: similarAi([]) })).compared, 0, 'nothing to compare again');

  // Before this change, links had no source: they were all the rules'.
  const old = JSON.parse(JSON.stringify(backup));
  old.tables.question_relations = old.tables.question_relations.filter(r => r.source === 'rules').map(({ source: _s, note: _n, ...r }) => r);
  delete old.tables.question_similarity_checks;
  const dst2 = await createTestDb();
  await restoreBackup(dst2, old);
  const { rows } = await dst2.query('select source, kind from question_relations');
  assertEquals(rows, [{ source: 'rules', kind: 'variant' }]);
});
// One pair from the rules and one from the AI, and every question compared.
async function relateSome(db, qs) {
  await db.query(`insert into question_relations (question_id, related_id, kind, similarity) values ($1, $2, 'variant', 0.5)`, [qs[0].id, qs[1].id]);
  await compareSimilar(db, { gemini: similarAi([[qs[1].text, qs[2].text, 'close', 'Alike.']]) });
}

// ---------------------------------------------------------------- the forecast
Deno.test('the forecast says when the daily first has to repeat a question, and how many it needs never to', async () => {
  const db = await createTestDb();
  const qs = await bank(db, 20);
  const f = await repeatForecast(db, { today: '2027-01-01' });
  // Seven a day: two days of new questions, then six new ones are left for the third.
  assertEquals(f, { today: '2027-01-01', perDay: 7, cooldownDays: 30, playable: 20, needed: 210, repeatsFrom: '2027-01-03', daysLeft: 2, scheduled: false });

  // Questions asked lately aren't free again yet.
  for (const q of qs.slice(0, 14)) await db.query(`insert into question_usage (question_id, used_on, context) values ($1, '2026-12-20', 'daily')`, [q.id]);
  assertEquals((await repeatForecast(db, { today: '2027-01-01' })).repeatsFrom, '2027-01-01');

  // A shorter wait: going round 20 questions takes long enough.
  await db.query(`update scoring_config set value = value || '{"cooldown_days": 2}' where key = 'daily'`);
  assertEquals((await repeatForecast(db, { today: '2027-01-01' })).repeatsFrom, null);

  // A day already made that had to repeat one is the answer.
  await db.query(`insert into daily_challenges (day, selection) values ('2027-01-02', '{"relaxed": ["difficulty_mix", "category_limit", "variant_cooldown", "cooldown"]}')`);
  const made = await repeatForecast(db, { today: '2027-01-01' });
  assertEquals([made.repeatsFrom, made.daysLeft, made.scheduled], ['2027-01-02', 1, true]);
});

Deno.test('the forecast starts after the days already made', async () => {
  const db = await createTestDb();
  await bank(db, 14);
  const today = '2027-02-01';
  await scheduleDay(db, today);
  // Today took seven; the other seven are tomorrow's, and the day after has to repeat.
  assertEquals((await repeatForecast(db, { today })).repeatsFrom, '2027-02-03');
});

// ---------------------------------------------------------------- topping the bank up
// A fake AI that writes as many new prompts as asked for, in the category asked for.
function writer() {
  const calls = [];
  let made = 0;
  return {
    calls,
    generateJson: prompt => {
      const [, n, category] = prompt.match(/Write (\d+) new prompts for the category "([a-z-]+)"/);
      calls.push({ n: Number(n), category });
      const questions = Array.from({ length: Number(n) }, () => {
        const w = `thing${made++}`;
        const names = Array.from({ length: 40 }, (_, i) => `${w} answer ${i}`);
        return { text: `Name a famous ${w}`, category, difficulty: 2, copper: names.slice(0, 5), silver: names.slice(5, 12), gold: names.slice(12, 24), relic: names.slice(24) };
      });
      return Promise.resolve({ model: 'gemini-test', json: { questions } });
    },
  };
}

Deno.test('the bank is topped up while it is short, in batches, each to the thinnest category', async () => {
  const db = await createTestDb();
  await bank(db, 5);
  // Two days of dailies: 14 questions, so 9 are missing.
  await db.query(`update scoring_config set value = value || '{"top_up_days": 2, "top_up_batch_size": 4, "top_up_batches": 3}' where key = 'ai'`);
  assertEquals(await bankShortfall(db), { playable: 5, waiting: 0, days: 2, target: 14, short: 9 });
  const ai = writer();
  const r = await topUpBank(db, { gemini: ai });
  assertEquals([r.status, r.before.short, r.after.short, r.batches.map(b => b.created.length)], ['done', 9, 0, [4, 4, 1]]);
  assertEquals(ai.calls.map(c => c.n), [4, 4, 1], 'no more than are missing');
  assertEquals(new Set(ai.calls.map(c => c.category)).size, 3, 'questions waiting count, so each batch goes to another category');
  const { rows: jobs } = await db.query(`select params->>'top_up' as top_up from ai_content_jobs order by id`);
  assertEquals(jobs.map(j => j.top_up), ['true', 'true', 'true']);
  const { rows: [w] } = await db.query(`select count(*)::int as n from questions where status = 'pending'`);
  assertEquals(w.n, 9, 'everything waits for an editor');

  const again = await topUpBank(db, { gemini: ai });
  assertEquals([again.batches.length, ai.calls.length], [0, 3], 'questions waiting for approval count: nothing more is asked for');
});

Deno.test('waiting questions that won\'t be approved as they are don\'t hold the top-up back', async () => {
  const db = await createTestDb();
  const [live] = await bank(db, 1);
  const [dup, rejected, fine] = await bank(db, 3, { approve: false, from: 1 });
  // Approval refuses a duplicate (by the rules) of a question in play; the checker said to reject another.
  await db.query(`insert into question_relations (question_id, related_id, kind) values ($1, $2, 'duplicate')`, [dup.id, live.id]);
  await db.query(`insert into bot_checks (target_type, target_id, verdict, fingerprint) values ('question', $1, 'reject', 'x')`, [rejected.id]);
  // A pair the AI found doesn't stop an approval, so that one still counts.
  await db.query(`insert into question_relations (question_id, related_id, kind, source) values ($1, $2, 'duplicate', 'ai')`, [fine.id, live.id]);
  const s = await bankShortfall(db);
  assertEquals([s.playable, s.waiting], [1, 1]);
});

Deno.test('a run of the AI batches: hourly only the queued ones, daily the top-up, weekly one new batch', async () => {
  const db = await createTestDb();
  await bank(db, 5);
  await db.query(`update scoring_config set value = value || '{"top_up_days": 1, "top_up_batch_size": 4}' where key = 'ai'`);
  const ai = writer();
  const hourly = await runAiBatches(db, { gemini: ai }, { queuedOnly: true });
  assertEquals([hourly.queued, hourly.batch, hourly.topUp, ai.calls.length], [[], null, null, 0]);
  const daily = await runAiBatches(db, { gemini: ai }, { topUp: true, category: 'sport', count: 9 });
  assertEquals([daily.batch, daily.topUp.batches.length, ai.calls.map(c => c.n)], [null, 1, [2]], 'only what is missing (7 - 5), never a weekly batch');
  const weekly = await runAiBatches(db, { gemini: ai }, { category: 'sport', count: 3 });
  assertEquals([weekly.topUp, weekly.batch.category, ai.calls.at(-1)], [null, 'sport', { n: 3, category: 'sport' }]);
});

Deno.test('topping up can be turned off, and stops at a failed batch', async () => {
  const db = await createTestDb();
  await bank(db, 2);
  await db.query(`update scoring_config set value = value || '{"top_up": false}' where key = 'ai'`);
  const ai = writer();
  assertEquals([(await topUpBank(db, { gemini: ai })).status, ai.calls.length], ['skipped', 0]);
  await db.query(`update scoring_config set value = value || '{"top_up": true}' where key = 'ai'`);
  const down = { generateJson: () => Promise.reject(Object.assign(new Error('HTTP 503'), { code: 'unavailable' })) };
  const r = await topUpBank(db, { gemini: down });
  assertEquals([r.batches.length, r.batches[0].status, r.after.short], [1, 'failed', r.before.short]);
});

Deno.test('the overview says when repeats start and how far short the bank is', async () => {
  const db = await createTestDb();
  await bank(db, 10);
  const { repeats } = await overview(db);
  assertEquals([repeats.playable, repeats.needed, repeats.target, repeats.short, repeats.topUp, repeats.scheduled], [10, 210, 280, 270, true, false]);
  assertEquals(repeats.daysLeft, 1, 'one day of new questions, then a repeat');
});
