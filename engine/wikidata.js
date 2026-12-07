// Wikidata access for building question answer lists.
//
// Everything here runs in background jobs only (the daily generator and the database import),
// never during a game. It is plain JavaScript and works in Node and Deno.
//
// - createClient(): polite HTTP client with spacing between requests, retries that honour
//   Retry-After, timeouts and an optional cache
// - buildCategory(): runs a category's query, cleans the results and ranks answers by
//   English Wikipedia page views into provisional rarity tiers

import { normalizeAnswer, displayName } from './normalize.js';

export const SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';
export const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';
export const SOURCE_LICENSE = 'CC0 1.0 (Wikidata data and Wikimedia page view counts)';
export const SOURCE_ATTRIBUTION = 'Wikidata contributors; page views from the Wikimedia Foundation';
export const DEFAULT_MIN_ANSWERS = 25;
const LABEL_LANGUAGES = ['en', 'en-gb', 'en-us', 'en-ca'];

export class WikidataError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WikidataError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------- query
// Every category query returns: the entity, its English label, its English Wikipedia article
// (entities without one are too obscure for a quiz) and its other English names and spellings.
// Entities with a dissolution date (former countries, abolished prefectures) are left out.
// The most items one query returns. A result this long was cut off, so it says little about
// what isn't in it.
export const QUERY_LIMIT = 700;
export function buildQuery(def, { limit = QUERY_LIMIT } = {}) {
  const langs = LABEL_LANGUAGES.map(l => `"${l}"`).join(', ');
  // People lists also fetch the recorded family name (P734), so surnames are never guessed from
  // word order ("Tu Youyou" has the family name "Tu", not "Youyou").
  const family = def.surnames
    ? `\n  OPTIONAL { ?item wdt:P734 ?fam. ?fam rdfs:label ?famLabel. FILTER(LANG(?famLabel) = "en") }`
    : '';
  const familyCol = def.surnames ? ' (SAMPLE(?famLabel) AS ?family)' : '';
  return `SELECT ?item ?label ?title (GROUP_CONCAT(DISTINCT ?alt; separator="|") AS ?alts)${familyCol} WHERE {
  ${def.where}
  FILTER NOT EXISTS { ?item wdt:P576 [] }
  ?item rdfs:label ?label. FILTER(LANG(?label) = "en")
  ?article schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>; schema:name ?title.
  OPTIONAL { { ?item skos:altLabel ?alt } UNION { ?item rdfs:label ?alt } FILTER(LANG(?alt) IN (${langs})) }${family}
} GROUP BY ?item ?label ?title LIMIT ${limit}`;
}

export function parseBindings(data) {
  const rows = data?.results?.bindings;
  if (!Array.isArray(rows)) throw new WikidataError('bad_response', 'SPARQL response has no results');
  return rows.map(b => ({
    entityId: (b.item?.value || '').split('/').pop(),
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
  cacheTtlMs = 7 * 864e5,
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

  async function sparql(query) {
    return cached(cacheKey('sparql', query), async () => {
      const data = await request(`${SPARQL_ENDPOINT}?format=json&query=${encodeURIComponent(query)}`, { Accept: 'application/sparql-results+json' });
      return parseBindings(data);
    });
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

  return { sparql, pageviews, stats };
}

// ---------------------------------------------------------------- cleaning
// Answers are stored as "a|b,c|d" in daily files, so commas and pipes inside names go.
export const cleanName = s => String(s).replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[,|]/g, ' ').replace(/\s+/g, ' ').trim();

// Latin letters plus digits, punctuation, symbols ("C++", "Ke$ha") and combining marks.
const LATIN = /^[\p{Script=Latin}\p{N}\p{P}\p{S}\p{Zs}\p{Mn}'’-]+$/u;
const MAX_NAME = 40;

// Why an entity's label is not usable as an answer, or null if it is.
export function unsuitableReason(label) {
  if (!label) return 'empty label';
  if (/^Q\d+$/.test(label)) return 'no English label';
  if (label.length > MAX_NAME) return 'name too long';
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

// Turns raw query rows into candidate answers and a list of what was dropped and why.
export function cleanRows(rows, def = {}) {
  const kept = new Map();
  const dropped = [];
  const seenEntities = new Set();
  for (const r of rows) {
    if (seenEntities.has(r.entityId)) continue;
    seenEntities.add(r.entityId);
    // Wikidata writes common nouns in lowercase ("piano"); give them display casing.
    const label = displayName(cleanName(r.label));
    const why = unsuitableReason(label) || (def.excludeLabel?.test(label) ? 'excluded by category rule' : null);
    if (why) { dropped.push({ entityId: r.entityId, label: r.label, reason: why }); continue; }
    const norm = normalizeAnswer(label);
    if (kept.has(norm)) { dropped.push({ entityId: r.entityId, label, reason: `same name as ${kept.get(norm).entityId}` }); continue; }
    const aliases = [];
    if (def.dropSuffix && label.endsWith(def.dropSuffix)) aliases.push(label.slice(0, -def.dropSuffix.length));
    const alts = r.alts.map(a => displayName(cleanName(a)));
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

// Full pipeline for one category. Throws WikidataError('too_few') when the list is too short
// to rank fairly, so nothing half-built gets written anywhere.
export async function buildCategory(client, def) {
  const rows = await client.sparql(buildQuery(def));
  const { items, dropped } = cleanRows(rows, def);
  const min = def.minAnswers ?? DEFAULT_MIN_ANSWERS;
  if (items.length < min) throw new WikidataError('too_few', `only ${items.length} usable answers (need ${min})`, { dropped });
  const pv = await client.pageviews(items.map(i => i.title));
  const { answers, folded } = rankAnswers(items, pv);
  if (answers.length < min) throw new WikidataError('too_few', `only ${answers.length} answers after merging redirects (need ${min})`, { dropped });
  return { answers, stats: { fetched: rows.length, kept: answers.length, dropped, folded } };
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
