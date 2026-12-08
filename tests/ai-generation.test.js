import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createQuestion, setStatus, approveQuestion, getQuestion } from '../engine/question-bank.js';
import { createGemini, GeminiError, redact } from '../engine/gemini.js';
import { runBatch, processQueuedJobs, queueBatch, checkIdea, pickCategory, buildPrompt } from '../engine/ai-generation.js';
import { QUERY_LIMIT } from '../engine/wikidata.js';

// A Wikidata client whose list holds these rows, as engine/wikidata.js's items() returns them.
const listOf = rows => ({ items: () => Promise.resolve({ rows, selected: rows.length, truncated: rows.length >= QUERY_LIMIT }) });

const CATEGORIES = ['computing', 'entertainment', 'general-knowledge', 'geography', 'history', 'nature', 'science', 'sport'];

// An idea with n answers spread over the four tiers.
function idea(text, n = 40, extra = {}) {
  const names = Array.from({ length: n }, (_, i) => `${text.split(' ').pop()} ${i}`);
  return {
    text, category: 'science', difficulty: 2,
    copper: names.slice(0, 5), silver: names.slice(5, 12), gold: names.slice(12, 24), relic: names.slice(24), ...extra,
  };
}
const fakeGemini = (questions, model = 'gemini-test-flash') => {
  const calls = [];
  return { calls, generateJson: async (prompt, schema) => { calls.push({ prompt, schema }); return { model, json: typeof questions === 'function' ? questions() : { questions } }; } };
};

// ---------------------------------------------------------------- quality rules
Deno.test('a good idea passes; its answers are cleaned and tiered', () => {
  const c = checkIdea(idea('Name a noble gas or metal', 40, { copper: ['Gold|Au', 'Silver', 'gold'], silver: ['Iron, cast'] }), { category: 'science', categories: CATEGORIES, minAnswers: 20 });
  assertEquals(c.reasons, []);
  assertEquals(c.question.answers[0], { canonical: 'Gold', provisionalTier: 0, aliases: [{ text: 'Au', kind: 'alias' }] });
  assert(c.warnings.some(w => w.includes('repeated')));
  assertEquals(c.question.answers.find(a => a.canonical === 'Iron cast').provisionalTier, 1);
});

Deno.test('opinions, time-sensitive and badly formed prompts are rejected', () => {
  const opts = { category: 'science', categories: CATEGORIES, minAnswers: 30 };
  const why = text => checkIdea(idea(text), opts).reasons.join('; ');
  assertStringIncludes(why('Name the best planet'), 'subjective');
  assertStringIncludes(why('Name your favourite fruit'), 'subjective');
  assertStringIncludes(why('Name a current world leader'), 'time-sensitive');
  assertStringIncludes(why('Name a film from 2025'), 'time-sensitive');
  assertStringIncludes(why('List some rivers'), 'does not start with "Name"');
  assertStringIncludes(checkIdea(idea('Name a chess piece', 6), opts).reasons.join(), 'only 6 answers');
  assertStringIncludes(checkIdea({ ...idea('Name a river of Europe'), relic: [] }, opts).reasons.join(), 'no relic answers');
});

Deno.test('unknown category and difficulty fall back with a warning; risky Wikidata queries are ignored', () => {
  const c = checkIdea(idea('Name a moon of Jupiter', 40, { category: 'astrology', difficulty: 9, wikidata_where: '?item wdt:P31 wd:Q2537. SERVICE <http://evil> {}' }), { category: 'science', categories: CATEGORIES, minAnswers: 30 });
  assertEquals(c.reasons, []);
  assertEquals([c.question.category, c.question.difficulty, c.wikidataWhere], ['science', 2, null]);
  assertEquals(c.warnings.length, 3);
});

