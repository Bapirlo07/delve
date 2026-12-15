// The live database is reached through postgres.js, which the other tests don't use (they talk to
// PGlite directly). This runs postgres.js against PGlite served over a real socket, so how the
// driver sends and reads JSON is checked the way production does it.
//
// One limit of this set-up: a statement with a result column or a parameter of an enum type (a
// question's status, an answer's source) hangs here. The driver stops in the middle of it to look
// the type up on a second connection, which real Postgres serves and the in-memory database
// can't. So engine code tested here returns such columns as text (status::text), which reads the
// same everywhere, and the tests keep away from statements that take an enum as a parameter.
import { assertEquals, assertRejects } from '@std/assert';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from 'npm:@electric-sql/pglite-socket@0.3.1';
import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { SNAPSHOT } from '../engine/backup.js';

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
      assertEquals(clean, { texts: 0, endless: 0, names: 1, closed: 0, signIns: 1 });
    }, createTestDb);
  },
});

Deno.test({
  name: 'an endless batch reads what the run holds and what the device has seen through the driver',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { createTestDb } = await import('./helpers/db.js');
    const { createQuestion, setStatus, approveQuestion } = await import('../engine/question-bank.js');
    const { endlessPicks, endlessFinds, endlessEligible } = await import('../engine/endless.js');
    await withDriver(async (db, pg) => {
      // The bank is made on the in-memory database directly (see the note at the top).
      const ids = [];
      for (const w of ['river', 'mountain', 'island', 'desert', 'planet']) {
        const answers = Array.from({ length: 8 }, (_, k) => ({ canonical: `${w} ${k}`, provisionalTier: k % 4 }));
        const q = await createQuestion(pg, { slug: `q-${w}`, text: `Name a famous ${w}`, category: 'geography', answers });
        await setStatus(pg, q.id, 'reviewing');
        await approveQuestion(pg, q.id);
        // An endless delve asks only questions a daily or a Raid has already asked.
        await pg.query(`insert into question_usage (question_id, used_on, context) values ($1, (now() at time zone 'utc')::date - 30, 'daily')`, [q.id]);
        ids.push(q.id);
      }
      const player = crypto.randomUUID();
      const all = await endlessPicks(db, { playerId: player, count: 20 });
      assertEquals([all.bank, new Set(all.questions.map(q => q.questionId))], [5, new Set(ids)]);
      // The list of held ids and the device's own sightings arrive as the database reads them.
      const some = await endlessPicks(db, { playerId: player, count: 20, holding: ids.slice(0, 2), seen: { 'q-planet': Date.now() - 1000 } });
      assertEquals(some.questions.map(q => [q.slug, q.seenBefore]).sort(), [['q-desert', false], ['q-island', false], ['q-planet', true]]);
      assertEquals(some.questions[2].slug, 'q-planet', 'a question the device has shown comes after those it has not');
      assertEquals(await endlessEligible(db, ids[0]), true);
      const { rows: [c] } = await pg.query(`insert into daily_challenges (day, status) values ((now() at time zone 'utc')::date, 'locked') returning id`);
      await pg.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, ids[0]]);
      assertEquals(await endlessEligible(db, ids[0]), false);
      assertEquals((await endlessPicks(db, { playerId: player, count: 20 })).bank, 4);
      // The finds read the latest snapshot's tiers as an object.
      const { rows: answers } = await pg.query('select id, canonical from accepted_answers where question_id = $1 order by id', [ids[1]]);
      await pg.query(`insert into rarity_snapshots (question_id, distribution, total_players, method) values ($1, $2, 50, 'observed')`,
        [ids[1], JSON.stringify(Object.fromEntries(answers.map((a, i) => [a.id, { tier: i === 0 ? 3 : 0 }])))]);
      assertEquals(await endlessFinds(db, ids[1]), [{ answer: answers[0].canonical, tier: 3 }]);
    }, createTestDb);
  },
});

