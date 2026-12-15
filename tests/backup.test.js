// Backing up and restoring the question bank.
import { assert, assertEquals, assertFalse, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createBackup, dataInTheWay, FILLED_BY_MIGRATIONS, restoreBackup } from '../engine/backup.js';
import { scheduleDay, currentDay, addDays } from '../engine/scheduler.js';
import { submitAnswer } from '../engine/validate.js';
import { addAnswers } from '../engine/question-bank.js';

const SEED = await Deno.readTextFile(new URL('../supabase/seed.sql', import.meta.url));

async function seeded() {
  const db = await createTestDb();
  await db.exec(SEED);
  return db;
}

const count = async (db, t) => (await db.query(`select count(*)::int as n from ${t}`)).rows[0].n;

Deno.test('a backup restores the whole question bank into an empty database', async () => {
  const src = await seeded();
  const today = await currentDay(src);
  await scheduleDay(src, today);
  await scheduleDay(src, addDays(today, 1));
  await src.query(`update scoring_config set value = value || '{"cooldown_days": 21}' where key = 'daily'`);
  const backup = JSON.parse(JSON.stringify(await createBackup(src)));

  const dst = await createTestDb();
  const restored = await restoreBackup(dst, backup);
  for (const t of ['questions', 'accepted_answers', 'answer_aliases', 'question_sources', 'question_relations']) {
    assertEquals([t, await count(dst, t)], [t, await count(src, t)]);
    assertEquals(restored[t], backup.counts[t]);
  }
  // The same questions, answers and spellings, with the same ids and statuses.
  const sig = db => db.query(`select q.id, q.status, q.text, count(distinct a.id)::int as answers, count(al.id)::int as forms
    from questions q left join accepted_answers a on a.question_id = q.id left join answer_aliases al on al.answer_id = a.id group by q.id order by q.id`);
  assertEquals((await sig(dst)).rows, (await sig(src)).rows);
  // Today's challenge comes back; tomorrow's (not yet played) is left out.
  assertEquals((await dst.query('select to_char(day, \'YYYY-MM-DD\') as day from daily_challenges')).rows.map(r => r.day), [today]);
  // Settings take the backed-up values, not the migrations' defaults.
  const { rows: [cfg] } = await dst.query(`select value from scoring_config where key = 'daily'`);
  assertEquals(cfg.value.cooldown_days, 21);
  // New rows still get fresh ids after a restore.
  const { rows: [q] } = await dst.query(`select id from questions limit 1`);
  const r = await addAnswers(dst, q.id, ['A brand new answer']);
  assertEquals(r.added, 1);
});

Deno.test('restoring a second time is refused and changes nothing; something that isn\'t a backup is refused', async () => {
  const src = await seeded();
  const backup = await createBackup(src);
  const dst = await createTestDb();
  await restoreBackup(dst, backup);
  const before = await everything(dst);
  await assertRejects(() => restoreBackup(dst, backup), Error, 'already holds data');
  assertEquals(await everything(dst), before);
  assertEquals(await count(dst, 'questions'), await count(src, 'questions'));
  await assertRejects(() => restoreBackup(dst, { hello: 'world' }), Error, 'Not a Delve backup');
});

// Every row of every table, to show a refused restore changed nothing at all.
async function everything(db) {
  const { rows } = await db.query(`select n.nspname || '.' || c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and n.nspname in ('public', 'auth') order by 1`);
  const out = {};
  for (const { t } of rows) out[t] = (await db.query(`select * from ${t} order by 1`)).rows;
  return JSON.stringify(out);
}

// A copy of the live game in miniature: questions, a day's challenge, a player who answered,
// a signed-up user and settings changed from the defaults.
async function inUse() {
  const db = await seeded();
  await scheduleDay(db, await currentDay(db));
  const { rows: [q] } = await db.query(`select id from questions where status in ('approved', 'published') limit 1`);
  await submitAnswer(db, { questionId: q.id, playerId: crypto.randomUUID(), context: 'practice', raw: 'something' });
  const user = crypto.randomUUID();
  await db.query('insert into auth.users (id) values ($1)', [user]);
  // Signing up makes the profile; the player then names it.
  await db.query(`update profiles set display_name = 'Player' where id = $1`, [user]);
  await db.query(`update scoring_config set value = value || '{"cooldown_days": 5}' where key = 'daily'`);
  return db;
}

Deno.test('a fresh project has rows only where the migrations put them, so restoring there is allowed', async () => {
  const db = await createTestDb();
  const { rows } = await db.query(`select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and n.nspname = 'public' order by 1`);
  const filled = [];
  for (const { t } of rows) if (await count(db, t)) filled.push(t);
  // If a migration starts filling another table, decide whether a restore may go over it.
  assertEquals(filled, [...FILLED_BY_MIGRATIONS].sort());
  assertEquals(await dataInTheWay(db), []);
});

