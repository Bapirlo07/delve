// The live database is reached through postgres.js, which the other tests don't use (they talk to
// PGlite directly). This runs postgres.js against PGlite served over a real socket, so how the
// driver sends and reads JSON is checked the way production does it.
import { assertEquals } from '@std/assert';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from 'npm:@electric-sql/pglite-socket@0.3.1';
import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';

async function withDriver(fn, make = () => PGlite.create()) {
  const pg = await make();
  const server = new PGLiteSocketServer({ db: pg, port: 0, host: '127.0.0.1' });
  await server.start();
  const port = server.server?.address?.()?.port ?? server.port;
  const sql = postgres(`postgres://postgres@127.0.0.1:${port}/postgres`, postgresOptions({ max: 1, prepare: false, onnotice: () => {} }));
  try {
    await fn(fromPostgresJs(sql), pg);
  } finally {
    await sql.end({ timeout: 1 });
    await server.stop();
    await pg.close();
  }
}

Deno.test({
  name: 'JSON the engine writes as text is stored as an object, not as a string',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: () => withDriver(async (db) => {
    await db.query('create table t (id int, v jsonb, j json)');
    await db.query('insert into t values (1, $1, $2)', [JSON.stringify({ tiers: { 5: 2 } }), JSON.stringify([1, 2])]);
    // Merging settings, as the dashboard does: jsonb || text must stay one object.
    await db.query('update t set v = v || $1 where id = 1', [JSON.stringify({ more: true })]);
    const { rows: [r] } = await db.query('select jsonb_typeof(v) as type, v, j from t');
    assertEquals(r.type, 'object');
    assertEquals(r.v, { more: true, tiers: { 5: 2 } });
    assertEquals(r.j, [1, 2]);
    // Adding to a list inside it and replacing another, as a daily swap is recorded: the lists
    // hold objects and strings, not JSON text.
    for (const [n, relaxed] of [[1, ['cooldown']], [2, []]]) {
      await db.query(
        `update t set v = jsonb_set(jsonb_set(v, '{swaps}', coalesce(v->'swaps', '[]'::jsonb) || $1::jsonb), '{relaxed}', $2::jsonb) where id = 1`,
        [JSON.stringify([{ position: n }]), JSON.stringify(relaxed)]);
    }
    const { rows: [l] } = await db.query(
      `select jsonb_typeof(v->'swaps') as type, v->'swaps' as swaps, jsonb_typeof(v->'relaxed') as rtype, v->'relaxed' as relaxed from t where id = 1`);
    assertEquals([l.type, l.swaps, l.rtype, l.relaxed], ['array', [{ position: 1 }, { position: 2 }], 'array', []]);
    // Values that aren't text are still turned into JSON.
    await db.query('insert into t (id, v) values (2, $1)', [{ a: 1 }]);
    const { rows: [o] } = await db.query('select v from t where id = 2');
    assertEquals(o.v, { a: 1 });
  }),
});

Deno.test('the repair migration turns stored JSON strings back into objects, and fixes merged settings', async () => {
  const { createTestDb } = await import('./helpers/db.js');
  const db = await createTestDb();
  // What the driver stored before the fix: objects as JSON strings, and a merge turned into a list.
  await db.query(`insert into checker_runs (status, result) values ('succeeded', to_jsonb('{"status":"succeeded","answers":{"checked":2}}'::text))`);
  await db.query(`insert into bot_checks (target_type, target_id, fingerprint, verdict, details) values ('answer', '1', 'x', 'wrong', to_jsonb('{"rules":["a"]}'::text))`);
  await db.query(`insert into bot_checks (target_type, target_id, fingerprint, verdict, details) values ('answer', '2', 'x', 'wrong', to_jsonb('just words'::text))`);
  await db.query(`update scoring_config set value = jsonb_build_array(value, to_jsonb('{"max_items": 10}'::text)) where key = 'checker'`);

  const sql = await Deno.readTextFile(new URL('../supabase/migrations/20261213000100_repair_json_strings.sql', import.meta.url));
  await db.exec(sql);
  await db.exec(sql); // and again: nothing changes the second time

  const { rows: [run] } = await db.query(`select jsonb_typeof(result) as t, result from checker_runs`);
  assertEquals([run.t, run.result.answers.checked], ['object', 2]);
  const { rows: checks } = await db.query(`select target_id, jsonb_typeof(details) as t, details from bot_checks order by target_id`);
  assertEquals(checks.map(c => c.t), ['object', 'string'], 'a plain string that isn\'t JSON is left alone');
  assertEquals(checks[0].details, { rules: ['a'] });
  const { rows: [cfg] } = await db.query(`select value from scoring_config where key = 'checker'`);
  assertEquals([cfg.value.max_items, cfg.value.enabled, cfg.value.auto_spelling], [10, true, true]);
});

Deno.test({
  name: 'delete my data and the nightly clean-up send their id lists the way the database reads them',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { createTestDb, makeUser } = await import('./helpers/db.js');
    const { deletePlayerData, cleanUpPlayerData } = await import('../engine/privacy.js');
    await withDriver(async (db, pg) => {
      const [ann, bob] = [await makeUser(pg), await makeUser(pg)];
      const { rows: [room] } = await pg.query(
        `insert into raid_rooms (code, host_id, status, finished_at, settings) values ('ABCD', $1, 'finished', now() - interval '2 days', $2) returning id`,
        [ann, JSON.stringify({ next: { roomId: crypto.randomUUID(), code: 'EFGH', by: 'Ann' } })]);
      await pg.query(`insert into raid_participants (room_id, player_id, display_name) values ($1, $2, 'Ann'), ($1, $3, 'Bob')`, [room.id, ann, bob]);
      await pg.query(`insert into rate_limits (key, window_start) values ($1, now()), ($2, now())`, [`daily:${ann}`, `daily:${bob}`]);

      const out = await deletePlayerData(db, ann);
      assertEquals([out.account, out.raids], ['deleted', 1]);
      const { rows: people } = await pg.query('select player_id, display_name from raid_participants where room_id = $1 order by display_name', [room.id]);
      assertEquals(people.map(p => [p.player_id === bob, p.display_name]), [[true, 'Bob'], [false, 'Delver']]);
      const { rows: [r] } = await pg.query('select host_id, settings from raid_rooms where id = $1', [room.id]);
      assertEquals([r.host_id, r.settings.next.by, r.settings.next.code], [people[1].player_id, undefined, 'EFGH']);
      const { rows: keys } = await pg.query('select key from rate_limits order by key');
      assertEquals(keys.map(k => k.key), [`daily:${bob}`]);

      await pg.query(`insert into auth.audit_log_entries (id, payload, created_at) values ($1, $2, now() - interval '40 days')`,
        [crypto.randomUUID(), JSON.stringify({ actor_id: bob })]);
      const clean = await cleanUpPlayerData(db);
      assertEquals(clean, { texts: 0, names: 1, closed: 0, signIns: 1 });
    }, createTestDb);
  },
});