Deno.test({
  name: 'the checker\'s verdicts, page-view tiers and applied fixes keep their JSON and name lists through the driver',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { createTestDb } = await import('./helpers/db.js');
    const { createQuestion } = await import('../engine/question-bank.js');
    const { runChecker, applyCheckerFixes, queueCheckerRun, checkerOverview, processCheckerRuns } = await import('../engine/checker.js');
    await withDriver(async (db, pg) => {
      // Names with the characters an array parameter has to escape.
      const names = ['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune', 'Planet "X"', 'Back\\slash', 'Comma, the planet'];
      const q = (await createQuestion(pg, { text: 'Name a planet of the solar system', category: 'science', answers: names.map((canonical, i) => ({ canonical, provisionalTier: i < 8 ? 3 - Math.floor(i / 2) : 3 })) })).id;
      const gemini = { generateJson: () => Promise.resolve({ model: 'gemini-test', json: { results: [{
        key: 'q1', verdict: 'fix', confidence: 'high', wrong_answers: ['Planet "X"', 'Back\\slash', 'Comma, the planet'], missing_answers: ['Ceres'], reason: 'Three are made up.',
      }] } }) };
      // The real planets have page views, most for Mercury, which is filed under Relic.
      const seen = new Map(names.slice(0, 8).map((n, i) => [n, 1000 - i]));
      const wikipedia = { pageviews: list => Promise.resolve({ views: new Map(list.filter(n => seen.has(n)).map(n => [n, seen.get(n)])), resolved: new Map(), ambiguous: new Set() }) };
      const r = await runChecker(db, { gemini, wikipedia, today: '2026-12-07' }, { only: 'questions' });
      assertEquals([r.errors, r.status, r.questions.checked, r.questions.tierChanges > 0], [[], 'succeeded', 1, true]);
      const read = async () => (await pg.query(`select jsonb_typeof(details) as t, details from bot_checks where target_type = 'question' and target_id = $1`, [q])).rows[0];
      const before = await read();
      assertEquals([before.t, before.details.ai.wrong.length, Array.isArray(before.details.tiers.changes)], ['object', 3, true]);

      const top = before.details.tiers.changes[0];
      // (Adding the missing answer isn't tried here: it writes the answer's source, an enum.)
      const out = await applyCheckerFixes(db, q, {
        switchOff: ['Planet "X"', 'Back\\slash', 'Comma, the planet'], tiers: [{ answerId: top.answerId, to: top.to }],
      });
      assertEquals(out, { off: 3, added: 0, merged: 0, conflicts: 0, tiers: 1 });
      const after = await read();
      assertEquals([after.t, after.details.ai.wrong, after.details.ai.missing, after.details.applied.off], ['object', [], ['Ceres'], 3]);
      const { rows: [moved] } = await pg.query('select provisional_tier, prior_score from accepted_answers where id = $1', [top.answerId]);
      assertEquals([moved.provisional_tier, moved.prior_score], [top.to, top.views]);
      const { rows: [log] } = await pg.query(`select jsonb_typeof(details) as t, details from admin_actions where action = 'apply_checker_fixes'`);
      assertEquals([log.t, log.details.off.length, log.details.tiers], ['object', 3, 1]);

      // A scheduled run takes its lock, records itself and stores its result as an object.
      const scheduled = await processCheckerRuns(db, { gemini, wikipedia }, { only: 'questions' });
      assertEquals([scheduled.status, scheduled.runIds.length], ['succeeded', 1]);
      const { rows: [row] } = await pg.query(`select status::text as status, trigger, jsonb_typeof(result) as t from checker_runs where id = $1`, [scheduled.runIds[0]]);
      assertEquals(row, { status: 'succeeded', trigger: 'schedule', t: 'object' });

      // Run now: the row's times and flags read back as the dashboard expects them.
      const run = await queueCheckerRun(db, { start: () => Promise.resolve() });
      assertEquals([run.started, run.already], [true, false]);
      assertEquals((await queueCheckerRun(db, { start: () => Promise.reject(new Error('not called')) })).started, true, 'started a moment ago: not asked again');
      const o = await checkerOverview(db, { instant: true });
      assertEquals([o.queued, o.instant, !!o.runs[0].dispatched_at], [true, true, true]);
    }, createTestDb);
  },
});

