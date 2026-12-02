#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-env
// Daily scheduler job (database mode).
//
//   SUPABASE_DB_URL="<connection string>" deno task schedule-daily
//
// 1. creates today's challenge and the next few days from approved questions (existing days are
//    kept exactly as they are)
// 2. locks scoring for every challenge up to tomorrow
// 3. writes data/daily/<day>.json for locked days that don't have a file yet, so the static game
//    keeps working from the database's questions
// Exits with an error if a day can't be filled, rather than using unapproved questions.

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs } from '../engine/db.js';
import { scheduleAhead, lockDue, challengeToDailyFile, SchedulerError } from '../engine/scheduler.js';

const url = Deno.env.get('SUPABASE_DB_URL');
if (!url) {
  console.error('Set SUPABASE_DB_URL to your database connection string.');
  Deno.exit(2);
}
const DAILY = new URL('../data/daily/', import.meta.url);
const db = fromPostgresJs(postgres(url, { max: 1, prepare: false, onnotice: () => {} }));
let failed = false;
try {
  for (const r of await scheduleAhead(db).catch(e => { throw e; })) {
    console.log(`${r.day}: ${r.created ? `created${r.relaxed?.length ? ` (relaxed: ${r.relaxed.join(', ')})` : ''}` : 'already scheduled'}`);
  }
  const locked = await lockDue(db);
  if (locked.length) console.log(`Locked scoring for ${locked.join(', ')}`);
  await Deno.mkdir(DAILY, { recursive: true });
  const { rows } = await db.query(`select to_char(day, 'YYYY-MM-DD') as day from daily_challenges where status <> 'scheduled' and day >= (now() at time zone 'utc')::date - 1 order by day`);
  for (const { day } of rows) {
    const file = new URL(`${day}.json`, DAILY);
    try { await Deno.stat(file); continue; } catch { /* not written yet */ }
    await Deno.writeTextFile(file, JSON.stringify(await challengeToDailyFile(db, day)) + '\n');
    console.log(`Wrote data/daily/${day}.json`);
  }
} catch (e) {
  failed = true;
  console.error(e instanceof SchedulerError ? `Scheduler: ${e.message}` : e);
} finally {
  await db.close();
}
if (failed) Deno.exit(1);
