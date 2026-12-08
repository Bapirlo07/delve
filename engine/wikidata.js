// Wikidata access for building question answer lists.
//
// Everything here runs in background jobs only (the daily generator and the database import),
// never during a game. It is plain JavaScript and works in Node and Deno.
//
// - createClient(): polite HTTP client with spacing between requests, retries that honour
//   Retry-After, timeouts and an optional cache
// - buildCategory(): reads a category's items and their names, cleans the results and ranks
//   answers by English Wikipedia page views into provisional rarity tiers

import { normalizeAnswer, displayName } from './normalize.js';

export const SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';
export const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';
export const SOURCE_LICENSE = 'CC0 1.0 (Wikidata data and Wikimedia page view counts)';
export const SOURCE_ATTRIBUTION = 'Wikidata contributors; page views from the Wikimedia Foundation';
export const DEFAULT_MIN_ANSWERS = 25;
// How long a cached response is used. Less than the week between scheduled imports: at a week,
// a run could find last week's responses a few minutes short of expiring and import the same
// answers again without asking Wikidata.
export const CACHE_TTL_MS = 5 * 864e5;
// Languages whose names count as English ones. "mul" is Wikidata's label for every language at
// once: names that are written the same everywhere (film titles, people, brands) are moved there
// and the English label is removed, so an item can have no English label and still have a name.
const LABEL_LANGUAGES = ['en', 'en-gb', 'en-us', 'en-ca', 'mul'];

export class WikidataError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WikidataError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------- queries
// A list is read in two steps: first which items it has, then their names, a hundred items at a
// time. The first step is the heavy one and holds nothing but the list's own pattern; the second
// is quick however large the class the items came from. Asked for both at once, lists drawn from
// very large classes (430,000 rivers) often ran past the query service's 60-second limit.
//
// The most items one list returns. A result this long was cut off, so it says little about
// what isn't in it.
export const QUERY_LIMIT = 700;
export const NAME_BATCH = 100;

// Which items a list has. Entities with an end date (former countries, abolished prefectures)
// are left out unless the list keeps them (`former`: a band that split up is still a band, the
// Deutsche Mark is still a currency). Those without an English Wikipedia article are left out
// too: they are too obscure for a quiz.
export function buildSelection(def, { limit = QUERY_LIMIT } = {}) {
  const current = def.former ? '' : '\n  FILTER NOT EXISTS { ?item wdt:P576 [] }';
  return `SELECT DISTINCT ?item WHERE {
  ${def.where}${current}
  ?article schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>.
} LIMIT ${limit}`;
}

// The given items' name, English Wikipedia article and other English names and spellings. The
// name is the English label, or the label for all languages where there is no English one.
export function buildNames(ids, def = {}) {
  const langs = LABEL_LANGUAGES.map(l => `"${l}"`).join(', ');
  // People lists also fetch the recorded family name (P734), so surnames are never guessed from
  // word order ("Tu Youyou" has the family name "Tu", not "Youyou").
  const family = def.surnames
    ? `\n  OPTIONAL {
    ?item wdt:P734 ?fam.
    OPTIONAL { ?fam rdfs:label ?famEn. FILTER(LANG(?famEn) = "en") }
    OPTIONAL { ?fam rdfs:label ?famMul. FILTER(LANG(?famMul) = "mul") }
  }`
    : '';
  const familyCol = def.surnames ? ' (COALESCE(SAMPLE(?famEn), SAMPLE(?famMul)) AS ?family)' : '';
  return `SELECT ?item (COALESCE(SAMPLE(?en), SAMPLE(?mul)) AS ?label) ?title (GROUP_CONCAT(DISTINCT ?alt; separator="|") AS ?alts)${familyCol} WHERE {
  VALUES ?item { ${ids.map(id => `wd:${id}`).join(' ')} }
  ?article schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>; schema:name ?title.
  OPTIONAL { ?item rdfs:label ?en. FILTER(LANG(?en) = "en") }
  OPTIONAL { ?item rdfs:label ?mul. FILTER(LANG(?mul) = "mul") }
  OPTIONAL { { ?item skos:altLabel ?alt } UNION { ?item rdfs:label ?alt } FILTER(LANG(?alt) IN (${langs})) }${family}
} GROUP BY ?item ?title`;
}

