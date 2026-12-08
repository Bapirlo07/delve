// Wikidata pipeline tests. A fake fetch stands in for the network, so these run offline and can
// simulate rate limits, outages and timeouts.
import { assert, assertEquals, assertRejects, assertStringIncludes, assertThrows } from '@std/assert';
import {
  buildSelection, buildNames, parseIds, parseBindings, createClient, cleanRows, rankAnswers, buildCategory, toTierStrings, tierCutoffs,
  WikidataError, SPARQL_ENDPOINT, WIKIPEDIA_API, QUERY_LIMIT,
} from '../engine/wikidata.js';

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

function binding(id, label, title = label, alts = []) {
  return {
    item: { value: `http://www.wikidata.org/entity/${id}` },
    label: { value: label },
    title: { value: title },
    ...(alts.length ? { alts: { value: alts.join('|') } } : {}),
  };
}
const sparqlBody = rows => ({ results: { bindings: rows } });

// A fake clock: sleep() advances time instantly and records how long it was asked to wait.
function fakeTime() {
  let t = 1_000_000;
  const sleeps = [];
  return { now: () => t, sleep: async ms => { sleeps.push(ms); t += ms; }, sleeps, advance: ms => { t += ms; } };
}

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url: String(url), init }); return handler(String(url), calls.length, init); };
  f.calls = calls;
  return f;
}

function client(fetch, extra = {}) {
  const time = extra.time || fakeTime();
  return { time, c: createClient({ userAgent: 'DelveTest/1.0 (test)', fetch, sleep: time.sleep, now: time.now, minIntervalMs: 1000, ...extra }) };
}

// ---------------------------------------------------------------- query building
Deno.test('a list keeps only current entities with an English article, and its names include spelling variants', () => {
  const q = buildSelection({ where: '?item wdt:P31 wd:Q11344.' });
  assertStringIncludes(q, 'SELECT DISTINCT ?item');
  assertStringIncludes(q, '?item wdt:P31 wd:Q11344.');
  assertStringIncludes(q, 'FILTER NOT EXISTS { ?item wdt:P576 [] }');
  assertStringIncludes(q, 'schema:isPartOf <https://en.wikipedia.org/>');
  assertStringIncludes(q, 'LIMIT 700');
  // Choosing the items asks for no names: that is what made long lists time out.
  assertEquals(/label|altLabel/.test(q), false);
  // A list can keep what has ended: a band that split up is still an answer to "name a band".
  const kept = buildSelection({ where: '?item wdt:P31 wd:Q215380.', former: true });
  assertEquals(kept.includes('P576'), false);
  assertStringIncludes(kept, 'schema:isPartOf <https://en.wikipedia.org/>');
  const n = buildNames(['Q556', 'Q560']);
  assertStringIncludes(n, 'VALUES ?item { wd:Q556 wd:Q560 }');
  assertStringIncludes(n, 'schema:isPartOf <https://en.wikipedia.org/>; schema:name ?title');
  assertStringIncludes(n, '"en-gb"');
  assertEquals(n.includes('LIMIT'), false);
  // Names written the same in every language ("Goldfinger") are kept under "mul" with no
  // English label: such an item still has a name, and its "mul" names count as English ones.
  assertStringIncludes(n, 'COALESCE(SAMPLE(?en), SAMPLE(?mul)) AS ?label');
  assertStringIncludes(n, 'OPTIONAL { ?item rdfs:label ?mul. FILTER(LANG(?mul) = "mul") }');
  assertStringIncludes(n, '"en-ca", "mul"');
});

Deno.test('the list of items keeps each entity once and drops anything that is not an item', () => {
  const item = id => ({ item: { value: `http://www.wikidata.org/entity/${id}` } });
  assertEquals(parseIds(sparqlBody([item('Q5'), item('Q7'), item('Q5'), item('L9'), {}])), ['Q5', 'Q7']);
  assertThrows(() => parseIds({}), WikidataError);
});

