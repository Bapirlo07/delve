#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-env
// Imports Wikidata answer lists into the question bank.
//
//   deno task import-wikidata                      all categories into the database at SUPABASE_DB_URL
//   deno task import-wikidata --only elements,popes
//   deno task import-wikidata --local              dry run into an in-memory database seeded from
//                                                  supabase/seed.sql; prints what would change
//   deno task import-wikidata --no-cache           ignore cached Wikidata responses
//   deno task import-wikidata --minutes 45         start no new list after this long; the lists
//                                                  not reached go first on the next run
//
// Lists are imported in order of need: those never tried first, then the one tried longest ago
// (imported, or skipped by a run). A list whose question an admin deleted is left out unless it
// is named with --only.
//
// Wikidata and Wikipedia responses are cached in .cache/wikidata for 5 days, so re-runs are cheap
// and polite, and a weekly run still asks afresh. Imports never publish anything: new questions
// go to review, and new answers for approved questions are switched off until an admin accepts
// them.

import postgres from 'npm:postgres@4.2.0';
import { CATEGORIES } from '../engine/wikidata-categories.js';
import { createClient, buildCategory, WikidataError, CACHE_TTL_MS } from '../engine/wikidata.js';
import { importCategory, importOrder, recordSkipped, deletedLists } from '../engine/wikidata-import.js';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { createLocalDb } from './local-db.js';
import { fileCache } from './file-cache.js';

const args = Deno.args;
const flag = n => args.includes(n);
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };

const only = opt('--only');
const wanted = only ? [...new Set(only.split(',').map(s => s.trim()).filter(Boolean))] : null;
const unknown = wanted ? wanted.filter(k => !CATEGORIES.some(c => c.key === k)) : [];
if (unknown.length) {
  console.error(`Unknown categories in --only: ${unknown.join(', ')}. Known: ${CATEGORIES.map(c => c.key).join(', ')}`);
  Deno.exit(2);
}
const chosen = wanted ? CATEGORIES.filter(c => wanted.includes(c.key)) : CATEGORIES;
const minutes = flag('--minutes') ? Number(opt('--minutes')) : null;
if (minutes != null && !(minutes > 0)) {
  console.error('--minutes needs a number above 0, for example --minutes 45.');
  Deno.exit(2);
}
const started = Date.now();

const repo = Deno.env.get('GITHUB_SERVER_URL') && Deno.env.get('GITHUB_REPOSITORY')
  ? `${Deno.env.get('GITHUB_SERVER_URL')}/${Deno.env.get('GITHUB_REPOSITORY')}` : 'local run';
const cache = flag('--no-cache') ? null : fileCache('.cache/wikidata');
// Expired responses are never read again; without this the folder, which the Action saves and
// restores whole, would only grow.
if (cache) await cache.prune(CACHE_TTL_MS);
const client = createClient({
  userAgent: `DelveQuestionBot/1.0 (${repo})`,
  cache,
  log: m => console.log(`    ${m}`),
});
// On GitHub, a line the run's summary page shows as a warning: a skipped list should not need
// the log to be read to be noticed.
const warn = text => { if (Deno.env.get('GITHUB_ACTIONS')) console.log(`::warning title=Wikidata import::${text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`); };
const HOW_HARD = { 1: 'easy', 2: 'medium', 3: 'hard' };

let db;
if (flag('--local')) {
  db = await createLocalDb();
  await db.exec(await Deno.readTextFile(new URL('../supabase/seed.sql', import.meta.url)));
  console.log('Dry run: in-memory database with the seed loaded. Nothing is saved.\n');
} else {
  const url = Deno.env.get('SUPABASE_DB_URL');
  if (!url) {
    console.error('Set SUPABASE_DB_URL to your database connection string, or use --local for a dry run.');
    Deno.exit(2);
  }
  db = fromPostgresJs(postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {} })));
}

// Asking for a list by name imports it even if its question was deleted.
const deleted = wanted ? new Set() : await deletedLists(db, chosen);
const defs = (await importOrder(db, chosen)).filter(d => !deleted.has(d.key));
const results = [];
const notReached = [];
for (const def of defs) {
  if (minutes != null && Date.now() - started >= minutes * 60_000) { notReached.push(def.key); continue; }
  console.log(`${def.key}`);
  try {
    const built = await buildCategory(client, def);
    const r = await importCategory(db, def, built);
    results.push({ key: def.key, ok: true, ...r });
    const parts = [
      r.created ? `created (${r.added} answers, waiting for review)` : `updated: ${r.added} new, ${r.merged} matched`,
      r.waitingReview ? `${r.waitingReview} new answers waiting for review` : '',
      r.proposedAliases ? `${r.proposedAliases} alternative names proposed for review` : '',
      r.proposedTiers ? `${r.proposedTiers} tier changes proposed for review` : '',
      r.missing.length ? `${r.missing.length} no longer returned by Wikidata` : '',
      r.conflicts.length ? `${r.conflicts.length} name conflicts skipped` : '',
      r.difficulty ? `now ${HOW_HARD[r.difficulty.to]} (was ${HOW_HARD[r.difficulty.from]})` : '',
      built.stats.dropped.length ? `${built.stats.dropped.length} entities unsuitable` : '',
      r.related.length ? `related: ${r.related.map(x => `${x.kind} of "${x.text}"`).join('; ')}` : '',
    ].filter(Boolean);
    console.log(`  ${parts.join(', ')}`);
  } catch (e) {
    const why = e instanceof WikidataError ? `${e.code}: ${e.message}` : e.message;
    results.push({ key: def.key, ok: false, error: why });
    console.log(`  skipped (${why})`);
    warn(`${def.key} was skipped (${why})`);
    if (!(e instanceof WikidataError) && !e.code) console.error(e);
    // Best effort: if the database is what failed, there is nowhere to note it.
    await recordSkipped(db, def, e.code, e.message).catch(() => {});
  }
}

const ok = results.filter(r => r.ok);
console.log(`\nDone: ${ok.length} imported, ${results.length - ok.length} skipped.`);
if (notReached.length) console.log(`Out of time after ${minutes} minutes; ${notReached.length} lists go first on the next run: ${notReached.join(', ')}.`);
if (deleted.size) console.log(`Left out because their questions were deleted: ${[...deleted].join(', ')}. To import one again, name it with --only.`);
console.log(`Requests: ${client.stats.requests}, retries: ${client.stats.retries}, cache hits: ${client.stats.cacheHits}.`);
if (flag('--local')) {
  const { rows: [c] } = await db.query(`select (select count(*) from questions)::int as questions,
    (select count(*) from accepted_answers where active)::int as answers,
    (select count(*) from questions where status = 'reviewing')::int as reviewing`);
  console.log(`Database now: ${c.questions} questions, ${c.answers} active answers, ${c.reviewing} waiting for review.`);
}
await db.close?.();
if (!ok.length && results.length) Deno.exit(1);
