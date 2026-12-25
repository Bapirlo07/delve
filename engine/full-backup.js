// The full database backup: every table of the game's own (players, answers, Raids, the review
// queue, the admin log …) and the Supabase Auth records that make up players' accounts, read from
// one moment of the database, in a versioned archive that the restore checks before it writes.
//
// This file decides what is backed up and checks every part of an archive; tools/full-database.js
// runs PostgreSQL's own tools (pg_dump, pg_restore, psql) and age around it.
//
// What is in it:
//   - every table in `public`, listed in PUBLIC_TABLES. A table the list doesn't name stops the
//     backup with a message naming it, so a new table can't be left out without anyone noticing;
//     tests/full-database-backup.test.js compares the list with the migrations on every pull
//     request, so the message should never reach a scheduled run;
//   - from Supabase Auth, the tables that make up an account and its sign-ins (AUTH_TABLES): the
//     users (anonymous players and editors), their identities (an editor's email), sessions,
//     refresh tokens and the record of how each session signed in. Only their rows: Supabase owns
//     the auth schema, and the project the backup goes into already has it;
//   - the sequences behind their id columns, so new rows go on numbering after the restored ones.
// What is not (AUTH_EXCLUDED, and docs/operations.md): the rest of auth (sign-in log, one-time
// sign-in codes, MFA, SSO and OAuth settings, Supabase's own bookkeeping), Storage, every other
// schema, the database's structure (the migrations rebuild it), roles, settings and keys.
//
// The archive (ARCHIVE, a gzipped tar) holds exactly two files: MANIFEST and DUMP, a pg_dump
// custom-format archive of the rows alone (no tables, functions or schemas), taken in the same
// repeatable-read snapshot the manifest's row counts were read in.

export const FORMAT = 'delve-full-database';
export const FORMAT_VERSION = 1;
export const ARCHIVE = 'delve-full-database.tar.gz';
export const MANIFEST = 'manifest.json';
export const DUMP = 'database.pgdump';
export const ARCHIVE_FILES = Object.freeze([MANIFEST, DUMP]);
// Tables the migrations themselves fill (the categories, the default settings): in a fresh
// project they hold those rows, which the backup's replace. The same as engine/backup.js's list
// (tests/full-database-backup.test.js keeps them so), kept apart so nothing here reaches the
// question bank's backup.
export const FILLED_BY_MIGRATIONS = Object.freeze(['categories', 'scoring_config']);

// Every table the migrations create in `public` (tests/full-database-backup.test.js keeps this in
// step with them).
export const PUBLIC_TABLES = Object.freeze([
  'accepted_answers',
  'admin_actions',
  'ai_content_jobs',
  'answer_aliases',
  'answer_statistics',
  'bot_checks',
  'categories',
  'checker_runs',
  'daily_challenge_questions',
  'daily_challenges',
  'player_submissions',
  'profiles',
  'question_relations',
  'question_review_queue',
  'question_similarity_checks',
  'question_sources',
  'question_usage',
  'questions',
  'raid_participants',
  'raid_room_questions',
  'raid_rooms',
  'raid_rounds',
  'rarity_snapshots',
  'rate_limits',
  'scoring_config',
]);

// The Supabase Auth tables a player's or editor's account is made of. An anonymous sign-in makes
// a users row (is_anonymous), a session, an mfa_amr_claims row ('anonymous') and, with the older
// token format, a refresh_tokens row; an editor's email sign-in adds an identities row.
export const AUTH_TABLES = Object.freeze(['users', 'identities', 'sessions', 'refresh_tokens', 'mfa_amr_claims']);

// What the backup relies on in each of them: key columns with their types, and the links between
// them. Anything else may change between Supabase releases (the restore checks the destination
// has every column the backup has). If these change, the backup stops instead of guessing.
export const AUTH_SHAPE = Object.freeze({
  users: { columns: { id: 'uuid', is_anonymous: 'boolean' }, links: {} },
  identities: { columns: { id: 'uuid', user_id: 'uuid', provider: 'text', provider_id: 'text' }, links: { user_id: 'users' } },
  sessions: { columns: { id: 'uuid', user_id: 'uuid' }, links: { user_id: 'users' } },
  refresh_tokens: { columns: { id: 'bigint', session_id: 'uuid' }, links: { session_id: 'sessions' } },
  mfa_amr_claims: { columns: { session_id: 'uuid', authentication_method: 'text' }, links: { session_id: 'sessions' } },
});

// Why the rest of auth stays out (the report and docs/operations.md say the same).
export const AUTH_EXCLUDED = Object.freeze({
  audit_log_entries: 'the sign-in log: kept only 30 days for privacy, and not needed to restore an account',
  flow_state: 'half-finished sign-ins, which expire within minutes',
  one_time_tokens: 'sign-in and confirmation codes: restoring them would revive links already sent',
  mfa_factors: 'multi-factor sign-in, which Delve doesn\'t use (its secrets stay with the old project)',
  mfa_challenges: 'multi-factor sign-in, which Delve doesn\'t use',
  instances: 'Supabase Auth\'s own bookkeeping, which the new project has',
  schema_migrations: 'Supabase Auth\'s own migrations, which the new project has',
});
export const AUTH_EXCLUDED_OTHER = 'SSO, SAML, OAuth, passkey and SCIM tables: project settings Delve doesn\'t use';

// What else a Supabase database holds and the backup never reads.
export const NOT_BACKED_UP = Object.freeze([
  'Storage files and buckets',
  'the database structure (rebuilt from the migrations)',
  'roles, grants and database settings',
  'Edge Functions and their secrets',
  'Supabase project settings, Auth settings, API keys and JWT signing keys',
  'GitHub secrets and other services\' keys (Gemini)',
]);

export class FullBackupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FullBackupError';
  }
}
const fail = message => {
  throw new FullBackupError(message);
};

const NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const HEX64 = /^[0-9a-f]{64}$/;
export const ident = name => `"${String(name).replaceAll('"', '""')}"`;
export const qualified = (schema, name) => `${ident(schema)}.${ident(name)}`;
const key = (schema, name) => `${schema}.${name}`;

// ---------------------------------------------------------------------------------------------
// Reading the source, inside the backup's snapshot.

const TABLES_SQL = `select n.nspname as schema, c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('public', 'auth') and c.relkind in ('r', 'p') and not c.relispartition order by 1, 2`;
const COLUMNS_SQL = `select n.nspname as schema, c.relname as table, a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
    a.attnotnull as not_null, a.attgenerated <> '' as generated, a.attidentity <> '' as identity, d.adbin is not null as has_default
  from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where n.nspname in ('public', 'auth') and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
  order by 1, 2, a.attnum`;
