#!/usr/bin/env -S deno run --allow-net --allow-read --allow-env
// Recomputes rarity from real player answers for every playable question with recent answers,
// saving a snapshot of each (history) and the current per-answer statistics.
//
//   SUPABASE_DB_URL="<connection string>" deno task refresh-rarity
//
// Locked daily challenges and raid rounds are never changed by this; new snapshots only affect
// challenges locked afterwards and practice play. First it brings stored answer forms in line with
// the current normalisation (refreshStoredForms in engine/question-bank.js), so a change to it
// reaches the database the night it is deployed. Last it works out every question's related
// questions again (refreshRelations), for at most 15 minutes. It also clears rate-limit counters older than
// an hour, and cleans up old player data (engine/privacy.js): typed answer text and endless
// answers after 90 days, Raid names a day after the Raid ends, Supabase Auth's sign-in log after
// 30 days.

import postgres from 'npm:postgres@4.2.0';
import { refreshRarity } from '../engine/rarity.js';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { pruneRateLimits } from '../engine/rate-limit.js';
import { cleanUpPlayerData } from '../engine/privacy.js';
import { refreshStoredForms, refreshRelations } from '../engine/question-bank.js';

const url = Deno.env.get('SUPABASE_DB_URL');
if (!url) {
  console.error('Set SUPABASE_DB_URL to your database connection string.');
  Deno.exit(2);
}
const db = fromPostgresJs(postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {} })));
// Each part runs whatever happens to the others: a rarity problem must not stop the privacy
// clean-up, whose times privacy.html promises. Any failure still fails the run, after the rest.
const failed = [];
// The workflow stops the run after 30 minutes. Working out related questions comes last and stops
// by itself at 15, leaving the rest for the next night, so it never keeps the others from running.
const started = Date.now();
const RELATIONS_UNTIL = started + 15 * 60 * 1000;
async function step(name, fn) {
  try {
    await fn();
  } catch (e) {
    failed.push(name);
    console.error(`${name} failed: ${e?.message ?? e}`);
  }
}
try {
  await step('Stored answer forms', async () => {
    const r = await refreshStoredForms(db);
    console.log(`Stored forms: ${r.forms} updated, ${r.merged} merged, ${r.answers} answer names, ${r.questions} question texts, ${r.reviews} review items.`);
    for (const c of r.conflicts) console.log(`  Left as it was: "${c.form}" (answer ${c.answerId}) would read the same as answer ${c.ownedBy ?? 'another'}'s in question ${c.questionId}.`);
    if (r.failed) throw new Error(`${r.failed} updates failed; the next run tries again`);
  });
  await step('Player data clean-up', async () => {
    const c = await cleanUpPlayerData(db);
    console.log(`Closed ${c.closed} idle Raids; removed ${c.endless} old endless answers, the text of ${c.texts} old answers, ${c.names} Raid names and ${c.signIns} old sign-in log entries.`);
  });
  await step('Rate-limit clean-up', async () => console.log(`Removed ${await pruneRateLimits(db)} old rate-limit counters.`));
  await step('Rarity refresh', async () => {
    const done = await refreshRarity(db, { log: m => console.log(m) });
    const observed = done.filter(d => d.method === 'observed').length;
    console.log(`Refreshed ${done.length} questions (${observed} with enough players for observed rarity).`);
  });
  await step('Related questions', async () => {
    const r = await refreshRelations(db, { until: RELATIONS_UNTIL });
    console.log(`Worked out the relations of ${r.questions} questions again${r.left ? `; ${r.left} left for the next run` : ''}.`);
    if (r.failed) throw new Error(`${r.failed} questions' relations couldn't be worked out; the next run tries again`);
  });
} finally {
  await db.close();
}
if (failed.length) {
  console.error(`Failed: ${failed.join(', ')}.`);
  Deno.exit(1);
}
