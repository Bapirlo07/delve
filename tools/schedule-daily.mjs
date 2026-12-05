#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-env
// Daily scheduler job (database mode).
//
//   SUPABASE_DB_URL="<connection string>" deno task schedule-daily [--force]
//
// 1. creates today's challenge and the next few days from approved questions (existing days are
//    kept exactly as they are). A day that can't be filled is reported; the others still run.
// 2. locks scoring for every challenge up to tomorrow
// 3. writes data/daily/<day>.json for locked days so the static game always shows the database's
//    challenge (replacing files left by the old generator). --force rewrites every file.
// Exits with an error if any day couldn't be filled, after doing everything else.

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { scheduleAhead, lockDue, syncDailyFiles } from '../engine/scheduler.js';

const url = Deno.env.get('SUPABASE_DB_URL');
if (!url) {
  console.error('Set SUPABASE_DB_URL to your database connection string.');
  Deno.exit(2);
}
const force = Deno.args.includes('--force');
const DAILY = new URL('../data/daily/', import.meta.url);
const db = fromPostgresJs(postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {} })));
let unfilled = [];
try {
  for (const r of await scheduleAhead(db)) {
    if (r.error) { unfilled.push(r.day); console.error(`${r.day}: NOT SCHEDULED: ${r.error}`); continue; }
    console.log(`${r.day}: ${r.created ? `created${r.relaxed?.length ? ` (relaxed: ${r.relaxed.join(', ')})` : ''}` : 'already scheduled'}`);
  }
  const locked = await lockDue(db);
  if (locked.length) console.log(`Locked scoring for ${locked.join(', ')}`);
  await Deno.mkdir(DAILY, { recursive: true });
  const written = await syncDailyFiles(db, {
    read: async day => { try { return await Deno.readTextFile(new URL(`${day}.json`, DAILY)); } catch { return null; } },
    write: (day, text) => Deno.writeTextFile(new URL(`${day}.json`, DAILY), text),
  }, { force });
  for (const day of written) console.log(`Wrote data/daily/${day}.json`);
} finally {
  await db.close();
}
if (unfilled.length) {
  console.error(`Could not schedule ${unfilled.join(', ')}. Approve more questions.`);
  Deno.exit(1);
}
