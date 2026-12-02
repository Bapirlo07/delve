#!/usr/bin/env node
// Builds the daily question files in data/.
//
//   node tools/generate-daily.mjs            today + tomorrow (UTC), skips files that exist
//   node tools/generate-daily.mjs --days 3   generate more days ahead
//   node tools/generate-daily.mjs --no-ai    Wikidata only
//   node tools/generate-daily.mjs --dry      print the result, write nothing
//   node tools/generate-daily.mjs --force    regenerate files that already exist
//
// Sources:
//   Wikidata lists ("name a ___") ranked by English Wikipedia page views: popular = common, obscure = rare.
//   Gemini (optional, needs GEMINI_API_KEY) writes a few creative prompts each day.
// Requires Node 20+. No dependencies.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const args = process.argv.slice(2);
const flag = n => args.includes(n);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const DAYS = Math.max(1, Number(opt('--days', 2)) || 2);
const DRY = flag('--dry');
const FORCE = flag('--force');
const USE_AI = !flag('--no-ai') && !!process.env.GEMINI_API_KEY;

const ROOT = new URL('../', import.meta.url);
const DATA = new URL('data/', ROOT);
const DAILY = new URL('daily/', DATA);
const ROUND = 7;
const AI_PER_DAY = 2;
const REPEAT_GAP_DAYS = 45;

const repoUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}` : 'local run';
const UA = `DelveQuestionBot/1.0 (${repoUrl})`;

// ---------- helpers ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);

async function getJSON(url, init = {}, tries = 5) {
  for (let i = 0; ; i++) {
    let wait = 4000 * (i + 1);
    try {
      const res = await fetch(url, { ...init, headers: { 'User-Agent': UA, Accept: 'application/json', ...(init.headers || {}) } });
      if (res.status === 429 || res.status >= 500) {
        const ra = Number(res.headers.get('retry-after'));
        if (ra > 0) wait = Math.min(120, ra) * 1000;
        throw Object.assign(new Error(`HTTP ${res.status}`), { retry: true });
      }
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`), { status: res.status });
      return await res.json();
    } catch (e) {
      if (i >= tries - 1 || (e.status && !e.retry)) throw e;
      await sleep(wait);
    }
  }
}

