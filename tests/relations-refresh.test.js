// The nightly relations refresh (refreshRelations in engine/question-bank.js, run last by
// tools/refresh-rarity.mjs from .github/workflows/rarity-refresh.yml): a time of its own, counted
// from when it starts, never past the end of the run, and a run stopped anywhere keeps what it
// finished and nothing of the question in hand. Clocks here are fake: nothing waits.
// tests/relations-interruption.test.js kills the real run on a real PostgreSQL, and
// tests/relations-timeouts.test.js runs each question's time limits there.

import { assert, assertEquals, assertMatch } from '@std/assert';
import { parse } from '@std/yaml';
import { createTestDb } from './helpers/db.js';
import { pairsOnce, relations, relationsBank } from './helpers/relations.js';
import { questionLimits, refreshRelations, relationsDeadline, RELATIONS_BUDGET_MS, RELATIONS_TIMEOUTS } from '../engine/question-bank.js';
import { JOB_MINUTES, nightly, RUN_MS } from '../tools/refresh-rarity.mjs';

const MIN = 60 * 1000;
const read = path => Deno.readTextFile(new URL(`../${path}`, import.meta.url));

async function bank() {
  const db = await createTestDb();
  return { db, ...await relationsBank(db) };
}

// The database, moving the fake clock on by `each` for every question a refresh works out
// (detectRelated starts with this delete) and recording when each started. kill(n): the
// connection drops in the nth question, after its delete is done, before it is committed.
function watched(db, clock = { t: 0 }, each = MIN) {
  const started = [];
  let killAt = Infinity;
  let dead = false;
  const lost = () => Promise.reject(new Error('connection lost'));
  const wrap = q => ({
    query: async (sql, params) => {
      if (dead) return lost();
      const r = await q.query(sql, params);
      if (/^delete from question_relations where \(question_id = \$1 or related_id = \$1\) and source = 'rules'/.test(sql)) {
        started.push({ id: params[0], at: clock.t });
        clock.t += each;
        if (started.length >= killAt) {
          dead = true;
          return lost();
        }
      }
      return r;
    },
    transaction: fn => dead ? lost() : q.transaction(tx => fn(wrap(tx))),
  });
  return { db: wrap(db), started, clock, now: () => clock.t, kill: n => { killAt = n; } };
}

// The night's run with rarity taking `rarityMinutes` on the fake clock and everything else as it
// is. Returns what it logged and the deadline the related-questions step was given, in ms from
// the run's start.
async function night(w, rarityMinutes) {
  const out = [];
  const err = [];
  const seen = {};
  const begun = w.now();
  const failed = await nightly(w.db, {
    now: w.now, log: m => out.push(m), error: m => err.push(m), actions: true,
    parts: {
      refreshRarity: () => {
        w.clock.t += rarityMinutes * MIN;
        return [];
      },
      refreshRelations: (db, o) => {
        seen.until = o.until - begun;
        return refreshRelations(db, o);
      },
    },
  });
  return { failed, out, err, until: seen.until };
}

Deno.test('a rarity refresh longer than 15 minutes no longer leaves related questions no time', async () => {
  const { db, order } = await bank();
  // As on 15 and 16 Dec 2026: the steps before related questions took 17 minutes or more.
  const w = watched(db, { t: Date.UTC(2026, 11, 16, 23, 15) });
  const runStarted = w.now();
  w.clock.t += 17 * MIN;
  // The old deadline, fixed when the run started, had passed before the step began: nothing done.
  assertEquals(await refreshRelations(w.db, { until: runStarted + 15 * MIN, now: w.now }), { questions: 0, failed: 0, left: 8, failures: [] });
  assertEquals(w.started, []);
  // The run as it is now, after the same 17 minutes of rarity: every question.
  const v = watched(db, { t: runStarted });
  const r = await night(v, 17);
  assertEquals(r.failed, []);
  assertEquals(r.until, 17 * MIN + RELATIONS_BUDGET_MS, 'counted from the step\'s start');
  assertEquals(v.started.map(s => s.id), order);
  assertEquals(r.out.at(-1), 'Worked out the relations of 8 questions again in 8.0 min (60.0 s each).');
  assertEquals(r.err, []);
});

