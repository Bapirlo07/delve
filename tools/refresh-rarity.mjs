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
// questions again (refreshRelations), in a time of its own (RELATIONS_BUDGET_MS, from when that
// step starts) that never runs past the end of the run (RUN_MS). It also clears rate-limit counters
// older than an hour, and cleans up old player data (engine/privacy.js): typed answer text and
// endless answers after 90 days, Raid names a day after the Raid ends, Supabase Auth's sign-in log
// after 30 days.

import postgres from 'npm:postgres@4.2.0';
import { refreshRarity } from '../engine/rarity.js';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { pruneRateLimits } from '../engine/rate-limit.js';
import { cleanUpPlayerData } from '../engine/privacy.js';
import {
  hasTransactionTimeout, refreshStoredForms, refreshRelations, relationsDeadline, RELATIONS_BUDGET_MS, RELATIONS_TIMEOUTS,
} from '../engine/question-bank.js';

const MIN = 60 * 1000;
// The Action stops the job after JOB_MINUTES (timeout-minutes in
// .github/workflows/rarity-refresh.yml; a test keeps the two the same). The run starts no question
// after RUN_MS from its own start: the minutes left are for the runner's set-up, a question already
// under way (at most RELATIONS_TIMEOUTS.transactionMs on PostgreSQL 17 and later), and closing the
// connection.
export const JOB_MINUTES = 60;
export const RUN_MS = 55 * MIN;

// The night's work. Each part runs whatever happens to the others: a rarity problem must not stop
// the privacy clean-up, whose times privacy.html promises. Returns the parts that failed, which
// fail the run, after the rest. `now` and `parts` are for tests: a fake clock, a slow rarity
// refresh. With `actions`, a related-questions step that runs out of time is a warning on the run.
export async function nightly(db, { now = Date.now, log = console.log, error = console.error, actions = false, parts = {} } = {}) {
  const run = { refreshStoredForms, cleanUpPlayerData, pruneRateLimits, refreshRarity, refreshRelations, ...parts };
  const begun = now();
  const deadline = begun + RUN_MS;
  const failed = [];
  async function step(name, fn) {
    try {
      await fn();
    } catch (e) {
      failed.push(name);
      error(`${name} failed: ${e?.message ?? e}`);
    }
  }
  await step('Stored answer forms', async () => {
    const r = await run.refreshStoredForms(db);
    log(`Stored forms: ${r.forms} updated, ${r.merged} merged, ${r.answers} answer names, ${r.questions} question texts, ${r.reviews} review items.`);
    for (const c of r.conflicts) log(`  Left as it was: "${c.form}" (answer ${c.answerId}) would read the same as answer ${c.ownedBy ?? 'another'}'s in question ${c.questionId}.`);
    if (r.failed) throw new Error(`${r.failed} updates failed; the next run tries again`);
  });
  await step('Player data clean-up', async () => {
    const c = await run.cleanUpPlayerData(db);
    log(`Closed ${c.closed} idle Raids; removed ${c.endless} old endless answers, the text of ${c.texts} old answers, ${c.names} Raid names and ${c.signIns} old sign-in log entries.`);
  });
  await step('Rate-limit clean-up', async () => log(`Removed ${await run.pruneRateLimits(db)} old rate-limit counters.`));
  await step('Rarity refresh', async () => {
    const done = await run.refreshRarity(db, { log });
    const observed = done.filter(d => d.method === 'observed').length;
    log(`Refreshed ${done.length} questions (${observed} with enough players for observed rarity).`);
  });
  await step('Related questions', async () => {
    const start = now();
    const until = relationsDeadline(start, deadline);
    const whole = await hasTransactionTimeout(db);
    const t = RELATIONS_TIMEOUTS;
    log(`Each question's database limits: ${t.statementMs / 1000} s a statement, ${t.lockMs / 1000} s waiting for a lock, ${t.idleMs / 1000} s paused inside its transaction, ${whole
      ? `${t.transactionMs / 1000} s in all.`
      : `and no limit in all: this database is older than PostgreSQL 17, which has transaction_timeout.`}`);
    const r = await run.refreshRelations(db, { until, now, transactionTimeout: whole });
    const took = now() - start;
    log(`Worked out the relations of ${r.questions} questions again in ${(took / MIN).toFixed(1)} min${r.questions ? ` (${(took / r.questions / 1000).toFixed(1)} s each)` : ''}${r.left ? `; ${r.left} not reached` : ''}.`);
    if (r.left) {
      const why = until < start + RELATIONS_BUDGET_MS
        ? `the end of the run (the steps before took ${((start - begun) / MIN).toFixed(1)} of its ${RUN_MS / MIN} min)`
        : `the end of the step's ${RELATIONS_BUDGET_MS / MIN} min`;
      log(`${actions ? '::warning::' : ''}${r.left} questions' relations weren't worked out before ${why}; the next run goes through every question again, in another order.`);
    }
    for (const f of r.failures) error(`Related questions of ${f.id} couldn't be worked out: ${f.message}`);
    if (r.failed) throw new Error(`${r.failed} questions' relations couldn't be worked out; the next run tries again`);
  });
  return failed;
}

// The run's connection, as the other tools make theirs: one at a time, no prepared statements.
// Tests connect the same way.
export const connect = url => fromPostgresJs(postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {} })));

if (import.meta.main) {
  const url = Deno.env.get('SUPABASE_DB_URL');
  if (!url) {
    console.error('Set SUPABASE_DB_URL to your database connection string.');
    Deno.exit(2);
  }
  const db = connect(url);
  let failed;
  try {
    failed = await nightly(db, { actions: Deno.env.get('GITHUB_ACTIONS') === 'true' });
  } finally {
    await db.close();
  }
  if (failed.length) {
    console.error(`Failed: ${failed.join(', ')}.`);
    Deno.exit(1);
  }
}