// ---------------------------------------------------------------- batches
Deno.test('a batch saves good questions as pending with a review item, and never approves them', async () => {
  const db = await createTestDb();
  const gemini = fakeGemini([idea('Name a bird of prey'), idea('Name a deep sea fish'), idea('Name the best bird')]);
  const r = await runBatch(db, { category: 'nature', count: 3 }, { gemini });
  assertEquals(r.status, 'succeeded');
  assertEquals(r.created.map(c => c.text), ['Name a bird of prey', 'Name a deep sea fish']);
  assertEquals(r.rejected.map(x => x.text), ['Name the best bird']);
  const q = await getQuestion(db, r.created[0].id);
  assertEquals(q.status, 'pending');
  assertEquals(q.answer_diversity, 40);
  assertEquals(q.sources[0].kind, 'ai');
  assertStringIncludes(q.sources[0].attribution, 'Gemini');
  const items = (await db.query(`select kind, status, payload from question_review_queue where kind = 'generated_question'`)).rows;
  assertEquals(items.length, 2);
  assertEquals(items[0].payload.job_id, r.jobId);
  const { rows: [job] } = await db.query('select status, model, result from ai_content_jobs where id = $1', [r.jobId]);
  assertEquals([job.status, job.model, job.result.created.length], ['succeeded', 'gemini-test-flash', 2]);
});

Deno.test('the prompt names the category, asks for JSON, and lists existing questions to avoid', async () => {
  const db = await createTestDb();
  await createQuestion(db, { text: 'Name a planet in our solar system', category: 'science', answers: ['Mars', 'Venus'] });
  const gemini = fakeGemini([]);
  await runBatch(db, { category: 'science', count: 2 }, { gemini });
  const { prompt, schema } = gemini.calls[0];
  assertStringIncludes(prompt, 'category "science"');
  assertStringIncludes(prompt, 'Name a planet in our solar system');
  assertStringIncludes(prompt, 'at least 30 correct answers');
  assertEquals(schema.required, ['questions']);
});

Deno.test('duplicates of existing questions, and of each other in the batch, are rejected', async () => {
  const db = await createTestDb();
  const breeds = Array.from({ length: 40 }, (_, i) => `Breed ${i}`);
  await createQuestion(db, { text: 'Name a dog breed', category: 'nature', answers: breeds });
  const copyAnswers = { copper: breeds.slice(0, 5), silver: breeds.slice(5, 12), gold: breeds.slice(12, 24), relic: breeds.slice(24) };
  const gemini = fakeGemini([idea('Name any breed of dog'), { ...idea('Name a canine variety'), ...copyAnswers }, idea('Name a type of cloud'), idea('Name a cloud type')]);
  const r = await runBatch(db, { category: 'nature', count: 4 }, { gemini });
  const reasons = Object.fromEntries(r.rejected.map(x => [x.text, x.reasons.join()]));
  assertStringIncludes(reasons['Name any breed of dog'], 'same wording');
  assertStringIncludes(reasons['Name a canine variety'], 'same answers');
  assertStringIncludes(reasons['Name a cloud type'], 'same wording as "Name a type of cloud"');
  assertEquals(r.created.map(c => c.text), ['Name a type of cloud']);
});

Deno.test('answers are cross-checked against Wikidata when a query is suggested', async () => {
  const db = await createTestDb();
  const confirmed = Array.from({ length: 30 }, (_, i) => `comet ${i}`);
  const wikidata = listOf(confirmed.map((label, i) => ({ entityId: `Q${i + 1}`, label, title: label, alts: [] })));
  const gemini = fakeGemini([idea('Name a famous comet', 40, { wikidata_where: '?item wdt:P31 wd:Q3559.' })]);
  const r = await runBatch(db, { category: 'science', count: 1 }, { gemini, wikidata });
  const { rows: [item] } = await db.query(`select payload from question_review_queue where question_id = $1`, [r.created[0].id]);
  assertEquals([item.payload.verification.confirmed, item.payload.verification.total], [30, 40]);
  assertEquals(item.payload.verification.share, 0.75);
  assertEquals(item.payload.verification.unconfirmed, Array.from({ length: 10 }, (_, i) => `comet ${i + 30}`));
});

