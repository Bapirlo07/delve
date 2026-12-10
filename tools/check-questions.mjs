#!/usr/bin/env -S deno run --allow-net --allow-read --allow-env
// Runs the question checker: leaves a verdict on every unrecognised player answer and every
// question waiting for approval, reports live questions players struggle with, asks the AI which
// questions players would take for repeats of each other, and acts by itself only in clear-cut
// cases (see engine/checker.js).
//
//   deno task check-questions                 check everything (and any runs asked for from the dashboard)
//   deno task check-questions --only answers  just one part: answers, questions, health or similar
//   deno task check-questions --queued-only   only if a run was asked for from the dashboard
//   deno task check-questions --queued-only --wait   the same, after any run that is going: how
//                                             Run now on the dashboard starts it
//   deno task check-questions --local         dry run into an in-memory copy of the seed
//
// Needs SUPABASE_DB_URL unless --local. GEMINI_API_KEY is optional: without it only the rule
// checks run. GEMINI_MODEL pins a model. Tiers are compared with English Wikipedia page views
// (no key needed; --no-page-views skips that).
//
// If another run is going, this one waits for it (up to ten minutes) instead of giving up, so a
// run started from the dashboard still does its work. The hourly look (--queued-only alone)
// doesn't wait: it comes round again.

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { createGemini } from '../engine/gemini.js';
import { createClient } from '../engine/wikidata.js';
import { processCheckerRuns } from '../engine/checker.js';
import { createLocalDb } from './local-db.js';

const args = Deno.args;
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const only = opt('--only');
if (only && !['answers', 'questions', 'health', 'similar'].includes(only)) {
  console.log('--only must be answers, questions, health or similar');
  Deno.exit(1);
}

let db;
if (args.includes('--local')) {
  db = await createLocalDb();
  await db.exec(await Deno.readTextFile(new URL('../supabase/seed.sql', import.meta.url)));
  console.log('Dry run: in-memory database with the seed loaded. Nothing is saved.\n');
} else {
  const url = Deno.env.get('SUPABASE_DB_URL');
  if (!url) {
    console.log('SUPABASE_DB_URL is not set; nothing was checked. Use --local for a dry run.');
    Deno.exit(0);
  }
  db = fromPostgresJs(postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {} })));
}

const key = Deno.env.get('GEMINI_API_KEY');
if (!key) console.log('GEMINI_API_KEY is not set: running the rule checks only.');
const deps = key ? { gemini: createGemini({ apiKey: key, model: Deno.env.get('GEMINI_MODEL') || null, log: m => console.log(`  ${m}`) }) } : {};
if (!args.includes('--no-page-views')) {
  // Wikimedia asks every client to say who it is. Few retries and a short timeout: page views
  // are a nice-to-have, and the checker tries again next run.
  const repo = Deno.env.get('GITHUB_SERVER_URL') && Deno.env.get('GITHUB_REPOSITORY')
    ? `${Deno.env.get('GITHUB_SERVER_URL')}/${Deno.env.get('GITHUB_REPOSITORY')}` : 'local run';
  deps.wikipedia = createClient({ userAgent: `DelveQuestionBot/1.0 (${repo})`, maxRetries: 2, timeoutMs: 20_000, log: m => console.log(`  ${m}`) });
}

const queuedOnly = args.includes('--queued-only');
const waits = !queuedOnly || args.includes('--wait');
const WAIT_MS = 15_000;
const WAIT_TRIES = 40;
let r;
try {
  for (let i = 0; ; i++) {
    r = await processCheckerRuns(db, deps, { only, queuedOnly });
    if (r?.status !== 'busy' || !waits || i >= WAIT_TRIES) break;
    if (i === 0) console.log('Another checker run is going; waiting for it to finish.');
    await new Promise(done => setTimeout(done, WAIT_MS));
  }
} finally {
  await db.close?.();
}
if (!r) {
  console.log('No run was asked for from the dashboard; nothing to do.');
  Deno.exit(0);
}
if (r.status === 'busy') {
  console.log(waits ? 'The other checker run is still going after ten minutes; this one does nothing.' : 'Another checker run is going; this one does nothing.');
  Deno.exit(0);
}
if (r.status === 'failed') {
  console.log(`The run failed: ${r.error}`);
  Deno.exit(1);
}
if (r.status === 'skipped') {
  console.log(r.reason);
  Deno.exit(0);
}
console.log(`Answers:   ${r.answers.checked} checked, ${r.answers.autoAccepted} accepted as spellings, ${r.answers.autoRejected} rejected as nonsense, ${r.answers.retried} waiting for the AI again`);
console.log(`Questions: ${r.questions.checked} checked, ${r.questions.autoRejected} rejected as duplicates, ${r.questions.retried} waiting for the AI again, ${r.questions.tierChanges ?? 0} tier changes proposed${r.pageViews ? '' : ' (page views off)'}`);
console.log(`Health:    ${r.health.flagged} live questions need work, ${r.health.reported} newly reported, ${r.health.cleared} fine again`);
const s = r.similar || {};
console.log(r.ai
  ? `Repeats:   ${s.compared ?? 0} questions compared, ${s.pairs ?? 0} pairs found (${s.same ?? 0} the same, ${s.close ?? 0} close), ${s.waiting ?? 0} left for the next run`
  : `Repeats:   ${s.waiting ?? 0} questions wait to be compared with the bank (needs GEMINI_API_KEY)`);
for (const w of r.warnings || []) console.log(`  note: ${w}`);
for (const e of r.errors) console.log(`  error: ${e}`);
if (r.errors.length) Deno.exit(1);