Deno.test('response rows keep the entity id and drop incomplete rows', () => {
  const rows = parseBindings(sparqlBody([
    binding('Q1', 'Hydrogen', 'Hydrogen', ['H2', 'Hydrogenium']),
    { item: { value: 'http://www.wikidata.org/entity/Q2' }, label: { value: 'No article' } },
    binding('L5', 'Not an item'),
  ]));
  assertEquals(rows, [{ entityId: 'Q1', label: 'Hydrogen', title: 'Hydrogen', alts: ['H2', 'Hydrogenium'], family: null }]);
  assertThrows(() => parseBindings({}), WikidataError);
});

// ---------------------------------------------------------------- client behaviour
Deno.test('a User-Agent is required and sent', async () => {
  let threw = false;
  try { createClient({ fetch: () => {} }); } catch (e) { threw = e instanceof WikidataError; }
  assert(threw);
  const f = fakeFetch(() => json(sparqlBody([])));
  await client(f).c.sparql('SELECT 1');
  assertEquals(f.calls[0].init.headers['User-Agent'], 'DelveTest/1.0 (test)');
  assert(f.calls[0].url.startsWith(SPARQL_ENDPOINT));
});

Deno.test('rate limiting: waits as long as Retry-After asks, then succeeds', async () => {
  const f = fakeFetch((url, n) => (n === 1 ? json({}, 429, { 'retry-after': '7' }) : json(sparqlBody([binding('Q1', 'Gold')]))));
  const { c, time } = client(f);
  const rows = await c.sparql('SELECT 1');
  assertEquals(rows.length, 1);
  assert(time.sleeps.includes(7000), `expected a 7 s wait, got ${time.sleeps}`);
  assertEquals(c.stats.retries, 1);
});

Deno.test('server errors back off and finally give up with a clear error', async () => {
  const f = fakeFetch(() => json({}, 503));
  const { c, time } = client(f, { maxRetries: 3 });
  await assertRejects(() => c.sparql('SELECT 1'), WikidataError, 'HTTP 503 after 4 tries');
  assertEquals(f.calls.length, 4);
  const backoffs = time.sleeps.filter(ms => ms >= 2000);
  assertEquals(backoffs, [2000, 4000, 8000]);
});

Deno.test('a bad request is not retried', async () => {
  const f = fakeFetch(() => new Response('syntax error', { status: 400 }));
  const { c } = client(f);
  const e = await assertRejects(() => c.sparql('SELECT'), WikidataError, 'HTTP 400');
  assertEquals(e.code, 'http');
  assertEquals(f.calls.length, 1);
});

Deno.test('network failures are retried', async () => {
  const f = fakeFetch((url, n) => { if (n < 3) throw new TypeError('connection reset'); return json(sparqlBody([])); });
  const { c } = client(f);
  assertEquals(await c.sparql('SELECT 1'), []);
  assertEquals(f.calls.length, 3);
});

Deno.test('a request that hangs is cut off by the timeout', async () => {
  const f = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const c = createClient({ userAgent: 'DelveTest/1.0', fetch: f, timeoutMs: 20, maxRetries: 0, minIntervalMs: 0 });
  await assertRejects(() => c.sparql('SELECT 1'), WikidataError, 'Request failed after 1 tries');
});

Deno.test('a response that stalls while its body is read is cut off by the timeout', async () => {
  const f = (url, init) => Promise.resolve({
    ok: true, status: 200, headers: new Headers(),
    json: () => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
  });
  const c = createClient({ userAgent: 'DelveTest/1.0', fetch: f, timeoutMs: 20, maxRetries: 0, minIntervalMs: 0 });
  const e = await assertRejects(() => c.sparql('SELECT 1'), WikidataError, 'timed out reading the response');
  assertEquals(e.code, 'timeout');
});

Deno.test('a cut-off response body is retried, then a clear error if it keeps happening', async () => {
  const f = fakeFetch((url, n) => (n === 1 ? new Response('{"results": {"bindings": [', { status: 200 }) : json(sparqlBody([binding('Q1', 'Gold')]))));
  const { c } = client(f);
  assertEquals((await c.sparql('SELECT 1')).length, 1);
  assertEquals(f.calls.length, 2);
  const broken = fakeFetch(() => new Response('<html>timeout</html>', { status: 200 }));
  const e = await assertRejects(() => client(broken, { maxRetries: 1 }).c.sparql('SELECT 1'), WikidataError, 'unreadable response');
  assertEquals(e.code, 'bad_response');
});