const bindings = data => {
  const rows = data?.results?.bindings;
  if (!Array.isArray(rows)) throw new WikidataError('bad_response', 'SPARQL response has no results');
  return rows;
};
const entityId = b => (b.item?.value || '').split('/').pop();

export function parseIds(data) {
  return [...new Set(bindings(data).map(entityId).filter(id => /^Q\d+$/.test(id)))];
}

export function parseBindings(data) {
  return bindings(data).map(b => ({
    entityId: entityId(b),
    label: b.label?.value || '',
    title: b.title?.value || '',
    alts: b.alts?.value ? b.alts.value.split('|') : [],
    family: b.family?.value || null,
  })).filter(r => /^Q\d+$/.test(r.entityId) && r.label && r.title);
}

// ---------------------------------------------------------------- client
function fnv(s, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, '0');
}
export const cacheKey = (kind, text) => `${kind}-${fnv(text, 2166136261)}${fnv(text, 0x9747b28c)}`;

export function createClient({
  userAgent,
  fetch: fetchImpl = globalThis.fetch,
  minIntervalMs = 1500,
  maxRetries = 5,
  timeoutMs = 60_000,
  cache = null,
  cacheTtlMs = CACHE_TTL_MS,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (!userAgent) throw new WikidataError('config', 'A User-Agent is required by the Wikimedia API policy');
  let lastRequest = -Infinity;
  const stats = { requests: 0, retries: 0, cacheHits: 0 };

  async function request(url, headers = {}) {
    for (let attempt = 0; ; attempt++) {
      const gap = lastRequest + minIntervalMs - now();
      if (gap > 0) await sleep(gap);
      lastRequest = now();
      stats.requests++;
      let retryMs = Math.min(60_000, 2000 * 2 ** attempt);
      let failure; // { code, message } when this attempt should be retried
      // The timeout covers the whole exchange, including reading the body: the query service
      // streams large results and can stall halfway.
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        let res;
        try {
          res = await fetchImpl(url, { headers: { 'User-Agent': userAgent, Accept: 'application/json', ...headers }, signal: ctrl.signal });
        } catch (e) {
          failure = { code: 'network', message: `network error (${e.message})` };
        }
        if (res && (res.status === 429 || res.status >= 500)) {
          const ra = Number(res.headers?.get?.('retry-after'));
          if (ra > 0) retryMs = Math.min(120_000, ra * 1000);
          await res.body?.cancel?.();
          failure = { code: 'unavailable', message: `HTTP ${res.status}`, status: res.status };
        } else if (res && !res.ok) {
          const text = await res.text().catch(() => '');
          throw new WikidataError('http', `HTTP ${res.status}: ${text.slice(0, 200)}`, { status: res.status });
        } else if (res) {
          // A query that hits the server's own time limit after streaming has begun arrives as a
          // 200 with a cut-off body; treat it like a server error and try again.
          try {
            return await res.json();
          } catch (e) {
            failure = ctrl.signal.aborted
              ? { code: 'timeout', message: 'timed out reading the response' }
              : { code: 'bad_response', message: `unreadable response (${e.message})` };
          }
        }
      } finally {
        clearTimeout(timer);
      }
      if (attempt >= maxRetries) {
        const msg = failure.code === 'unavailable'
          ? `HTTP ${failure.status} after ${attempt + 1} tries`
          : `Request failed after ${attempt + 1} tries: ${failure.message}`;
        throw new WikidataError(failure.code, msg, failure.status ? { status: failure.status } : {});
      }
      stats.retries++;
      log(`${failure.message}, retrying in ${retryMs} ms`);
      await sleep(retryMs);
    }
  }

  async function cached(key, produce) {
    if (cache) {
      const hit = await cache.get(key);
      if (hit && now() - hit.at < cacheTtlMs) { stats.cacheHits++; return hit.value; }
    }
    const value = await produce();
    if (cache) await cache.set(key, { at: now(), value });
    return value;
  }

  // Runs a query and keeps what `parse` makes of the answer.
  function run(query, parse) {
    return cached(cacheKey('sparql', query), async () => {
      const data = await request(`${SPARQL_ENDPOINT}?format=json&query=${encodeURIComponent(query)}`, { Accept: 'application/sparql-results+json' });
      return parse(data);
    });
  }
  const sparql = query => run(query, parseBindings);

  // A list's items with their names. `selected` is how many items the list's pattern gave and
  // `truncated` whether that was as many as it may give; `rows` leaves out the few without an
  // English label. With `whole`, a list that was cut off is refused before its names are asked
  // for: the query service gives the items in no particular order, so a cut-off list is an
  // arbitrary part of the full one, and a different part on the next run.
  async function items(def, { limit = QUERY_LIMIT, whole = false } = {}) {
    const ids = await run(buildSelection(def, { limit }), parseIds);
    if (whole && ids.length >= limit) {
      throw new WikidataError('too_many', `the list has ${limit} items or more, so only part of it would be used; raise its bar (sitelinks or popular) until it has fewer`);
    }
    const rows = [];
    for (let i = 0; i < ids.length; i += NAME_BATCH) rows.push(...await run(buildNames(ids.slice(i, i + NAME_BATCH), def), parseBindings));
    return { rows, selected: ids.length, truncated: ids.length >= limit };
  }

  // Page views over the last 60 days for English Wikipedia titles, 50 titles per request.
  // Returns { views: Map(title -> count), resolved: Map(title -> article after redirects),
  // ambiguous: Set(titles that lead to a disambiguation page, whose views say nothing about
  // any one meaning) }.
  async function pageviews(titles) {
    const views = new Map();
    const resolved = new Map();
    const ambiguous = new Set();
    for (let i = 0; i < titles.length; i += 50) {
      const batch = titles.slice(i, i + 50);
      const result = await cached(cacheKey('pageviews', batch.join('|')), () => pageviewBatch(batch));
      for (const [t, target] of result.resolved) resolved.set(t, target);
      for (const [t, n] of result.views) views.set(t, n);
      for (const t of result.ambiguous || []) ambiguous.add(t); // older cached batches have none
    }
    return { views, resolved, ambiguous };
  }

  async function pageviewBatch(batch) {
    const base = `${WIKIPEDIA_API}?action=query&format=json&formatversion=2&redirects=1&prop=pageviews%7Cpageprops&ppprop=disambiguation&pvipdays=60&titles=${encodeURIComponent(batch.join('|'))}`;
    const target = new Map(batch.map(t => [t, t]));
    const byPage = new Map();
    const unclear = new Set();
    let cont = '';
    for (let guard = 0; guard < 20; guard++) {
      const data = await request(base + cont);
      const q = data.query || {};
      for (const n of q.normalized || []) for (const [k, v] of target) if (v === n.from) target.set(k, n.to);
      for (const r of q.redirects || []) for (const [k, v] of target) if (v === r.from) target.set(k, r.to);
      for (const p of q.pages || []) {
        if (p.pageprops && 'disambiguation' in p.pageprops) unclear.add(p.title);
        if (!p.pageviews) continue;
        const sum = Object.values(p.pageviews).reduce((a, b) => a + (b || 0), 0);
        byPage.set(p.title, (byPage.get(p.title) || 0) + sum);
      }
      if (!data.continue) break;
      cont = '&' + new URLSearchParams(data.continue).toString();
    }
    const views = [];
    for (const [t, page] of target) if (byPage.has(page)) views.push([t, byPage.get(page)]);
    // Arrays rather than Maps so the result can be cached as JSON.
    return { views, resolved: [...target], ambiguous: [...target].filter(([, page]) => unclear.has(page)).map(([t]) => t) };
  }

  return { sparql, items, pageviews, stats };
}

