// Each question's time limits in the nightly relations refresh (refreshRelations in
// engine/question-bank.js), on a real PostgreSQL: a statement that runs too long, a wait for a
// lock, a pause by the client inside the transaction and, where the server has transaction_timeout
// (PostgreSQL 17 and later), a transaction too long in all. Each time the question's transaction
// is rolled back whole, the question is named, nothing is left open or locked, the questions after
// it are worked out (on the same connection, or on a new one where the limit ended the old one),
// and the next run puts everything right, once. The run connects as the night's run does
// (connect in tools/refresh-rarity.mjs); short limits keep the tests quick. The last two use the
// night's own limits: its pauses over a bank the size of the live one, nowhere near the limit on
// them, and the night's run itself against a lock held too long.
//
//   deno task relations-drill
//
// Needs PostgreSQL's programs (initdb, pg_ctl) and makes a throwaway cluster in a temporary folder
// (tests/helpers/local-postgres.js); skipped by `deno task test`, which may not run programs.

import { assert, assertEquals, assertGreaterOrEqual, assertMatch, assertRejects } from '@std/assert';
import { LIVE_SIZE, liveBank } from './helpers/live-bank.js';
import { startPostgres } from './helpers/local-postgres.js';
import { pairsOnce, relations, relationsBank, TWINS } from './helpers/relations.js';
import { wireGaps } from './helpers/wire-gaps.js';
import { hasTransactionTimeout, refreshRelations, RELATIONS_TIMEOUTS } from '../engine/question-bank.js';
import { connect } from '../tools/refresh-rarity.mjs';

const CAN_RUN = ['run', 'write'].every(name => Deno.permissions.querySync({ name }).state === 'granted');
const ROOT = decodeURIComponent(new URL('../', import.meta.url).pathname);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const text = bytes => new TextDecoder().decode(bytes);

// A third planet question, so each planet question has two relations of its own to write.
const MORE = [...TWINS, ['Name a planet that orbits our Sun', 'science', ['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune']]];

// Short limits, so a test takes seconds rather than minutes.
const SHORT = Object.freeze({ statementMs: 600, lockMs: 400, idleMs: 600, transactionMs: 800 });

// Statements made slow on purpose: a question listed in `slow` sleeps that long when its mark is
// deleted ('DELETE') or when each of its new relations is inserted ('INSERT').
const SLOW = `create table slow (question_id uuid, op text, seconds float8, primary key (question_id, op));
  create function slow_down() returns trigger language plpgsql as $$
    declare id uuid; s float8;
    begin
      if tg_op = 'DELETE' then id := old.question_id; else id := new.question_id; end if;
      select seconds into s from slow where question_id = id and op = tg_op;
      if s is not null then perform pg_sleep(s); end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end $$;
  create trigger slow_delete before delete on question_relations for each row
    when (old.note = 'not worked out yet') execute function slow_down();
  create trigger slow_insert before insert on question_relations for each row execute function slow_down();`;

// The night's run, as `deno task refresh-rarity` starts it, against the throwaway cluster.
function nightRun(url) {
  return new Deno.Command(Deno.execPath(), {
    args: ['run', '--allow-net', '--allow-read', '--allow-env', 'tools/refresh-rarity.mjs'],
    cwd: ROOT, env: { SUPABASE_DB_URL: url, NO_COLOR: '1' }, stdin: 'null', stdout: 'piped', stderr: 'piped',
  }).spawn();
}

// A database with the bank, worked out once cleanly (what every question's relations should be),
// then every question marked as not yet worked out. `run` connects as the night's run does; `look`
// is another connection to look with. Questions in the middle of today's order (some before and
// some after), those with the most relations of their own to write first.
async function setUp(cluster, name, pools) {
  await cluster.createDb(name);
  const look = cluster.connect(name);
  pools.push(look);
  const bank = await relationsBank(look, MORE);
  const writes = new Map();
  const counting = q => ({
    query: (sql, params) => {
      if (/^insert into question_relations/.test(sql)) writes.set(params[0], (writes.get(params[0]) ?? 0) + 1);
      return q.query(sql, params);
    },
    transaction: fn => q.transaction(tx => fn(counting(tx))),
  });
  assertEquals((await refreshRelations(counting(look))).questions, bank.order.length);
  const reference = await relations(look);
  pairsOnce(reference);
  await cluster.exec(name, SLOW);
  await bank.mark();
  const run = connect(cluster.url(name));
  pools.push(run);
  const middle = bank.order.slice(1, -1).sort((a, b) => (writes.get(b) ?? 0) - (writes.get(a) ?? 0));
  return { look, run, bank, reference, writes, middle };
}