Deno.test('related questions get 20 minutes from their start, never past the end of the run', async () => {
  const { db } = await bank();
  const end = RUN_MS / MIN;
  const t0 = 1_000_000;
  // [rarity minutes, the step's deadline in minutes from the run's start, questions done]
  for (const [rarity, until, done] of [
    [0, 20, 8], [17, 37, 8], [19, 39, 8], [end - 20, end, 8], [end - 6, end, 5], [end - 2, end, 1],
    [end - 1.5, end, 1], [end - 1, end, 0], [end - 0.5, end, 0], [end, end, 0], [end + 15, end, 0],
  ]) {
    const w = watched(db, { t: t0 });
    const r = await night(w, rarity);
    assertEquals(r.until, until * MIN, `rarity ${rarity} min`);
    assertEquals(relationsDeadline(t0 + rarity * MIN, t0 + RUN_MS), t0 + until * MIN);
    assertEquals(w.started.length, done, `rarity ${rarity} min`);
    // It starts a question, the first too, only if one as slow as its limit for the whole
    // transaction or the slowest so far (both a minute here) ends by the deadline.
    for (const s of w.started) assert(s.at - t0 + MIN <= until * MIN, `rarity ${rarity} min: a question would run past the deadline`);
    assertEquals(r.failed, [], 'running out of time is not a failure');
    if (done < 8) {
      assertMatch(r.out.at(-2), new RegExp(`^Worked out the relations of ${done} questions again in [\\d.]+ min.*; ${8 - done} not reached\\.$`));
      assertEquals(r.out.at(-1), `::warning::${8 - done} questions' relations weren't worked out before the end of the run (the steps before took ${rarity.toFixed(1)} of its ${end} min); the next run goes through every question again, in another order.`);
    } else assertEquals(r.out.at(-1), 'Worked out the relations of 8 questions again in 8.0 min (60.0 s each).');
  }
  // Out of its own 20 minutes, the run's end still far: four questions of 4 minutes each.
  const slow = watched(db, { t: 0 }, 4 * MIN);
  const r = await night(slow, 0);
  assertEquals(slow.started.length, 4);
  assertEquals(r.out.at(-1), '::warning::4 questions\' relations weren\'t worked out before the end of the step\'s 20 min; the next run goes through every question again, in another order.');
});

Deno.test('it starts a question only while one as slow as the slowest so far would end in time', async () => {
  const { db, order } = await bank();
  assertEquals(await refreshRelations(db), { questions: 8, failed: 0, left: 0, failures: [] });
  // A minute a question and 2.5 minutes: the first (taken to last its minute-long limit), the
  // second (ends at 2), not a third (would end at 3).
  const w = watched(db);
  assertEquals(await refreshRelations(w.db, { until: 2.5 * MIN, now: w.now }), { questions: 2, failed: 0, left: 6, failures: [] });
  assertEquals(w.started.map(s => s.id), order.slice(0, 2));
  // Already out of time: nothing touched, everything reported left.
  const late = watched(db, { t: 10 * MIN });
  assertEquals(await refreshRelations(late.db, { until: 10 * MIN, now: late.now }), { questions: 0, failed: 0, left: 8, failures: [] });
  assertEquals(late.started, []);
});

Deno.test('the first question is taken to last as long as its limit for the whole transaction', async () => {
  const { db, order } = await bank();
  const limit = RELATIONS_TIMEOUTS.transactionMs;
  assertEquals(limit, MIN);
  // Ending exactly at the deadline is too late, as for every other question; a millisecond more
  // and it starts. Questions here take a second, far less than the limit.
  for (const [room, done] of [[0, 0], [limit - 1, 0], [limit, 0], [limit + 1, 1], [limit + 1000, 1], [limit + 2000, 2]]) {
    const w = watched(db, { t: 0 }, 1000);
    const r = await refreshRelations(w.db, { until: room, now: w.now });
    assertEquals([r.questions, r.left], [done, 8 - done], `${room} ms left`);
  }
  // The estimate is the limit it is given, however fast questions turn out to be.
  const longer = { ...RELATIONS_TIMEOUTS, transactionMs: 5 * MIN };
  const w = watched(db, { t: 0 }, 1000);
  assertEquals((await refreshRelations(w.db, { until: 5 * MIN, now: w.now, timeouts: longer })).questions, 0);
  // Without a limit for the whole transaction (before PostgreSQL 17) nothing stops a question at
  // its estimate; one slower than it raises the estimate, as before.
  const slow = watched(db, { t: 0 }, 2 * MIN);
  const r = await refreshRelations(slow.db, { until: 5 * MIN, now: slow.now, transactionTimeout: false });
  assertEquals(slow.started.map(s => s.at), [0, 2 * MIN]);
  assertEquals([r.questions, r.left], [2, 6]);
  assertEquals(slow.started.map(s => s.id), order.slice(0, 2));
});