// Every link (foreign key) from a table in public or auth, with its columns in order.
const LINKS_SQL = `select con.conname as name, cn.nspname as schema, cc.relname as table, pn.nspname as ref_schema, pc.relname as ref_table,
    array(select a.attname::text from unnest(con.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n order by k.i) as columns,
    array(select a.attname::text from unnest(con.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.n order by k.i) as ref_columns
  from pg_constraint con join pg_class cc on cc.oid = con.conrelid join pg_namespace cn on cn.oid = cc.relnamespace
  join pg_class pc on pc.oid = con.confrelid join pg_namespace pn on pn.oid = pc.relnamespace
  where con.contype = 'f' and cn.nspname in ('public', 'auth') order by 2, 3, 1`;
// The sequences that number a table's column (identity and serial columns).
const SEQUENCES_SQL = `select sn.nspname as schema, s.relname as name, tn.nspname as table_schema, t.relname as table, a.attname as column
  from pg_class s join pg_namespace sn on sn.oid = s.relnamespace
  join pg_depend d on d.objid = s.oid and d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i')
  join pg_class t on t.oid = d.refobjid join pg_namespace tn on tn.oid = t.relnamespace
  join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
  where s.relkind = 'S' and tn.nspname in ('public', 'auth') order by 1, 2`;
const SCHEMAS_SQL = `select nspname as name from pg_namespace where nspname not in ('public', 'auth', 'pg_catalog', 'information_schema', 'pg_toast')
  and nspname !~ '^pg_(temp|toast_temp)_' order by 1`;
// Tables outside public and auth that are the project's own: neither Supabase's (owned by one of
// its roles, below) nor an extension's (pg_cron's jobs, PostGIS's reference table …). Whoever owns
// them, and in whatever schema, they would be the game's data in a place the backup doesn't read,
// so each one stops it. Supabase's own tables (storage, realtime, vault …) are owned by its roles,
// which on a hosted project the game's `postgres` user can't create tables as. The few tables
// named in RECOGNISED_TABLES are known by name instead: exactly those, never their whole schema.
const ELSEWHERE_SQL = `select n.nspname as schema, c.relname as name, pg_get_userbyid(c.relowner) as owner
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p') and not c.relispartition and n.nspname not in ('public', 'auth', 'pg_catalog', 'information_schema')
    and n.nspname !~ '^pg_'
    and not exists (select 1 from unnest($1::text[], $2::text[]) as k(schema, name) where k.schema = n.nspname and k.name = c.relname)
    and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid
      and d.refclassid = 'pg_extension'::regclass and d.deptype = 'e')
    and not (pg_get_userbyid(c.relowner) ~ '^supabase_' or pg_get_userbyid(c.relowner) = any($3::text[]))
  order by 1, 2`;
// Tables outside public and auth that are bookkeeping, not the game's data, each by its exact name:
// the Supabase CLI's record of the migrations applied (`supabase db push`), which the CLI creates
// as the project's own user. The backup reads it (the manifest records it) but never backs it up:
// the project a backup goes into gets its own from `supabase db push`. Nothing else in its schema
// is let through: another table there (the CLI's `seed_files`, if a seed is ever pushed) stops the
// backup until it is added here on purpose.
export const RECOGNISED_TABLES = Object.freeze(['supabase_migrations.schema_migrations']);
// Supabase's roles that own its own tables, besides those named supabase_… (supabase_admin,
// supabase_auth_admin, supabase_storage_admin, supabase_realtime_admin …).
export const PLATFORM_ROLES = Object.freeze(['pgbouncer', 'authenticator', 'dashboard_user', 'pgsodium_keyholder', 'pgsodium_keyiduser', 'pgsodium_keymaker', 'pgtle_admin']);
// Supabase's record of the migrations applied (`supabase db push`), if the project has one.
const MIGRATIONS_SQL = `select version::text as version from supabase_migrations.schema_migrations order by 1`;

// Everything the backup needs to know about the database, read in the caller's transaction.
export async function readDatabase(q) {
  const { rows: [server] } = await q.query(`select current_setting('server_version_num')::int as num, current_setting('server_version') as version`);
  const tables = (await q.query(TABLES_SQL)).rows;
  const columns = (await q.query(COLUMNS_SQL)).rows;
  const links = (await q.query(LINKS_SQL)).rows.map(l => ({ ...l, columns: [...l.columns], ref_columns: [...l.ref_columns] }));
  const sequences = (await q.query(SEQUENCES_SQL)).rows;
  const schemas = (await q.query(SCHEMAS_SQL)).rows.map(r => r.name);
  const known = RECOGNISED_TABLES.map(t => t.split('.'));
  const elsewhere = (await q.query(ELSEWHERE_SQL, [known.map(k => k[0]), known.map(k => k[1]), PLATFORM_ROLES])).rows.map(r => ({ table: `${r.schema}.${r.name}`, owner: r.owner }));
  const { rows: [m] } = await q.query(`select to_regclass('supabase_migrations.schema_migrations') is not null as present`);
  const migrations = m.present ? (await q.query(MIGRATIONS_SQL)).rows.map(r => r.version) : null;
  return { server: { num: Number(server.num), version: server.version }, tables, columns, links, sequences, schemas, elsewhere, migrations };
}