function utcDay(offset = 0) {
  const d = new Date(Date.now() + offset * 864e5);
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 864e5); }
function strHash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function shuffle(arr, rnd) { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; }
function norm(s) {
  return s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ')
    .replace(/['’`.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/^(the|a|an) /, '');
}
// Answers are stored as "a|b,c|d" so commas and pipes inside names must go.
const clean = s => s.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/[,|]/g, ' ').replace(/\s+/g, ' ').trim();

async function readJSON(url, fallback) {
  try { return JSON.parse(await readFile(url, 'utf8')); } catch { return fallback; }
}

// ---------- Wikidata categories ----------
// Lists shorter than this are too noisy to rank by page views; the hand-ranked bank covers them.
const MIN_ANSWERS = 25;

// Current capitals only: skips capital statements with an end date and countries that no longer exist.
function capitalOf(continent) {
  return `?country wdt:P31 wd:Q3624078; wdt:P30 wd:${continent}; p:P36 ?cs.
  ?cs ps:P36 ?item.
  FILTER NOT EXISTS { ?cs pq:P582 [] }
  FILTER NOT EXISTS { ?country wdt:P576 [] }`;
}

const CATEGORIES = [
  { key: 'countries-africa', q: 'Name a country in Africa', where: '?item wdt:P31 wd:Q3624078; wdt:P30 wd:Q15.' },
  { key: 'countries-europe', q: 'Name a country in Europe', where: '?item wdt:P31 wd:Q3624078; wdt:P30 wd:Q46.' },
  { key: 'countries-asia', q: 'Name a country in Asia', where: '?item wdt:P31 wd:Q3624078; wdt:P30 wd:Q48.' },
  { key: 'capitals-europe', q: 'Name a capital city in Europe', where: capitalOf('Q46') },
  { key: 'capitals-asia', q: 'Name a capital city in Asia', where: capitalOf('Q48') },
  { key: 'capitals-africa', q: 'Name a capital city in Africa', where: capitalOf('Q15') },
  { key: 'elements', q: 'Name a chemical element', where: '?item wdt:P31 wd:Q11344.' },
  { key: 'dog-breeds', q: 'Name a dog breed', where: '?item wdt:P31 wd:Q39367; wikibase:sitelinks ?sl. FILTER(?sl >= 8)' },
  { key: 'cat-breeds', q: 'Name a cat breed', where: '?item wdt:P31 wd:Q43577; wikibase:sitelinks ?sl. FILTER(?sl >= 5)' },
  { key: 'constellations', q: 'Name a constellation', where: '?item wdt:P31 wd:Q8928.' },
  { key: 'us-states', q: 'Name a US state', where: '?item wdt:P31 wd:Q35657.' },
  { key: 'japan-prefectures', q: 'Name a prefecture of Japan', where: '?item wdt:P31 wd:Q50337.', dropSuffix: ' Prefecture' },
  { key: 'pixar-films', q: 'Name a Pixar feature film', where: '?item wdt:P272 wd:Q127552; wdt:P31/wdt:P279* wd:Q11424.' },
  { key: 'nobel-physics', q: 'Name a winner of the Nobel Prize in Physics', where: '?item wdt:P166 wd:Q38104.' },
  { key: 'us-presidents', q: 'Name a president of the United States', where: '?item wdt:P39 wd:Q11696.' },
  { key: 'uk-prime-ministers', q: 'Name a prime minister of the United Kingdom', where: '?item wdt:P39 wd:Q14211.' },
  { key: 'roman-emperors', q: 'Name a Roman emperor', where: '?item wdt:P39 wd:Q842606.' },
  { key: 'volcanoes', q: 'Name a volcano', where: '?item wdt:P31/wdt:P279* wd:Q8072; wikibase:sitelinks ?sl. FILTER(?sl >= 25)' },
  { key: 'programming-languages', q: 'Name a programming language', where: '?item wdt:P31/wdt:P279* wd:Q9143; wikibase:sitelinks ?sl. FILTER(?sl >= 20)' },
];

async function sparql(where) {
  const query = `SELECT ?item ?label ?title (GROUP_CONCAT(DISTINCT ?alt; separator="|") AS ?alts) WHERE {
  ${where}
  FILTER NOT EXISTS { ?item wdt:P576 [] }
  ?item rdfs:label ?label. FILTER(LANG(?label) = "en")
  ?article schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>; schema:name ?title.
  OPTIONAL { ?item skos:altLabel ?alt. FILTER(LANG(?alt) = "en") }
} GROUP BY ?item ?label ?title LIMIT 700`;
  const url = 'https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(query);
  const data = await getJSON(url, { headers: { Accept: 'application/sparql-results+json' } });
  return data.results.bindings.map(b => ({
    label: b.label.value,
    title: b.title.value,
    alts: b.alts && b.alts.value ? b.alts.value.split('|') : [],
  }));
}

// Returns page views per title, plus the article each title resolves to after redirects.
async function pageviews(titles) {
  const views = new Map();
  const resolved = new Map();
  for (let i = 0; i < titles.length; i += 50) {
    const batch = titles.slice(i, i + 50);
    const base = 'https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&redirects=1&prop=pageviews&pvipdays=60&titles=' + encodeURIComponent(batch.join('|'));
    let cont = '';
    const map = new Map(batch.map(t => [t, t]));
    for (let guard = 0; guard < 10; guard++) {
      const data = await getJSON(base + cont);
      const q = data.query || {};
      (q.normalized || []).forEach(n => { for (const [k, v] of map) if (v === n.from) map.set(k, n.to); });
      (q.redirects || []).forEach(r => { for (const [k, v] of map) if (v === r.from) map.set(k, r.to); });
      for (const p of q.pages || []) {
        if (!p.pageviews) continue;
        const sum = Object.values(p.pageviews).reduce((a, b) => a + (b || 0), 0);
        views.set(p.title, (views.get(p.title) || 0) + sum);
      }
      if (!data.continue) break;
      cont = '&' + new URLSearchParams(data.continue).toString();
    }
    for (const [orig, target] of map) {
      resolved.set(orig, target);
      if (views.has(target)) views.set(orig, views.get(target));
    }
    await sleep(200);
  }
  return { views, resolved };
}

function tierSplit(n) {
  const copper = Math.max(2, Math.ceil(n * 0.12));
  const silver = Math.max(2, Math.ceil(n * 0.23));
  const gold = Math.max(2, Math.ceil(n * 0.3));
  return [copper, copper + silver, copper + silver + gold];
}

async function buildWikidataPrompt(cat) {
  const rows = await sparql(cat.where);
  const byLabel = new Map();
  for (const r of rows) {
    const label = clean(r.label);
    if (!label || label.length > 40 || /^Q\d+$/.test(label)) continue;
    const k = norm(label);
    if (!k || byLabel.has(k)) continue;
    const alts = r.alts.map(clean)
      .filter(a => a.length >= 3 && a.length <= 40 && !/^[A-Z0-9 .-]+$/.test(a) && norm(a) !== k)
      .slice(0, 4);
    if (cat.dropSuffix && label.endsWith(cat.dropSuffix)) alts.unshift(label.slice(0, -cat.dropSuffix.length));
    byLabel.set(k, { label, alts, title: r.title });
  }
  if (byLabel.size < MIN_ANSWERS) throw new Error(`only ${byLabel.size} answers`);
  const { views, resolved } = await pageviews([...byLabel.values()].map(i => i.title));

  // Items whose article redirects to another item's article (a sub-variety, an old name) would
  // inherit its page views. Fold them into that item as alternative answers instead.
  const byArticle = new Map();
  for (const it of byLabel.values()) {
    const target = resolved.get(it.title) || it.title;
    const own = target === it.title;
    const cur = byArticle.get(target);
    if (!cur) byArticle.set(target, { ...it, own });
    else if (own && !cur.own) byArticle.set(target, { ...it, own, alts: [...it.alts, cur.label, ...cur.alts] });
    else cur.alts.push(it.label, ...it.alts);
  }
  const items = [...byArticle.entries()].map(([target, it]) => ({ ...it, views: views.get(target) || views.get(it.title) || 0 }));
  if (items.length < MIN_ANSWERS) throw new Error(`only ${items.length} answers after merging`);
  items.sort((a, b) => b.views - a.views);
  const [c, s, g] = tierSplit(items.length);
  const seen = new Set();
  const t = [[], [], [], []];
  items.forEach((it, idx) => {
    const tier = idx < c ? 0 : idx < s ? 1 : idx < g ? 2 : 3;
    const names = [it.label, ...it.alts].filter(n => { const k = norm(n); if (!k || seen.has(k)) return false; seen.add(k); return true; });
    if (names.length) t[tier].push(names.join('|'));
  });
  if (t.some(x => !x.length)) throw new Error('empty tier');
  return { id: `wd-${cat.key}`, q: cat.q, t: t.map(x => x.join(',')), src: 'wikidata' };
}

// ---------- Gemini ----------
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';

async function pickModel() {
  if (process.env.GEMINI_MODEL) return process.env.GEMINI_MODEL.replace(/^models\//, '');
  const data = await getJSON(`${GEMINI}/models?pageSize=200`, { headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY } });
  const ok = (data.models || []).filter(m =>
    (m.supportedGenerationMethods || []).includes('generateContent') &&
    /gemini-[\d.]+-flash/.test(m.name) &&
    !/(lite|image|tts|live|audio|embed|preview|exp|thinking)/.test(m.name));
  const ver = m => Number((m.name.match(/gemini-([\d.]+)/) || [0, '0'])[1].split('.').slice(0, 2).join('.')) || 0;
  ok.sort((a, b) => ver(b) - ver(a));
  if (!ok.length) throw new Error('no suitable Gemini model found; set GEMINI_MODEL');
  return ok[0].name.replace(/^models\//, '');
}

const AI_SCHEMA = {
  type: 'object',
  properties: {
    prompts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          q: { type: 'string' },
          copper: { type: 'array', items: { type: 'string' } },
          silver: { type: 'array', items: { type: 'string' } },
          gold: { type: 'array', items: { type: 'string' } },
          relic: { type: 'array', items: { type: 'string' } },
        },
        required: ['q', 'copper', 'silver', 'gold', 'relic'],
      },
    },
  },
  required: ['prompts'],
};