Deno.test('names with symbols are kept, and each typed form appears once in a daily file', () => {
  const { items } = cleanRows([
    { entityId: 'Q2407', label: 'C++', title: 'C++', alts: [] },
    { entityId: 'Q15777', label: 'C', title: 'C (programming language)', alts: [] },
    { entityId: 'Q2370', label: 'C#', title: 'C Sharp (programming language)', alts: ['C Sharp'] },
  ]);
  assertEquals(items.map(i => i.label), ['C++', 'C', 'C#']);
  const t = toTierStrings([
    { canonical: 'Real Madrid', provisionalTier: 0, aliases: [{ text: 'Real' }] },
    { canonical: 'Real Sociedad', provisionalTier: 2, aliases: [{ text: 'Real' }, { text: 'La Real' }] },
    { canonical: 'Sporting CP', provisionalTier: 3, aliases: [{ text: 'real madrid' }] },
  ]);
  assertEquals(t, ['Real Madrid|Real', '', 'Real Sociedad|La Real', 'Sporting CP']);
});

Deno.test('requests are spaced out by the minimum interval', async () => {
  const f = fakeFetch(() => json(sparqlBody([])));
  const { c, time } = client(f);
  await c.sparql('SELECT 1');
  await c.sparql('SELECT 2');
  time.advance(300);
  await c.sparql('SELECT 3');
  assertEquals(time.sleeps, [1000, 700]);
});

Deno.test('cached responses are reused until they expire', async () => {
  const store = new Map();
  const cache = { get: async k => store.get(k) ?? null, set: async (k, v) => { store.set(k, v); } };
  const f = fakeFetch(() => json(sparqlBody([binding('Q1', 'Gold')])));
  const { c, time } = client(f, { cache, cacheTtlMs: 60_000 });
  await c.sparql('SELECT 1');
  await c.sparql('SELECT 1');
  assertEquals(f.calls.length, 1);
  assertEquals(c.stats.cacheHits, 1);
  time.advance(61_000);
  await c.sparql('SELECT 1');
  assertEquals(f.calls.length, 2);
});

Deno.test('page views are fetched 50 titles at a time and follow redirects', async () => {
  const titles = Array.from({ length: 120 }, (_, i) => `Item ${i}`).concat(['Groenendael']);
  const f = fakeFetch(url => {
    assert(url.startsWith(WIKIPEDIA_API));
    const batch = decodeURIComponent(url.match(/titles=([^&]*)/)[1]).split('|');
    const redirects = batch.includes('Groenendael') ? [{ from: 'Groenendael', to: 'Belgian Shepherd' }] : [];
    const pages = batch.filter(t => t !== 'Groenendael').map((t, i) => ({ title: t, pageviews: { a: 10 + i, b: null } }));
    if (redirects.length) pages.push({ title: 'Belgian Shepherd', pageviews: { a: 5000 } });
    return json({ query: { redirects, pages } });
  });
  const { c } = client(f);
  const { views, resolved } = await c.pageviews(titles);
  assertEquals(f.calls.length, 3);
  assertEquals(views.get('Item 0'), 10);
  assertEquals(resolved.get('Groenendael'), 'Belgian Shepherd');
  assertEquals(views.get('Groenendael'), 5000);
});

Deno.test('a name that leads to a disambiguation page is reported, since its views say nothing', async () => {
  const f = fakeFetch(url => {
    assert(url.includes('prop=pageviews%7Cpageprops') && url.includes('ppprop=disambiguation'));
    return json({ query: {
      normalized: [{ from: 'mars', to: 'Mars' }],
      redirects: [{ from: 'Merkur', to: 'Mercury' }],
      pages: [
        { title: 'Mars', pageviews: { a: 900 } },
        { title: 'Mercury', pageviews: { a: 40 }, pageprops: { disambiguation: '' } },
        { title: 'Planet Zog', missing: true },
      ],
    } });
  });
  const { c } = client(f);
  const { views, ambiguous } = await c.pageviews(['mars', 'Mercury', 'Merkur', 'Planet Zog']);
  assertEquals([...ambiguous].sort(), ['Mercury', 'Merkur'], 'by the name that was asked about, redirects included');
  assertEquals([views.get('mars'), views.has('Planet Zog')], [900, false]);
});