// What the backup will hold, given what readDatabase found, or the reasons it can't be made.
export function planBackup(db) {
  const problems = [];
  const has = new Set(db.tables.map(t => key(t.schema, t.name)));
  const inPublic = db.tables.filter(t => t.schema === 'public').map(t => t.name);
  for (const t of inPublic) {
    if (!PUBLIC_TABLES.includes(t)) {
      problems.push(`public.${t} is a table the full backup doesn't know about, so no backup was made: add it to PUBLIC_TABLES in engine/full-backup.js (and to the restore's checks if it is filled by a migration).`);
    }
  }
  for (const t of PUBLIC_TABLES) if (!has.has(key('public', t))) problems.push(`public.${t} is missing from the database.`);
  for (const { table, owner } of db.elsewhere ?? []) {
    problems.push(`${table} (owned by ${owner}) is a table of the project's own outside public, which the full backup doesn't read, so no backup was made: back it up too (engine/full-backup.js), or, if it holds nothing that needs restoring, add it by name to RECOGNISED_TABLES.`);
  }
  const cols = (schema, table) => db.columns.filter(c => c.schema === schema && c.table === table);
  for (const [table, shape] of Object.entries(AUTH_SHAPE)) {
    if (!has.has(key('auth', table))) {
      problems.push(`auth.${table} is missing: Supabase Auth's tables aren't what this backup expects, so none was made.`);
      continue;
    }
    for (const [col, type] of Object.entries(shape.columns)) {
      const c = cols('auth', table).find(x => x.name === col);
      if (!c) problems.push(`auth.${table} has no ${col} column: Supabase Auth's tables aren't what this backup expects.`);
      else if (c.type !== type || c.generated) problems.push(`auth.${table}.${col} is ${c.generated ? 'generated' : c.type}, not ${type}: Supabase Auth's tables aren't what this backup expects.`);
    }
    for (const [col, ref] of Object.entries(shape.links)) {
      const linked = db.links.some(l => l.schema === 'auth' && l.table === table && l.ref_schema === 'auth' && l.ref_table === ref &&
        l.columns.length === 1 && l.columns[0] === col);
      if (!linked) problems.push(`auth.${table}.${col} no longer links to auth.${ref}: Supabase Auth's tables aren't what this backup expects.`);
    }
  }
  const scope = [...PUBLIC_TABLES.map(name => ({ schema: 'public', name })), ...AUTH_TABLES.map(name => ({ schema: 'auth', name }))]
    .filter(t => has.has(key(t.schema, t.name)));
  const inScope = new Set(scope.map(t => key(t.schema, t.name)));
  // Links to tables the backup leaves out: a row using one couldn't be restored whole.
  const outside = db.links.filter(l => inScope.has(key(l.schema, l.table)) && !inScope.has(key(l.ref_schema, l.ref_table)));
  const tables = scope.map(t => ({
    schema: t.schema,
    name: t.name,
    columns: cols(t.schema, t.name).filter(c => !c.generated).map(c => [c.name, c.type]),
    generated: cols(t.schema, t.name).filter(c => c.generated).map(c => c.name),
  }));
  const sequences = db.sequences.filter(s => inScope.has(key(s.table_schema, s.table)))
    .map(s => ({ schema: s.schema, name: s.name, table: key(s.table_schema, s.table), column: s.column }));
  const authExcluded = db.tables.filter(t => t.schema === 'auth' && !AUTH_TABLES.includes(t.name)).map(t => t.name);
  return { problems, tables, sequences, outside, authExcluded, schemasExcluded: db.schemas };
}

// How many rows each table has, and how many rows point at tables the backup leaves out; read in
// the snapshot, so they describe exactly what the dump holds.
export async function countRows(q, plan) {
  const rows = {};
  for (const t of plan.tables) {
    const { rows: [r] } = await q.query(`select count(*)::bigint as n from ${qualified(t.schema, t.name)}`);
    rows[key(t.schema, t.name)] = Number(r.n);
  }
  const problems = [];
  for (const l of plan.outside) {
    const filled = l.columns.map(c => `${ident(c)} is not null`).join(' and ');
    const { rows: [r] } = await q.query(`select count(*)::bigint as n from ${qualified(l.schema, l.table)} where ${filled}`);
    if (Number(r.n) > 0) {
      problems.push(`${r.n} rows of ${l.schema}.${l.table} point at ${l.ref_schema}.${l.ref_table}, which the backup leaves out, so no backup was made (${l.name}).`);
    }
  }
  return { rows, problems };
}

// The pg_dump arguments for exactly the planned tables: their rows only, nothing else.
export function dumpArgs(plan, { snapshot, file }) {
  if (!/^[0-9A-F]+-[0-9A-F]+-[0-9]+$/i.test(snapshot ?? '')) fail('No snapshot to dump from.');
  return [
    '--format=custom', '--data-only', '--no-owner', '--no-privileges', '--strict-names', '--lock-wait-timeout=60s',
    `--snapshot=${snapshot}`, `--file=${file}`,
    ...plan.tables.map(t => `--table=${t.schema}.${t.name}`),
  ];
}

// The backup is restored by applying the backup's commit's migrations to a fresh project and
// loading the rows into the tables they make. That only works if the live database's applied
// migrations (supabase_migrations.schema_migrations) are exactly that commit's migration files:
// otherwise the restore would build other tables than the rows came from. So a backup is made only
// when they are the same, and stops before pg_dump, with nothing to upload, when they aren't.
export function migrationProblems(databaseMigrations, repositoryMigrations) {
  if (!Array.isArray(databaseMigrations)) {
    return ['The database has no record of its migrations (supabase_migrations.schema_migrations), so the backup couldn\'t tell which tables a restore must build; no backup was made. Apply the migrations with the Supabase CLI (docs/setup.md), which records them.'];
  }
  const files = repositoryMigrations.map(m => m.version);
  const unknown = databaseMigrations.filter(v => !files.includes(v));
  const pending = files.filter(v => !databaseMigrations.includes(v));
  const p = [];
  if (unknown.length) {
    p.push(`The database has migrations this commit doesn't (${unknown.join(', ')}), so a restore from this commit couldn't rebuild its tables; no backup was made. Merge those migrations, then run the backup again.`);
  }
  if (pending.length) {
    p.push(`This commit has migrations the database doesn't (${pending.join(', ')}), so a restore from this commit would build other tables than the rows came from; no backup was made. Apply them to the live project first (with Supabase CLI 3, \`npx supabase db push --remote\` from the checkout linked to it), or run the backup from the branch the database matches.`);
  }
  return p;
}

// The game's tables as the database has them, against the same tables as this commit's migrations
// make them (tools/full-database.js builds those in an in-memory database): the same tables, and in
// each the same columns with the same types. Migration records can be right while a table isn't
// (a column added by hand in the dashboard), and wrong while the tables are right (a migration
// run by hand, never recorded); the restore rebuilds the tables from the migrations, so rows of
// any other shape couldn't go back. Constraints, indexes and functions aren't compared: rows that
// a fresh project's constraints refuse make the restore roll back, whole.
export function schemaProblems(live, expected) {
  const shape = db => {
    const out = new Map(db.tables.filter(t => t.schema === 'public').map(t => [t.name, new Map()]));
    for (const c of db.columns.filter(c => c.schema === 'public')) out.get(c.table)?.set(c.name, c.generated ? `${c.type}, generated` : c.type);
    return out;
  };
  const here = shape(live);
  const there = shape(expected);
  const p = [];
  for (const t of [...new Set([...here.keys(), ...there.keys()])].sort()) {
    if (!here.has(t)) p.push(`public.${t} isn't in the database; this commit's migrations make it`);
    else if (!there.has(t)) p.push(`public.${t} is in the database; this commit's migrations don't make it`);
    else {
      const a = here.get(t);
      const b = there.get(t);
      for (const c of [...new Set([...a.keys(), ...b.keys()])].sort()) {
        if (!a.has(c)) p.push(`public.${t}.${c} (${b.get(c)}) isn't in the database; this commit's migrations make it`);
        else if (!b.has(c)) p.push(`public.${t}.${c} (${a.get(c)}) is in the database; this commit's migrations don't make it`);
        else if (a.get(c) !== b.get(c)) p.push(`public.${t}.${c} is ${a.get(c)} in the database, ${b.get(c)} in this commit's migrations`);
      }
    }
  }
  if (!p.length) return [];
  return [`The database's tables aren't the ones this commit's migrations make, so a restore couldn't put its rows back; no backup was made:\n  ${p.join('\n  ')}`];
}

