// The full database backup's rules (engine/full-backup.js), checked without running PostgreSQL's
// tools: what it backs up, the manifest, the archive format, the dump's contents, the restore
// SQL, and what a destination must be like. Part of the main suite and of the safety checks.
// `deno task full-backup-drill` (tests/full-database-restore.test.js and
// tests/full-database-encryption.test.js) runs the real thing end to end.

import { assert, assertEquals, assertFalse, assertInstanceOf, assertMatch, assertRejects, assertThrows } from '@std/assert';
import { PGlite } from '@electric-sql/pglite';
import { migrationFiles } from '../tools/local-db.js';
import { FILLED_BY_MIGRATIONS as BANK_FILLED } from '../engine/backup.js';
import {
  ARCHIVE_FILES, AUTH_EXCLUDED, AUTH_TABLES, buildManifest, checkoutMigrationProblems, countRows, dataSqlProblems, destinationProblems, DUMP,
  dumpArgs, FILLED_BY_MIGRATIONS, forServer, FORMAT_VERSION, FullBackupError, gunzip, gzip, makeArchive, MANIFEST, manifestProblems, migrationProblems,
  openArchive, packTar, planBackup, PLATFORM_ROLES, PUBLIC_TABLES, RECOGNISED_TABLES, schemaProblems, unrecordedHint, readDatabase, readDestination, restoreList, restoreScript, sequenceResets, sha256, tocEntries,
  tocProblems, unpackTar, verifyRestore,
} from '../engine/full-backup.js';
import { hideAddress, libpqEnv, makeFullBackup, redact, sessionModeUrl, shownError } from '../tools/full-database.js';
import { AUTH_SCHEMA } from './helpers/supabase-auth.js';

const MIGRATIONS = new URL('../supabase/migrations/', import.meta.url);
const enc = new TextEncoder();

// A fresh project in memory: Supabase Auth's tables and roles, then Delve's migrations.
async function project() {
  const db = new PGlite();
  await db.exec(`create schema auth;
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
    end $$;
    ${AUTH_SCHEMA}
    grant usage on schema public, auth to anon, authenticated;
    alter default privileges in schema public grant all on tables to anon, authenticated;
    alter default privileges in schema public grant all on sequences to anon, authenticated;`);
  for (const name of await migrationFiles()) await db.exec(await Deno.readTextFile(new URL(name, MIGRATIONS)));
  return db;
}

const SOURCE = await project();
const DB = await readDatabase(SOURCE);
const PLAN = planBackup(DB);
const COMMIT = 'a'.repeat(40);
function manifestFor(plan = PLAN, { rows = {}, dump = enc.encode('PGDMP fake dump') } = {}) {
  const counts = Object.fromEntries(plan.tables.map(t => [`${t.schema}.${t.name}`, rows[`${t.schema}.${t.name}`] ?? 0]));
  return {
    manifest: buildManifest({
      createdAt: '2026-12-16T07:07:00.000Z',
      commit: COMMIT,
      repositoryMigrations: [{ version: '20261202000100', name: 'question_engine', sha256: 'b'.repeat(64) }],
      db: DB,
      plan,
      rows: counts,
      pgDump: 'pg_dump (PostgreSQL) 18.7',
      dump: { bytes: dump.length, sha256: '' },
    }),
    dump,
  };
}
const fixed = async ({ manifest, dump }) => {
  manifest.files[DUMP].sha256 = await sha256(dump);
  return { manifest, dump };
};
const BASE = await fixed(manifestFor());
const copy = v => structuredClone(v);

// ------------------------------------------------------------------ what is backed up

Deno.test('the backup takes every table the migrations make, and the Auth tables of accounts', async () => {
  const fresh = await project();
  const { rows } = await fresh.query(`select tablename from pg_tables where schemaname = 'public' order by 1`);
  assertEquals(rows.map(r => r.tablename), [...PUBLIC_TABLES].sort(), 'PUBLIC_TABLES in engine/full-backup.js must list every table the migrations make');
  assertEquals(PLAN.problems, []);
  assertEquals(PLAN.tables.map(t => `${t.schema}.${t.name}`).sort(), [...PUBLIC_TABLES.map(t => `public.${t}`), ...AUTH_TABLES.map(t => `auth.${t}`)].sort());
  // The rows the migrations add are the ones the restore replaces, the same tables as the
  // question bank's restore.
  assertEquals([...FILLED_BY_MIGRATIONS].sort(), [...BANK_FILLED].sort());
  const filled = [];
  for (const t of PUBLIC_TABLES) if ((await fresh.query(`select exists (select 1 from public.${t}) as x`)).rows[0].x) filled.push(t);
  assertEquals(filled.sort(), [...FILLED_BY_MIGRATIONS].sort(), 'only these tables have rows straight after the migrations');
  // Nothing the migrations make lives outside public: no schema of their own, no table elsewhere.
  for (const name of await migrationFiles()) {
    const sql = (await Deno.readTextFile(new URL(name, MIGRATIONS))).replace(/--.*$/gm, '');
    assertFalse(/\bcreate\s+schema\b/i.test(sql), `${name} makes a schema the full backup doesn't read`);
    assertFalse(/\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?(?!public\.)\w+\.\w+/i.test(sql), `${name} makes a table outside public`);
  }
  await fresh.close();
});

Deno.test('the backup leaves out generated columns, and keeps every sequence of the tables it takes', () => {
  const users = PLAN.tables.find(t => t.schema === 'auth' && t.name === 'users');
  assertEquals(users.generated, ['confirmed_at']);
  assertFalse(users.columns.some(([c]) => c === 'confirmed_at'));
  assertEquals(PLAN.tables.find(t => t.name === 'identities').generated, ['email']);
  const seqTables = new Set(PLAN.sequences.map(s => s.table));
  for (const t of ['public.questions', 'public.player_submissions', 'public.admin_actions', 'auth.refresh_tokens']) {
    if (t !== 'public.questions') assert(seqTables.has(t), `${t}'s id sequence`);
  }
  assert(PLAN.sequences.every(s => PLAN.tables.some(t => `${t.schema}.${t.name}` === s.table)));
  assertEquals(PLAN.authExcluded.sort(), ['audit_log_entries', 'flow_state', 'instances', 'mfa_challenges', 'mfa_factors', 'oauth_clients', 'one_time_tokens', 'schema_migrations']);
  for (const t of PLAN.authExcluded.filter(t => t !== 'oauth_clients')) assert(AUTH_EXCLUDED[t], `a reason for leaving out auth.${t}`);
});

