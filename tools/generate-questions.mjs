#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-env
// Runs AI question batches into the question bank. Everything created waits for admin review.
//
//   deno task generate-questions                       queued batches, then one new batch for the
//                                                      category with the fewest playable questions
//   deno task generate-questions --category science --count 5
//   deno task generate-questions --queued-only         only batches queued from the admin dashboard
//   deno task generate-questions --top-up              queued batches, then more batches if the bank
//                                                      is falling behind the daily (topUpBank)
//   deno task generate-questions --local               dry run into an in-memory copy of the seed
//
// Needs GEMINI_API_KEY (and SUPABASE_DB_URL unless --local). GEMINI_MODEL pins a model.

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { createGemini } from '../engine/gemini.js';
import { createClient } from '../engine/wikidata.js';
import { runBatch, processQueuedJobs, topUpBank } from '../engine/ai-generation.js';
import { createLocalDb } from './local-db.js';
import { fileCache } from './file-cache.js';

const args = Deno.args;
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const key = Deno.env.get('GEMINI_API_KEY');
if (!key) {
  console.log('GEMINI_API_KEY is not set; no AI batches run.');
  Deno.exit(0);
}

let db;
if (args.includes('--local')) {
  db = await createLocalDb();
  await db.exec(await Deno.readTextFile(new URL('../supabase/seed.sql', import.meta.url)));
  console.log('Dry run: in-memory database with the seed loaded. Nothing is saved.\n');
} else {
  const url = Deno.env.get('SUPABASE_DB_URL');
  if (!url) {
    console.log('SUPABASE_DB_URL is not set; no AI batches run. Use --local for a dry run.');
    Deno.exit(0);
  }
  db = fromPostgresJs(postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {} })));
}

const repo = Deno.env.get('GITHUB_SERVER_URL') && Deno.env.get('GITHUB_REPOSITORY')
  ? `${Deno.env.get('GITHUB_SERVER_URL')}/${Deno.env.get('GITHUB_REPOSITORY')}` : 'local run';
const deps = {
  gemini: createGemini({ apiKey: key, model: Deno.env.get('GEMINI_MODEL') || null, log: m => console.log(`  ${m}`) }),
  wikidata: createClient({ userAgent: `DelveQuestionBot/1.0 (${repo})`, cache: fileCache('.cache/wikidata') }),
};

const report = r => {
  if (r.status === 'skipped') { console.log(r.code === 'disabled' ? 'AI generation is turned off; nothing was run.' : `Job ${r.jobId}: skipped (${r.error})`); return; }
  if (r.status !== 'succeeded') { console.log(`Job ${r.jobId}: failed (${r.error})`); return; }
  console.log(`Job ${r.jobId} (${r.category}, ${r.model}): ${r.created.length} pending review, ${r.rejected.length} rejected`);
  for (const c of r.created) console.log(`  + ${c.text} (${c.answers} answers)${c.warnings.length ? ` [${c.warnings.join('; ')}]` : ''}`);
  for (const x of r.rejected) console.log(`  - ${x.text}: ${x.reasons.join('; ')}`);
};

const topUp = args.includes('--top-up');
let failed = 0;
try {
  for (const r of await processQueuedJobs(db, deps)) { report(r); if (r.status === 'failed') failed++; }
  if (topUp) {
    const t = await topUpBank(db, deps);
    if (t.status === 'skipped') console.log(t.reason);
    else {
      const b = t.before;
      console.log(`Bank: ${b.playable} playable and ${b.waiting} waiting; ${b.days} days of dailies need ${b.target}, so ${b.short ? `${b.short} more` : 'none more'}.`);
      for (const r of t.batches) { report(r); if (r.status === 'failed') failed++; }
      if (t.batches.length) console.log(`Still short after this run: ${t.after.short}.`);
    }
  } else if (!args.includes('--queued-only')) {
    const r = await runBatch(db, { category: opt('--category'), count: opt('--count') }, deps);
    report(r);
    if (r.status === 'failed') failed++;
  }
} finally {
  await db.close?.();
}
if (failed) Deno.exit(1);