Deno.test('the cross-check keeps every answer Wikidata didn\'t confirm, however many', async () => {
  const db = await createTestDb();
  const wikidata = listOf(Array.from({ length: 20 }, (_, i) => ({ entityId: `Q${i + 1}`, label: `moon ${i}`, title: `moon ${i}`, alts: [] })));
  const gemini = fakeGemini([idea('Name a moon', 120, { wikidata_where: '?item wdt:P31 wd:Q2537.' })]);
  const r = await runBatch(db, { category: 'science', count: 1 }, { gemini, wikidata });
  const { rows: [item] } = await db.query(`select payload from question_review_queue where question_id = $1`, [r.created[0].id]);
  const v = item.payload.verification;
  // The question checker counts on this: the answers not in the list are the ones Wikidata lists.
  assertEquals([v.confirmed, v.total, v.unconfirmed.length], [20, 120, 100]);
  assertEquals(v.truncated, false);
});

Deno.test('a cross-check whose query filled its limit says so', async () => {
  const db = await createTestDb();
  // As many rows as the query may return: there were probably more, so the query is too broad
  // to say much about any one answer. The question checker doesn't lean on such a cross-check.
  const wikidata = listOf(Array.from({ length: QUERY_LIMIT }, (_, i) => ({ entityId: `Q${i + 1}`, label: `thing ${i}`, title: `thing ${i}`, alts: [] })));
  const gemini = fakeGemini([idea('Name a thing', 40, { wikidata_where: '?item wdt:P31 wd:Q35120.' })]);
  const r = await runBatch(db, { category: 'science', count: 1 }, { gemini, wikidata });
  const { rows: [item] } = await db.query(`select payload from question_review_queue where question_id = $1`, [r.created[0].id]);
  assertEquals([item.payload.verification.truncated, item.payload.verification.wikidataItems], [true, QUERY_LIMIT]);
});

Deno.test('a Wikidata failure only adds a warning', async () => {
  const db = await createTestDb();
  const wikidata = { items: async () => { throw new Error('timeout'); } };
  const gemini = fakeGemini([idea('Name a famous comet', 40, { wikidata_where: '?item wdt:P31 wd:Q3559.' })]);
  const r = await runBatch(db, { category: 'science', count: 1 }, { gemini, wikidata });
  assertEquals(r.created.length, 1);
  assertStringIncludes(r.created[0].warnings.join(), 'cross-check failed');
});

Deno.test('with no key the job fails cleanly; with AI off nothing runs and queued batches wait', async () => {
  const db = await createTestDb();
  const noKey = await runBatch(db, { category: 'science' }, {});
  assertEquals([noKey.status, noKey.code], ['failed', 'no_key']);
  const queued = await queueBatch(db, { category: 'science' });
  await db.query(`update scoring_config set value = value || '{"enabled": false}' where key = 'ai'`);
  const off = await runBatch(db, { category: 'science' }, { gemini: fakeGemini([idea('Name a comet')]) });
  assertEquals([off.status, off.code], ['skipped', 'disabled']);
  assertEquals(await processQueuedJobs(db, { gemini: fakeGemini([idea('Name a comet')]) }), []);
  assertEquals((await db.query('select count(*)::int n from questions')).rows[0].n, 0);
  const { rows } = await db.query(`select id, status from ai_content_jobs order by id`);
  assertEquals(rows.map(j => j.status), ['failed', 'queued']);
  assertEquals(Number(rows[1].id), queued);
  // Back on: the queued batch runs.
  await db.query(`update scoring_config set value = value || '{"enabled": true}' where key = 'ai'`);
  assertEquals((await processQueuedJobs(db, { gemini: fakeGemini([idea('Name a famous comet')]) }))[0].status, 'succeeded');
});

Deno.test('an unexpected error still finishes the job, and later queued batches still run', async () => {
  const db = await createTestDb();
  const a = await queueBatch(db, { category: 'science' });
  const b = await queueBatch(db, { category: 'nature' });
  let calls = 0;
  const gemini = { generateJson: async () => {
    calls++;
    if (calls === 1) return { model: 'm', json: { get questions() { throw new TypeError('boom'); } } };
    return { model: 'm', json: { questions: [idea('Name a bird of prey')] } };
  } };
  const done = await processQueuedJobs(db, { gemini });
  assertEquals(done.map(d => [d.jobId, d.status]), [[a, 'failed'], [b, 'succeeded']]);
  const { rows: [job] } = await db.query('select status, error, finished_at from ai_content_jobs where id = $1', [a]);
  assertEquals(job.status, 'failed');
  assertStringIncludes(job.error, 'boom');
  assert(job.finished_at);
});