Deno.test('a table the backup doesn\'t know about stops it, by name', async () => {
  const db = await project();
  await db.exec(`create table public.guild_members (id bigint generated always as identity primary key, name text);
    create schema guilds; create table guilds.halls (id int primary key);`);
  const plan = planBackup(await readDatabase(db));
  assert(plan.problems.some(p => p.includes('public.guild_members') && p.includes('PUBLIC_TABLES')), plan.problems.join('\n'));
  assert(plan.problems.some(p => p.includes('guilds.halls')), plan.problems.join('\n'));
  await db.close();
});

Deno.test('a table of the project\'s own outside public stops the backup whoever owns it; Supabase\'s and extensions\' don\'t', async () => {
  const db = await project();
  await db.exec(`create role guild_owner; create schema guilds; create table guilds.halls (id int primary key); alter table guilds.halls owner to guild_owner;
    create schema pgmq; create table pgmq.q_invites (msg_id bigint primary key);
    create role supabase_storage_admin; create schema storage; create table storage.objects (id uuid primary key); alter table storage.objects owner to supabase_storage_admin;
    create role pgbouncer; create schema pgbouncer_own; create table pgbouncer_own.state (id int); alter table pgbouncer_own.state owner to pgbouncer;
    create schema cron; create table cron.job (jobid bigint primary key); alter extension plpgsql add table cron.job;
    create schema supabase_migrations; create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);`);
  const seen = await readDatabase(db);
  // Owned by a role the project made, in a schema of its own: the backup can't leave it out.
  assert(seen.elsewhere.some(t => t.table === 'guilds.halls' && t.owner === 'guild_owner'), JSON.stringify(seen.elsewhere));
  // The game's user's table in a schema an extension made (a queue, say) is the game's data too.
  assert(seen.elsewhere.some(t => t.table === 'pgmq.q_invites'), JSON.stringify(seen.elsewhere));
  // Supabase's own tables, an extension's table and the migration record are not the game's.
  assertEquals(seen.elsewhere.map(t => t.table).sort(), ['guilds.halls', 'pgmq.q_invites']);
  const plan = planBackup(seen);
  assert(plan.problems.some(p => p.startsWith('guilds.halls (owned by guild_owner) is a table of the project\'s own')), plan.problems.join('\n'));
  assertEquals(plan.problems.filter(p => /storage\.objects|pgbouncer_own|cron\.job|supabase_migrations/.test(p)), []);
  await db.close();
});

Deno.test('the Supabase CLI\'s migration record is let through by its exact name, and nothing else near it', async () => {
  assertEquals([...RECOGNISED_TABLES], ['supabase_migrations.schema_migrations']);
  const db = await project();
  // As on the live project: the CLI's record, owned by the game's own user, holding the versions.
  await db.exec(`create schema supabase_migrations; create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
    insert into supabase_migrations.schema_migrations (version, name) values ('20261202000100', 'question_engine');`);
  assertEquals((await readDatabase(db)).elsewhere, [], 'the standard table alone doesn\'t stop the backup');
  assertEquals(planBackup(await readDatabase(db)).problems, []);
  // Anything else still does: another table in the same schema, a table of the same name in a
  // schema of the project's own, and a table in a new schema.
  await db.exec(`create table supabase_migrations.seed_files (path text primary key, hash text);
    create table supabase_migrations.player_notes (id int primary key, note text);
    create schema guilds; create table guilds.schema_migrations (version text primary key);
    create schema schema_migrations; create table schema_migrations.supabase_migrations (id int);
    create schema raids_archive; create table raids_archive.rooms (id uuid primary key);`);
  const seen = await readDatabase(db);
  assertEquals(seen.elsewhere.map(t => t.table).sort(),
    ['guilds.schema_migrations', 'raids_archive.rooms', 'schema_migrations.supabase_migrations', 'supabase_migrations.player_notes', 'supabase_migrations.seed_files']);
  const problems = planBackup(seen).problems;
  for (const t of seen.elsewhere) assert(problems.some(p => p.startsWith(`${t.table} (owned by `)), t.table);
  await db.close();
});

Deno.test('the check docs/operations.md gives for the live project looks for the same tables as the backup', async () => {
  const docs = await Deno.readTextFile(new URL('../docs/operations.md', import.meta.url));
  const query = /-- 2\. Tables the backup would stop on[^\n]*\n([\s\S]*?);\n/.exec(docs)?.[1];
  assert(query, 'the docs have the query');
  const roles = /<> all \(array\[([^\]]*)\]\)/.exec(query)?.[1].split(',').map(r => r.trim().replaceAll("'", ''));
  assertEquals(roles, [...PLATFORM_ROLES]);
  for (const schema of ['public', 'auth']) assert(query.includes(`'${schema}'`), schema);
  for (const t of RECOGNISED_TABLES) assert(query.includes(`(n.nspname, c.relname) <> ('${t.split('.')[0]}', '${t.split('.')[1]}')`), t);
  assert(query.includes("!~ '^supabase_'") && query.includes("deptype = 'e'"));
  // Run against a project with the same tables as the tests above, it finds the same ones.
  const db = await project();
  await db.exec(`create role guild_owner; create schema guilds; create table guilds.halls (id int primary key); alter table guilds.halls owner to guild_owner;
    create role supabase_storage_admin; create schema storage; create table storage.objects (id uuid primary key); alter table storage.objects owner to supabase_storage_admin;
    create schema supabase_migrations; create table supabase_migrations.schema_migrations (version text primary key);
    create table supabase_migrations.seed_files (path text primary key);`);
  const { rows } = await db.query(query);
  assertEquals(rows.map(r => `${r.schema}.${r.table}`), (await readDatabase(db)).elsewhere.map(t => t.table));
  await db.close();
});

