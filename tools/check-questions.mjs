#!/usr/bin/env -S deno run --allow-net --allow-read --allow-env
// Runs the question checker: leaves a verdict on every unrecognised player answer and every
// question waiting for approval, reports live questions players struggle with, and acts by itself
// only in clear-cut cases (see engine/checker.js).
//
//   deno task check-questions                 check everything (and any runs asked for from the dashboard)
//   deno task check-questions --only answers  just one part: answers, questions or health
//   deno task check-questions --queued-only   only if a run was asked for from the dashboard
//   deno task check-questions --local         dry run into an in-memory copy of the seed
//
// Needs SUPABASE_DB_URL unless --local. GEMINI_API_KEY is optional: without it only the rule
// checks run. GEMINI_MODEL pins a model.

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { createGemini } from '../engine/gemini.js';
import { processCheckerRuns } from '../engine/checker.js';
import { createLocalDb } from './local-db.js';

const args = Deno.args;
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const only = opt('--only');
if (only && !['answers', 'questions', 'health'].includes(only)) {
  console.log('--only must be answers, questions or health');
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

let r;
try {
  r = await processCheckerRuns(db, deps, { only, queuedOnly: args.includes('--queued-only') });
} finally {
  await db.close?.();
}
if (!r) {
  console.log('No run was asked for from the dashboard; nothing to do.');
  Deno.exit(0);
}
if (r.status === 'busy') {
  console.log('Another checker run is going; this one does nothing.');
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
console.log(`Questions: ${r.questions.checked} checked, ${r.questions.autoRejected} rejected as duplicates, ${r.questions.retried} waiting for the AI again`);
console.log(`Health:    ${r.health.flagged} live questions need work, ${r.health.reported} newly reported, ${r.health.cleared} fine again`);
for (const e of r.errors) console.log(`  error: ${e}`);
if (r.errors.length) Deno.exit(1);