Deno.test('a batch left running by a crashed run is marked failed later', async () => {
  const db = await createTestDb();
  const id = await queueBatch(db, { category: 'science' });
  await db.query(`update ai_content_jobs set status = 'running', started_at = now() - interval '3 hours' where id = $1`, [id]);
  await processQueuedJobs(db, { gemini: fakeGemini([]) });
  const { rows: [job] } = await db.query('select status, error from ai_content_jobs where id = $1', [id]);
  assertEquals(job.status, 'failed');
  assertStringIncludes(job.error, 'stale');
});

Deno.test('a queued batch is claimed by one runner only', async () => {
  const db = await createTestDb();
  const id = await queueBatch(db, { category: 'science' });
  const gemini = fakeGemini([idea('Name a famous comet')]);
  const [x, y] = await Promise.all([
    runBatch(db, { jobId: id, category: 'science' }, { gemini }),
    runBatch(db, { jobId: id, category: 'science' }, { gemini }),
  ]);
  assertEquals([x.status, y.status].sort(), ['skipped', 'succeeded']);
  assertEquals(gemini.calls.length, 1);
});

Deno.test('second-person factual prompts are allowed', () => {
  const c = checkIdea(idea('Name a bone in your hand'), { category: 'science', categories: CATEGORIES, minAnswers: 30 });
  assertEquals(c.reasons, []);
  assertStringIncludes(checkIdea(idea('Name your favourite bone'), { category: 'science', categories: CATEGORIES, minAnswers: 30 }).reasons.join(), 'subjective');
});

Deno.test('a Gemini outage fails the job with the reason', async () => {
  const db = await createTestDb();
  const gemini = { generateJson: async () => { throw new GeminiError('unavailable', 'Gemini unavailable after 4 tries: HTTP 503'); } };
  const r = await runBatch(db, { category: 'science' }, { gemini });
  assertEquals([r.status, r.code], ['failed', 'unavailable']);
  const bad = await runBatch(db, { category: 'science' }, { gemini: fakeGemini(() => ({ nope: true })) });
  assertEquals(bad.code, 'bad_response');
});

Deno.test('queued batches run in order, and the category defaults to the thinnest one', async () => {
  const db = await createTestDb();
  for (const cat of CATEGORIES.filter(c => c !== 'sport')) {
    const q = await createQuestion(db, { text: `Name something about ${cat}`, category: cat, answers: Array.from({ length: 8 }, (_, i) => `${cat} ${i}`) });
    await setStatus(db, q.id, 'reviewing');
    await approveQuestion(db, q.id);
  }
  assertEquals(await pickCategory(db), 'sport');
  const a = await queueBatch(db, { category: 'history', count: 1 });
  const b = await queueBatch(db, {});
  const gemini = fakeGemini([idea('Name a medieval castle')]);
  const done = await processQueuedJobs(db, { gemini });
  assertEquals(done.map(d => [d.jobId, d.category]), [[a, 'history'], [b, 'sport']]);
  assertEquals((await db.query(`select count(*)::int n from ai_content_jobs where status = 'queued'`)).rows[0].n, 0);
});

// ---------------------------------------------------------------- client
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const reply = obj => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });

Deno.test('the client needs a key, picks the newest stable Flash model and sends JSON mode', async () => {
  await assertRejects(async () => createGemini({}), GeminiError, 'No Gemini API key');
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/models?')) return json({ models: [
      { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.6-flash-preview', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] });
    return reply({ questions: [] });
  };
  const g = createGemini({ apiKey: 'k', fetch, sleep: async () => {} });
  const r = await g.generateJson('hi', { type: 'object' });
  assertEquals(r.model, 'gemini-3.5-flash');
  const body = JSON.parse(calls[1].init.body);
  assertEquals(body.generationConfig.responseMimeType, 'application/json');
  assertEquals(calls[1].init.headers['x-goog-api-key'], 'k');
});