// When the record only lacks some of this commit's migrations and the tables already match, say
// so: those migrations may have been run by hand. Recording them (supabase migration repair) is
// right only once each one's changes are checked to be there, so this never records anything
// itself. Not when the record has a migration the commit doesn't, or has none at all: recording
// is no answer to either.
export function unrecordedHint(databaseMigrations, repositoryMigrations, schemaMatches) {
  if (!Array.isArray(databaseMigrations) || !schemaMatches) return [];
  const files = repositoryMigrations.map(m => m.version);
  if (databaseMigrations.some(v => !files.includes(v))) return [];
  const unrecorded = files.filter(v => !databaseMigrations.includes(v));
  if (!unrecorded.length) return [];
  return [`The tables and columns already match this commit's migrations, so ${unrecorded.join(', ')} may have been run by hand without being recorded. Check that each one's changes are all there before recording it (\`supabase migration repair --status applied <version> --remote\`) rather than applying it again: docs/operations.md, Migrations run by hand.`];
}

// The restore applies the migrations from the checkout it runs in, so that checkout's migration
// files must be the ones the backup was made with, byte for byte (the manifest has the SHA-256 of
// each). Versions alone could match while a file was edited.
export function checkoutMigrationProblems(manifest, checkoutMigrations) {
  const id = m => `${m.version}_${m.name}.sql`;
  const sig = m => `${id(m)} ${m.sha256}`;
  const here = new Set(checkoutMigrations.map(sig));
  const there = new Set(manifest.source.repository_migrations.map(sig));
  const differ = [...new Set([...checkoutMigrations.filter(m => !there.has(sig(m))), ...manifest.source.repository_migrations.filter(m => !here.has(sig(m)))].map(id))].sort();
  if (!differ.length) return [];
  return [`This checkout's migrations aren't the ones the backup was made with (${differ.join(', ')}), so nothing was restored. Restore from a worktree at the backup's commit (${manifest.source.commit ?? 'see the manifest'}), after applying that worktree's migrations to the fresh project (docs/operations.md, Full Database Backup and Recovery).`];
}

// ---------------------------------------------------------------------------------------------
// The manifest.

const MIGRATION_FILE = /^(\d{14})_([a-z0-9_]+)\.sql$/;
export function migrationEntry(file, sha256) {
  const m = MIGRATION_FILE.exec(file);
  if (!m) fail(`${file} isn't named like a migration (<14 digits>_<name>.sql).`);
  return { version: m[1], name: m[2], sha256 };
}

