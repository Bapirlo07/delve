// Backing up and restoring the question bank.
import { assert, assertEquals, assertFalse, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { createBackup, dataInTheWay, FILLED_BY_MIGRATIONS, restoreBackup } from '../engine/backup.js';
import { scheduleDay, currentDay, addDays } from '../engine/scheduler.js';
import { submitAnswer } from '../engine/validate.js';
import { addAnswers, createQuestion } from '../engine/question-bank.js';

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

// Every link (foreign key) between the backed-up tables, checked against a backup's rows. A
// restore refuses the whole backup if any of them points at a row the backup doesn't have.
async function brokenLinks(db, backup) {
  const { rows } = await db.query(`select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent,
      (select json_agg(a.attname order by k.n) from unnest(c.conkey) with ordinality k(attnum, n)
         join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum) as cols,
      (select json_agg(a.attname order by k.n) from unnest(c.confkey) with ordinality k(attnum, n)
         join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum) as refs
    from pg_constraint c where c.contype = 'f'`);
  const links = rows.filter(r => r.child in backup.tables && r.parent in backup.tables);
  assert(links.length >= 10, `only ${links.length} links between backed-up tables were found`);
  const broken = [];
  for (const { child, parent, cols, refs } of links) {
    const there = new Set(backup.tables[parent].map(r => refs.map(c => String(r[c])).join('|')));
    for (const r of backup.tables[child]) {
      if (cols.some(c => r[c] == null)) continue; // an empty link points nowhere
      const key = cols.map(c => String(r[c])).join('|');
      if (!there.has(key)) broken.push(`${child}.${cols.join('+')} → ${parent}: ${key}`);
    }
  }
  return broken;
}

// Another session saves a question while a backup runs, just after the backup has read the
// questions. The in-memory database has a single session, so the other one is played the way
// Postgres treats it: its commit shows in every later read, unless the backup reads from a
// snapshot taken before it (a transaction at repeatable read or serializable), which never sees
// it. Which of the two the backup is in is asked of the database at that moment, not assumed.
function savingDuringBackup(db, save) {
  const seen = { saved: false, outside: 0, inside: 0, isolation: null, readOnly: null };
  const due = sql => !seen.saved && /\bfrom questions order by\b/.test(sql);
  const isRead = sql => /^\s*select\b/i.test(sql);
  const wrapped = {
    async query(sql, params) {
      const r = await db.query(sql, params);
      if (isRead(sql)) seen.outside++;
      if (due(sql)) {
        seen.saved = true;
        await save(db); // committed now, so every later read sees it
      }
      return r;
    },
    async transaction(fn) {
      let afterwards = false;
      const result = await db.transaction(tx => fn({
        async query(sql, params) {
          const r = await tx.query(sql, params);
          if (isRead(sql)) seen.inside++;
          if (due(sql)) {
            seen.saved = true;
            const { rows: [s] } = await tx.query(`select current_setting('transaction_isolation') as isolation,
                current_setting('transaction_read_only') as ro`);
            Object.assign(seen, { isolation: s.isolation, readOnly: s.ro });
            if (!['repeatable read', 'serializable'].includes(s.isolation)) {
              throw new Error(`The backup reads at ${s.isolation}, so a question saved now would show in its next reads`);
            }
            afterwards = true; // committed now, but after the snapshot the backup reads from
          }
          return r;
        },
      }));
      if (afterwards) await save(db);
      return result;
    },
  };
  return { db: wrapped, seen };
}

const PLANETS = {
  text: 'Name a planet of the solar system, other than the Earth',
  category: 'science',
  answers: ['Mercury', 'Venus', { canonical: 'Mars', aliases: ['The Red Planet'] }, 'Jupiter'],
  source: { kind: 'manual', reference: 'backup-snapshot-test' },
};

Deno.test('a question saved while a backup runs is in it whole or not at all, and the backup restores', async () => {
  const src = await seeded();
  await scheduleDay(src, await currentDay(src));
  let saved = null;
  const { db, seen } = savingDuringBackup(src, async d => { saved = (await createQuestion(d, PLANETS)).id; });
  const backup = JSON.parse(JSON.stringify(await createBackup(db)));

  // The other session did save, with answers, a spelling and a source, while the backup ran.
  assert(seen.saved && saved, 'nothing was saved during the backup');
  const of = async t => (await src.query(`select count(*)::int as n from ${t} where question_id = $1`, [saved])).rows[0].n;
  const savedRows = { answers: await of('accepted_answers'), spellings: await of('answer_aliases'), sources: await of('question_sources') };
  assertEquals([savedRows.answers, savedRows.sources], [4, 1]);
  assert(savedRows.spellings >= 1, 'the question was saved without its spellings');
  // Every table was read inside one read-only transaction at repeatable read.
  assertEquals({ outside: seen.outside, inside: seen.inside, isolation: seen.isolation, readOnly: seen.readOnly },
    { outside: 0, inside: 11, isolation: 'repeatable read', readOnly: 'on' });

  // The backup is from before the save: nothing of it, and every link holds.
  assertFalse(JSON.stringify(backup).includes(saved), 'part of the question saved during the backup is in it');
  assertEquals(await brokenLinks(src, backup), []);
  const dst = await createTestDb();
  await restoreBackup(dst, backup);
  for (const t of ['questions', 'question_relations', 'question_sources', 'accepted_answers', 'answer_aliases', 'daily_challenges', 'daily_challenge_questions', 'question_usage']) {
    assertEquals([t, await count(dst, t)], [t, backup.counts[t]]);
  }

  // The next backup has the question whole, and restores too.
  const next = JSON.parse(JSON.stringify(await createBackup(src)));
  assert(next.tables.questions.some(q => q.id === saved));
  assertEquals(next.tables.accepted_answers.filter(a => a.question_id === saved).length, savedRows.answers);
  assertEquals(next.tables.answer_aliases.filter(a => a.question_id === saved).length, savedRows.spellings);
  assertEquals(next.tables.question_sources.filter(a => a.question_id === saved).length, savedRows.sources);
  assertEquals(await brokenLinks(src, next), []);
  const again = await createTestDb();
  await restoreBackup(again, next);
  assertEquals(await count(again, 'questions'), await count(src, 'questions'));
  assertEquals(await count(again, 'accepted_answers'), await count(src, 'accepted_answers'));
});

Deno.test('a backup whose read fails ends its transaction, and the database works as before', async () => {
  const src = await seeded();
  await src.query('alter table answer_aliases rename to answer_aliases_away');
  await assertRejects(() => createBackup(src), Error, 'answer_aliases');
  // Not left inside the read-only snapshot: the connection is back to normal and can write.
  const { rows: [s] } = await src.query(`select current_setting('transaction_isolation') as isolation,
      current_setting('transaction_read_only') as ro`);
  assertEquals([s.isolation, s.ro], ['read committed', 'off']);
  await src.query(`update scoring_config set value = value || '{"cooldown_days": 22}' where key = 'daily'`);
  await src.query('alter table answer_aliases_away rename to answer_aliases');
  const backup = await createBackup(src);
  assertEquals(backup.counts.answer_aliases, await count(src, 'answer_aliases'));
});

Deno.test('a backup with a broken link is refused whole: a restore is all or nothing', async () => {
  const src = await seeded();
  const backup = JSON.parse(JSON.stringify(await createBackup(src)));
  const lost = crypto.randomUUID();
  backup.tables.accepted_answers.push({ ...backup.tables.accepted_answers[0], id: 999999, question_id: lost });
  assertEquals(await brokenLinks(src, backup), [`accepted_answers.question_id → questions: ${lost}`]);
  const dst = await createTestDb();
  const before = await everything(dst);
  await assertRejects(() => restoreBackup(dst, backup), Error, 'foreign key');
  assertEquals(await everything(dst), before);
});