Deno.test({
  name: 'a list of answers written in one statement keeps its order, names and numbers through the driver',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const { createTestDb } = await import('./helpers/db.js');
    const { createQuestion, addAnswersTx } = await import('../engine/question-bank.js');
    await withDriver(async (db, pg) => {
      const q = (await createQuestion(pg, { text: 'Name a planet of the solar system', category: 'science', answers: ['Mercury', { canonical: 'Venus', aliases: ['Morning Star'] }] })).id;
      // Names with the characters JSON and SQL have to escape, and numbers of each kind stored.
      const rep = await db.transaction(tx => addAnswersTx(tx, q, [
        { canonical: 'Earth', aliases: ['Terra', { text: 'Tellus', kind: 'language' }], entityId: 'Q2', provisionalTier: 0, priorScore: 1234.5 },
        { canonical: 'Planet "X"', aliases: ['Back\\slash', "O'Neil's world", 'Ünïcödé'], provisionalTier: 3 },
        { canonical: 'mercury', entityId: 'Q308' }, // stored already: merged, and given its entity id
        { canonical: 'Mars', aliases: ['Morning Star'] }, // a name Venus has
      ], { sourceKind: 'wikidata', activeNew: false }));
      const { rows: stored } = await pg.query(
        `select id, canonical, entity_id, source_kind::text as source, provisional_tier, prior_score, active from accepted_answers where question_id = $1 order by id`, [q]);
      const id = name => Number(stored.find(a => a.canonical === name).id);
      assertEquals([rep.added, rep.merged, rep.aliasesAdded], [3, 1, 5]);
      assertEquals(rep.addedAnswers, [{ id: id('Earth'), canonical: 'Earth' }, { id: id('Planet "X"'), canonical: 'Planet "X"' }, { id: id('Mars'), canonical: 'Mars' }]);
      assertEquals(rep.conflicts, [{ form: 'Morning Star', ownedBy: id('Venus'), attempted: 'Mars' }]);
      assertEquals(stored.map(a => [a.canonical, a.entity_id, a.source, a.provisional_tier, a.prior_score, a.active]), [
        ['Mercury', 'Q308', 'manual', null, null, true],
        ['Venus', null, 'manual', null, null, true],
        ['Earth', 'Q2', 'wikidata', 0, 1234.5, false],
        ['Planet "X"', null, 'wikidata', 3, null, false],
        ['Mars', null, 'wikidata', null, null, false],
      ]);
      const { rows: forms } = await pg.query(
        `select alias, kind::text as kind from answer_aliases where answer_id = any($1::bigint[]) order by id`, [`{${id('Earth')},${id('Planet "X"')}}`]);
      assertEquals(forms.map(f => [f.alias, f.kind]), [
        ['Earth', 'canonical'], ['Terra', 'alias'], ['Tellus', 'language'],
        ['Planet "X"', 'canonical'], ['Back\\slash', 'alias'], ["O'Neil's world", 'alias'], ['Ünïcödé', 'alias'],
      ]);
    }, createTestDb);
  },
});

// The backup reads every table in one snapshot (engine/backup.js). Through the driver, on the one
// connection tools/backup.mjs uses, the snapshot is read-only at repeatable read, and a read that
// fails ends it, leaving the connection as it was.
Deno.test({
  name: 'the backup\'s snapshot works through the driver, and a failed read ends it',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: () => withDriver(async (db) => {
    await db.query('create table t (id int)');
    await db.query('insert into t values (1)');
    const STATE = `select current_setting('transaction_isolation') as isolation, current_setting('transaction_read_only') as ro`;
    const inside = await db.transaction(async tx => {
      await tx.query(SNAPSHOT);
      return { ...(await tx.query(STATE)).rows[0], n: (await tx.query('select count(*)::int as n from t')).rows[0].n };
    });
    assertEquals(inside, { isolation: 'repeatable read', ro: 'on', n: 1 });
    await assertRejects(() => db.transaction(async tx => {
      await tx.query(SNAPSHOT);
      await tx.query('insert into t values (2)');
    }), Error, 'read-only');
    await assertRejects(() => db.transaction(async tx => {
      await tx.query(SNAPSHOT);
      await tx.query('select * from not_a_table');
    }), Error, 'not_a_table');
    assertEquals((await db.query(STATE)).rows[0], { isolation: 'read committed', ro: 'off' });
    await db.query('insert into t values (3)');
    assertEquals((await db.query('select id from t order by id')).rows.map(r => r.id), [1, 3]);
  }),
});