export function buildManifest({ createdAt, commit, repositoryMigrations, db, plan, rows, pgDump, dump }) {
  return {
    format: FORMAT,
    format_version: FORMAT_VERSION,
    created_at: createdAt,
    source: {
      commit: commit ?? null,
      repository_migrations: repositoryMigrations,
      database_migrations: db.migrations,
      server_version: db.server.version,
      server_version_num: db.server.num,
    },
    tools: { pg_dump: pgDump },
    snapshot: 'repeatable read, read only; the rows were counted and dumped in one exported snapshot',
    scope: {
      tables: plan.tables.map(t => ({ ...t, rows: rows[key(t.schema, t.name)] })),
      sequences: plan.sequences,
      auth_excluded: plan.authExcluded,
      schemas_excluded: plan.schemasExcluded,
    },
    files: { [DUMP]: dump },
  };
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keysAre = (o, keys) => isObject(o) && Object.keys(o).sort().join() === [...keys].sort().join();
const TYPE = /^[\w .,()"[\]-]{1,128}$/;

// Every reason this isn't a manifest this version of the restore can use. Read from the archive,
// so nothing in it is trusted until this passes.
export function manifestProblems(m) {
  if (!isObject(m)) return ['The manifest isn\'t a JSON object.'];
  if (m.format !== FORMAT) return [`This isn't a Delve full database backup (format ${JSON.stringify(m.format)}).`];
  if (m.format_version !== FORMAT_VERSION) {
    return [`This backup is format version ${JSON.stringify(m.format_version)}; this restore reads version ${FORMAT_VERSION} only. Use the restore from the commit that made it.`];
  }
  const p = [];
  if (!keysAre(m, ['format', 'format_version', 'created_at', 'source', 'tools', 'snapshot', 'scope', 'files'])) p.push('The manifest has missing or unexpected fields.');
  if (typeof m.created_at !== 'string' || Number.isNaN(Date.parse(m.created_at)) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(m.created_at)) {
    p.push('The manifest\'s creation time isn\'t a UTC timestamp.');
  }
  const s = m.source;
  if (!keysAre(s, ['commit', 'repository_migrations', 'database_migrations', 'server_version', 'server_version_num'])) p.push('The manifest\'s source is malformed.');
  else {
    if (s.commit !== null && !/^[0-9a-f]{40}$/.test(s.commit)) p.push('The manifest\'s commit isn\'t a full commit SHA.');
    if (!Array.isArray(s.repository_migrations) || !s.repository_migrations.every(x => keysAre(x, ['version', 'name', 'sha256']) &&
      /^\d{14}$/.test(x.version) && /^[a-z0-9_]+$/.test(x.name) && HEX64.test(x.sha256))) p.push('The manifest\'s repository migrations are malformed.');
    if (s.database_migrations !== null && !(Array.isArray(s.database_migrations) && s.database_migrations.every(v => typeof v === 'string' && /^\d{1,20}$/.test(v)))) {
      p.push('The manifest\'s database migrations are malformed.');
    }
    if (typeof s.server_version !== 'string' || !Number.isInteger(s.server_version_num) || s.server_version_num < 150000) p.push('The manifest\'s server version is malformed.');
  }
  if (!keysAre(m.tools, ['pg_dump']) || typeof m.tools.pg_dump !== 'string') p.push('The manifest\'s tool versions are malformed.');
  if (typeof m.snapshot !== 'string') p.push('The manifest doesn\'t say how the snapshot was taken.');
  const sc = m.scope;
  if (!keysAre(sc, ['tables', 'sequences', 'auth_excluded', 'schemas_excluded'])) p.push('The manifest\'s scope is malformed.');
  else {
    const tables = Array.isArray(sc.tables) ? sc.tables : [];
    const seen = new Set();
    for (const t of tables) {
      const ok = keysAre(t, ['schema', 'name', 'columns', 'generated', 'rows']) && ['public', 'auth'].includes(t.schema) && NAME.test(t.name) &&
        Array.isArray(t.columns) && t.columns.length > 0 && t.columns.every(c => Array.isArray(c) && c.length === 2 && NAME.test(c[0]) && TYPE.test(c[1])) &&
        Array.isArray(t.generated) && t.generated.every(g => NAME.test(g)) && Number.isSafeInteger(t.rows) && t.rows >= 0;
      if (!ok) p.push('A table in the manifest is malformed.');
      else if (seen.has(key(t.schema, t.name))) p.push(`${t.schema}.${t.name} is listed twice in the manifest.`);
      seen.add(key(t.schema, t?.name));
    }
    const expected = [...PUBLIC_TABLES.map(n => `public.${n}`), ...AUTH_TABLES.map(n => `auth.${n}`)].sort();
    if ([...seen].sort().join() !== expected.join()) p.push('The manifest doesn\'t list exactly the tables this restore expects.');
    if (!Array.isArray(sc.sequences) || !sc.sequences.every(q => keysAre(q, ['schema', 'name', 'table', 'column']) && ['public', 'auth'].includes(q.schema) &&
      NAME.test(q.name) && seen.has(q.table) && NAME.test(q.column))) p.push('The manifest\'s sequences are malformed.');
    for (const list of [sc.auth_excluded, sc.schemas_excluded]) {
      if (!Array.isArray(list) || !list.every(n => typeof n === 'string' && /^[a-z_][a-z0-9_$-]{0,62}$/.test(n))) p.push('The manifest\'s exclusions are malformed.');
    }
  }
  if (!keysAre(m.files, [DUMP]) || !keysAre(m.files[DUMP], ['bytes', 'sha256']) || !Number.isSafeInteger(m.files[DUMP].bytes) ||
    m.files[DUMP].bytes <= 0 || !HEX64.test(m.files[DUMP].sha256)) p.push(`The manifest doesn't describe ${DUMP} (its size and SHA-256).`);
  return p;
}

// ---------------------------------------------------------------------------------------------
// The archive: a plain tar of the two files, gzipped. Written and read here, strictly, so nothing
// but those two regular files can come out of it (no folders, links, other names or paths).

const enc = new TextEncoder();
const dec = new TextDecoder();
const BLOCK = 512;

function octal(value, width) {
  const s = value.toString(8);
  if (s.length > width - 1) fail('A file is too large for the archive.');
  return s.padStart(width - 1, '0') + '\0';
}

export function packTar(files, mtime) {
  const parts = [];
  for (const { name, data } of files) {
    const h = new Uint8Array(BLOCK);
    const put = (text, at) => h.set(enc.encode(text), at);
    put(name, 0);
    put(octal(0o600, 8), 100);
    put(octal(0, 8), 108);
    put(octal(0, 8), 116);
    put(octal(data.length, 12), 124);
    put(octal(Math.floor(mtime / 1000), 12), 136);
    put('        ', 148);
    put('0', 156);
    put('ustar\0', 257);
    put('00', 263);
    const sum = h.reduce((a, b) => a + b, 0);
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    parts.push(h, data, new Uint8Array((BLOCK - (data.length % BLOCK)) % BLOCK));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  return concat(parts);
}

const field = (h, at, len) => {
  const end = h.subarray(at, at + len).indexOf(0);
  return dec.decode(h.subarray(at, end < 0 ? at + len : at + end));
};
const zero = b => b.every(x => x === 0);

// The archive's files by name. Throws on anything but exactly ARCHIVE_FILES as regular files.
export function unpackTar(bytes) {
  const files = new Map();
  let at = 0;
  for (;;) {
    if (at + BLOCK > bytes.length) fail('The archive is cut short.');
    const h = bytes.subarray(at, at + BLOCK);
    if (zero(h)) {
      if (!zero(bytes.subarray(at))) fail('The archive has data after its end.');
      break;
    }
    const stored = parseInt(field(h, 148, 8).trim(), 8);
    const sum = h.reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0);
    if (stored !== sum) fail('The archive is damaged (a header checksum doesn\'t match).');
    if (field(h, 257, 6) !== 'ustar' || field(h, 263, 2) !== '00') fail('The archive isn\'t a plain tar file.');
    const name = field(h, 0, 100);
    const type = String.fromCharCode(h[156]);
    if (field(h, 345, 155) !== '' || !ARCHIVE_FILES.includes(name)) fail(`The archive holds ${JSON.stringify(name)}, which a full backup never does.`);
    if (type !== '0' && type !== '\0') fail(`The archive's ${name} isn't a regular file.`);
    if (files.has(name)) fail(`The archive holds ${name} twice.`);
    const sizeText = field(h, 124, 12).trim();
    if (!/^[0-7]+$/.test(sizeText)) fail('The archive is damaged (a size isn\'t a number).');
    const size = parseInt(sizeText, 8);
    const start = at + BLOCK;
    if (start + size > bytes.length) fail('The archive is cut short.');
    files.set(name, bytes.slice(start, start + size));
    at = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  for (const name of ARCHIVE_FILES) if (!files.has(name)) fail(`The archive has no ${name}.`);
  return files;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
export const gzip = bytes => through(bytes, new CompressionStream('gzip'));
export async function gunzip(bytes) {
  try {
    return await through(bytes, new DecompressionStream('gzip'));
  } catch {
    fail('The archive is damaged or isn\'t gzipped.');
  }
}
export async function sha256(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

export function makeArchive(manifest, dump) {
  const text = enc.encode(JSON.stringify(manifest, null, 2) + '\n');
  return gzip(packTar([{ name: MANIFEST, data: text }, { name: DUMP, data: dump }], Date.parse(manifest.created_at)));
}

// The manifest and dump from an archive's bytes, each checked: the manifest is one this restore
// can read, and the dump is the one it describes, byte for byte.
export async function openArchive(bytes) {
  const files = unpackTar(await gunzip(bytes));
  let manifest;
  try {
    manifest = JSON.parse(dec.decode(files.get(MANIFEST)));
  } catch {
    fail('The archive\'s manifest isn\'t valid JSON.');
  }
  const problems = manifestProblems(manifest);
  if (problems.length) fail(`The archive's manifest can't be used: ${problems.join(' ')}`);
  const dump = files.get(DUMP);
  const want = manifest.files[DUMP];
  if (dump.length !== want.bytes || await sha256(dump) !== want.sha256) fail(`The archive's ${DUMP} doesn't match its manifest (size or SHA-256), so it is damaged.`);
  return { manifest, dump };
}

// ---------------------------------------------------------------------------------------------
// The dump's table of contents (`pg_restore --list`): only the rows of the manifest's tables and
// the values of its sequences, each once. Anything else (a table definition, a function, a schema,
// another table's rows) is refused, so a restore can only ever load data.

export function tocEntries(listText) {
  const entries = [];
  for (const line of listText.split('\n')) {
    if (!line.trim() || line.startsWith(';')) continue;
    const m = /^(\d+); (\d+) (\d+) (TABLE DATA|SEQUENCE SET) ([a-z_][a-z0-9_]*) ([a-z_][a-z0-9_]*) (\S+)$/.exec(line);
    entries.push(m ? { line, kind: m[4], schema: m[5], name: m[6] } : { line, kind: null });
  }
  return entries;
}

export function tocProblems(entries, manifest) {
  const p = [];
  const tables = new Set(manifest.scope.tables.map(t => key(t.schema, t.name)));
  const sequences = new Set(manifest.scope.sequences.map(s => key(s.schema, s.name)));
  const seen = new Set();
  for (const e of entries) {
    const want = e.kind === 'TABLE DATA' ? tables : e.kind === 'SEQUENCE SET' ? sequences : null;
    const id = `${e.kind} ${e.schema}.${e.name}`;
    if (!want || !want.has(key(e.schema, e.name))) p.push(`The dump holds something a full backup never does: ${e.kind ? id : e.line.slice(0, 120)}`);
    else if (seen.has(id)) p.push(`The dump holds ${id} twice.`);
    seen.add(id);
  }
  for (const t of tables) if (!seen.has(`TABLE DATA ${t}`)) p.push(`The dump has no rows for ${t}.`);
  for (const s of sequences) if (!seen.has(`SEQUENCE SET ${s}`)) p.push(`The dump has no value for the sequence ${s}.`);
  return p;
}

// The restore list for `pg_restore --use-list`: exactly the checked entries.
export const restoreList = entries => entries.map(e => e.line).join('\n') + '\n';

// The SQL pg_restore writes from that list, checked line by line before psql runs it: settings,
// the COPY of each manifest table's rows, and the value of each manifest sequence. Nothing else
// may run. COPY data lines (between `COPY … FROM stdin;` and `\.`) are rows, never commands.
// The settings pg_restore writes at the top of a data-only script, and nothing else: no role,
// search path or session_replication_role can be changed from inside the backup.
const SETTING = /^SET (?:statement_timeout|lock_timeout|idle_in_transaction_session_timeout|transaction_timeout|client_encoding|standard_conforming_strings|check_function_bodies|xmloption|client_min_messages|row_security|default_table_access_method) = (?:'[A-Za-z0-9_-]*'|[A-Za-z0-9_]+);$/;
const ALLOWED = [
  /^SELECT pg_catalog\.set_config\('search_path', '', false\);$/,
  /^\\(?:un)?restrict [A-Za-z0-9]+$/,
];
export function dataSqlProblems(sql, manifest) {
  const p = [];
  const tables = new Map(manifest.scope.tables.map(t => [key(t.schema, t.name), t]));
  const sequences = new Set(manifest.scope.sequences.map(s => key(s.schema, s.name)));
  const copied = new Set();
  let inCopy = false;
  for (const line of sql.split('\n')) {
    if (inCopy) {
      if (line === '\\.') inCopy = false;
      continue;
    }
    if (line === '' || line.startsWith('--') || SETTING.test(line) || ALLOWED.some(r => r.test(line))) continue;
    const copy = /^COPY ([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*) \(([^)]*)\) FROM stdin;$/.exec(line);
    if (copy) {
      const t = tables.get(key(copy[1], copy[2]));
      const cols = copy[3].split(', ').map(c => c.replace(/^"(.*)"$/, '$1'));
      if (!t) p.push(`The restore would load rows into ${copy[1]}.${copy[2]}, which isn't in the backup.`);
      else if (cols.join() !== t.columns.map(c => c[0]).join()) p.push(`The rows for ${copy[1]}.${copy[2]} don't have the manifest's columns.`);
      else if (copied.has(key(copy[1], copy[2]))) p.push(`The restore would load ${copy[1]}.${copy[2]} twice.`);
      copied.add(key(copy[1], copy[2]));
      inCopy = true;
      continue;
    }
    const seq = /^SELECT pg_catalog\.setval\('([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)', \d+, (?:true|false)\);$/.exec(line);
    if (seq && sequences.has(key(seq[1], seq[2]))) continue;
    p.push(`The restore SQL holds a statement a data restore never does: ${line.slice(0, 120)}`);
  }
  if (inCopy) p.push('The restore SQL ends inside a table\'s rows, so it is cut short.');
  for (const t of tables.keys()) if (!copied.has(t)) p.push(`The restore SQL has no rows for ${t}.`);
  return p;
}

// pg_restore 17 and later set transaction_timeout, which older servers don't know. Only the
// settings before the first rows are touched, never a row.
export function forServer(sql, serverNum) {
  if (serverNum >= 170000) return sql;
  const first = sql.indexOf('\nCOPY ');
  const head = first < 0 ? sql : sql.slice(0, first);
  return head.replace(/^SET transaction_timeout = 0;\n/m, '') + (first < 0 ? '' : sql.slice(first));
}

// ---------------------------------------------------------------------------------------------
// The destination.

// Everything the restore checks in the destination, read before anything is written.
export async function readDestination(q, manifest) {
  const db = await readDatabase(q);
  const tables = manifest.scope.tables;
  const privileges = {};
  for (const t of tables) {
    const name = `${t.schema}.${t.name}`;
    const { rows: [r] } = await q.query(`select to_regclass($1) is not null as present`, [name]);
    if (!r.present) continue;
    const { rows: [g] } = await q.query(
      `select has_table_privilege($1, 'select') as s, has_table_privilege($1, 'insert') as i, has_table_privilege($1, 'delete') as d,
              has_table_privilege($1, 'update') as u, has_table_privilege($1, 'truncate') as t`, [name]);
    privileges[name] = g;
  }
  // The restore sets each sequence (setval: UPDATE) and then checks it is past its rows (SELECT).
  // Where it may read one, its position now, so a failed restore can put it back: setval isn't
  // undone when a transaction rolls back.
  const sequencePrivileges = {};
  const sequenceState = {};
  for (const s of manifest.scope.sequences) {
    const name = `${s.schema}.${s.name}`;
    const { rows: [r] } = await q.query(`select to_regclass($1) is not null as present`, [name]);
    if (!r.present) {
      sequencePrivileges[name] = null;
      continue;
    }
    const { rows: [g] } = await q.query(`select has_sequence_privilege($1, 'select') as read, has_sequence_privilege($1, 'update') as set`, [name]);
    sequencePrivileges[name] = g;
    if (g.read) sequenceState[name] = (await q.query(`select last_value::text as last_value, is_called from ${qualified(s.schema, s.name)}`)).rows[0];
  }
  // Triggers that would still fire while the restore turns ordinary ones off (ENABLE ALWAYS or
  // ENABLE REPLICA): they could add or change rows mid-restore.
  const { rows: triggers } = await q.query(`select n.nspname as schema, c.relname as table, t.tgname as name
      from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
     where not t.tgisinternal and t.tgenabled in ('A', 'R') and n.nspname in ('public', 'auth') order by 1, 2, 3`);
  const occupied = [];
  for (const t of tables) {
    const name = `${t.schema}.${t.name}`;
    if (!privileges[name]?.s) continue;
    if (t.schema === 'public' && FILLED_BY_MIGRATIONS.includes(t.name)) continue;
    const { rows: [r] } = await q.query(`select exists (select 1 from ${qualified(t.schema, t.name)}) as used`);
    if (r.used) occupied.push(name);
  }
  // Row-level security would hide or refuse rows unless the user owns the table or bypasses it.
  const { rows: rls } = await q.query(`select n.nspname as schema, c.relname as table from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('public', 'auth') and c.relrowsecurity and not pg_has_role(c.relowner, 'usage')
       and not (select rolbypassrls from pg_roles where rolname = current_user)`);
  const blockedByRls = rls.map(r => `${r.schema}.${r.table}`).filter(n => tables.some(t => `${t.schema}.${t.name}` === n));
  let replica = true;
  try {
    await q.transaction(async tx => {
      await tx.query('set local session_replication_role = replica');
      throw new Error('rollback');
    });
  } catch (e) {
    replica = e.message === 'rollback';
  }
  return { ...db, privileges, sequencePrivileges, sequenceState, triggers, occupied, replica, blockedByRls };
}

// Every reason the destination can't take this backup. Empty means it can.
export function destinationProblems(dest, manifest) {
  const p = [];
  const srcMajor = Math.floor(manifest.source.server_version_num / 10000);
  const dstMajor = Math.floor(dest.server.num / 10000);
  if (dstMajor < srcMajor) p.push(`The destination runs PostgreSQL ${dest.server.version}, older than the backup's ${manifest.source.server_version}.`);
  if (dest.occupied.length) {
    p.push(`The destination already holds data (${dest.occupied.join(', ')}). A full backup only goes into a fresh project with nothing but its migrations.`);
  }
  // The same migrations as the database the backup came from.
  const want = manifest.source.database_migrations;
  if (want) {
    if (!dest.migrations) p.push('The destination has no record of its migrations (supabase_migrations.schema_migrations); apply them with the Supabase CLI.');
    else {
      const missing = want.filter(v => !dest.migrations.includes(v));
      const extra = dest.migrations.filter(v => !want.includes(v));
      if (missing.length || extra.length) {
        p.push(`The destination's migrations don't match the backup's${missing.length ? `; missing ${missing.join(', ')}` : ''}${extra.length ? `; not in the backup ${extra.join(', ')}` : ''}. Check out the backup's commit (${manifest.source.commit ?? 'see the manifest'}) and apply its migrations to a fresh project.`);
      }
    }
  }
  const cols = (schema, table) => dest.columns.filter(c => c.schema === schema && c.table === table);
  const hasTable = new Set(dest.tables.map(t => key(t.schema, t.name)));
  // public: exactly the same tables and columns, which the migrations make.
  const publicHere = dest.tables.filter(t => t.schema === 'public').map(t => t.name).sort();
  const publicThere = manifest.scope.tables.filter(t => t.schema === 'public').map(t => t.name).sort();
  if (publicHere.join() !== publicThere.join()) p.push('The destination\'s tables aren\'t the backup\'s; apply the migrations of the backup\'s commit to a fresh project.');
  for (const t of manifest.scope.tables) {
    const name = `${t.schema}.${t.name}`;
    if (!hasTable.has(name)) {
      if (t.schema === 'auth') p.push(`The destination has no ${name}: its Supabase Auth schema isn't compatible with the backup.`);
      continue;
    }
    const here = cols(t.schema, t.name);
    const stored = here.filter(c => !c.generated);
    if (t.schema === 'public') {
      const same = JSON.stringify(stored.map(c => [c.name, c.type]).sort()) === JSON.stringify([...t.columns].sort()) &&
        JSON.stringify(here.filter(c => c.generated).map(c => c.name).sort()) === JSON.stringify([...t.generated].sort());
      if (!same) p.push(`${name} doesn't have the backup's columns; apply the migrations of the backup's commit.`);
    } else {
      for (const [col, type] of t.columns) {
        const c = here.find(x => x.name === col);
        if (!c || c.generated) p.push(`The destination's ${name} has no ${col} column: its Supabase Auth schema isn't compatible with the backup.`);
        else if (c.type !== type) p.push(`The destination's ${name}.${col} is ${c.type}, the backup's ${type}: its Supabase Auth schema isn't compatible with the backup.`);
      }
      for (const c of stored) {
        if (!t.columns.some(([n]) => n === c.name) && c.not_null && !c.has_default && !c.identity) {
          p.push(`The destination's ${name}.${c.name} must be filled, and the backup has no values for it: its Supabase Auth schema isn't compatible with the backup.`);
        }
      }
    }
    const g = dest.privileges[name];
    if (g && !(g.s && g.i && (g.u || g.d || g.t))) p.push(`The destination's user can't read, add and lock rows in ${name}.`);
    if (g && FILLED_BY_MIGRATIONS.includes(t.name) && t.schema === 'public' && !g.d) p.push(`The destination's user can't replace the migrations' rows in ${name}.`);
    if (!g) p.push(`The destination's user can't see ${name}.`);
  }
  for (const s of manifest.scope.sequences) {
    const g = dest.sequencePrivileges[`${s.schema}.${s.name}`];
    if (!g) p.push(`The destination has no sequence ${s.schema}.${s.name}.`);
    else {
      if (!g.set) p.push(`The destination's user can't set the sequence ${s.schema}.${s.name}.`);
      if (!g.read) p.push(`The destination's user can't read the sequence ${s.schema}.${s.name}, which the restore checks before it commits.`);
    }
  }
  const restored = new Set(manifest.scope.tables.map(t => `${t.schema}.${t.name}`));
  for (const t of dest.triggers) {
    if (restored.has(`${t.schema}.${t.table}`)) p.push(`The trigger ${t.name} on ${t.schema}.${t.table} would fire during the restore (ENABLE ALWAYS or REPLICA).`);
  }
  if (!dest.replica) p.push('The destination\'s user can\'t turn triggers off for the restore (session_replication_role).');
  for (const name of dest.blockedByRls) p.push(`Row-level security on ${name} would block the restore: connect as the project's postgres user.`);
  return p;
}

// ---------------------------------------------------------------------------------------------
// The restore itself: one psql script, run in a single transaction, so it all happens or none of it.

// The links into or out of the restored tables, as queries that find rows whose target is missing.
export function linkChecks(links, manifest) {
  const restored = new Set(manifest.scope.tables.map(t => key(t.schema, t.name)));
  return links.filter(l => restored.has(key(l.schema, l.table)) || restored.has(key(l.ref_schema, l.ref_table))).map(l => ({
    name: `${l.schema}.${l.table} -> ${l.ref_schema}.${l.ref_table} (${l.name})`,
    sql: `select exists (select 1 from ${qualified(l.schema, l.table)} c where ${l.columns.map(c => `c.${ident(c)} is not null`).join(' and ')}
      and not exists (select 1 from ${qualified(l.ref_schema, l.ref_table)} p where ${l.columns.map((c, i) => `p.${ident(l.ref_columns[i])} = c.${ident(c)}`).join(' and ')}))`,
  }));
}

// A sequence's next value must come after every restored id, or the next insert would collide.
export function sequenceChecks(manifest) {
  return manifest.scope.sequences.map(s => {
    const [ts, tn] = s.table.split('.');
    return {
      name: `${s.schema}.${s.name}`,
      sql: `select coalesce((select max(${ident(s.column)})::numeric from ${qualified(ts, tn)}), 0) <=
        (select case when is_called then last_value else last_value - 1 end::numeric from ${qualified(s.schema, s.name)})`,
    };
  });
}

const literal = text => `'${String(text).replaceAll("'", "''")}'`;

// dataFile is read relative to the script's own folder (\ir), so the path never holds anything
// psql could misread.
export function restoreScript({ manifest, links, dataFile = 'data.sql' }) {
  if (!/^[\w.-]+$/.test(dataFile)) fail('The restore SQL must be a plain file name beside the script.');
  const tables = manifest.scope.tables;
  const all = tables.map(t => qualified(t.schema, t.name)).join(', ');
  const mustBeEmpty = tables.filter(t => !(t.schema === 'public' && FILLED_BY_MIGRATIONS.includes(t.name)));
  const lines = [
    '\\set ON_ERROR_STOP on',
    // Errors name what failed, never a row's values or a token.
    '\\set VERBOSITY terse',
    '\\set SHOW_CONTEXT never',
    `set local lock_timeout = '30s';`,
    `set local idle_in_transaction_session_timeout = 0;`,
    // Nothing else writes to these tables until the restore is done.
    `lock table ${all} in exclusive mode;`,
    'do $restore$ begin',
    ...mustBeEmpty.map(t => `  if exists (select 1 from ${qualified(t.schema, t.name)}) then raise exception 'delve-restore: the destination already holds data (${t.schema}.${t.name})'; end if;`),
    'end $restore$;',
    // Ordinary triggers (Delve's new-account trigger, foreign-key checks) stay off until the end
    // of this transaction only; every link is checked below instead, before anything is kept.
    'set local session_replication_role = replica;',
    // The rows the migrations add (categories, default settings) give way to the backup's.
    ...FILLED_BY_MIGRATIONS.map(t => `delete from ${qualified('public', t)};`),
    `\\ir ${dataFile}`,
    'do $restore$ declare n bigint; begin',
  ];
  for (const t of tables) {
    lines.push(`  select count(*) into n from ${qualified(t.schema, t.name)};`,
      `  if n <> ${t.rows} then raise exception 'delve-restore: ${t.schema}.${t.name} has % rows after the restore; the backup has ${t.rows}', n; end if;`);
  }
  for (const c of linkChecks(links, manifest)) {
    lines.push(`  if (${c.sql.replace(/\s+/g, ' ')}) then raise exception 'delve-restore: a link is broken: %', ${literal(c.name)}; end if;`);
  }
  for (const c of sequenceChecks(manifest)) {
    lines.push(`  if not (${c.sql.replace(/\s+/g, ' ')}) then raise exception 'delve-restore: the sequence % is behind its rows', ${literal(c.name)}; end if;`);
  }
  lines.push('end $restore$;', '');
  return lines.join('\n');
}

// The sequences a failed restore moved (setval isn't undone by a rollback), with the positions
// they had before it: what to put back.
export function sequenceResets(before, after) {
  return Object.entries(before)
    .filter(([name, was]) => after[name] && (after[name].last_value !== was.last_value || after[name].is_called !== was.is_called))
    .map(([name, was]) => ({ name, last_value: was.last_value, is_called: was.is_called }));
}

// Reads the restored database back, after the restore's transaction has committed: what the
// report shows.
export async function verifyRestore(q, manifest, links) {
  const tables = [];
  for (const t of manifest.scope.tables) {
    const { rows: [r] } = await q.query(`select count(*)::bigint as n from ${qualified(t.schema, t.name)}`);
    tables.push({ table: `${t.schema}.${t.name}`, expected: t.rows, restored: Number(r.n) });
  }
  const broken = [];
  for (const c of linkChecks(links, manifest)) if ((await q.query(c.sql)).rows[0].exists) broken.push(c.name);
  const behind = [];
  for (const c of sequenceChecks(manifest)) if (!Object.values((await q.query(c.sql)).rows[0])[0]) behind.push(c.name);
  // Triggers need no check here: the restore turned them off with `set local`, for its own
  // transaction in its own psql session, which has ended.
  return {
    tables,
    links: linkChecks(links, manifest).length,
    broken,
    sequences: manifest.scope.sequences.length,
    behind,
    ok: tables.every(t => t.expected === t.restored) && !broken.length && !behind.length,
  };
}