Deno.test('the client retries busy responses, drops the schema if refused, and rejects non-JSON', async () => {
  let n = 0;
  const g = createGemini({ apiKey: 'k', model: 'm', sleep: async () => {}, fetch: async (url, init) => {
    n++;
    if (n === 1) return json({}, 429);
    if (n === 2) return json({ error: { status: 'INVALID_ARGUMENT', message: 'Unknown name "responseJsonSchema" at generation_config' } }, 400);
    assertEquals(JSON.parse(init.body).generationConfig.responseJsonSchema, undefined);
    return reply({ ok: true });
  } });
  assertEquals((await g.generateJson('x', {})).json, { ok: true });
  const bad = createGemini({ apiKey: 'k', model: 'm', fetch: async () => json({ candidates: [{ content: { parts: [{ text: 'not json' }] } }] }) });
  await assertRejects(() => bad.generateJson('x', {}), GeminiError, 'valid JSON');
  const blocked = createGemini({ apiKey: 'k', model: 'm', fetch: async () => json({ promptFeedback: { blockReason: 'SAFETY' } }) });
  await assertRejects(() => blocked.generateJson('x', {}), GeminiError, 'blocked: SAFETY');
});

Deno.test('the prompt asks for verifiable, non-opinion, non-topical questions', () => {
  const p = buildPrompt({ category: 'sport', categories: CATEGORIES, count: 3, avoid: [], minAnswers: 30 });
  for (const s of ['verifiably true', 'No opinions', 'Nothing time-sensitive', 'Return JSON only']) assertStringIncludes(p, s);
});