// ---------------------------------------------------------------- cleaning
// Answers are stored as "a|b,c|d" in daily files, so commas and pipes inside names go.
export const cleanName = s => String(s).replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[,|]/g, ' ').replace(/\s+/g, ' ').trim();

// Latin letters plus digits, punctuation, symbols ("C++", "Ke$ha") and combining marks.
const LATIN = /^[\p{Script=Latin}\p{N}\p{P}\p{S}\p{Zs}\p{Mn}'’-]+$/u;
const MAX_NAME = 40;
// The answer box takes 48 characters (index.html, js/raid.js): a longer name cannot be typed.
const MAX_TYPED = 48;

// Why an entity's label is not usable as an answer, or null if it is. With anyLength, a name
// is not refused for being long.
export function unsuitableReason(label, { anyLength = false } = {}) {
  if (!label) return 'empty label';
  if (/^Q\d+$/.test(label)) return 'no English label';
  if (!anyLength && label.length > MAX_NAME) return 'name too long';
  if (!/\p{L}/u.test(label)) return 'no letters';
  if (!LATIN.test(label)) return 'not in Latin script';
  if (/^(list of|category:|template:)/i.test(label)) return 'not an entity';
  return null;
}

function usableAlias(alias, labelNorm) {
  if (alias.length < 3 || alias.length > MAX_NAME) return false;
  if (/^[A-Z0-9 .-]+$/.test(alias)) return false; // codes such as "GBR" or "ISO 3166"
  if (!LATIN.test(alias)) return false;
  const n = normalizeAnswer(alias);
  return !!n && n !== labelNorm;
}

// An article title whose only capital is its first letter ("Bull shark") is a common noun that
// Wikipedia starts with a capital; without it, the name gets the casing other answers have.
const sentenceStart = t => (/^\p{Lu}[^\p{Lu}]*$/u.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t);

// A name short enough to show for an item whose own name is too long. In order: the name with
// the list's own ending removed ("... International Airport"); another of its names that is the
// start of the full one, which is the name without its title or subtitle ("Robert Gascoyne-Cecil"
// for the 3rd Marquess of Salisbury); the longest of its other names, which says most. Null if
// none fits.
function shorterName(full, alts, def) {
  const fits = n => n.length >= 3 && !unsuitableReason(n) && !def.excludeLabel?.test(n);
  const cut = [];
  if (def.dropSuffix && full.endsWith(def.dropSuffix)) cut.push(full.slice(0, -def.dropSuffix.length).trim());
  for (const pattern of def.trimPatterns || []) cut.push(full.replace(pattern, '').trim());
  const trimmed = cut.find(n => n !== full && fits(n));
  if (trimmed) return trimmed;
  const longestFirst = (a, b) => b.length - a.length || a.localeCompare(b);
  const others = alts.filter(a => fits(a) && usableAlias(a, '')).sort(longestFirst);
  const typed = normalizeAnswer(full);
  return others.find(a => typed.startsWith(`${normalizeAnswer(a)} `)) || others[0] || null;
}

// Turns raw query rows into candidate answers and a list of what was dropped and why.
export function cleanRows(rows, def = {}) {
  const kept = new Map();
  const dropped = [];
  const seenEntities = new Set();
  for (const r of rows) {
    if (seenEntities.has(r.entityId)) continue;
    seenEntities.add(r.entityId);
    // Wikidata writes common nouns in lowercase ("piano"); give them display casing.
    // Lists with articleNames take the name from the English Wikipedia article and keep the
    // label as another name: Wikidata often labels a species with its scientific name
    // ("Carcharhinus leucas"), and the article has the one people know ("Bull shark").
    const full = displayName(def.articleNames ? sentenceStart(cleanName(r.title)) : cleanName(r.label));
    const alts = (def.articleNames ? [r.label, ...r.alts] : r.alts).map(a => displayName(cleanName(a)));
    const excluded = name => (def.excludeLabel?.test(name) ? 'excluded by category rule' : null);
    let label = full;
    let why = unsuitableReason(full) || excluded(full);
    // A name too long to show is replaced by a shorter one the item has. The item is left out
    // only if it has none: an airport with a long official name is still an answer, and dropping
    // it would refuse every name it has.
    if (why === 'name too long' && !unsuitableReason(full, { anyLength: true }) && !excluded(full)) {
      const short = shorterName(full, alts, def);
      if (short) { label = short; why = null; }
    }
    if (why) { dropped.push({ entityId: r.entityId, label: r.label, reason: why }); continue; }
    const norm = normalizeAnswer(label);
    if (kept.has(norm)) { dropped.push({ entityId: r.entityId, label, reason: `same name as ${kept.get(norm).entityId}` }); continue; }
    const aliases = [];
    // The full name stays an accepted answer where the answer box has room to type it.
    if (label !== full && full.length <= MAX_TYPED) aliases.push(full);
    if (def.dropSuffix && label.endsWith(def.dropSuffix)) aliases.push(label.slice(0, -def.dropSuffix.length));
    for (const pattern of def.trimPatterns || []) {
      for (const name of [label, ...alts]) {
        const short = name.replace(pattern, '').trim();
        if (short !== name && usableAlias(short, norm)) aliases.push(short);
      }
    }
    for (const a of alts) if (usableAlias(a, norm)) aliases.push(a);
    // One alias per typed form, first spelling wins ("Hokkaido" and "Hokkaidō" type the same).
    const byForm = new Map();
    for (const a of aliases) { const n = normalizeAnswer(a); if (n && n !== norm && !byForm.has(n)) byForm.set(n, a); }
    const unique = [...byForm.values()];
    kept.set(norm, { entityId: r.entityId, label, title: r.title, aliases: unique.slice(0, 8), family: r.family ? cleanName(r.family) : null });
  }
  const items = [...kept.values()];
  if (def.surnames) addSurnames(items);
  return { items, dropped };
}

// For lists of people: accept the family name alone ("Lincoln"), taken from Wikidata's family
// name property rather than guessed. Only when exactly one person in the list has it and it isn't
// also someone's full name: "Roosevelt" stays unaccepted because two presidents share it.
// People without a recorded family name get no surname alternative.
function addSurnames(items) {
  const famNorm = i => (i.family && /\p{L}{2,}/u.test(i.family) ? normalizeAnswer(i.family) : null);
  const count = new Map();
  const fullNames = new Set(items.map(i => normalizeAnswer(i.label)));
  for (const i of items) { const n = famNorm(i); if (n) count.set(n, (count.get(n) || 0) + 1); }
  for (const i of items) {
    const n = famNorm(i);
    if (!n || n === normalizeAnswer(i.label)) continue;
    if (count.get(n) === 1 && !fullNames.has(n) && !i.aliases.some(a => normalizeAnswer(a) === n)) i.aliases.push(i.family);
  }
}

// ---------------------------------------------------------------- ranking
export function tierCutoffs(n) {
  const copper = Math.max(2, Math.ceil(n * 0.12));
  const silver = Math.max(2, Math.ceil(n * 0.23));
  const gold = Math.max(2, Math.ceil(n * 0.3));
  return [copper, copper + silver, copper + silver + gold];
}

// Items whose article redirects to another item's article (a sub-variety, an old name) would
// inherit its page views. They are folded into that item as alternative names instead.
// Returns answers ranked by page views with a provisional tier (0 copper .. 3 relic).
export function rankAnswers(items, { views, resolved }) {
  const byArticle = new Map();
  const folded = [];
  for (const it of items) {
    const target = resolved.get(it.title) || it.title;
    const own = target === it.title;
    const cur = byArticle.get(target);
    if (!cur) { byArticle.set(target, { ...it, own, aliases: [...it.aliases] }); continue; }
    if (own && !cur.own) {
      byArticle.set(target, { ...it, own, aliases: [...it.aliases, cur.label, ...cur.aliases] });
      folded.push({ entityId: cur.entityId, into: it.entityId });
    } else {
      cur.aliases.push(it.label, ...it.aliases);
      folded.push({ entityId: it.entityId, into: cur.entityId });
    }
  }
  const ranked = [...byArticle.entries()]
    .map(([target, it]) => ({ ...it, views: views.get(target) ?? views.get(it.title) ?? 0 }))
    .sort((a, b) => b.views - a.views || a.label.localeCompare(b.label));
  const [c, s, g] = tierCutoffs(ranked.length);
  const answers = ranked.map((it, i) => ({
    canonical: it.label,
    entityId: it.entityId,
    aliases: [...new Set(it.aliases)].filter(a => normalizeAnswer(a) !== normalizeAnswer(it.label)).map(text => ({ text, kind: 'alias' })),
    provisionalTier: i < c ? 0 : i < s ? 1 : i < g ? 2 : 3,
    priorScore: it.views,
  }));
  return { answers, folded };
}

// The answers a list says everyone knows (def.known) that it would not accept, by name or by
// any other accepted name. Wikidata re-files things: a game series becomes a "video game
// franchise", a footballer's current club is marked as the one to prefer and hides his national
// team. A list that has lost Messi is worse than no list, and nothing else would notice.
export function missingKnown(items, known = []) {
  if (!known.length) return [];
  const forms = new Set();
  for (const i of items) {
    forms.add(normalizeAnswer(i.label));
    for (const a of i.aliases) forms.add(normalizeAnswer(a));
  }
  return known.filter(name => !forms.has(normalizeAnswer(name)));
}

// Full pipeline for one category. Throws WikidataError('too_few') when the list is too short
// to rank fairly, WikidataError('too_many') when it was cut off and WikidataError('incomplete')
// when it has lost an answer everyone knows, so nothing half-built gets written anywhere.
export async function buildCategory(client, def) {
  const { rows, selected } = await client.items(def, { whole: true });
  const { items, dropped } = cleanRows(rows, def);
  const min = def.minAnswers ?? DEFAULT_MIN_ANSWERS;
  if (items.length < min) throw new WikidataError('too_few', `only ${items.length} usable answers (need ${min})`, { dropped });
  const absent = missingKnown(items, def.known);
  if (absent.length) throw new WikidataError('incomplete', `it would not accept ${absent.join(', ')}, which the list gives as answers everyone knows; Wikidata has probably filed them under something else, so the list's pattern needs another look`, { dropped });
  const pv = await client.pageviews(items.map(i => i.title));
  const { answers, folded } = rankAnswers(items, pv);
  if (answers.length < min) throw new WikidataError('too_few', `only ${answers.length} answers after merging redirects (need ${min})`, { dropped });
  return { answers, stats: { fetched: selected, kept: answers.length, dropped, folded } };
}

// The daily file format: four tier strings of "name|alias,name|alias".
// Each typed form appears once in the whole file. Answers arrive most common first, so a form
// shared by two answers stays with the more common one, as the game client would read it.
export function toTierStrings(answers) {
  const t = [[], [], [], []];
  const seen = new Set();
  for (const a of answers) {
    const names = [a.canonical, ...a.aliases.map(x => x.text)].map(cleanName).filter(n => {
      const k = normalizeAnswer(n);
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (names.length) t[a.provisionalTier].push(names.join('|'));
  }
  return t.map(x => x.join(','));
}

// Rough difficulty: many well-known answers means most players find something.
export function difficultyOf(answers) {
  const known = answers.filter(a => a.provisionalTier <= 1).length;
  return known >= 15 ? 1 : known >= 6 ? 2 : 3;
}