// How a transaction begins, before anything in it: the server process it runs in and the four
// settings (transaction_timeout's missing before PostgreSQL 17).
const OPENING = `select pg_backend_pid() as pid, concat_ws(' ', current_setting('statement_timeout'), current_setting('lock_timeout'),
  current_setting('idle_in_transaction_session_timeout'), current_setting('transaction_timeout', true)) as limits`;

// The run's database, noting how each of its transactions begins (openings), and for each
// question, as its delete starts, its transaction, the server process it runs in and how many of
// its new relations were then written. pauseIn(id, ms): the run (the client) waits that long
// inside id's transaction, after its delete, before its first new relation.
function watched(db) {
  const seen = new Map();
  const openings = [];
  let pause = null;
  const wrap = tx => ({
    async query(sql, params) {
      if (/^delete from question_relations/.test(sql)) {
        const { rows: [r] } = await tx.query('select pg_current_xact_id()::text as xid, pg_backend_pid() as pid');
        seen.set(params[0], { ...r, written: 0 });
      }
      const insert = /^insert into question_relations/.test(sql);
      if (insert && pause?.id === params[0] && seen.get(params[0]).written === 0) await sleep(pause.ms);
      const result = await tx.query(sql, params);
      if (insert) seen.get(params[0]).written++;
      return result;
    },
  });
  const transaction = fn => db.transaction(async tx => {
    openings.push((await tx.query(OPENING)).rows[0]);
    return fn(wrap(tx));
  });
  return { db: { ...db, transaction }, seen, openings, pauseIn: (id, ms) => { pause = { id, ms }; } };
}

const statusOf = async (look, xid) => (await look.query('select pg_xact_status($1::xid8) as s', [xid])).rows[0].s;

// Nothing of the run's left: no client session but `except` (a test's own) in a transaction or
// holding a lock.
async function nothingOpen(look, except = []) {
  const list = except.join(',');
  const sessions = (await look.query(`select pid, state, backend_xid::text as xid from pg_stat_activity
    where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()
      and pid <> all(string_to_array($1, ',')::int[])`, [list])).rows;
  for (const s of sessions) assertEquals([s.state, s.xid], ['idle', null], `session ${s.pid}`);
  const locks = (await look.query(`select l.pid, l.locktype, l.mode from pg_locks l join pg_stat_activity a on a.pid = l.pid
    where a.backend_type = 'client backend' and l.pid <> pg_backend_pid() and l.pid <> all(string_to_array($1, ',')::int[])`, [list])).rows;
  assertEquals(locks, []);
}

// After a run in which `target` ran into a limit: it alone is named, with `message`; every
// question was started, those after it too, and every other one committed; its transaction was
// rolled back whole (aborted, no row of it left, its mark still there); nothing of the run's is
// left open; no pair is stored twice; and every transaction began with nothing set, so no
// question's limits carried into the next, after a failed question too.
async function rolledBack(t, w, report, target, message, except = []) {
  const { look, bank } = t;
  assertEquals([report.questions, report.failed, report.left], [bank.order.length - 1, 1, 0]);
  assertEquals(report.failures.map(f => f.id), [target]);
  assertMatch(report.failures[0].message, message);
  assertEquals([...w.seen.keys()], bank.order);
  for (const [id, s] of w.seen) assertEquals(await statusOf(look, s.xid), id === target ? 'aborted' : 'committed', id);
  assertEquals((await look.query('select count(*)::int as n from question_relations where xmin = xid($1::xid8)', [w.seen.get(target).xid])).rows[0].n, 0);
  assertEquals(await bank.marked(), [target]);
  await nothingOpen(look, except);
  pairsOnce(await relations(look));
  const unset = (await look.query(OPENING)).rows[0].limits;
  assertEquals(w.openings.map(o => o.limits), Array(bank.order.length).fill(unset));
}

// The question after `target` in today's order ran on the same server process, or on a new one.
function nextOn(t, w, target) {
  const order = t.bank.order;
  return w.seen.get(order[order.indexOf(target) + 1]).pid === w.seen.get(target).pid ? 'same' : 'new';
}