// ---------------------------------------------------------------- cleaning and ranking
Deno.test('unsuitable entities are dropped with a reason', () => {
  const { items, dropped } = cleanRows([
    { entityId: 'Q1', label: 'Hokkaido Prefecture', title: 'Hokkaido', alts: ['Hokkaidō', 'JP-01', 'HOKKAIDO', 'Ezo'] },
    { entityId: 'Q2', label: 'Q2', title: 'x', alts: [] },
    { entityId: 'Q3', label: 'A very long name that nobody could ever type in twenty-five seconds', title: 'y', alts: [] },
    { entityId: 'Q4', label: '東京都', title: 'Tokyo', alts: [] },
    { entityId: 'Q5', label: 'hokkaido prefecture', title: 'z', alts: [] },
    { entityId: 'Q6', label: 'Aomori Prefecture (Japan)', title: 'Aomori', alts: ['Aomori, Japan'] },
    { entityId: 'Q1', label: 'Hokkaido Prefecture', title: 'Hokkaido', alts: [] },
  ], { dropSuffix: ' Prefecture' });
  assertEquals(items.map(i => i.label), ['Hokkaido Prefecture', 'Aomori Prefecture']);
  // "JP-01" and "HOKKAIDO" look like codes and are dropped; "Hokkaidō" types the same as
  // "Hokkaido" so only one is stored; the old name "Ezo" is kept.
  assertEquals(items[0].aliases, ['Hokkaido', 'Ezo']);
  assertEquals(items[1].aliases, ['Aomori', 'Aomori Japan']);
  assertEquals(dropped.map(d => d.reason), ['no English label', 'name too long', 'not in Latin script', 'same name as Q1']);
});

Deno.test('short forms of club names are accepted, and lowercase names get capitals', () => {
  const trimPatterns = [/\s+(A\.?F\.?C\.?|F\.?C\.?)$/i, /^(F\.?C\.?)\s+/i];
  const { items } = cleanRows([
    { entityId: 'Q18656', label: 'Manchester United F.C.', title: 'Manchester United F.C.', alts: ['Man Utd', 'MUFC'] },
    { entityId: 'Q131', label: 'FC Porto', title: 'FC Porto', alts: ['Futebol Clube do Porto'] },
    { entityId: 'Q5994', label: 'piano', title: 'Piano', alts: ['pianoforte'] },
  ], { trimPatterns });
  assertEquals(items[0].aliases, ['Manchester United', 'Man Utd']);
  assertEquals(items[1].aliases, ['Porto', 'Futebol Clube do Porto']);
  assertEquals(items[2].label, 'Piano');
  assertEquals(items[2].aliases, ['Pianoforte']);
});

Deno.test('a category can exclude names by pattern, and trimmed names still pass the alias checks', () => {
  const { items, dropped } = cleanRows([
    { entityId: 'Q1406', label: 'Microsoft Windows', title: 'Microsoft Windows', alts: [] },
    { entityId: 'Q11215', label: 'Windows 7', title: 'Windows 7', alts: [] },
    { entityId: 'Q9617', label: 'Arsenal F.C.', title: 'Arsenal F.C.', alts: ['1886 FC'] },
  ], { excludeLabel: /\d/, trimPatterns: [/\s+F\.?C\.?$/i] });
  assertEquals(items.map(i => i.label), ['Microsoft Windows', 'Arsenal F.C.']);
  assertEquals(dropped.map(d => d.reason), ['excluded by category rule']);
  // "1886 FC" trims to "1886" (no letters) and is itself all digits and capitals like a code,
  // so neither form is accepted.
  assertEquals(items[1].aliases, ['Arsenal']);
});

