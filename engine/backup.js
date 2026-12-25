// Backups of the question bank: everything needed to rebuild it, and nothing about players.
//
// Included: categories, questions, related-question links (and which questions the AI has
// compared, so a restore doesn't ask it about the whole bank again), sources, answers, spellings,
// settings, and daily challenges up to today with their questions and usage history (so the
// cooldowns survive a restore). Future challenges are left out: the backup may be stored where
// others can read it, and those would show upcoming prompts and answers. The scheduler makes
// them again after a restore.
// Left out: profiles, submissions, statistics, Raids, review items, AI jobs and the admin log.
// Those hold player data; the full database backup has them (engine/full-backup.js,
// docs/operations.md, Full Database Backup and Recovery).
// Who created and approved each question, and editors' notes, are blanked for the same reason.
//
// restoreBackup() loads a backup into a database with the schema but no content (a fresh
// project after `supabase db push`), and refuses any other: one that holds questions, players or
// anything else the migrations don't put there (see dataInTheWay). Restoring over a game in use
// would overwrite its settings and bring back rows deleted since the backup. Settings always take
// the backed-up values (the migrations insert defaults that would otherwise win).

export const BACKUP_VERSION = 1;

// In the order they must be restored (each after the tables it points to).
const TABLES = [
  ['categories', 'select * from categories order by id'],
  ['scoring_config', 'select * from scoring_config order by key'],
  ['questions', 'select * from questions order by created_at, id'],
  ['question_relations', 'select * from question_relations order by question_id, related_id, source'],
  ['question_similarity_checks', 'select * from question_similarity_checks order by question_id'],
  ['question_sources', 'select * from question_sources order by id'],
  ['accepted_answers', 'select * from accepted_answers order by id'],
  ['answer_aliases', 'select * from answer_aliases order by id'],
  ['daily_challenges', `select * from daily_challenges where day <= (now() at time zone 'utc')::date order by day`],
  ['daily_challenge_questions', `select dq.* from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id
                                  where d.day <= (now() at time zone 'utc')::date order by dq.challenge_id, dq.position`],
  ['question_usage', `select * from question_usage where used_on <= (now() at time zone 'utc')::date order by id`],
];
// Identity columns whose sequences must move past restored ids.
const IDENTITY = ['categories', 'question_sources', 'accepted_answers', 'answer_aliases', 'daily_challenges', 'question_usage'];

// Every table is read in one read-only transaction at `repeatable read`, so all of them come from
// the same moment. A question saved while the backup runs (by the AI batches or an editor) is
// then either in it with all its answers, spellings, sources and links, or left for the next
// backup. Read one by one, the tables could come from different moments, and a restore would
// refuse answers whose question the backup doesn't have. db.transaction always ends the
// transaction: it commits after the last read, or rolls back if any read fails.
export const SNAPSHOT = 'set transaction isolation level repeatable read, read only';

export async function createBackup(db) {
  const tables = await db.transaction(async tx => {
    await tx.query(SNAPSHOT);
    const read = {};
    for (const [name, sql] of TABLES) read[name] = (await tx.query(sql)).rows;
    return read;
  });
  tables.questions = tables.questions.map(q => ({ ...q, created_by: null, approved_by: null, notes: null }));
  // Which Raid a question was played in points at Raid rooms, which are player data and aren't
  // backed up; the use itself (the question, the day) is kept for the cooldowns.
  tables.question_usage = tables.question_usage.map(u => ({ ...u, raid_room_id: null }));
  // Future challenges are left out, so their usage rows are too; settings are kept whole.
  return {
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    counts: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])),
    tables,
  };
}

// The only tables a fresh project has rows in: its migrations add the categories and the default
// settings. tests/backup.test.js checks this against the real migrations.
export const FILLED_BY_MIGRATIONS = ['categories', 'scoring_config'];

// Which tables hold rows a fresh project wouldn't have: every table of the game's own (questions,
// players, answers, Raids …) other than those the migrations fill, and Supabase's user accounts.
// Only their names are returned, never what they hold.
export async function dataInTheWay(db) {
  const { rows } = await db.query(`select n.nspname as schema, c.relname as name from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and (n.nspname = 'public' or (n.nspname = 'auth' and c.relname = 'users'))
     order by n.nspname desc, c.relname`);
  const found = [];
  for (const { schema, name } of rows) {
    if (schema === 'public' && FILLED_BY_MIGRATIONS.includes(name)) continue;
    const table = `"${schema}"."${name.replaceAll('"', '""')}"`;
    if (schema === 'auth') {
      const { rows: [can] } = await db.query(`select has_table_privilege('auth.users', 'select') as ok`);
      if (!can.ok) continue;
    }
    const { rows: [r] } = await db.query(`select exists (select 1 from ${table}) as used`);
    if (r.used) found.push(schema === 'public' ? name : `${schema}.${name}`);
  }
  return found;
}

export async function restoreBackup(db, backup) {
  if (!backup || backup.version !== BACKUP_VERSION || typeof backup.tables !== 'object') {
    throw new Error(`Not a Delve backup (version ${BACKUP_VERSION} expected)`);
  }
  return db.transaction(async tx => {
    // Never over a database in use (the live game, or anything else with data in it).
    const inUse = await dataInTheWay(tx);
    if (inUse.length) {
      throw new Error(`This database already holds data (${inUse.join(', ')}), so nothing was restored. ` +
        'A backup only goes into a fresh project: create one, apply the migrations to it (`npx supabase db push --remote=<its project ref>` with Supabase CLI 3; docs/operations.md, Preparing a fresh project) and restore there');
    }
    // Questions point at categories by id, so the categories here must have the same ids.
    const { rows: here } = await tx.query('select id, slug from categories');
    const byId = new Map(here.map(c => [Number(c.id), c.slug]));
    const bySlug = new Map(here.map(c => [c.slug, Number(c.id)]));
    const clash = (backup.tables.categories || []).filter(c =>
      (byId.has(Number(c.id)) && byId.get(Number(c.id)) !== c.slug) || (bySlug.has(c.slug) && bySlug.get(c.slug) !== Number(c.id)));
    if (clash.length) {
      throw new Error(`The categories here are numbered differently from the backup's (${clash.map(c => c.slug).join(', ')}); restore into a fresh project instead`);
    }
    const restored = {};
    for (const [name] of TABLES) {
      let rows = backup.tables[name] || [];
      // Links in a backup from before the AI found any were all the rules'.
      if (name === 'question_relations') rows = rows.map(r => ({ ...r, source: r.source ?? 'rules' }));
      if (!rows.length) { restored[name] = 0; continue; }
      // The rows go in exactly as backed up, column by column, through the table's own row type.
      const { rows: [r] } = await tx.query(
        `with ins as (insert into ${name} overriding system value
            select * from jsonb_populate_recordset(null::${name}, $1::jsonb)
            ${name === 'scoring_config' ? 'on conflict (key) do update set value = excluded.value' : 'on conflict do nothing'} returning 1)
         select count(*)::int as n from ins`, [JSON.stringify(rows)]);
      restored[name] = r.n;
    }
    for (const t of IDENTITY) {
      await tx.query(`select setval(pg_get_serial_sequence('${t}', 'id'), greatest((select max(id) from ${t}), 1))`);
    }
    return restored;
  });
}
