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
import { CATEGORIES } from '../engine/wikidata-categories.js';
import { createClient, buildCategory, toTierStrings } from '../engine/wikidata.js';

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
// The category list and the Wikidata pipeline (queries, retries, cleaning, page-view ranking)
// live in engine/ and are shared with the database import, tools/import-wikidata.mjs.
const wikidata = createClient({ userAgent: UA, log: m => log(`  ${m}`) });

async function buildWikidataPrompt(cat) {
  const { answers } = await buildCategory(wikidata, cat);
  const t = toTierStrings(answers);
  if (t.some(x => !x)) throw new Error('empty tier');
  return { id: `wd-${cat.key}`, q: cat.q, t, src: 'wikidata' };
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
