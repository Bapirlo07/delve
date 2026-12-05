// Backing up and restoring the question bank.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createBackup, restoreBackup } from '../engine/backup.js';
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

Deno.test('restoring twice changes nothing; something that isn\'t a backup is refused', async () => {
  const src = await seeded();
  const backup = await createBackup(src);
  const dst = await createTestDb();
  await restoreBackup(dst, backup);
  const again = await restoreBackup(dst, backup);
  assertEquals(again.questions, 0);
  assertEquals(await count(dst, 'questions'), await count(src, 'questions'));
  await assertRejects(() => restoreBackup(dst, { hello: 'world' }), Error, 'Not a Delve backup');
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