// The next run, with nothing slow and the real limits: every question, the same relations as the
// clean run, once each.
async function putRight(t) {
  await t.look.query('delete from slow');
  assertEquals(await refreshRelations(t.run), { questions: t.bank.order.length, failed: 0, left: 0, failures: [] });
  assertEquals(await t.bank.marked(), []);
  assertEquals(await relations(t.look), t.reference);
  pairsOnce(t.reference);
  await nothingOpen(t.look);
}

Deno.test({
  name: 'each question\'s time limits, on a real PostgreSQL',
  ignore: !CAN_RUN,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async ctx => {
    const cluster = await startPostgres();
    const pools = [];
    try {
      const probe = cluster.connect('postgres');
      pools.push(probe);
      const version = Number((await probe.query(`select current_setting('server_version_num') as v`)).rows[0].v);
      const whole = await hasTransactionTimeout(probe);
      assertEquals(whole, version >= 170000, 'transaction_timeout is there from PostgreSQL 17');
      console.log(`PostgreSQL ${version}: transaction_timeout ${whole ? 'available' : 'not available'}`);

      await ctx.step('the limits are in force inside each question\'s transaction, and only there', async () => {
        const t = await setUp(cluster, 'limits', pools);
        await cluster.exec('limits', `create table limits_seen (question_id uuid, limits text);
          create function limits_seen() returns trigger language plpgsql as $$ begin
            insert into limits_seen values (old.question_id, concat_ws(' ', current_setting('statement_timeout'), current_setting('lock_timeout'),
              current_setting('idle_in_transaction_session_timeout'), current_setting('transaction_timeout', true)));
            return old; end $$;
          create trigger limits_seen before delete on question_relations for each row when (old.note = 'not worked out yet') execute function limits_seen();`);
        const w = watched(t.run);
        const n = t.bank.order.length;
        assertEquals((await refreshRelations(w.db)).questions, n);
        // Inside every question's transaction, all of them.
        assertEquals((await t.look.query('select distinct limits from limits_seen')).rows, [{ limits: whole ? '15s 5s 15s 1min' : '15s 5s 15s' }]);
        assertEquals((await t.look.query('select count(*)::int as n from limits_seen')).rows[0].n, n);
        // Every transaction ran on the one pooled connection and began with nothing set: no
        // question's limits carried into the next question's transaction.
        const unset = (await t.look.query(OPENING)).rows[0].limits;
        assertEquals(unset, whole ? '0 0 0 0' : '0 0 0');
        assertEquals(w.openings.map(o => o.limits), Array(n).fill(unset));
        assertEquals(new Set(w.openings.map(o => o.pid)).size, 1, 'one pooled connection');
        // Nor into the next transaction on that connection after the run.
        assertEquals((await t.run.transaction(tx => tx.query(OPENING))).rows[0], { pid: w.openings[0].pid, limits: unset });
        // On the run's own connection afterwards, and for every role and database, nothing is set.
        const names = ['statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout', ...whole ? ['transaction_timeout'] : []];
        assertEquals((await t.run.query(`select name, setting, source from pg_settings where name = any(string_to_array($1, ',')) order by name`, [names.join(',')])).rows,
          names.sort().map(name => ({ name, setting: '0', source: 'default' })));
        assertEquals((await t.look.query('select count(*)::int as n from pg_db_role_setting')).rows[0].n, 0);
        await nothingOpen(t.look);
      });

      await ctx.step('a statement past its limit: cancelled, the connection kept', async () => {
        const t = await setUp(cluster, 'statement', pools);
        const target = t.middle[0];
        await t.look.query(`insert into slow values ($1, 'DELETE', 1.0)`, [target]);
        const w = watched(t.run);
        const r = await refreshRelations(w.db, { timeouts: SHORT });
        await rolledBack(t, w, r, target, /^canceling statement due to statement timeout$/);
        assertEquals(nextOn(t, w, target), 'same');
        await putRight(t);
      });

      await ctx.step('a wait for a lock past its limit: cancelled, the lock never taken, the connection kept', async () => {
        const t = await setUp(cluster, 'lock', pools);
        const target = t.middle[0];
        // Another session holds the row the target's delete must lock, and keeps it.
        const holder = cluster.connect('lock');
        pools.push(holder);
        let held;
        const holding = new Promise(r => { held = r; });
        let release;
        const released = new Promise(r => { release = r; });
        let holderPid;
        const done = holder.transaction(async tx => {
          holderPid = (await tx.query('select pg_backend_pid() as p')).rows[0].p;
          await tx.query(`select 1 from question_relations where question_id = $1 and note = 'not worked out yet' for update`, [target]);
          held();
          await released;
        });
        await holding;
        // Let go after 10 s whatever happens: without a lock limit the run would wait for ever.
        const safety = setTimeout(() => release(), 10_000);
        try {
          const w = watched(t.run);
          const r = await refreshRelations(w.db, { timeouts: SHORT });
          await rolledBack(t, w, r, target, /^canceling statement due to lock timeout$/, [holderPid]);
          assertEquals(nextOn(t, w, target), 'same');
        } finally {
          clearTimeout(safety);
          release();
          await done;
        }
        await putRight(t);
      });

      await ctx.step('a pause by the client inside the transaction past its limit: the server ends the session, a new one goes on', async () => {
        const t = await setUp(cluster, 'pause', pools);
        const target = t.middle[0];
        assertGreaterOrEqual(t.writes.get(target) ?? 0, 1, 'the target has relations to write');
        const w = watched(t.run);
        w.pauseIn(target, 1500);
        const r = await refreshRelations(w.db, { timeouts: SHORT });
        // Its delete was done before the pause, and undone with the rest.
        await rolledBack(t, w, r, target, /^terminating connection due to idle-in-transaction timeout$/);
        assertEquals(w.seen.get(target).written, 0);
        assertEquals(nextOn(t, w, target), 'new');
        await putRight(t);
      });

      await ctx.step({
        name: 'a transaction past its limit in all, each statement within its own: the server ends the session, a new one goes on (PostgreSQL 17 and later)',
        ignore: !whole,
        fn: async () => {
          const t = await setUp(cluster, 'whole', pools);
          const target = t.middle[0];
          assertGreaterOrEqual(t.writes.get(target), 2, 'the target has two relations to write');
          // 0.3 s a statement, under the 0.6 s statement limit; the delete and two inserts pass the
          // transaction's 0.8 s during the second insert, after the first was written.
          await t.look.query(`insert into slow values ($1, 'DELETE', 0.3), ($1, 'INSERT', 0.3)`, [target]);
          const w = watched(t.run);
          const r = await refreshRelations(w.db, { timeouts: SHORT });
          await rolledBack(t, w, r, target, /^terminating connection due to transaction timeout$/);
          assertGreaterOrEqual(w.seen.get(target).written, 1, 'a relation was written before the limit, and rolled back');
          assertEquals(nextOn(t, w, target), 'new');
          await putRight(t);
        },
      });

      await ctx.step('without transaction_timeout (as before PostgreSQL 17): the other limits still hold, and nothing limits the whole', async () => {
        const t = await setUp(cluster, 'older', pools);
        const [long, stuck] = t.middle;
        assertGreaterOrEqual(t.writes.get(long), 2, 'the long question has two relations to write');
        // `long` takes at least 0.9 s in all, past what transaction_timeout would allow, each
        // statement within its limit; `stuck` has one statement past its limit.
        await t.look.query(`insert into slow values ($1, 'DELETE', 0.3), ($1, 'INSERT', 0.3), ($2, 'DELETE', 1.0)`, [long, stuck]);
        const w = watched(t.run);
        const r = await refreshRelations(w.db, { timeouts: SHORT, transactionTimeout: false });
        await rolledBack(t, w, r, stuck, /^canceling statement due to statement timeout$/);
        assertEquals(await statusOf(t.look, w.seen.get(long).xid), 'committed');
        await putRight(t);
        // What an older server does with transaction_timeout, shown with a name this one doesn't
        // know: reading it gives nothing (so the run doesn't set it), setting it is refused.
        assertEquals((await t.run.query(`select current_setting('transaction_timeout_before_17', true) as v`)).rows[0].v, null);
        await assertRejects(() => t.run.transaction(tx => tx.query(`select set_config('transaction_timeout_before_17', '1s', true)`)),
          Error, 'unrecognized configuration parameter');
      });

      await ctx.step('a normal pass over a bank the size of the live one never pauses near the limit on pauses', async () => {
        await cluster.createDb('live');
        const look = cluster.connect('live');
        pools.push(look);
        assertEquals(await liveBank(look, sql => cluster.exec('live', sql)), LIVE_SIZE);
        const wire = await wireGaps(Number(new URL(cluster.url('live')).port));
        try {
          const run = connect(`postgresql://postgres@127.0.0.1:${wire.port}/live`);
          pools.push(run);
          assertEquals(await refreshRelations(run), { questions: LIVE_SIZE.questions, failed: 0, left: 0, failures: [] });
          const { gaps, transactions } = await wire.read();
          // Every wait of every question was timed, and each question's statements are the ten the
          // estimate in docs/operations.md goes by and one for each relation stored. On the wire
          // those with parameters take two trips: the driver asks for their types first.
          assertEquals(transactions.length, LIVE_SIZE.questions);
          assertEquals(gaps.length, transactions.reduce((n, t) => n + t.statements.length - 1, 0));
          for (const t of transactions) {
            const stored = t.statements.filter(s => s.startsWith('insert into question_relations')).length;
            assertEquals([t.statements.length, t.trips], [10 + stored, 17 + 2 * stored]);
          }
          const ms = gaps.map(g => g.ms).sort((a, b) => a - b);
          const at = p => ms[Math.ceil(p * ms.length) - 1];
          console.log(`${ms.length} pauses: median ${at(0.5).toFixed(2)} ms, 95% ${at(0.95).toFixed(2)}, 99% ${at(0.99).toFixed(2)}, 99.9% ${at(0.999).toFixed(2)}, longest ${at(1).toFixed(2)} ms`);
          // Over the network the server also waits for its answer to arrive and the next statement
          // to come back: at most a whole statement's time on the slowest night (17 Dec 2026).
          // Even so, the limit is ten times the longest pause.
          const NETWORK_MS = 264;
          assert((at(1) + NETWORK_MS) * 10 <= RELATIONS_TIMEOUTS.idleMs, `a pause of ${at(1).toFixed(0)} ms, with ${NETWORK_MS} ms for the network, is over a tenth of the limit of ${RELATIONS_TIMEOUTS.idleMs} ms`);
        } finally {
          wire.close();
        }
      });

      await ctx.step('the night\'s run itself, with its own limits: a lock held past 5 seconds fails that question alone', async () => {
        const t = await setUp(cluster, 'night', pools);
        const target = t.middle[0];
        const holder = cluster.connect('night');
        pools.push(holder);
        let held;
        const holding = new Promise(r => { held = r; });
        let release;
        const released = new Promise(r => { release = r; });
        let holderPid;
        const done = holder.transaction(async tx => {
          holderPid = (await tx.query('select pg_backend_pid() as p')).rows[0].p;
          await tx.query(`select 1 from question_relations where question_id = $1 and note = 'not worked out yet' for update`, [target]);
          held();
          await released;
        });
        await holding;
        const safety = setTimeout(() => release(), 30_000);
        try {
          const began = Date.now();
          const out = await nightRun(cluster.url('night')).output();
          const took = Date.now() - began;
          const said = text(out.stdout);
          const complained = text(out.stderr);
          assertEquals(out.code, 1, complained);
          assertGreaterOrEqual(took, 5000, 'it waited the lock limit out');
          assert(said.includes(`Each question's database limits: 15 s a statement, 5 s waiting for a lock, 15 s paused inside its transaction, ${whole
            ? '60 s in all.'
            : 'and no limit in all: this database is older than PostgreSQL 17, which has transaction_timeout.'}\n`), said);
          assertMatch(said, new RegExp(`Worked out the relations of ${t.bank.order.length - 1} questions again in `));
          assert(complained.includes(`Related questions of ${target} couldn't be worked out: canceling statement due to lock timeout\n`), complained);
          assert(complained.endsWith('Failed: Related questions.\n'), complained);
          // Every other question done, the target's mark still there, nothing of the run's left.
          assertEquals(await t.bank.marked(), [target]);
          await nothingOpen(t.look, [holderPid]);
        } finally {
          clearTimeout(safety);
          release();
          await done;
        }
        await t.look.query('delete from slow');
        const next = await nightRun(cluster.url('night')).output();
        assert(next.success, text(next.stderr));
        assertEquals(await t.bank.marked(), []);
        assertEquals(await relations(t.look), t.reference);
        await nothingOpen(t.look);
      });
    } finally {
      for (const p of pools) await p.close().catch(() => {});
      await cluster.stop();
    }
  },
});