function aiInstructions(count, avoid) {
  return `You write prompts for a daily general-knowledge trivia game.
Each prompt asks players to name one thing from an open category, for example "Name a dessert from France" or "Name something you'd find in a lighthouse".
Players type a single answer. Rarer correct answers score more.

Write ${count} new prompts. For each prompt list every reasonable correct answer, split into four tiers by how many people would think of it:
- copper: the obvious answers most people give first (3 to 8 answers)
- silver: well known but not the first thing people say (6 to 20)
- gold: answers fewer people know (10 to 40)
- relic: correct but obscure answers only experts or enthusiasts know (8 to 60)

Rules:
- General knowledge only, suitable for all ages, no current events, nothing that changes year to year.
- Every answer must be clearly and verifiably correct. Leave out anything debatable.
- Categories must have at least 30 correct answers in total.
- Write each answer in its usual capitalisation. Put common alternative spellings or names in the same string separated by "|", for example "Aubergine|Eggplant".
- No commas inside answers.
- Keep each prompt under 70 characters and start it with "Name".
- Make the ${count} prompts about different subjects.
- Do not repeat or closely resemble any of these existing prompts:
${avoid.map(a => `  - ${a}`).join('\n')}

Return JSON only.`;
}

async function geminiPrompts(count, avoid, dateKey) {
  const model = await pickModel();
  log(`  Gemini model: ${model}`);
  const body = {
    contents: [{ role: 'user', parts: [{ text: aiInstructions(count + 1, avoid) }] }],
    generationConfig: { responseMimeType: 'application/json', responseJsonSchema: AI_SCHEMA, temperature: 1 },
  };
  const url = `${GEMINI}/models/${model}:generateContent`;
  const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY };
  let data;
  try {
    data = await getJSON(url, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (e) {
    if (e.status !== 400) throw e;
    delete body.generationConfig.responseJsonSchema;
    data = await getJSON(url, { method: 'POST', headers, body: JSON.stringify(body) });
  }
  const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  const parsed = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  const out = [];
  (parsed.prompts || []).forEach((p, i) => {
    const v = validateAI(p);
    if (v) out.push({ id: `ai-${dateKey}-${i + 1}`, q: v.q, t: v.t, src: 'ai' });
    else log(`  dropped an AI prompt that failed checks: ${String(p && p.q).slice(0, 60)}`);
  });
  return out.slice(0, count);
}

function validateAI(p) {
  if (!p || typeof p.q !== 'string') return null;
  const q = p.q.trim().replace(/\s+/g, ' ');
  if (q.length < 10 || q.length > 80 || !/^Name\b/i.test(q)) return null;
  const seen = new Set();
  const t = ['copper', 'silver', 'gold', 'relic'].map(k => {
    const list = Array.isArray(p[k]) ? p[k] : [];
    return list.map(entry => {
      if (typeof entry !== 'string') return null;
      const names = entry.split('|').map(clean).filter(n => n.length >= 1 && n.length <= 40)
        .filter(n => { const key = norm(n); if (!key || seen.has(key)) return false; seen.add(key); return true; });
      return names.length ? names.join('|') : null;
    }).filter(Boolean);
  });
  const total = t.reduce((a, x) => a + x.length, 0);
  if (t.some(x => !x.length) || total < 25) return null;
  return { q, t: t.map(x => x.join(',')) };
}

// ---------- fallback bank ----------
async function bankPrompts() {
  try {
    const src = await readFile(new URL('js/questions.js', ROOT), 'utf8');
    return new Function(`${src}; return PROMPTS;`)();
  } catch { return []; }
}

// ---------- main ----------
async function buildDay(dateKey, history, bank) {
  log(`\n${dateKey}`);
  if (FORCE) {
    for (const k of Object.keys(history.cats)) if (history.cats[k] === dateKey) delete history.cats[k];
    history.ai = history.ai.filter(a => a.date !== dateKey);
  }
  const rnd = mulberry32(strHash('delve-' + dateKey));
  const fresh = c => !history.cats[c.key] || daysBetween(history.cats[c.key], dateKey) >= REPEAT_GAP_DAYS;
  const only = opt('--only', '');
  const cats = only ? CATEGORIES.filter(c => only.split(',').includes(c.key)) : CATEGORIES;
  const candidates = shuffle(cats.filter(fresh), rnd).concat(shuffle(cats.filter(c => !fresh(c)), rnd));

  const prompts = [];
  let ai = [];
  if (USE_AI) {
    try {
      const avoid = [...CATEGORIES.map(c => c.q), ...bank.map(b => b.q), ...history.ai.slice(-120).map(a => a.q)];
      ai = await geminiPrompts(AI_PER_DAY, avoid, dateKey);
      log(`  AI prompts: ${ai.length}`);
    } catch (e) {
      log(`  AI step failed, continuing without it: ${e.message}`);
    }
  }

  const want = ROUND - ai.length;
  for (const cat of candidates) {
    if (prompts.length >= want) break;
    try {
      const p = await buildWikidataPrompt(cat);
      const sizes = p.t.map(x => x.split(',').length);
      log(`  ${cat.key}: ${sizes.join(' / ')}`);
      prompts.push(p);
    } catch (e) {
      log(`  ${cat.key}: skipped (${e.message})`);
    }
    await sleep(2500);
  }
  while (prompts.length < want && bank.length) {
    const b = bank[Math.floor(rnd() * bank.length)];
    if (!prompts.some(p => p.id === b.id)) prompts.push({ ...b, src: 'bank' });
  }

  const all = shuffle(prompts.concat(ai), rnd).slice(0, ROUND);
  all.forEach(p => {
    if (p.src === 'wikidata') history.cats[p.id.slice(3)] = dateKey;
    if (p.src === 'ai') history.ai.push({ q: p.q, date: dateKey });
  });
  history.ai = history.ai.slice(-400);
  return { date: dateKey, generated: new Date().toISOString(), prompts: all };
}

async function main() {
  const history = await readJSON(new URL('history.json', DATA), { cats: {}, ai: [] });
  const pool = await readJSON(new URL('pool.json', DATA), { prompts: [] });
  const bank = await bankPrompts();
  log(`AI prompts: ${USE_AI ? 'on' : 'off'}`);

  let wrote = 0;
  for (let i = 0; i < DAYS; i++) {
    const key = utcDay(i);
    const file = new URL(`${key}.json`, DAILY);
    if (existsSync(file) && !FORCE) { log(`\n${key}: already exists`); continue; }
    const day = await buildDay(key, history, bank);
    if (DRY) { console.log(JSON.stringify(day, null, 2)); continue; }
    await mkdir(DAILY, { recursive: true });
    await writeFile(file, JSON.stringify(day) + '\n');
    const byId = new Map(pool.prompts.map(p => [p.id, p]));
    day.prompts.filter(p => p.src !== 'bank').forEach(p => byId.set(p.id, p));
    pool.prompts = [...byId.values()].slice(-500);
    wrote++;
  }
  if (!DRY && wrote) {
    await writeFile(new URL('pool.json', DATA), JSON.stringify(pool) + '\n');
    await writeFile(new URL('history.json', DATA), JSON.stringify(history, null, 1) + '\n');
  }
  log(`\nDone. ${wrote} file(s) written.`);
}

main().catch(e => { console.error(e); process.exit(1); });