Deno.test('a list can name its answers by their Wikipedia article, keeping the label as another name', () => {
  const rows = [
    { entityId: 'Q1', label: 'Carcharhinus leucas', title: 'Bull shark', alts: ['Zambezi shark'], family: null },
    { entityId: 'Q2', label: 'great white shark', title: 'Great white shark', alts: ['white pointer'], family: null },
    { entityId: 'Q3', label: 'Rhincodon typus', title: 'Whale shark (fish)', alts: [], family: null },
    { entityId: 'Q4', label: 'Panthera tigris altaica', title: 'Siberian Tiger', alts: [], family: null },
  ];
  const byLabel = cleanRows(rows, {}).items;
  assertEquals(byLabel.map(i => i.label), ['Carcharhinus leucas', 'Great White Shark', 'Rhincodon typus', 'Panthera tigris altaica']);
  const byArticle = cleanRows(rows, { articleNames: true }).items;
  // Cased like the other answers; a title with its own capitals is left as it is.
  assertEquals(byArticle.map(i => i.label), ['Bull Shark', 'Great White Shark', 'Whale Shark', 'Siberian Tiger']);
  assertEquals(byArticle[0].aliases, ['Carcharhinus leucas', 'Zambezi shark']);
  // The label is not repeated as another name when it types the same as the article.
  assertEquals(byArticle[1].aliases, ['White Pointer']);
  assertEquals(byArticle[2].aliases, ['Rhincodon typus']);
});

Deno.test('an item whose name is too long to show gets a shorter one, and is left out only if it has none', () => {
  const row = (entityId, label, alts = []) => ({ entityId, label, title: label, alts, family: null });
  const rows = [
    row('Q1', 'Hartsfield–Jackson Atlanta International Airport', ['Atlanta Airport', 'ATL']),
    row('Q2', 'Robert Gascoyne-Cecil, 3rd Marquess of Salisbury', ['Robert Arthur Talbot Gascoyne-Cecil', 'Robert Gascoyne-Cecil', 'Lord Salisbury']),
    row('Q3', 'Treaty on the Non-Proliferation of Nuclear Weapons', ['NPT', 'Non-Proliferation Treaty', 'Nuclear Non-Proliferation Treaty']),
    row('Q4', 'International Covenant on Economic, Social and Cultural Rights', ['ICESCR']),
    row('Q5', 'Heathrow Airport'),
  ];
  const { items, dropped } = cleanRows(rows, { trimPatterns: [/\s+(International )?Airport$/i] });
  // In order: the list's own ending removed; another name that is the start of the full one;
  // the longest other name. A code ("NPT") is not a name.
  assertEquals(items.map(i => i.label), ['Hartsfield–Jackson Atlanta', 'Robert Gascoyne-Cecil', 'Nuclear Non-Proliferation Treaty', 'Heathrow Airport']);
  // The full name is still accepted where the answer box, 48 characters, has room for it.
  assertEquals(items[0].aliases, ['Hartsfield–Jackson Atlanta International Airport', 'Atlanta', 'Atlanta Airport']);
  assertEquals(items[1].aliases, ['Robert Gascoyne-Cecil 3rd Marquess of Salisbury', 'Robert Arthur Talbot Gascoyne-Cecil', 'Lord Salisbury']);
  assertEquals(items[2].aliases, ['Non-Proliferation Treaty']);
  assertEquals(items[3].aliases, ['Heathrow']);
  assertEquals(dropped, [{ entityId: 'Q4', label: 'International Covenant on Economic, Social and Cultural Rights', reason: 'name too long' }]);
  // A long name the list's own rule leaves out stays out, whatever shorter names it has.
  const release = [row('Q6', 'Microsoft Windows 10 Anniversary Update for Workstations', ['Windows Redstone'])];
  assertEquals(cleanRows(release, { excludeLabel: /\d/ }).items, []);
  assertEquals(cleanRows(release, {}).items.map(i => i.label), ['Windows Redstone']);
});

