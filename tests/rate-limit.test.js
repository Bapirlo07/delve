// Per-player rate limits on the Raid and admin server functions.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestDb, asRole, makeUser } from './helpers/db.js';
import { handleRaid } from '../engine/raid-api.js';
import { handleAdmin } from '../engine/admin-api.js';

async function setup(perWindow = 3) {
  const db = await createTestDb();
  await db.query(`update scoring_config set value = $1 where key = 'limits'`,
    [JSON.stringify({ raid_per_window: perWindow, admin_per_window: perWindow, window_seconds: 60 })]);
  return db;
}

Deno.test('a player over the Raid limit is refused until the window turns over', async () => {
  const db = await setup(3);
  const p = crypto.randomUUID();
  for (let i = 0; i < 3; i++) assert((await handleRaid(db, p, { action: 'tick', roomId: crypto.randomUUID() })).status !== 429);
  const over = await handleRaid(db, p, { action: 'tick', roomId: crypto.randomUUID() });
  assertEquals([over.status, over.body.error.code], [429, 'rate_limited']);
  assert(over.body.error.retryAfter >= 1 && over.body.error.retryAfter <= 60);
  // Another player has their own allowance.
  assert((await handleRaid(db, crypto.randomUUID(), { action: 'tick', roomId: crypto.randomUUID() })).status !== 429);
  // A new window starts afresh.
  await db.query(`update rate_limits set window_start = window_start - interval '1 minute'`);
  assert((await handleRaid(db, p, { action: 'tick', roomId: crypto.randomUUID() })).status !== 429);
});

Deno.test('simultaneous requests are all counted', async () => {
  const db = await setup(5);
  const p = crypto.randomUUID();
  const res = await Promise.all(Array.from({ length: 8 }, () => handleRaid(db, p, { action: 'tick', roomId: crypto.randomUUID() })));
  assertEquals(res.filter(r => r.status === 429).length, 3);
});

Deno.test('the admin function is limited too, for staff and players alike', async () => {
  const db = await setup(2);
  const admin = await makeUser(db, 'admin');
  const player = await makeUser(db, 'player');
  assertEquals((await handleAdmin(db, admin, { action: 'me' })).status, 200);
  assertEquals((await handleAdmin(db, admin, { action: 'me' })).status, 200);
  assertEquals((await handleAdmin(db, admin, { action: 'me' })).status, 429);
  assertEquals((await handleAdmin(db, player, { action: 'me' })).status, 403);
  assertEquals((await handleAdmin(db, player, { action: 'me' })).status, 403);
  assertEquals((await handleAdmin(db, player, { action: 'me' })).status, 429);
  // Raid and admin allowances are separate.
  assert((await handleRaid(db, admin, { action: 'tick', roomId: crypto.randomUUID() })).status !== 429);
});

Deno.test('players can\'t read or bump the rate-limit counters themselves', async () => {
  const db = await setup();
  const p = await makeUser(db);
  await handleRaid(db, p, { action: 'tick', roomId: crypto.randomUUID() });
  await assertRejects(() => asRole(db, 'authenticated', p, () => db.query('select * from rate_limits')));
  await assertRejects(() => asRole(db, 'authenticated', p, () => db.query(`select hit_rate_limit('raid:x', 60)`)));
  await assertRejects(() => asRole(db, 'anon', null, () => db.query(`select hit_rate_limit('raid:x', 60)`)));
});

Deno.test('old counters are cleared by the nightly job; recent ones stay', async () => {
  const { pruneRateLimits } = await import('../engine/rate-limit.js');
  const db = await setup(100);
  await handleRaid(db, crypto.randomUUID(), { action: 'tick', roomId: crypto.randomUUID() });
  await handleRaid(db, crypto.randomUUID(), { action: 'tick', roomId: crypto.randomUUID() });
  await db.query(`update rate_limits set window_start = now() - interval '2 hours' where key = (select key from rate_limits limit 1)`);
  assertEquals(await pruneRateLimits(db), 1);
  assertEquals((await db.query('select count(*)::int as n from rate_limits')).rows[0].n, 1);
});

Deno.test('the server functions\' statement time limit applies inside every query and transaction, and nowhere else', async () => {
  const { withStatementTimeout } = await import('../engine/db.js');
  const raw = await setup(100);
  const db = withStatementTimeout(raw, '15s');
  assertEquals((await db.query('show statement_timeout')).rows[0].statement_timeout, '15s');
  assertEquals(await db.transaction(async tx => (await tx.query('show statement_timeout')).rows[0].statement_timeout), '15s');
  assertEquals((await raw.query('show statement_timeout')).rows[0].statement_timeout, '0', 'the limit leaks outside the transaction');
  // The engine works through it unchanged.
  const r = await handleRaid(db, crypto.randomUUID(), { action: 'create', name: 'Ann' });
  assertEquals([r.status, r.body.state.status], [200, 'lobby']);
  await assertRejects(async () => withStatementTimeout(raw, "1s'; drop table questions; --"), Error, 'Bad statement timeout');
});