Deno.test('rate limits wait as long as the API asks, or about a minute by default', async () => {
  const sleeps = [];
  let n = 0;
  const g = createGemini({ apiKey: 'k', model: 'm', sleep: async ms => { sleeps.push(ms); }, fetch: async () => {
    n++;
    if (n === 1) return json({ error: { code: 429, details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s' }] } }, 429);
    if (n === 2) return json({ error: { code: 429 } }, 429);
    return reply({ ok: true });
  } });
  await g.generateJson('x', {});
  assertEquals(sleeps, [37000, 30000]);
});

const MODELS = { models: [
  { name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] },
  { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
] };

Deno.test("logs name the model and include Google's own error message", async () => {
  const logs = [];
  const g = createGemini({ apiKey: 'k', model: 'gemini-x', maxRetries: 1, sleep: async () => {}, log: m => logs.push(m), fetch: async () =>
    json({ error: { code: 503, status: 'UNAVAILABLE', message: 'The model is overloaded. Please try again later.' } }, 503) });
  const e = await assertRejects(() => g.generateJson('x', {}), GeminiError);
  assertStringIncludes(e.message, 'UNAVAILABLE: The model is overloaded');
  assertStringIncludes(logs.join('\n'), 'using model gemini-x (pinned)');
  assertStringIncludes(logs.join('\n'), 'HTTP 503 (UNAVAILABLE: The model is overloaded');
});

Deno.test('an automatically chosen model that stays unavailable falls back to the next one', async () => {
  const logs = [];
  const tried = [];
  const g = createGemini({ apiKey: 'k', maxRetries: 0, sleep: async () => {}, log: m => logs.push(m), fetch: async url => {
    if (url.includes('/models?')) return json(MODELS);
    tried.push(url.match(/models\/([^:]+):/)[1]);
    return url.includes('gemini-3.5-flash') ? json({ error: { status: 'UNAVAILABLE', message: 'overloaded' } }, 503) : reply({ ok: 1 });
  } });
  const r = await g.generateJson('x', {});
  assertEquals([r.model, tried], ['gemini-2.5-flash', ['gemini-3.5-flash', 'gemini-2.5-flash']]);
  assertStringIncludes(logs.join('\n'), 'models available: gemini-3.5-flash, gemini-2.5-flash');
  assertStringIncludes(logs.join('\n'), 'trying gemini-2.5-flash');
});

Deno.test('a pinned model is never swapped, and bad output does not trigger a swap', async () => {
  const pinned = createGemini({ apiKey: 'k', model: 'gemini-3.5-flash', maxRetries: 0, sleep: async () => {}, fetch: async () => json({ error: { status: 'UNAVAILABLE' } }, 503) });
  await assertRejects(() => pinned.generateJson('x', {}), GeminiError, 'unavailable');
  const tried = [];
  const auto = createGemini({ apiKey: 'k', sleep: async () => {}, fetch: async url => {
    if (url.includes('/models?')) return json(MODELS);
    tried.push(url);
    return json({ candidates: [{ content: { parts: [{ text: 'not json' }] } }] });
  } });
  await assertRejects(() => auto.generateJson('x', {}), GeminiError, 'valid JSON');
  assertEquals(tried.length, 1);
});

Deno.test('after a fallback, the working model is used first for later calls', async () => {
  const tried = [];
  const g = createGemini({ apiKey: 'k', maxRetries: 0, sleep: async () => {}, fetch: async url => {
    if (url.includes('/models?')) return json(MODELS);
    tried.push(url.match(/models\/([^:]+):/)[1]);
    return url.includes('gemini-3.5-flash') ? json({ error: { status: 'UNAVAILABLE' } }, 503) : reply({ ok: 1 });
  } });
  await g.generateJson('x', {});
  await g.generateJson('y', {});
  assertEquals(tried, ['gemini-3.5-flash', 'gemini-2.5-flash', 'gemini-2.5-flash']);
});

Deno.test('project identifiers and keys are stripped from logged error text', async () => {
  assertEquals(redact("Quota exceeded for consumer 'projects/123456789' (project number 987654321)"), "Quota exceeded for consumer 'projects/…' (project number …)");
  assertEquals(redact('bad key AIzaSyA1234567890abcdefXYZ'), 'bad key …');
  const logs = [];
  const g = createGemini({ apiKey: 'k', model: 'm', maxRetries: 1, sleep: async () => {}, log: m => logs.push(m), fetch: async () =>
    json({ error: { status: 'RESOURCE_EXHAUSTED', message: "Quota exceeded for consumer 'projects/123456789'" } }, 429) });
  await assertRejects(() => g.generateJson('x', {}), GeminiError);
  assert(!logs.join('\n').includes('123456789'));
});

Deno.test('a bad request that is not about the schema is reported as it is', async () => {
  let calls = 0;
  const logs = [];
  const g = createGemini({ apiKey: 'k', model: 'm', log: m => logs.push(m), fetch: async () => {
    calls++;
    return json({ error: { status: 'INVALID_ARGUMENT', message: 'Request payload size exceeds the limit' } }, 400);
  } });
  const e = await assertRejects(() => g.generateJson('x', {}), GeminiError, 'payload size exceeds');
  assertEquals([e.code, calls], ['bad_request', 1]);
  assert(!logs.join().includes('schema output refused'));
});

Deno.test('a removed model (404) falls back to the next one, but a pinned one does not', async () => {
  const tried = [];
  const g = createGemini({ apiKey: 'k', sleep: async () => {}, fetch: async url => {
    if (url.includes('/models?')) return json(MODELS);
    tried.push(url.match(/models\/([^:]+):/)[1]);
    return url.includes('gemini-3.5-flash') ? json({ error: { status: 'NOT_FOUND', message: 'models/gemini-3.5-flash is not found' } }, 404) : reply({ ok: 1 });
  } });
  const r = await g.generateJson('x', {});
  assertEquals([r.model, tried], ['gemini-2.5-flash', ['gemini-3.5-flash', 'gemini-2.5-flash']]);
  const pinned = createGemini({ apiKey: 'k', model: 'gemini-3.5-flash', fetch: async () => json({ error: { status: 'NOT_FOUND' } }, 404) });
  const e = await assertRejects(() => pinned.generateJson('x', {}), GeminiError);
  assertEquals(e.code, 'not_found');
});
