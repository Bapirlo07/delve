#!/usr/bin/env -S deno run --allow-net --allow-read --allow-env
// Recomputes rarity from real player answers for every playable question with recent answers,
// saving a snapshot of each (history) and the current per-answer statistics.
//
//   SUPABASE_DB_URL="<connection string>" deno task refresh-rarity
//
// Locked daily challenges and raid rounds are never changed by this; new snapshots only affect
// challenges locked afterwards and practice play. It also clears rate-limit counters older than
// an hour, and cleans up old player data (engine/privacy.js): typed answer text and endless
// answers after 90 days, Raid names a day after the Raid ends, Supabase Auth's sign-in log after
// 30 days.

import postgres from 'npm:postgres@4.2.0';
import { refreshRarity } from '../engine/rarity.js';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { pruneRateLimits } from '../engine/rate-limit.js';
import { cleanUpPlayerData } from '../engine/privacy.js';

const url = Deno.env.get('SUPABASE_DB_URL');
if (!url) {
  console.error('Set SUPABASE_DB_URL to your database connection string.');
  Deno.exit(2);
}
const db = fromPostgresJs(postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {} })));
// Each part runs whatever happens to the others: a rarity problem must not stop the privacy
// clean-up, whose times privacy.html promises. Any failure still fails the run, after the rest.
const failed = [];
async function step(name, fn) {
  try {
    await fn();
  } catch (e) {
    failed.push(name);
    console.error(`${name} failed: ${e?.message ?? e}`);
  }
}
try {
  await step('Rarity refresh', async () => {
    const done = await refreshRarity(db, { log: m => console.log(m) });
    const observed = done.filter(d => d.method === 'observed').length;
    console.log(`Refreshed ${done.length} questions (${observed} with enough players for observed rarity).`);
  });
  await step('Rate-limit clean-up', async () => console.log(`Removed ${await pruneRateLimits(db)} old rate-limit counters.`));
  await step('Player data clean-up', async () => {
    const c = await cleanUpPlayerData(db);
    console.log(`Closed ${c.closed} idle Raids; removed ${c.endless} old endless answers, the text of ${c.texts} old answers, ${c.names} Raid names and ${c.signIns} old sign-in log entries.`);
  });
} finally {
  await db.close();
}
if (failed.length) {
  console.error(`Failed: ${failed.join(', ')}.`);
  Deno.exit(1);
}
