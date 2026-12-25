// The nightly run killed in the middle of a question, on a real PostgreSQL: the run as the Action
// starts it (tools/refresh-rarity.mjs, in a process of its own) is held inside one question's
// transaction, after it has written part of that question's relations, and killed with SIGKILL,
// so none of its own clean-up (finally, closing the connection) runs. The questions before stay
// committed, nothing of the one in hand is left, and the next runs put everything right, once.
//
//   deno task relations-drill
//
// Needs PostgreSQL's programs (initdb, pg_ctl) and makes a throwaway cluster in a temporary folder
// (tests/helpers/local-postgres.js); skipped by `deno task test`, which may not run programs.

import { assert, assertEquals, assertMatch } from '@std/assert';
import { startPostgres } from './helpers/local-postgres.js';
import { pairsOnce, relations, relationsBank, TWINS } from './helpers/relations.js';
import { refreshRelations } from '../engine/question-bank.js';

const CAN_RUN = ['run', 'write'].every(name => Deno.permissions.querySync({ name }).state === 'granted');
const ROOT = decodeURIComponent(new URL('../', import.meta.url).pathname);
const LOCK = 4242;

// The night's run, as `deno task refresh-rarity` starts it, against the throwaway cluster.
function nightRun(url) {
  return new Deno.Command(Deno.execPath(), {
    args: ['run', '--allow-net', '--allow-read', '--allow-env', 'tools/refresh-rarity.mjs'],
    cwd: ROOT, env: { SUPABASE_DB_URL: url, NO_COLOR: '1' }, stdin: 'null', stdout: 'piped', stderr: 'piped',
  }).spawn();
}
const text = bytes => new TextDecoder().decode(bytes);

async function waitFor(what, fn, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

Deno.test({
  name: 'the night\'s run killed inside a question keeps the questions before it and nothing of that one',
  ignore: !CAN_RUN,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const cluster = await startPostgres();
    const pools = [];
    let child = null;
    let release = () => {};
    try {
      await cluster.createDb('night');
      const db = cluster.connect('night');
      pools.push(db);
      const bank = await relationsBank(db, TWINS);

      // A clean run first: what every question's relations should be, and which questions write
      // relations of their own (detectRelated inserts them after deleting the old ones).
      const writes = new Map();
      const counting = q => ({
        query: (sql, params) => {
          if (/^insert into question_relations/.test(sql)) writes.set(params[0], (writes.get(params[0]) ?? 0) + 1);
          return q.query(sql, params);
        },
        transaction: fn => q.transaction(tx => fn(counting(tx))),
      });
      assertEquals((await refreshRelations(counting(db))).questions, bank.order.length);
      const reference = await relations(db);
      pairsOnce(reference);
      assert(writes.size >= 3, 'the fixture has questions with relations to write');
      // The question to stop in: one with relations to write, after at least two others.
      const target = bank.order.find((id, i) => i >= 2 && writes.has(id));
      const at = bank.order.indexOf(target);

      // Every question marked as not yet worked out; then, inside the target's transaction, right
      // after its first new relation is written, the run waits for a lock this test holds. The run
      // gives up waiting for a lock after RELATIONS_TIMEOUTS.lockMs; the hold turns that off for its
      // own wait only (a function's SET), so it lasts while this test looks. The run's other limits
      // still apply, and the log is checked below for any of them having ended it first.
      await bank.mark();
      await cluster.exec('night', `create function hold_question() returns trigger language plpgsql set lock_timeout = 0 as $$
          begin if new.question_id = '${target}' then perform pg_advisory_xact_lock(${LOCK}); end if; return new; end $$;
        create trigger hold_question after insert on question_relations for each row execute function hold_question();`);
      const holder = cluster.connect('night');
      pools.push(holder);
      let held;
      const holding = new Promise(r => { held = r; });
      const released = new Promise(r => { release = r; });
      const holderDone = holder.transaction(async tx => {
        await tx.query('select pg_advisory_xact_lock($1)', [LOCK]);
        held();
        await released;
      });
      await holding;

      child = nightRun(cluster.url('night'));
      const run = await waitFor('the run to reach the question', async () => (await db.query(
        `select pid, backend_xid::text as xid from pg_stat_activity
          where datname = 'night' and wait_event_type = 'Lock' and wait_event = 'advisory'`)).rows[0]);
      // It is inside a transaction that has written to question_relations.
      assert(run.xid, 'the held run has a transaction that has written');
      const locks = (await db.query(`select l.mode from pg_locks l join pg_class c on c.oid = l.relation
        where l.pid = $1 and c.relname = 'question_relations'`, [run.pid])).rows.map(r => r.mode);
      assert(locks.includes('RowExclusiveLock'), `locks held: ${locks}`);
      // What is committed at this moment: the questions before the target, and nothing else.
      const committed = await relations(db);
      assertEquals(await bank.marked(), bank.order.slice(at).sort());

      // Killed the way a runner is: no warning, nothing of its own runs after.
      child.kill('SIGKILL');
      const killed = await child.output();
      child = null;
      assertEquals([killed.success, killed.signal], [false, 'SIGKILL']);
      const said = text(killed.stdout);
      assertMatch(said, /Refreshed \d+ questions/, 'it was killed after the rarity refresh');
      assert(!said.includes('Worked out the relations'), 'it was killed before the related-questions step ended');

      // The database finds the client gone (here once the lock lets the statement end) and rolls
      // the transaction back.
      release();
      await holderDone;
      await waitFor('the killed run\'s session to end', async () =>
        !(await db.query('select 1 from pg_stat_activity where pid = $1', [run.pid])).rows.length, 30_000);
      assertEquals((await db.query('select pg_xact_status($1::xid8) as s', [run.xid])).rows[0].s, 'aborted');
      const serverLog = await Deno.readTextFile(`${cluster.dir}/log`);
      assertMatch(serverLog, /unexpected EOF on client connection with an open transaction|could not send data to client|connection to client lost/);
      assert(!/due to (statement|lock|transaction|idle-in-transaction) timeout/.test(serverLog), 'a time limit ended the question before the kill');
      assertEquals((await db.query(`select count(*)::int as n from pg_stat_activity where datname = 'night' and state like 'idle in transaction%'`)).rows[0].n, 0);

      // The questions before are still committed; nothing of the target's transaction is left
      // (its delete is undone and its new relation gone); the rest were never started.
      assertEquals(await relations(db), committed);
      assertEquals(await bank.marked(), bank.order.slice(at).sort());

      // The next night: every question worked out again, the same as the clean run, once each.
      await cluster.exec('night', 'drop trigger hold_question on question_relations;');
      for (const night of [1, 2]) {
        const next = await nightRun(cluster.url('night')).output();
        const log = text(next.stdout);
        assert(next.success, `night ${night}: ${text(next.stderr)}`);
        assertMatch(log, new RegExp(`Worked out the relations of ${bank.order.length} questions again in [\\d.]+ min \\([\\d.]+ s each\\)\\.\\n$`));
        assertEquals(await bank.marked(), []);
        assertEquals(await relations(db), reference);
        pairsOnce(await relations(db));
      }
    } finally {
      if (child) {
        child.kill('SIGKILL');
        await child.output().catch(() => {});
      }
      release();
      for (const p of pools) await p.close().catch(() => {});
      await cluster.stop();
    }
  },
});