Deno.test('people lists accept a family name only when exactly one person has it', () => {
  const people = [
    ['Q91', 'Abraham Lincoln', 'Lincoln'], ['Q8007', 'Franklin Delano Roosevelt', 'Roosevelt'],
    ['Q33866', 'Theodore Roosevelt', 'Roosevelt'], ['Q11613', 'Martin Luther King Jr.', 'King'],
    ['Q76', 'Barack Obama', 'Obama'], ['Q9', 'Plato', null], ['Q546079', 'Tu Youyou', 'Tu'],
  ].map(([entityId, label, family]) => ({ entityId, label, title: label, alts: [], family }));
  const { items } = cleanRows(people, { surnames: true });
  const aliases = Object.fromEntries(items.map(i => [i.label, i.aliases]));
  assertEquals(aliases['Abraham Lincoln'], ['Lincoln']);
  assertEquals(aliases['Barack Obama'], ['Obama']);
  assertEquals(aliases['Franklin Delano Roosevelt'], []);
  assertEquals(aliases['Theodore Roosevelt'], []);
  assertEquals(aliases['Martin Luther King Jr.'], ['King']);
  assertEquals(aliases['Plato'], []);
  // Family name first: the family name is "Tu", never the given name "Youyou".
  assertEquals(aliases['Tu Youyou'], ['Tu']);
  assertEquals(cleanRows(people, {}).items.find(i => i.label === 'Abraham Lincoln').aliases, []);
});

Deno.test('people queries ask for the family name; other queries do not', () => {
  const people = buildNames(['Q91'], { where: '?item wdt:P39 wd:Q11696.', surnames: true });
  assertStringIncludes(people, 'wdt:P734');
  // Family names are mostly kept under "mul"; the English label wins where there are both.
  assertStringIncludes(people, 'COALESCE(SAMPLE(?famEn), SAMPLE(?famMul)) AS ?family');
  assertEquals(buildNames(['Q556'], { where: '?item wdt:P31 wd:Q11344.' }).includes('P734'), false);
  const rows = parseBindings(sparqlBody([{ ...binding('Q91', 'Abraham Lincoln'), family: { value: 'Lincoln' } }]));
  assertEquals(rows[0].family, 'Lincoln');
});

Deno.test('answers are ranked into tiers by page views, redirects folded in', () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ entityId: `Q${i}`, label: `Breed ${i}`, title: `Breed ${i}`, aliases: [] }));
  items.push({ entityId: 'Q99', label: 'Groenendael', title: 'Groenendael', aliases: ['Groenendael dog'] });
  const views = new Map(items.map((it, i) => [it.title, 1000 - i * 10]));
  views.set('Belgian Shepherd', 5000);
  const resolved = new Map(items.map(it => [it.title, it.title]));
  resolved.set('Groenendael', 'Breed 3');
  const { answers, folded } = rankAnswers(items, { views, resolved });
  assertEquals(answers.length, 30);
  assertEquals(folded, [{ entityId: 'Q99', into: 'Q3' }]);
  assertEquals(answers.find(a => a.entityId === 'Q3').aliases.map(a => a.text), ['Groenendael', 'Groenendael dog']);
  assertEquals(answers[0].canonical, 'Breed 0');
  assertEquals(answers[0].provisionalTier, 0);
  assertEquals(answers.at(-1).provisionalTier, 3);
  const [c, s, g] = tierCutoffs(30);
  assertEquals(answers.filter(a => a.provisionalTier === 0).length, c);
  assertEquals(answers.filter(a => a.provisionalTier === 1).length, s - c);
  assertEquals(answers.filter(a => a.provisionalTier === 2).length, g - s);
});

// The query service's side of reading a list: its items for the first query, and for each
// later one the names of the items that query lists.
function listAnswer(rows, url) {
  const q = new URL(url).searchParams.get('query');
  if (!q.includes('VALUES ?item')) return json(sparqlBody(rows.map(r => ({ item: r.item }))));
  const asked = new Set(q.match(/wd:Q\d+/g).map(x => x.slice(3)));
  return json(sparqlBody(rows.filter(r => r.label && asked.has(r.item.value.split('/').pop()))));
}