Deno.test('a backup is made only when the database\'s migrations are exactly the commit\'s', () => {
  const files = [{ version: '20261202000100', name: 'a', sha256: 'b'.repeat(64) }, { version: '20261221000100', name: 'b', sha256: 'c'.repeat(64) }];
  assertEquals(migrationProblems(['20261202000100', '20261221000100'], files), []);
  assertEquals(migrationProblems(['20261221000100', '20261202000100'], files), [], 'the order they are read in doesn\'t matter');
  const cases = [
    ['no record of the migrations', null, /no record of its migrations.*no backup was made/],
    ['an empty record', [], /This commit has migrations the database doesn't \(20261202000100, 20261221000100\)/],
    ['a migration the commit doesn\'t have (applied from another branch)', ['20261202000100', '20261221000100', '20270101000100'], /The database has migrations this commit doesn't \(20270101000100\)/],
    ['a migration not yet applied to the database', ['20261202000100'], /This commit has migrations the database doesn't \(20261221000100\).*no backup was made/],
  ];
  for (const [what, database, expected] of cases) {
    const p = migrationProblems(database, files);
    assert(p.some(x => expected.test(x)), `${what}:\n${p.join('\n')}`);
  }
});

Deno.test('a backup is made only when the database\'s tables are the ones the commit\'s migrations make', async () => {
  // The same migrations, in another database: nothing differs.
  const other = await project();
  assertEquals(schemaProblems(await readDatabase(other), DB), []);
  // Changed by hand, as the dashboard's table editor would: each difference is named.
  await other.exec(`alter table public.profiles add column guild text;
    alter table public.rate_limits drop column hits;
    alter table public.checker_runs alter column trigger type varchar(40);
    create table public.notes_by_hand (id int);
    drop table public.question_similarity_checks;`);
  const [p] = schemaProblems(await readDatabase(other), DB);
  assertMatch(p, /tables aren't the ones this commit's migrations make.*no backup was made/);
  for (const line of [
    'public.profiles.guild (text) is in the database; this commit\'s migrations don\'t make it',
    'public.rate_limits.hits (integer) isn\'t in the database; this commit\'s migrations make it',
    'public.checker_runs.trigger is character varying(40) in the database, text in this commit\'s migrations',
    'public.notes_by_hand is in the database; this commit\'s migrations don\'t make it',
    'public.question_similarity_checks isn\'t in the database; this commit\'s migrations make it',
  ]) assert(p.includes(line), `${line}\n${p}`);
  await other.close();
  // The live project as audited: the first 17 migrations' tables, the other 6 not applied.
  const older = new PGlite();
  await older.exec(`create schema auth; create role anon; create role authenticated; ${AUTH_SCHEMA}`);
  for (const name of (await migrationFiles()).slice(0, 17)) await older.exec(await Deno.readTextFile(new URL(name, MIGRATIONS)));
  const [q] = schemaProblems(await readDatabase(older), DB);
  assert(q.includes('public.question_similarity_checks isn\'t in the database'), q);
  assert(q.includes('public.question_relations.source (text) isn\'t in the database'), q);
  assert(q.includes('public.checker_runs.dispatched_at (timestamp with time zone) isn\'t in the database'), q);
  await older.close();
});

Deno.test('migrations run by hand are pointed out only when the record lacks some and the tables already match', () => {
  const repo = ['20261202000100', '20261216000100', '20261217000100'].map(version => ({ version }));
  const [hint] = unrecordedHint(['20261202000100'], repo, true);
  assertMatch(hint, /20261216000100, 20261217000100 may have been run by hand/);
  assertMatch(hint, /migration repair --status applied <version> --remote/);
  assertEquals(unrecordedHint(['20261202000100'], repo, false), [], 'the tables differ: they weren\'t run');
  assertEquals(unrecordedHint(['20261202000100', '29990101000000'], repo, true), [], 'the record has one the commit doesn\'t');
  assertEquals(unrecordedHint(['20261202000100', '20261216000100', '20261217000100'], repo, true), [], 'nothing unrecorded');
  assertEquals(unrecordedHint(null, repo, true), [], 'no record at all');
});

Deno.test('a restore runs only from a checkout whose migration files are the backup\'s, byte for byte', () => {
  const m = copy(BASE.manifest);
  m.source.repository_migrations = [{ version: '20261202000100', name: 'a', sha256: 'b'.repeat(64) }, { version: '20261221000100', name: 'b', sha256: 'c'.repeat(64) }];
  const same = copy(m.source.repository_migrations);
  assertEquals(checkoutMigrationProblems(m, same), []);
  const cases = [
    ['a migration edited since', [same[0], { ...same[1], sha256: 'd'.repeat(64) }], /20261221000100_b\.sql/],
    ['a newer migration in the checkout', [...same, { version: '20270101000100', name: 'c', sha256: 'e'.repeat(64) }], /20270101000100_c\.sql/],
    ['a migration missing from the checkout', [same[0]], /20261221000100_b\.sql/],
    ['a migration renamed', [same[0], { ...same[1], name: 'renamed' }], /20261221000100_b\.sql, 20261221000100_renamed\.sql/],
  ];
  for (const [what, checkout, expected] of cases) {
    const p = checkoutMigrationProblems(m, checkout);
    assertEquals(p.length, 1, what);
    assertMatch(p[0], expected, what);
    assertMatch(p[0], new RegExp(`worktree at the backup's commit \\(${COMMIT}\\)`), what);
  }
});

Deno.test('Supabase Auth tables it can\'t rely on stop the backup', () => {
  const variants = [
    ['a missing Auth table', db => ({ ...db, tables: db.tables.filter(t => !(t.schema === 'auth' && t.name === 'sessions')) }), /auth\.sessions is missing/],
    ['a missing key column', db => ({ ...db, columns: db.columns.filter(c => !(c.table === 'identities' && c.name === 'user_id')) }), /identities has no user_id/],
    ['a key column of another type', db => ({ ...db, columns: db.columns.map(c => c.table === 'users' && c.name === 'id' ? { ...c, type: 'text' } : c) }), /users\.id is text/],
    ['a link that moved', db => ({ ...db, links: db.links.filter(l => !(l.table === 'refresh_tokens' && l.ref_table === 'sessions')) }), /no longer links/],
    ['a missing game table', db => ({ ...db, tables: db.tables.filter(t => t.name !== 'profiles') }), /public\.profiles is missing/],
  ];
  for (const [what, change, expected] of variants) {
    const problems = planBackup(change(DB)).problems;
    assert(problems.some(p => expected.test(p)), `${what}: ${problems.join('\n')}`);
  }
});

Deno.test('rows that point at tables the backup leaves out stop it', async () => {
  const db = await project();
  const plan = planBackup(await readDatabase(db));
  assert(plan.outside.some(l => l.table === 'sessions' && l.ref_table === 'oauth_clients'), 'auth.sessions → auth.oauth_clients is a link out of the backup');
  assertEquals((await countRows(db, plan)).problems, []);
  const user = crypto.randomUUID();
  const client = crypto.randomUUID();
  await db.query(`insert into auth.users (id) values ($1)`, [user]);
  await db.query(`insert into auth.oauth_clients (id) values ($1)`, [client]);
  await db.query(`insert into auth.sessions (id, user_id, oauth_client_id) values ($1, $2, $3)`, [crypto.randomUUID(), user, client]);
  const counted = await countRows(db, plan);
  assertEquals(counted.rows['auth.sessions'], 1);
  assertEquals(counted.rows['public.profiles'], 1, 'the new-account trigger made a profile');
  assert(counted.problems.some(p => p.includes('auth.sessions') && p.includes('auth.oauth_clients')), counted.problems.join('\n'));
  await db.close();
});

Deno.test('pg_dump is asked for the planned rows only, from the snapshot', () => {
  const args = dumpArgs(PLAN, { snapshot: '00000003-00000002-1', file: '/tmp/x/database.pgdump' });
  for (const a of ['--format=custom', '--data-only', '--no-owner', '--no-privileges', '--strict-names', '--snapshot=00000003-00000002-1']) assert(args.includes(a), a);
  for (const a of args) assertFalse(/^--(?:clean|create|if-exists|schema=|schema-only|all|exclude)/.test(a), a);
  assertEquals(args.filter(a => a.startsWith('--table=')).length, PLAN.tables.length);
  assert(args.includes('--table=auth.users') && args.includes('--table=public.player_submissions'));
  assertFalse(args.some(a => a.includes('audit_log_entries')));
  assertThrows(() => dumpArgs(PLAN, { snapshot: '', file: 'x' }));
  assertThrows(() => dumpArgs(PLAN, { snapshot: "1-2-3'; drop", file: 'x' }));
});

// ------------------------------------------------------------------ the manifest

Deno.test('a manifest the backup makes is one the restore reads', () => {
  assertEquals(manifestProblems(BASE.manifest), []);
  assertEquals(BASE.manifest.format_version, FORMAT_VERSION);
  assertEquals(BASE.manifest.source.commit, COMMIT);
  const text = JSON.stringify(BASE.manifest);
  // Column names (encrypted_password) are there; no address, password or key is.
  for (const secret of ['://', '@', 'not-a-password', 'AGE-SECRET']) assertFalse(text.includes(secret), secret);
});

Deno.test('a manifest that is damaged, unknown or from another version is refused', () => {
  const cases = [
    ['not an object', () => [], /JSON object/],
    ['another format', m => ({ ...m, format: 'delve-content' }), /isn't a Delve full database backup/],
    ['a newer version', m => ({ ...m, format_version: 2 }), /version 2.*reads version 1 only/],
    ['a version as text', m => ({ ...m, format_version: '1' }), /version/],
    ['an extra field', m => ({ ...m, extra: true }), /unexpected fields/],
    ['a missing field', m => ({ ...m, snapshot: undefined }), /missing or unexpected fields|snapshot/],
    ['a local time', m => ({ ...m, created_at: '2026-12-16 07:07' }), /UTC timestamp/],
    ['a short commit', m => ({ ...m, source: { ...m.source, commit: 'abc123' } }), /commit SHA/],
    ['a migration with an odd name', m => ({ ...m, source: { ...m.source, repository_migrations: [{ version: '1', name: '../x', sha256: 'b'.repeat(64) }] } }), /repository migrations/],
    ['an old server', m => ({ ...m, source: { ...m.source, server_version_num: 90600 } }), /server version/],
    ['a table missing', m => ({ ...m, scope: { ...m.scope, tables: m.scope.tables.slice(1) } }), /exactly the tables/],
    ['a table added', m => ({ ...m, scope: { ...m.scope, tables: [...m.scope.tables, { ...m.scope.tables[0], name: 'audit_log_entries', schema: 'auth' }] } }), /exactly the tables/],
    ['a table twice', m => ({ ...m, scope: { ...m.scope, tables: [...m.scope.tables, m.scope.tables[0]] } }), /twice/],
    ['a table in another schema', m => ({ ...m, scope: { ...m.scope, tables: m.scope.tables.map((t, i) => i ? t : { ...t, schema: 'storage' }) } }), /malformed/],
    ['a name that is SQL', m => ({ ...m, scope: { ...m.scope, tables: m.scope.tables.map((t, i) => i ? t : { ...t, name: 'users"; drop table x; --' }) } }), /malformed/],
    ['a column that is SQL', m => ({ ...m, scope: { ...m.scope, tables: m.scope.tables.map((t, i) => i ? t : { ...t, columns: [['id); drop', 'uuid']] }) } }), /malformed/],
    ['a negative count', m => ({ ...m, scope: { ...m.scope, tables: m.scope.tables.map((t, i) => i ? t : { ...t, rows: -1 }) } }), /malformed/],
    ['a sequence of another table', m => ({ ...m, scope: { ...m.scope, sequences: [{ schema: 'public', name: 'x_seq', table: 'storage.objects', column: 'id' }] } }), /sequences/],
    ['no checksum', m => ({ ...m, files: { [DUMP]: { bytes: 10 } } }), /SHA-256/],
    ['another file', m => ({ ...m, files: { ...m.files, 'extra.sql': { bytes: 1, sha256: 'c'.repeat(64) } } }), /SHA-256/],
  ];
  for (const [what, change, expected] of cases) {
    const m = change(copy(BASE.manifest));
    if (m && 'snapshot' in m && m.snapshot === undefined) delete m.snapshot;
    const problems = manifestProblems(m);
    assert(problems.some(p => expected.test(p)), `${what}: ${problems.join(' ')}`);
  }
});

// ------------------------------------------------------------------ the archive

Deno.test('the archive holds the manifest and the dump, byte for byte', async () => {
  const bytes = await makeArchive(BASE.manifest, BASE.dump);
  assertEquals(bytes[0], 0x1f, 'gzipped');
  const files = unpackTar(await gunzip(bytes));
  assertEquals([...files.keys()], ARCHIVE_FILES);
  const opened = await openArchive(bytes);
  assertEquals(opened.manifest, BASE.manifest);
  assertEquals(opened.dump, BASE.dump);
});

// A tar entry written by hand, to make archives the backup never would.
function entry(name, data, { type = '0', prefix = '', size = null } = {}) {
  const h = new Uint8Array(512);
  const put = (t, at) => h.set(enc.encode(t), at);
  put(name, 0);
  put('0000600\0', 100);
  put('0000000\0', 108);
  put('0000000\0', 116);
  put((size ?? data.length).toString(8).padStart(11, '0') + '\0', 124);
  put('00000000000\0', 136);
  put('        ', 148);
  put(type, 156);
  if (type === '2') put('/etc/passwd', 157);
  put('ustar\0', 257);
  put('00', 263);
  put(prefix, 345);
  put(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  const pad = new Uint8Array((512 - (data.length % 512)) % 512);
  return [h, data, pad];
}
const tar = (...entries) => {
  const parts = [...entries.flat(), new Uint8Array(1024)];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

Deno.test('an archive with anything but those two files is refused', () => {
  const m = enc.encode(JSON.stringify(BASE.manifest));
  const d = BASE.dump;
  const good = () => [entry(MANIFEST, m), entry(DUMP, d)];
  assertEquals(unpackTar(tar(...good())).size, 2);
  const cases = [
    ['a path outside the folder', tar(entry('../manifest.json', m), entry(DUMP, d)), /never does/],
    ['an absolute path', tar(entry('/tmp/manifest.json', m), entry(DUMP, d)), /never does/],
    ['a file in a folder', tar(entry('x/manifest.json', m), entry(DUMP, d)), /never does/],
    ['a name hidden in the prefix', tar(entry(MANIFEST, m, { prefix: '../..' }), entry(DUMP, d)), /never does/],
    ['a link', tar(entry(MANIFEST, m), entry(DUMP, new Uint8Array(0), { type: '2' })), /regular file/],
    ['a folder', tar(entry(MANIFEST, m), entry(DUMP, new Uint8Array(0), { type: '5' })), /regular file/],
    ['an extra file', tar(...good(), entry('restore.sql', enc.encode('drop schema public;'))), /never does/],
    ['the dump twice', tar(...good(), entry(DUMP, d)), /twice/],
    ['no dump', tar(entry(MANIFEST, m)), /no database\.pgdump/],
    ['no manifest', tar(entry(DUMP, d)), /no manifest\.json/],
    ['an empty archive', new Uint8Array(1024), /no manifest\.json/],
    ['a cut-short file', tar(entry(MANIFEST, m), entry(DUMP, d, { size: d.length + 5000 })).slice(0, 2048), /cut short/],
    ['data after the end', (() => {
      const t = tar(...good());
      const out = new Uint8Array(t.length + 512);
      out.set(t);
      out[t.length + 10] = 1;
      return out;
    })(), /after its end/],
  ];
  for (const [what, bytes, expected] of cases) {
    const e = assertThrows(() => unpackTar(bytes), Error, undefined, what);
    assertMatch(e.message, expected, what);
  }
  // A damaged header.
  const damaged = tar(...good());
  damaged[10] ^= 0xff;
  assertThrows(() => unpackTar(damaged), Error, 'checksum');
});

Deno.test('a damaged, cut or altered archive is refused', async () => {
  const bytes = await makeArchive(BASE.manifest, BASE.dump);
  await assertRejects(() => openArchive(bytes.slice(0, bytes.length - 20)), Error);
  await assertRejects(() => openArchive(enc.encode('not gzip at all')), Error, 'gzip');
  const flipped = bytes.slice();
  flipped[Math.floor(bytes.length / 2)] ^= 0x55;
  await assertRejects(() => openArchive(flipped), Error);
  // The dump changed after the manifest was written.
  const files = unpackTar(await gunzip(bytes));
  const dump = files.get(DUMP).slice();
  dump[3] ^= 1;
  const swapped = await gzip(packTar([{ name: MANIFEST, data: files.get(MANIFEST) }, { name: DUMP, data: dump }], 0));
  await assertRejects(() => openArchive(swapped), Error, 'doesn\'t match its manifest');
  // A manifest that isn't JSON, or isn't one this restore reads.
  const broken = await gzip(packTar([{ name: MANIFEST, data: enc.encode('{') }, { name: DUMP, data: dump }], 0));
  await assertRejects(() => openArchive(broken), Error, 'valid JSON');
  const newer = { ...copy(BASE.manifest), format_version: 2 };
  await assertRejects(() => makeArchive(newer, BASE.dump).then(openArchive), Error, 'version');
});

// ------------------------------------------------------------------ the dump's contents

const LIST_HEADER = ';\n; Archive created at 2026-12-16 07:07:00 UTC\n;     dbname: postgres\n;\n';
function listFor(manifest, extra = []) {
  const lines = [];
  let id = 3500;
  for (const t of manifest.scope.tables) lines.push(`${id++}; 0 ${16000 + id} TABLE DATA ${t.schema} ${t.name} postgres`);
  for (const s of manifest.scope.sequences) lines.push(`${id++}; 0 0 SEQUENCE SET ${s.schema} ${s.name} postgres`);
  return LIST_HEADER + [...lines, ...extra].join('\n') + '\n';
}

Deno.test('the dump may hold only the manifest\'s rows and sequence values', () => {
  const m = BASE.manifest;
  const entries = tocEntries(listFor(m));
  assertEquals(tocProblems(entries, m), []);
  assertEquals(restoreList(entries).trim().split('\n').length, m.scope.tables.length + m.scope.sequences.length);
  const cases = [
    ['a table definition', '3600; 1259 16500 TABLE public questions postgres'],
    ['a function', '3601; 1255 16600 FUNCTION public handle_new_user() postgres'],
    ['a schema', '3602; 2615 2200 SCHEMA - auth supabase_admin'],
    ['grants', '3603; 0 0 ACL public TABLE questions postgres'],
    ['a trigger', '3604; 2620 16700 TRIGGER auth users on_auth_user_created postgres'],
    ['rows of a table left out', '3605; 0 16800 TABLE DATA auth audit_log_entries supabase_auth_admin'],
    ['rows of another schema', '3606; 0 16900 TABLE DATA storage objects supabase_storage_admin'],
    ['a sequence of a table left out', '3607; 0 0 SEQUENCE SET auth something_seq postgres'],
    ['a table\'s rows twice', `3608; 0 17000 TABLE DATA public profiles postgres`],
  ];
  for (const [what, line] of cases) {
    const problems = tocProblems(tocEntries(listFor(m, [line])), m);
    assert(problems.length > 0, what);
  }
  const missing = tocEntries(listFor(m)).filter(e => !(e.schema === 'auth' && e.name === 'users'));
  assertMatch(tocProblems(missing, m).join('\n'), /no rows for auth\.users/);
});

function dataSql(manifest, { before = [], after = [], copyLines = {} } = {}) {
  const out = ['--', '-- PostgreSQL database dump', '--', '\\restrict abcDEF123', 'SET statement_timeout = 0;', 'SET lock_timeout = 0;',
    'SET idle_in_transaction_session_timeout = 0;', 'SET transaction_timeout = 0;', "SET client_encoding = 'UTF8';",
    'SET standard_conforming_strings = on;', "SELECT pg_catalog.set_config('search_path', '', false);", 'SET check_function_bodies = false;',
    'SET xmloption = content;', 'SET client_min_messages = warning;', 'SET row_security = off;', ...before];
  for (const t of manifest.scope.tables) {
    out.push('', `COPY ${t.schema}.${t.name} (${t.columns.map(([c]) => /^(trigger|key)$/.test(c) ? `"${c}"` : c).join(', ')}) FROM stdin;`,
      ...(copyLines[`${t.schema}.${t.name}`] ?? []), '\\.');
  }
  for (const s of manifest.scope.sequences) out.push(`SELECT pg_catalog.setval('${s.schema}.${s.name}', 42, true);`);
  out.push(...after, '', '\\unrestrict abcDEF123', '');
  return out.join('\n');
}

Deno.test('the restore SQL may only set safe settings, load the manifest\'s rows and set its sequences', () => {
  const m = BASE.manifest;
  // Rows that look like commands are rows: inside a COPY nothing runs.
  const rows = { 'public.admin_actions': ['1\tnull\tDROP TABLE x;\t\\!rm -rf /\t\\N\t{}\t2026-12-16'] };
  assertEquals(dataSqlProblems(dataSql(m, { copyLines: rows }), m), []);
  const bad = [
    ['changing the role', { before: ['SET role = supabase_admin;'] }],
    ['turning triggers back on', { before: ['SET session_replication_role = origin;'] }],
    ['changing the search path', { before: ['SET search_path = public;'] }],
    ['SQL after the rows', { after: ['DROP SCHEMA public CASCADE;'] }],
    ['a psql command', { after: ['\\! touch /tmp/owned'] }],
    ['reading another file', { after: ['\\i /etc/passwd'] }],
    ['a function call', { after: ["SELECT pg_catalog.set_config('session_replication_role', 'origin', false);"] }],
    ['a sequence of a table left out', { after: ["SELECT pg_catalog.setval('auth.unknown_seq', 1, true);"] }],
    ['rows for a table left out', { after: ['COPY auth.audit_log_entries (id) FROM stdin;', '\\.'] }],
    ['a table loaded twice', { after: [`COPY public.profiles (${m.scope.tables.find(t => t.name === 'profiles').columns.map(c => c[0]).join(', ')}) FROM stdin;`, '\\.'] }],
    ['rows cut short', { after: ['COPY auth.flow_state (id) FROM stdin;'] }],
  ];
  for (const [what, opts] of bad) assert(dataSqlProblems(dataSql(m, opts), m).length > 0, what);
  // Other columns than the manifest's.
  const other = dataSql(m).replace(/COPY auth\.users \(([^)]*)\)/, 'COPY auth.users (id, encrypted_password)');
  assertMatch(dataSqlProblems(other, m).join('\n'), /auth\.users don't have the manifest's columns/);
  // A table with no rows at all.
  const without = dataSql(m).replace(/\nCOPY public\.rate_limits [^\n]*\n\\\./, '');
  assertMatch(dataSqlProblems(without, m).join('\n'), /no rows for public\.rate_limits/);
});

Deno.test('the transaction_timeout setting is dropped only for servers before PostgreSQL 17, and never from a row', () => {
  const m = BASE.manifest;
  const sql = dataSql(m, { copyLines: { 'public.admin_actions': ['SET transaction_timeout = 0;'] } });
  assertEquals(forServer(sql, 170002), sql);
  assertEquals(forServer(sql, 180001), sql);
  for (const v of [150008, 160004]) {
    const older = forServer(sql, v);
    assertEquals(older.split('SET transaction_timeout = 0;').length, 2, 'only the setting at the top is dropped');
    assert(older.includes('\nSET transaction_timeout = 0;\n\\.'), 'the row is kept');
    assertEquals(dataSqlProblems(older, m), []);
  }
});

// ------------------------------------------------------------------ the destination

Deno.test('a fresh project with the same migrations can take the backup', async () => {
  const dest = await project();
  const seen = await readDestination(dest, BASE.manifest);
  assertEquals(destinationProblems(seen, BASE.manifest), []);
  assertEquals(seen.occupied, []);
  await dest.close();
});

Deno.test('a destination that isn\'t a fresh, matching project is refused before anything is written', async () => {
  const m = BASE.manifest;
  const cases = [
    ['a player already there', `insert into auth.users (id) values ('${crypto.randomUUID()}')`, /already holds data \(.*auth\.users/],
    ['answers already there', `insert into public.rate_limits (key, window_start) values ('x', now())`, /already holds data \(public\.rate_limits\)/],
    ['an extra table', 'create table public.extra (id int)', /tables aren't the backup's/],
    ['a changed column', 'alter table public.profiles add column extra text', /public\.profiles doesn't have the backup's columns/],
    ['an Auth table missing', 'drop table auth.mfa_amr_claims', /no auth\.mfa_amr_claims/],
    ['an Auth column missing', 'alter table auth.sessions drop column refresh_token_hmac_key', /sessions has no refresh_token_hmac_key/],
    ['an Auth column of another type', 'alter table auth.users alter column phone type varchar(15)', /users\.phone is character varying\(15\)/],
    ['a new Auth column that must be filled', 'alter table auth.identities add column must text not null', /identities\.must must be filled/],
    ['a trigger that always fires', `create function public.f() returns trigger language plpgsql as $$ begin return new; end $$;
      create trigger t after insert on public.profiles for each row execute function public.f();
      alter table public.profiles enable always trigger t`, /trigger t on public\.profiles would fire/],
  ];
  for (const [what, sql, expected] of cases) {
    const dest = await project();
    await dest.exec(sql);
    const problems = destinationProblems(await readDestination(dest, m), m);
    assert(problems.some(p => expected.test(p)), `${what}:\n${problems.join('\n')}`);
    await dest.close();
  }
  // A new Auth column the backup has no values for is fine when it may be left empty.
  const dest = await project();
  await dest.exec(`alter table auth.users add column later text; alter table auth.users add column flag boolean not null default false`);
  assertEquals(destinationProblems(await readDestination(dest, m), m), []);
  await dest.close();
});

Deno.test('a destination with other migrations, an older PostgreSQL or too few rights is refused', async () => {
  const dest = await project();
  const seen = await readDestination(dest, BASE.manifest);
  await dest.close();
  const withMigrations = { ...copy(BASE.manifest), source: { ...BASE.manifest.source, database_migrations: ['20261202000100', '20261221000100'] } };
  const cases = [
    ['no migration record', seen, withMigrations, /no record of its migrations/],
    ['a migration missing', { ...seen, migrations: ['20261202000100'] }, withMigrations, /missing 20261221000100/],
    ['an extra migration', { ...seen, migrations: ['20261202000100', '20261221000100', '20270101000100'] }, withMigrations, /not in the backup 20270101000100/],
    ['an older server', { ...seen, server: { num: 150008, version: '15.8' } }, { ...copy(BASE.manifest), source: { ...BASE.manifest.source, server_version_num: 170004, server_version: '17.4' } }, /older than the backup's/],
    ['no right to add rows', { ...seen, privileges: { ...seen.privileges, 'auth.users': { ...seen.privileges['auth.users'], i: false } } }, BASE.manifest, /can't read, add and lock rows in auth\.users/],
    ['no right to replace the migrations\' rows', { ...seen, privileges: { ...seen.privileges, 'public.categories': { ...seen.privileges['public.categories'], d: false } } }, BASE.manifest, /replace the migrations' rows in public\.categories/],
    ['no right to set a sequence', { ...seen, sequencePrivileges: Object.fromEntries(Object.keys(seen.sequencePrivileges).map(k => [k, { read: true, set: false }])) }, BASE.manifest, /can't set the sequence/],
    // The restore reads every sequence back before it commits: without that right, --check passed and the restore failed.
    ['no right to read a sequence', { ...seen, sequencePrivileges: { ...seen.sequencePrivileges, 'auth.refresh_tokens_id_seq': { read: false, set: true } } }, BASE.manifest, /can't read the sequence auth\.refresh_tokens_id_seq/],
    ['a sequence missing', { ...seen, sequencePrivileges: { ...seen.sequencePrivileges, 'auth.refresh_tokens_id_seq': null } }, BASE.manifest, /has no sequence auth\.refresh_tokens_id_seq/],
    ['triggers can\'t be turned off', { ...seen, replica: false }, BASE.manifest, /session_replication_role/],
    ['row-level security in the way', { ...seen, blockedByRls: ['auth.users'] }, BASE.manifest, /Row-level security on auth\.users/],
  ];
  for (const [what, d, m, expected] of cases) {
    const problems = destinationProblems(d, m);
    assert(problems.some(p => expected.test(p)), `${what}:\n${problems.join('\n')}`);
  }
  assertEquals(destinationProblems({ ...seen, migrations: ['20261221000100', '20261202000100'] }, withMigrations), []);
});

Deno.test('a fresh project\'s sequences are read before a restore, so a failed one can put them back', async () => {
  const dest = await project();
  const seen = await readDestination(dest, BASE.manifest);
  assertEquals(Object.keys(seen.sequenceState).sort(), BASE.manifest.scope.sequences.map(q => `${q.schema}.${q.name}`).sort());
  // setval isn't undone by a rollback: a sequence moved inside a failed transaction stays moved.
  await assertRejects(() => dest.transaction(async tx => {
    await tx.query(`select setval('public.player_submissions_id_seq', 5000, true)`);
    throw new Error('the restore failed');
  }));
  const after = await readDestination(dest, BASE.manifest);
  const moved = sequenceResets(seen.sequenceState, after.sequenceState);
  assertEquals(moved, [{ name: 'public.player_submissions_id_seq', ...seen.sequenceState['public.player_submissions_id_seq'] }]);
  for (const m of moved) await dest.query('select setval($1::regclass, $2::bigint, $3::boolean)', [m.name, m.last_value, m.is_called]);
  assertEquals(sequenceResets(seen.sequenceState, (await readDestination(dest, BASE.manifest)).sequenceState), []);
  // verifyRestore judges the rows, links and sequences only (the restore's trigger setting was
  // local to its own, finished transaction).
  assertFalse('triggersBackOn' in await verifyRestore(dest, BASE.manifest, seen.links));
  await dest.close();
});

Deno.test('the restore script runs as one transaction that checks everything before it can commit', async () => {
  const dest = await project();
  const seen = await readDestination(dest, BASE.manifest);
  await dest.close();
  const script = restoreScript({ manifest: BASE.manifest, links: seen.links });
  const lines = script.split('\n');
  const at = re => lines.findIndex(l => re.test(l));
  assert(at(/^\\set ON_ERROR_STOP on$/) === 0);
  assert(at(/^\\set VERBOSITY terse$/) >= 0 && at(/^\\set SHOW_CONTEXT never$/) >= 0, 'errors show no row values');
  assert(at(/^lock table /) < at(/already holds data/), 'locked, then checked empty');
  assert(at(/already holds data/) < at(/^set local session_replication_role = replica;$/), 'triggers go off only after the checks');
  assert(at(/^set local session_replication_role = replica;$/) < at(/^\\ir data\.sql$/));
  assertEquals(lines.filter(l => /^delete from /.test(l)), FILLED_BY_MIGRATIONS.map(t => `delete from "public"."${t}";`));
  assert(at(/^\\ir data\.sql$/) < at(/has % rows after the restore/), 'counts checked after loading');
  assert(at(/a link is broken/) > at(/^\\ir data\.sql$/) && at(/is behind its rows/) > at(/^\\ir data\.sql$/));
  // Only the rows: nothing that changes a table, a schema or a role, and no session-wide setting.
  assertFalse(/\b(?:drop|truncate|create|alter|grant|revoke)\b/i.test(script.replace(/raise exception '[^']*'/g, '')), 'no DDL');
  assertFalse(/^set (?!local )/m.test(script), 'every setting is local to the transaction');
  assertFalse(/\bcommit\b|\bbegin\b(?! *$)/i.test(script.replace(/do \$restore\$ (?:declare n bigint; )?begin/g, '')), 'psql --single-transaction is the only transaction');
  for (const t of BASE.manifest.scope.tables) assert(script.includes(`then raise exception 'delve-restore: ${t.schema}.${t.name} has % rows`), t.name);
  assert(script.includes("'auth.sessions -> auth.users"), 'links between Auth tables are checked');
  assert(script.includes("'public.profiles -> auth.users"), 'every profile has its account');
  assert([...script].every(ch => ch.charCodeAt(0) < 128), 'the script is plain ASCII, whatever psql\'s client encoding');
  for (const name of ['../data.sql', '/tmp/data.sql', 'data.sql; \\! sh']) assertThrows(() => restoreScript({ manifest: BASE.manifest, links: [], dataFile: name }));
});

// ------------------------------------------------------------------ addresses and output

Deno.test('a transaction-mode pooler address is switched to session mode for pg_dump', () => {
  const pooler = 'postgresql://postgres.abcdefghijklmnopqrst:x@aws-0-eu-west-2.pooler.supabase.com:6543/postgres';
  assertEquals(sessionModeUrl(pooler), { url: pooler.replace(':6543/', ':5432/'), switched: true });
  for (const url of ['postgresql://postgres:x@db.abcdefghijklmnopqrst.supabase.co:5432/postgres', pooler.replace(':6543/', ':5432/'), 'postgres://u:p@127.0.0.1:6543/db']) {
    assertEquals(sessionModeUrl(url), { url, switched: false });
  }
});

Deno.test('tool errors show no address, password or row value', () => {
  const env = { PGPASSWORD: 'hunter2-long', PGUSER: 'postgres.abcdefghijklmnopqrst', PGHOST: 'aws-0-eu-west-2.pooler.supabase.com', PGDATABASE: 'postgres' };
  const out = redact(`pg_dump: error: connection to server at "aws-0-eu-west-2.pooler.supabase.com" failed: password authentication failed for user "postgres.abcdefghijklmnopqrst" (hunter2-long)
psql:data.sql:40: ERROR:  invalid input syntax for type uuid: "player-secret-value"
psql:data.sql:41: ERROR:  value too long for type character varying(255): "a-very-long-token"`, env);
  for (const hidden of ['hunter2-long', 'abcdefghijklmnopqrst', 'pooler.supabase.com', 'player-secret-value', 'a-very-long-token']) assertFalse(out.includes(hidden), hidden);
  assert(out.includes('invalid input syntax for type uuid: <value hidden>'));
  // The default name postgres hides nothing, so messages that use the word stay readable.
  const direct = { PGPASSWORD: 'hunter2-long', PGUSER: 'postgres', PGHOST: 'db.abcdefghijklmnopqrst.supabase.co', PGDATABASE: 'postgres' };
  assertEquals(hideAddress('Use a postgresql:// address; connect as the project\'s postgres user (hunter2-long, db.abcdefghijklmnopqrst.supabase.co).', direct),
    'Use a postgresql:// address; connect as the project\'s postgres user (<…>, <…>).');
});

// A password with a #, / or % that wasn't %-encoded, a missing scheme, a pasted key=value line: the
// parser's own error quotes the whole address, password and all.
Deno.test('an address that can\'t be read is refused without being shown', async () => {
  const bad = [
    'postgresql://postgres:hunter2-long#x@127.0.0.1:1/postgres', 'postgresql://postgres:hunter2-long/x@127.0.0.1:1/postgres',
    'postgresql://postgres:hunter2-long%zz@127.0.0.1:1/postgres', 'postgresql://postgres.abc:hunter2-long@[bad]:5432/postgres',
    'postgres:hunter2-long@127.0.0.1:5432', 'host=127.0.0.1 password=hunter2-long', 'hunter2-long',
  ];
  for (const url of bad) {
    for (const [what, use] of [['libpqEnv', () => libpqEnv(url)], ['makeFullBackup', () => makeFullBackup({ url, out: '/tmp/never-made.tar.gz', root: '/nowhere', log: () => {} })]]) {
      const e = await Promise.resolve().then(use).then(() => null, x => x);
      assertInstanceOf(e, FullBackupError, `${what}: ${bad.indexOf(url)}`);
      assert(/^The database address must be a postgresql:\/\/ address/.test(e.message) && !/hunter2|127\.0\.0\.1/.test(e.message), `${what}: ${bad.indexOf(url)}`);
    }
    // What the commands print, whatever went wrong: an error that isn't the tool's own is shown
    // only with a readable address's parts taken out of it.
    const raw = new TypeError(`Invalid URL: '${url}'`);
    assertEquals(shownError(raw, url, 'The backup failed'), 'The backup failed, and the database address can\'t be read, so the error isn\'t shown here in case it quotes it.');
    assertEquals(shownError(new FullBackupError('A fixed message.'), url, 'The backup failed'), 'A fixed message.');
  }
  const good = 'postgresql://postgres:hunter2-long@db.abcdefghijklmnopqrst.supabase.co:5432/postgres';
  assertEquals(shownError(new Error('connect ECONNREFUSED db.abcdefghijklmnopqrst.supabase.co:5432 (hunter2-long)'), good, 'The backup failed'),
    'The backup failed: connect ECONNREFUSED <…>:5432 (<…>)');
});

Deno.test('the privacy notice tells players about backups, with the time they are really kept', async () => {
  const file = path => Deno.readTextFile(new URL(`../${path}`, import.meta.url));
  const kept = (await file('.github/workflows/full-database-backup.yml')).match(/retention-days: (\d+)/)[1];
  const page = await file('privacy.html');
  const plain = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const row = plain(page.match(/<tr><td>Encrypted backups of the database<\/td>.*?<\/tr>/)[0]);
  assertMatch(row, new RegExp(`\\b${kept} days\\b`));
  const backups = plain(page.match(/<h2 id="backups">.*?(?=<h2)/s)[0]);
  const deleting = plain(page.match(/<h2>Deleting your data<\/h2>.*?(?=<h2)/s)[0]);
  // Every number of days in the two sections is the workflow's.
  for (const [what, text] of [['Backups', backups], ['Deleting your data', deleting]]) {
    const days = [...text.matchAll(/(\d+) days/g)].map(m => m[1]);
    assert(days.length > 0, `${what} says how long backups are kept`);
    assertEquals(days.filter(d => d !== kept), [], what);
  }
  assertMatch(backups, /encrypted/);
  assertMatch(backups, /can't be taken out of a backup/);
  assertMatch(deleting, /Backups made before you delete aren't changed/);
});