// The database as one older than PostgreSQL 17 would be: it has no transaction_timeout, and
// refuses to set it. Records the statement each question's transaction starts with.
function olderServer(db) {
  const firsts = [];
  const asked = [];
  const wrap = (q, inTx) => ({
    query: (sql, params) => {
      if (/current_setting\('transaction_timeout', true\)/.test(sql)) {
        asked.push(sql);
        return { rows: [{ has: false }] };
      }
      if (inTx && inTx.first) {
        inTx.first = false;
        firsts.push({ sql, params });
      }
      if (/set_config\('transaction_timeout'/.test(sql)) return Promise.reject(new Error('unrecognized configuration parameter "transaction_timeout"'));
      return q.query(sql, params);
    },
    transaction: fn => q.transaction(tx => fn(wrap(tx, { first: true }))),
  });
  return { db: wrap(db), firsts, asked };
}

Deno.test('each question\'s transaction limits itself first, with transaction_timeout only where the server has it', async () => {
  const { db, mark, marked } = await bank();
  const settings = ['statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout', 'transaction_timeout'];
  // For the transaction only (is_local true, as SET LOCAL), the values given.
  const all = questionLimits(RELATIONS_TIMEOUTS, true);
  assertEquals(all.sql, `select ${settings.map((n, i) => `set_config('${n}', $${i + 1}, true)`).join(', ')}`);
  assertEquals(all.values, ['15000ms', '5000ms', '15000ms', '60000ms']);
  const older = questionLimits(RELATIONS_TIMEOUTS, false);
  assertEquals(older.sql, `select ${settings.slice(0, 3).map((n, i) => `set_config('${n}', $${i + 1}, true)`).join(', ')}`);
  assertEquals(older.values, ['15000ms', '5000ms', '15000ms']);
  // PGlite has transaction_timeout: inside each question's transaction all four are in force, and
  // outside it the session's settings are as they were.
  await db.exec(`create table limits_seen (question_id uuid, limits text);
    create function limits_seen() returns trigger language plpgsql as $$ begin
      insert into limits_seen values (old.question_id, concat_ws(' ', current_setting('statement_timeout'), current_setting('lock_timeout'),
        current_setting('idle_in_transaction_session_timeout'), current_setting('transaction_timeout')));
      return old; end $$;
    create trigger limits_seen before delete on question_relations for each row when (old.note = 'not worked out yet') execute function limits_seen();`);
  await mark();
  assertEquals((await refreshRelations(db)).questions, 8);
  assertEquals((await db.query('select distinct limits from limits_seen')).rows, [{ limits: '15s 5s 15s 1min' }]);
  assertEquals((await db.query('select count(*)::int as n from limits_seen')).rows[0].n, 8);
  assertEquals((await db.query(`select ${settings.map(n => `current_setting('${n}') as ${n}`).join(', ')}`)).rows[0],
    Object.fromEntries(settings.map(n => [n, '0'])));
  // An older server: asked once, then every question sets only the three it has, and works.
  await mark();
  const o = olderServer(db);
  assertEquals(await refreshRelations(o.db), { questions: 8, failed: 0, left: 0, failures: [] });
  assertEquals(o.asked.length, 1);
  assertEquals(o.firsts, Array(8).fill({ sql: older.sql, params: older.values }));
  assertEquals(await marked(), []);
  // Told what the server has, it doesn't ask.
  const told = olderServer(db);
  assertEquals((await refreshRelations(told.db, { transactionTimeout: false })).questions, 8);
  assertEquals(told.asked, []);
  // Had it set transaction_timeout there, every question would have failed.
  assertEquals((await refreshRelations(olderServer(db).db, { transactionTimeout: true })).failed, 8);
});

// The count the estimate in docs/operations.md (Rarity refresh timings) goes by.
Deno.test('a question takes ten round trips to the database, and one more for each relation it stores', async () => {
  const { db } = await bank();
  const questions = [];
  const counted = {
    query: (sql, params) => db.query(sql, params),
    transaction: async fn => {
      const q = { trips: 1, stored: 0 }; // begin
      await db.transaction(tx => fn({
        query: (sql, params) => {
          q.trips++;
          if (/^insert into question_relations/.test(sql)) q.stored++;
          return tx.query(sql, params);
        },
      }));
      q.trips++; // commit
      questions.push(q);
    },
  };
  assertEquals((await refreshRelations(counted)).questions, 8);
  assertEquals(questions.length, 8);
  for (const q of questions) assertEquals(q.trips, 10 + q.stored);
  assert(questions.some(q => q.stored) && questions.some(q => !q.stored), 'some store relations, some don\'t');
});

Deno.test('the night\'s log says which limits each question has', async () => {
  const { db } = await bank();
  const r = await night(watched(db), 17);
  assertEquals(r.out.at(-2), 'Each question\'s database limits: 15 s a statement, 5 s waiting for a lock, 15 s paused inside its transaction, 60 s in all.');
  const o = olderServer(db);
  const older = await night(watched(o.db), 17);
  assertEquals(older.failed, []);
  assertEquals(older.out.at(-2), 'Each question\'s database limits: 15 s a statement, 5 s waiting for a lock, 15 s paused inside its transaction, and no limit in all: this database is older than PostgreSQL 17, which has transaction_timeout.');
  assertEquals(o.asked.length, 1, 'asked once, by the run');
  assertEquals(older.out.at(-1), 'Worked out the relations of 8 questions again in 8.0 min (60.0 s each).');
});

Deno.test('a run stopped in the middle of a question keeps the ones before and nothing of that one', async () => {
  const { db, order, mark, marked } = await bank();
  await refreshRelations(db);
  const reference = await relations(db);
  await mark();
  // The connection drops in the fourth question, after its delete, before its commit.
  const w = watched(db);
  w.kill(4);
  const r = await refreshRelations(w.db, { now: w.now });
  assertEquals(r.questions, 3);
  assertEquals(r.failures.map(f => f.message), Array(5).fill('connection lost'));
  // The first three are committed; the fourth's delete was rolled back with it; the rest were
  // never started.
  assertEquals(await marked(), order.slice(3).sort());
  // The next run works every question out again: the same relations as a clean run, once each.
  assertEquals(await refreshRelations(db), { questions: 8, failed: 0, left: 0, failures: [] });
  assertEquals(await marked(), []);
  assertEquals(await relations(db), reference);
  pairsOnce(reference);
});

Deno.test('working questions out again, whole or cut short, never stores a pair twice', async () => {
  const { db } = await bank();
  await refreshRelations(db);
  const reference = await relations(db);
  assert(reference.length >= 2, 'the fixture has relations');
  pairsOnce(reference);
  for (const minutes of [3, Infinity, 1, 5, Infinity, Infinity]) {
    const w = watched(db);
    await refreshRelations(w.db, { until: minutes * MIN, now: w.now });
    const now = await relations(db);
    pairsOnce(now);
    if (minutes === Infinity) assertEquals(now, reference);
  }
});

Deno.test('a question that can\'t be worked out is named, the rest still are, and the run fails after the rest', async () => {
  const { db, order, anchor, mark, marked } = await bank();
  await mark();
  const bad = order[2];
  await db.exec(`create function fail_one() returns trigger language plpgsql as $$
      begin if old.question_id = '${bad}' and old.related_id = '${anchor}' then raise exception 'broken question'; end if; return old; end $$;
    create trigger fail_one before delete on question_relations for each row execute function fail_one();`);
  const r = await night(watched(db), 17);
  assertEquals(r.failed, ['Related questions']);
  assertEquals(r.err, [
    `Related questions of ${bad} couldn't be worked out: broken question`,
    'Related questions failed: 1 questions\' relations couldn\'t be worked out; the next run tries again',
  ]);
  assertMatch(r.out.at(-1), /^Worked out the relations of 7 questions again in [\d.]+ min/);
  // Its work was rolled back; every other question's was committed.
  assertEquals(await marked(), [bad]);
  // The next run goes through every question again, so it is tried again.
  await db.exec('drop trigger fail_one on question_relations');
  assertEquals((await night(watched(db), 17)).failed, []);
  assertEquals(await marked(), []);
});

Deno.test('the night\'s parts run in order, related questions last, each whatever happens to the others', async () => {
  const { db } = await bank();
  const ran = [];
  const part = (name, value) => () => {
    ran.push(name);
    if (value instanceof Error) throw value;
    return value;
  };
  const out = [];
  const err = [];
  const failed = await nightly(db, {
    log: m => out.push(m), error: m => err.push(m),
    parts: {
      refreshStoredForms: part('forms', { forms: 0, merged: 0, answers: 0, questions: 0, reviews: 0, conflicts: [], failed: 0 }),
      cleanUpPlayerData: part('privacy', new Error('privacy down')),
      pruneRateLimits: part('limits', 3),
      refreshRarity: part('rarity', new Error('rarity down')),
      refreshRelations: part('relations', { questions: 8, failed: 0, left: 0, failures: [] }),
    },
  });
  assertEquals(ran, ['forms', 'privacy', 'limits', 'rarity', 'relations']);
  assertEquals(failed, ['Player data clean-up', 'Rarity refresh']);
  assertEquals(err, ['Player data clean-up failed: privacy down', 'Rarity refresh failed: rarity down']);
  assertEquals(out[1], 'Removed 3 old rate-limit counters.');
  assertMatch(out.at(-1), /^Worked out the relations of 8 questions again in /);
});

Deno.test('the Action gives the run the time it plans for, and is otherwise as it was', async () => {
  const wf = parse(await read('.github/workflows/rarity-refresh.yml'));
  const job = wf.jobs.refresh;
  assertEquals(job['timeout-minutes'], JOB_MINUTES);
  // The run stops starting work in time to end before the job is stopped: 5 minutes for the
  // runner's set-up (8.5 seconds on 15 Dec 2026), a question under way, and closing.
  assert(RUN_MS <= (JOB_MINUTES - 5) * MIN);
  assert(RELATIONS_BUDGET_MS < RUN_MS);
  // The longest the steps before related questions have taken (21.0 minutes, 17 Dec 2026) and
  // the related questions' own time fit in the run.
  assert(22 * MIN + RELATIONS_BUDGET_MS <= RUN_MS);
  // A question started just before RUN_MS is ended by its limit (from PostgreSQL 17) well inside
  // the minutes after it, with two to spare for the runner's set-up and closing.
  assert(RELATIONS_TIMEOUTS.transactionMs + 2 * MIN <= JOB_MINUTES * MIN - RUN_MS);
  for (const ms of [RELATIONS_TIMEOUTS.statementMs, RELATIONS_TIMEOUTS.lockMs, RELATIONS_TIMEOUTS.idleMs]) assert(ms < RELATIONS_TIMEOUTS.transactionMs);
  // Everything else as it was: the schedule, one run at a time, read-only, one step.
  assertEquals(wf.on.schedule, [{ cron: '15 23 * * *' }]);
  assertEquals(wf.concurrency, { group: 'rarity-refresh', 'cancel-in-progress': false });
  assertEquals(wf.permissions, { contents: 'read' });
  assertEquals(job.steps.map(s => s.name ?? s.uses), [
    'actions/checkout@11d5960a326750d5838078e36cf38b85af677262', 'denoland/setup-deno@22d081ff2d3a40755e97629de92e3bcbfa7cf2ed', 'Refresh rarity',
  ]);
  const step = job.steps[2];
  assertEquals(step.env, { SUPABASE_DB_URL: '${{ secrets.SUPABASE_DB_URL }}' });
  assertEquals(step.run, 'if [ -z "$SUPABASE_DB_URL" ]; then\n  echo "SUPABASE_DB_URL is not set. Add it under Settings > Secrets and variables > Actions to enable rarity refresh."\n  exit 0\nfi\ndeno task refresh-rarity\n');
  assertEquals(step['timeout-minutes'], undefined, 'the job\'s limit is the one the run plans for');
  const tasks = JSON.parse(await read('deno.json')).tasks;
  assertEquals(tasks['refresh-rarity'], 'deno run --allow-net --allow-read --allow-env tools/refresh-rarity.mjs');
});