Deno.test('a list is read in two steps: its items, then their names a hundred at a time', async () => {
  const rows = Array.from({ length: 250 }, (_, i) => binding(`Q${i + 1}`, `Lake ${i + 1}`));
  rows[7] = { item: rows[7].item }; // an item with no English label
  const f = fakeFetch(url => listAnswer(rows, url));
  const { c } = client(f);
  const def = { where: '?item wdt:P31 wd:Q23397.' };
  const got = await c.items(def);
  assertEquals([got.selected, got.truncated, got.rows.length], [250, false, 249]);
  assertEquals(got.rows[0], { entityId: 'Q1', label: 'Lake 1', title: 'Lake 1', alts: [], family: null });
  const queries = f.calls.map(x => new URL(x.url).searchParams.get('query'));
  assertEquals(queries.length, 4);
  assertEquals(queries[0], buildSelection(def));
  assertEquals(queries.slice(1).map(q => q.match(/wd:Q\d+/g).length), [100, 100, 50]);
  // As many items as a list may give means it was cut off.
  assertEquals((await c.items(def, { limit: 250 })).truncated, true);
  // Nothing found asks for no names.
  const none = fakeFetch(() => json(sparqlBody([])));
  assertEquals(await client(none).c.items(def), { rows: [], selected: 0, truncated: false });
  assertEquals(none.calls.length, 1);
});

Deno.test('a list that is too short is refused before anything is written', async () => {
  const few = Array.from({ length: 10 }, (_, i) => binding(`Q${i}`, `Thing ${i}`));
  const f = fakeFetch(url => (url.startsWith(SPARQL_ENDPOINT) ? listAnswer(few, url) : json({ query: { pages: [] } })));
  const { c } = client(f);
  const e = await assertRejects(() => buildCategory(c, { key: 't', where: '?item ?p ?o.' }), WikidataError, 'only 10 usable answers');
  assertEquals(e.code, 'too_few');
});

Deno.test('a list that was cut off is refused before its names are asked for', async () => {
  const many = Array.from({ length: QUERY_LIMIT }, (_, i) => binding(`Q${i + 1}`, `Thing ${i + 1}`));
  const f = fakeFetch(url => listAnswer(many, url));
  const { c } = client(f);
  const e = await assertRejects(() => buildCategory(c, { key: 't', where: '?item ?p ?o.' }), WikidataError, `${QUERY_LIMIT} items or more`);
  assertEquals(e.code, 'too_many');
  assertEquals(f.calls.length, 1);
  // One fewer is a whole list.
  const g = fakeFetch(url => (url.startsWith(SPARQL_ENDPOINT) ? listAnswer(many.slice(1), url) : json({ query: { pages: [] } })));
  const { answers } = await buildCategory(client(g).c, { key: 't', where: '?item ?p ?o.' });
  assertEquals(answers.length, QUERY_LIMIT - 1);
});

Deno.test('a list that has lost an answer everyone knows is refused', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => binding(`Q${i}`, `Volcano ${i}`, `Volcano ${i}`, i === 0 ? ['Mount Volcano Zero'] : []));
  const f = fakeFetch(url => (url.startsWith(SPARQL_ENDPOINT) ? listAnswer(rows, url) : json({ query: { pages: [] } })));
  const def = { key: 'v', where: '?item ?p ?o.', known: ['volcano 3', 'Mount Volcano Zero', 'Etna'] };
  const e = await assertRejects(() => buildCategory(client(f).c, def), WikidataError, 'would not accept Etna,');
  assertEquals(e.code, 'incomplete');
  // Another spelling, or another accepted name, counts as there.
  const { answers } = await buildCategory(client(f).c, { ...def, known: ['volcano 3', 'Mount Volcano Zero'] });
  assertEquals(answers.length, 30);
});

Deno.test('a full category build produces ranked answers and daily-file strings', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => binding(`Q${i}`, `Volcano ${i}`, `Volcano ${i}`, i === 0 ? ['Mount Volcano Zero'] : []));
  const f = fakeFetch(url => {
    if (url.startsWith(SPARQL_ENDPOINT)) return listAnswer(rows, url);
    const batch = decodeURIComponent(url.match(/titles=([^&]*)/)[1]).split('|');
    return json({ query: { pages: batch.map(t => ({ title: t, pageviews: { a: 1000 - Number(t.split(' ')[1]) } })) } });
  });
  const { c } = client(f);
  const { answers, stats } = await buildCategory(c, { key: 'v', where: '?item ?p ?o.' });
  assertEquals(stats.fetched, 30);
  assertEquals(answers[0].entityId, 'Q0');
  const t = toTierStrings(answers);
  assertEquals(t.length, 4);
  assert(t[0].startsWith('Volcano 0|Mount Volcano Zero,Volcano 1'));
});