Deno.test('restoring refuses a database in use, and changes nothing in it', async () => {
  const backup = JSON.parse(JSON.stringify(await createBackup(await seeded())));
  const db = await inUse();
  const before = await everything(db);
  const found = await dataInTheWay(db);
  for (const t of ['questions', 'daily_challenges', 'player_submissions', 'profiles', 'auth.users']) assert(found.includes(t), `${t} isn't noticed`);
  const e = await assertRejects(() => restoreBackup(db, backup), Error, 'already holds data');
  // Only table names are shown, never their contents.
  assertFalse(/something|Player|\d{4}-\d{2}-\d{2}/.test(e.message), e.message);
  assertEquals(await everything(db), before, 'the settings, questions and players are as they were');
  const { rows: [cfg] } = await db.query(`select value from scoring_config where key = 'daily'`);
  assertEquals(cfg.value.cooldown_days, 5, 'the live settings are not overwritten by the backup\'s');
});

Deno.test('restoring refuses a database with any data in it, even without questions', async () => {
  const backup = await createBackup(await seeded());
  for (const [what, fill] of [
    ['a signed-up user (and the profile made for them)', db => db.query('insert into auth.users (id) values ($1)', [crypto.randomUUID()])],
    ['a rate limit left by players\' traffic', db => db.query(`insert into rate_limits (key, window_start, hits) values ('x', now(), 1)`)],
  ]) {
    const db = await createTestDb();
    await fill(db);
    const before = await everything(db);
    await assertRejects(() => restoreBackup(db, backup), Error, 'already holds data', what);
    assertEquals(await everything(db), before, what);
    assertEquals(await count(db, 'questions'), 0, what);
  }
});

Deno.test('a backup holds no player data', async () => {
  const src = await seeded();
  const { rows: [q] } = await src.query(`select id from questions where status in ('approved', 'published') limit 1`);
  const player = crypto.randomUUID();
  await submitAnswer(src, { questionId: q.id, playerId: player, context: 'practice', raw: 'something' });
  const backup = await createBackup(src);
  for (const t of ['profiles', 'player_submissions', 'answer_statistics', 'raid_rooms', 'raid_participants', 'question_review_queue', 'admin_actions', 'ai_content_jobs']) {
    assert(!(t in backup.tables), `${t} should not be in a backup`);
  }
  assert(!JSON.stringify(backup).includes(player), 'a player id leaked into the backup');
});

Deno.test('a backup leaves out who made and approved questions, and editors\' notes', async () => {
  const src = await seeded();
  const admin = crypto.randomUUID();
  await src.query(`update questions set created_by = $1, approved_by = $1, notes = 'internal note' where id = (select id from questions limit 1)`, [admin]);
  const backup = await createBackup(src);
  const text = JSON.stringify(backup);
  assert(!text.includes(admin), 'an admin id is in the backup');
  assert(!text.includes('internal note'), 'an editor note is in the backup');
});

Deno.test('restoring refuses a project whose categories are numbered differently', async () => {
  const src = await seeded();
  const backup = await createBackup(src);
  const dst = await createTestDb();
  const { rows: [a] } = await dst.query(`select id, slug from categories order by id limit 1`);
  await dst.query(`update categories set slug = 'renamed-first' where id = $1`, [a.id]);
  await assertRejects(() => restoreBackup(dst, backup), Error, 'numbered differently');
  assertEquals(await count(dst, 'questions'), 0, 'nothing is restored');
});

Deno.test('a backup made after a Raid restores; the Raid room itself is left out', async () => {
  const { createRoom, joinRoom, startRaid } = await import('../engine/raid.js');
  const src = await seeded();
  const host = crypto.randomUUID();
  const { roomId, code } = await createRoom(src, { hostId: host, displayName: 'Host' });
  await joinRoom(src, { code, playerId: crypto.randomUUID(), displayName: 'Guest' });
  await startRaid(src, { roomId, playerId: host });
  assertEquals((await src.query(`select count(*)::int as n from question_usage where raid_room_id = $1`, [roomId])).rows[0].n, 7);

  const backup = JSON.parse(JSON.stringify(await createBackup(src)));
  assert(backup.tables.question_usage.every(u => u.raid_room_id === null));
  const dst = await createTestDb();
  await restoreBackup(dst, backup);
  assertEquals((await dst.query(`select count(*)::int as n from question_usage where context = 'raid'`)).rows[0].n, 7, 'the Raid uses still count for the cooldown');
});
