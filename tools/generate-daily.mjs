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
import { DIRECT } from '../engine/wikidata-categories.js';
import { createClient, buildCategory, toTierStrings } from '../engine/wikidata.js';
import { createGemini, redact } from '../engine/gemini.js';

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
// live in engine/ and are shared with the database import, tools/import-wikidata.mjs. Only the
// lists marked for it (DIRECT) are used here: nothing reviews what this script publishes.
const wikidata = createClient({ userAgent: UA, log: m => log(`  ${m}`) });

async function buildWikidataPrompt(cat) {
  const { answers } = await buildCategory(wikidata, cat);
  const t = toTierStrings(answers);
  if (t.some(x => !x)) throw new Error('empty tier');
  return { id: `wd-${cat.key}`, q: cat.q, t, src: 'wikidata' };
}

// ---------- Gemini ----------
// The shared client (engine/gemini.js): picks the newest stable Flash model, falls back to the
// next ones when it is overloaded, honours rate-limit delays, and strips project identifiers
// from error text before anything reaches the public Action log.
// The AI prompts are optional and the Action has a 20-minute limit, so the client here is kept
// short (one retry, a minute per call) and the whole AI step has a deadline per day. Once
// Gemini misses it or stays unavailable, later days in this run skip AI and use Wikidata only.
const AI_DEADLINE_MS = 4 * 60_000;
let geminiClient = null;
let aiDown = false;
function gemini() {
  if (!geminiClient) {
    geminiClient = createGemini({
      apiKey: process.env.GEMINI_API_KEY,
      model: process.env.GEMINI_MODEL || null,
      timeoutMs: 60_000,
      maxRetries: 1,
      log: m => log(`  ${m}`),
    });
  }
  return geminiClient;
}

// Settles with the task's result, or fails once `ms` has passed. A task that loses the race
// keeps running in the background, so its later failure is caught here and ignored.
function withDeadline(task, ms) {
  task.catch(() => {});
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`no answer within ${ms / 1000} s`), { code: 'deadline' })), ms);
  });
  return Promise.race([task, deadline]).finally(() => clearTimeout(timer));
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
  const { json: parsed } = await gemini().generateJson(aiInstructions(count + 1, avoid), AI_SCHEMA, { temperature: 1 });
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
  const cats = only ? DIRECT.filter(c => only.split(',').includes(c.key)) : DIRECT;
  const candidates = shuffle(cats.filter(fresh), rnd).concat(shuffle(cats.filter(c => !fresh(c)), rnd));

  const prompts = [];
  let ai = [];
  if (USE_AI && aiDown) {
    log('  AI step skipped: Gemini was unavailable earlier in this run');
  } else if (USE_AI) {
    try {
      const avoid = [...DIRECT.map(c => c.q), ...bank.map(b => b.q), ...history.ai.slice(-120).map(a => a.q)];
      ai = await withDeadline(geminiPrompts(AI_PER_DAY, avoid, dateKey), AI_DEADLINE_MS);
      log(`  AI prompts: ${ai.length}`);
    } catch (e) {
      if (['deadline', 'unavailable', 'no_model'].includes(e.code)) aiDown = true;
      log(`  AI step failed, continuing without it: ${redact(e.message)}`);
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

// Exit explicitly: an AI call that missed its deadline may still be waiting on the network.
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
