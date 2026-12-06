#!/usr/bin/env -S deno run --allow-net --allow-read --allow-env
// Recomputes rarity from real player answers for every playable question with recent answers,
// saving a snapshot of each (history) and the current per-answer statistics.
//
//   SUPABASE_DB_URL="<connection string>" deno task refresh-rarity
//
// Locked daily challenges and raid rounds are never changed by this; new snapshots only affect
// challenges locked afterwards and practice play. It also clears rate-limit counters older than
// an hour, and cleans up old player data (engine/privacy.js): typed answer text after 90 days,
// Raid names a day after the Raid ends.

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
try {
  const done = await refreshRarity(db, { log: m => console.log(m) });
  const observed = done.filter(d => d.method === 'observed').length;
  console.log(`Refreshed ${done.length} questions (${observed} with enough players for observed rarity).`);
  // Housekeeping: old rate-limit counters.
  console.log(`Removed ${await pruneRateLimits(db)} old rate-limit counters.`);
  const clean = await cleanUpPlayerData(db);
  console.log(`Removed the text of ${clean.texts} old answers and ${clean.names} Raid names.`);
} finally {
  await db.close();
}
