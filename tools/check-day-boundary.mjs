#!/usr/bin/env -S deno run --allow-net --allow-read --allow-env
// Daily questions job, after the files are built and before anything is checked or published:
// reads the live database's day boundary and stops the job unless it is the one the publisher
// assumes.
//
//   SUPABASE_DB_URL="<connection string>" deno run --allow-net --allow-read --allow-env tools/check-day-boundary.mjs
//
// The publisher (tools/daily-pr.mjs, with the rules in tools/daily-files.js) lets a day's file
// carry its answers once that UTC date is over. That is right only while the game's day starts at
// 00:00 UTC: the scheduler and the server's answer check both start it at reset_utc_hour in
// scoring_config 'daily', read from the database, so with any other hour a day's answers could be
// published while players can still answer it. This reads that hour as they do (the same defaults
// and limits), in a read-only transaction that changes nothing, and fails unless it is
// RESET_UTC_HOUR.
//
// With no database it fails too: the old generator (tools/generate-daily.mjs) still runs, as
// before, but its files are never published.

import { dailyConfig } from '../engine/scheduler.js';
import { RESET_UTC_HOUR } from './daily-files.js';

// db: query(sql, params) and transaction(fn), as engine/db.js and PGlite give them.
export async function dayBoundaryProblems(db) {
  const hour = await db.transaction(async tx => {
    await tx.query('set transaction read only');
    await tx.query(`set local statement_timeout = '15s'`);
    return (await dailyConfig(tx)).reset_utc_hour;
  });
  if (hour === RESET_UTC_HOUR) return { hour, problems: [] };
  return {
    hour,
    problems: [`the live database starts the game's day at ${String(hour).padStart(2, '0')}:00 UTC (scoring_config 'daily', reset_utc_hour), ` +
      `but the publisher lets a day's answers out at ${String(RESET_UTC_HOUR).padStart(2, '0')}:00 UTC; ` +
      'they must match before anything is published (see docs/operations.md)'],
  };
}

if (import.meta.main) {
  const url = Deno.env.get('SUPABASE_DB_URL');
  if (!url) {
    console.log('::error::No database (SUPABASE_DB_URL is empty), so nothing is published: the daily files come only from the database ' +
      'scheduler. The old generator\'s files, which carry answers for days not yet played, are never published. See docs/operations.md.');
    Deno.exit(1);
  }
  // The same pinned driver tools/schedule-daily.mjs uses (deno.lock), loaded only here so the
  // tests can import dayBoundaryProblems without it.
  // deno-lint-ignore no-import-prefix
  const { default: postgres } = await import('npm:postgres@4.2.0');
  const { fromPostgresJs, postgresOptions } = await import('../engine/db.js');
  const db = fromPostgresJs(postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {} })));
  let result;
  try {
    result = await dayBoundaryProblems(db);
  } catch (e) {
    // Only the error's kind and code: a message can quote part of the connection string.
    const code = /^[\w-]{1,40}$/.test(String(e?.code ?? '')) ? ` (${e.code})` : '';
    console.log(`::error::Couldn't read the day boundary from the database, so nothing is published: ${String(e?.name || 'Error').slice(0, 40)}${code}`);
    Deno.exit(1);
  } finally {
    await db.close();
  }
  if (result.problems.length) {
    console.log(`::error::${result.problems.join('; ')}`);
    Deno.exit(1);
  }
  console.log(`The live database starts the game's day at ${String(result.hour).padStart(2, '0')}:00 UTC, as the publisher expects.`);
}
