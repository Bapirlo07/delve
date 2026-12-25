// Runs the full database backup and restore (engine/full-backup.js decides what is in them and
// checks every part). Used by tools/full-database-backup.mjs, tools/full-database-restore.mjs and
// the tests.
//
// PostgreSQL's own tools do the reading and writing: pg_dump (one snapshot, the rows only),
// pg_restore (to list and unpack the dump) and psql (one transaction). They get the database's
// address through their environment, never on their command line, and nothing else from the
// caller's environment: a PGHOST or PGSERVICE left set in a shell can't send them elsewhere.
// Nothing here prints an address, a password, a row or a key.

import postgres from 'npm:postgres@4.2.0';
import { postgresOptions } from '../engine/db.js';
import {
  ARCHIVE, AUTH_EXCLUDED, AUTH_EXCLUDED_OTHER, buildManifest, checkoutMigrationProblems, countRows, dataSqlProblems, destinationProblems, DUMP,
  dumpArgs, forServer, FullBackupError, makeArchive, migrationEntry, migrationProblems, NOT_BACKED_UP, openArchive, planBackup, readDatabase,
  readDestination, restoreList, restoreScript, schemaProblems, sequenceResets, sha256, tocEntries, tocProblems, unrecordedHint, verifyRestore,
} from '../engine/full-backup.js';
import { projectRefOf, restoreTargetProblem } from './restore-target.js';

const HEADER = 'age-encryption.org/v1';
const text = bytes => new TextDecoder().decode(bytes);
const fail = message => {
  throw new FullBackupError(message);
};

// ---------------------------------------------------------------------------------------------
// Addresses.

// An address as a URL. Every address is read here first: the URL parser's own error quotes the
// whole of what it was given, password included, and so would whatever printed it.
function readAddress(url) {
  let u;
  try {
    u = new URL(String(url).trim());
    for (const part of [u.username, u.password, u.pathname]) decodeURIComponent(part);
  } catch {
    fail('The database address must be a postgresql:// address, and this one can\'t be read (it isn\'t shown here). Copy it again, and write # / ? @ and % in the password as %23 %2F %3F %40 and %25.');
  }
  if (!/^postgres(?:ql)?:$/.test(u.protocol) || !u.hostname) fail('The database address must be a postgresql:// address with a host.');
  return u;
}

// A Supabase transaction-mode pooler address (port 6543) can't hold the one session pg_dump
// needs; the same pooler answers in session mode on port 5432, with the same user and password.
export function sessionModeUrl(url) {
  const u = readAddress(url);
  if (/\.pooler\.supabase\.com$/i.test(u.hostname) && u.port === '6543') {
    u.port = '5432';
    return { url: u.href, switched: true };
  }
  return { url, switched: false };
}

const QUERY_PARAMS = { sslmode: 'PGSSLMODE', sslrootcert: 'PGSSLROOTCERT', options: 'PGOPTIONS', connect_timeout: 'PGCONNECT_TIMEOUT', application_name: 'PGAPPNAME' };
// Settings some clients add to an address that mean nothing to libpq (Prisma's, Supabase's).
const CLIENT_ONLY = ['pgbouncer', 'connection_limit', 'pool_timeout', 'statement_cache_size', 'supa'];

// The libpq environment for an address (postgres:// or postgresql://), and what may be shown of
// it: a Supabase project's ref, or else its host and database, never the user or password.
export function libpqEnv(url) {
  const u = readAddress(url);
  const env = {
    PGHOST: u.hostname.replace(/^\[(.*)\]$/, '$1'),
    PGPORT: u.port || '5432',
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres',
    PGUSER: decodeURIComponent(u.username) || 'postgres',
    PGCONNECT_TIMEOUT: '15',
    PGAPPNAME: 'delve-full-backup',
  };
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  for (const [k, v] of u.searchParams) {
    if (CLIENT_ONLY.includes(k)) continue;
    if (!QUERY_PARAMS[k]) fail(`The database address has a setting this tool doesn't know (${k}), so it wasn't used.`);
    env[QUERY_PARAMS[k]] = v;
  }
  if (!env.PGSSLMODE && /\.supabase\.(co|com)$/i.test(env.PGHOST)) env.PGSSLMODE = 'require';
  const ref = projectRefOf(u.href);
  return { env, shown: ref ? `Supabase project ${ref}` : `${env.PGHOST}:${env.PGPORT}/${env.PGDATABASE}` };
}

// Hides the address's parts in a message: the password, and the user, host and database, except
// the default name `postgres`, which says nothing about the address and is part of many messages
// (postgresql://, "connect as the postgres user").
export function hideAddress(message, env = {}) {
  let out = message;
  const parts = [env.PGPASSWORD, ...[env.PGUSER, env.PGHOST, env.PGDATABASE].filter(v => v !== 'postgres')];
  for (const v of parts.filter(v => v && v.length >= 3)) out = out.split(v).join('<…>');
  return out;
}

// What a command prints for an error: the tool's own messages as they are, any other after `what`,
// with the address's parts hidden. An address that can't be read can't be hidden, so then an error
// that isn't the tool's own isn't shown at all.
export function shownError(e, url, what) {
  const own = e instanceof FullBackupError;
  const message = own ? e.message : `${what}: ${e?.message ?? e}`;
  if (!url?.trim()) return message;
  let env;
  try {
    env = libpqEnv(url).env;
  } catch {
    return own ? message : `${what}, and the database address can't be read, so the error isn't shown here in case it quotes it.`;
  }
  return hideAddress(message, env);
}

// Hides the address's parts in a tool's error output, and any value an error quotes from a row
// (PostgreSQL quotes the bad value in type errors; constraint and table names stay).
export function redact(output, env = {}) {
  let out = hideAddress(output, env);
  out = out.replace(/(for type [\w ".]+?|for encoding "[\w-]+"|too long for type [\w ()]+?): .*$/gm, '$1: <value hidden>');
  return out.trim();
}

// Why the full restore may not write to this address, or null if it may. Everything the question
// bank's restore refuses (tools/restore-target.js: no address, SUPABASE_DB_URL's database, the live
// project however it is written), and also: anything but a postgresql:// address with settings
// this tool knows, SUPABASE_DB_URL's database reached as another user or through another port, and
// any address at all when js/config.js doesn't say which project is the live one (liveRef).
export function fullRestoreTargetProblem({ restoreUrl, liveUrl, liveRef }) {
  const problem = restoreTargetProblem({ restoreUrl, liveUrl, liveRef });
  if (problem) return problem;
  let target;
  try {
    target = libpqEnv(restoreUrl).env;
  } catch (e) {
    return `RESTORE_DB_URL: ${e.message}`;
  }
  if (liveUrl?.trim()) {
    let live = null;
    try {
      live = libpqEnv(sessionModeUrl(liveUrl.trim()).url).env;
    } catch { /* not an address libpq could use either */ }
    // A shared Supabase pooler serves every project: there, the user names the project.
    if (live && live.PGHOST.toLowerCase() === target.PGHOST.toLowerCase() && live.PGDATABASE === target.PGDATABASE &&
      !/\.pooler\.supabase\.com$/i.test(target.PGHOST)) {
      return 'RESTORE_DB_URL is the same database as SUPABASE_DB_URL, the live one. Restore into a fresh scratch project.';
    }
  }
  if (!liveRef) {
    return 'js/config.js doesn\'t say which Supabase project is the live one (supabaseUrl), so RESTORE_DB_URL can\'t be checked against it. ' +
      'Run the restore from a whole worktree at the backup\'s commit. Nothing was restored.';
  }
  return null;
}

export function connect(url) {
  // Supabase takes only encrypted connections; libpqEnv asks the same of pg_dump and psql.
  const u = new URL(url);
  const ssl = !u.searchParams.has('sslmode') && /\.supabase\.(co|com)$/i.test(u.hostname) ? { ssl: 'require' } : {};
  const sql = postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {}, connect_timeout: 15, ...ssl }));
  const wrap = s => ({
    query: async (q, params = []) => {
      const r = await s.unsafe(q, params);
      return { rows: [...r] };
    },
  });
  return { ...wrap(sql), sql, wrap, transaction: fn => sql.begin(tx => fn(wrap(tx))), close: () => sql.end({ timeout: 5 }) };
}

// ---------------------------------------------------------------------------------------------
// Programs.

export async function run(cmd, args, { env = {}, cwd, stdout = 'piped' } = {}) {
  try {
    const r = await new Deno.Command(cmd, {
      args,
      cwd,
      clearEnv: true,
      env: { PATH: Deno.env.get('PATH') ?? '/usr/bin:/bin', LC_ALL: 'C', ...env },
      stdout,
      stderr: 'piped',
    }).output();
    return { code: r.code, out: r.stdout ? text(r.stdout) : '', err: text(r.stderr) };
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) fail(`${cmd} isn't installed or isn't on PATH. See docs/operations.md, Full Database Backup and Recovery, for the tools to install.`);
    throw e;
  }
}

export async function pgToolVersion(cmd) {
  const r = await run(cmd, ['--version']);
  const m = /\(PostgreSQL\) (\d+)(?:\.(\d+))?/.exec(r.out);
  if (r.code !== 0 || !m) fail(`${cmd} didn't report its version.`);
  return { text: r.out.trim(), major: Number(m[1]) };
}

// ---------------------------------------------------------------------------------------------
// The checkout.

export const repoRoot = async () => await Deno.realPath(decodeURIComponent(new URL('../', import.meta.url).pathname));

export async function repositoryMigrations(root) {
  const dir = `${root}/supabase/migrations`;
  const names = [];
  for await (const e of Deno.readDir(dir)) if (e.isFile && e.name.endsWith('.sql')) names.push(e.name);
  const out = [];
  for (const name of names.sort()) out.push(migrationEntry(name, await sha256(await Deno.readFile(`${dir}/${name}`))));
  return out;
}

export async function commitOf(root) {
  const sha = Deno.env.get('GITHUB_SHA');
  if (sha && /^[0-9a-f]{40}$/.test(sha)) return sha;
  const r = await run('git', ['-C', root, 'rev-parse', 'HEAD']).catch(() => ({ code: 1 }));
  return r.code === 0 && /^[0-9a-f]{40}$/.test(r.out.trim()) ? r.out.trim() : null;
}

const inside = (root, path) => path === root || path.startsWith(root + '/');
async function absolute(path) {
  const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) || '/' : '.';
  const real = await Deno.realPath(parent).catch(() => fail(`The folder ${parent} doesn't exist.`));
  return `${real}/${path.slice(path.lastIndexOf('/') + 1)}`;
}
// Readable backups may be written in the checkout only where git ignores them (backups/).
async function ignoredByGit(root, path) {
  const rel = path.slice(root.length + 1);
  const ignored = await run('git', ['-C', root, 'check-ignore', '-q', '--', rel]).catch(() => ({ code: 1 }));
  const tracked = await run('git', ['-C', root, 'ls-files', '--error-unmatch', '--', rel]).catch(() => ({ code: 1 }));
  return ignored.code === 0 && tracked.code !== 0;
}
const exists = path => Deno.lstat(path).then(() => true, () => false);

// ---------------------------------------------------------------------------------------------
// Backing up.

// The database's structure as this checkout's migrations make it, in an in-memory database
// (tools/local-db.js, which the tests and local tools use too). Loaded only when a backup is made.
export async function expectedSchema() {
  const { createLocalDb } = await import('./local-db.js');
  const local = await createLocalDb();
  try {
    return await readDatabase(local);
  } finally {
    await local.close();
  }
}

// Makes the archive at `out` from the database at `url`. Everything is read in one repeatable-
// read, read-only transaction whose snapshot pg_dump then uses, so the manifest's counts, the
// checks and the dump all describe the same moment. afterSnapshot (tests only) runs once the
// snapshot is taken and before pg_dump starts.
export async function makeFullBackup({ url, out, root, log = console.log, afterSnapshot = null }) {
  if (!url?.trim()) fail('SUPABASE_DB_URL is not set; nothing to back up.');
  if (!out || !out.endsWith('.tar.gz')) fail(`Usage: deno task full-backup --out <folder>/${ARCHIVE}`);
  out = await absolute(out);
  if (inside(root, out) && !await ignoredByGit(root, out)) fail(`${out} is inside the checkout where git doesn't ignore it; write the readable archive outside it or under backups/.`);
  if (await exists(out)) fail(`${out} already exists.`);
  const session = sessionModeUrl(url.trim());
  if (session.switched) log('The database address is the pooler\'s transaction mode; the backup uses its session mode (port 5432), which pg_dump needs.');
  const { env, shown } = libpqEnv(session.url);
  const dumpTool = await pgToolVersion('pg_dump');
  await pgToolVersion('pg_restore');
  const repositoryMigrationsList = await repositoryMigrations(root);
  const commit = await commitOf(root);
  // What this checkout's migrations make, built before the snapshot is taken so it isn't held open
  // any longer.
  const expected = await expectedSchema();

  const parent = out.slice(0, out.lastIndexOf('/'));
  const work = await Deno.makeTempDir({ dir: parent, prefix: '.delve-full-backup-' });
  await Deno.chmod(work, 0o700);
  const dumpFile = `${work}/${DUMP}`;
  const db = connect(session.url);
  try {
    log(`Backing up ${shown}.`);
    const result = await db.sql.begin('isolation level repeatable read read only', async tx => {
      const q = db.wrap(tx);
      await q.query('set local idle_in_transaction_session_timeout = 0');
      await q.query('set local statement_timeout = 0');
      // A table row-level security would hide rows from is an error, never a short count.
      await q.query('set local row_security = off');
      const { rows: [{ snapshot, at }] } = await q.query(
        `select pg_export_snapshot() as snapshot, to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`);
      const source = await readDatabase(q);
      if (Math.floor(source.server.num / 10000) > dumpTool.major) {
        fail(`The database runs PostgreSQL ${source.server.version}, newer than this pg_dump (${dumpTool.text}); install pg_dump ${Math.floor(source.server.num / 10000)} or later.`);
      }
      const plan = planBackup(source);
      const migrations = migrationProblems(source.migrations, repositoryMigrationsList);
      const shape = schemaProblems(source, expected);
      const problems = [...plan.problems, ...migrations, ...shape, ...unrecordedHint(source.migrations, repositoryMigrationsList, !shape.length)];
      if (problems.length) fail(problems.join('\n'));
      const counted = await countRows(q, plan);
      if (counted.problems.length) fail(counted.problems.join('\n'));
      if (afterSnapshot) await afterSnapshot();
      const r = await run('pg_dump', dumpArgs(plan, { snapshot, file: dumpFile }), { env });
      if (r.code !== 0) fail(`pg_dump failed, so no backup was made: ${redact(r.err, env)}`);
      return { source, plan, rows: counted.rows, at };
    });
    await Deno.chmod(dumpFile, 0o600);
    const dump = await Deno.readFile(dumpFile);
    const manifest = buildManifest({
      createdAt: result.at,
      commit,
      repositoryMigrations: repositoryMigrationsList,
      db: result.source,
      plan: result.plan,
      rows: result.rows,
      pgDump: dumpTool.text,
      dump: { bytes: dump.length, sha256: await sha256(dump) },
    });
    // The dump must hold exactly the planned rows, checked the way the restore will.
    const listed = await run('pg_restore', ['--list', dumpFile]);
    if (listed.code !== 0) fail(`pg_restore couldn't read the new dump: ${listed.err.trim()}`);
    const toc = tocProblems(tocEntries(listed.out), manifest);
    if (toc.length) fail(toc.join('\n'));
    const archive = await makeArchive(manifest, dump);
    await openArchive(archive);
    const partial = `${out}.partial-${Deno.pid}`;
    await Deno.writeFile(partial, archive, { mode: 0o600, createNew: true });
    await Deno.rename(partial, out);
    log(`Backup written: ${manifest.scope.tables.length} tables, ${manifest.scope.sequences.length} sequences, PostgreSQL ${manifest.source.server_version}, ${dumpTool.text}.`);
    for (const t of manifest.scope.tables) log(`  ${t.schema}.${t.name}: ${t.rows}`);
    return manifest;
  } finally {
    await db.close().catch(() => {});
    await Deno.remove(work, { recursive: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------
// Restoring.

export const RESTORE_DIR = 'backups/restore';

// Decrypts, checks and restores a backup into the database at RESTORE_DB_URL. Stops before
// writing anything if the archive, the dump or the destination isn't right. With check, it stops
// after the checks (nothing is written). Every readable file it makes is inside one folder under
// backups/restore/ (ignored by git), removed when it ends, however it ends.
export async function restoreFullBackup({ file, identity, restoreUrl, liveUrl, liveRef, root, check = false, log = console.log, reportFile = null }) {
  if (!file?.endsWith('.age') || !identity) fail('Usage: deno task full-restore <delve-full-database.tar.gz.age> <private key file> [--check]');
  const problem = fullRestoreTargetProblem({ restoreUrl, liveUrl, liveRef });
  if (problem) fail(problem);
  // The restore is one long session too: a transaction-mode pooler address goes through session mode.
  const target = sessionModeUrl(restoreUrl.trim());
  if (target.switched) log('RESTORE_DB_URL is the pooler\'s transaction mode; the restore uses its session mode (port 5432).');
  const { env, shown } = libpqEnv(target.url);

  // Stage 1: the archive.
  const head = await Deno.open(file).then(async f => {
    const buf = new Uint8Array(HEADER.length);
    const n = await f.read(buf);
    f.close();
    return text(buf.subarray(0, n ?? 0));
  }, () => fail(`Can't read ${file}.`));
  if (head !== HEADER) fail(`${file} isn't age-encrypted, so nothing was restored.`);
  const key = await Deno.realPath(identity).catch(() => fail(`Can't find the key file ${identity}.`));
  if (inside(root, key)) fail('The private key file is inside the repository folder. Move it outside (your home folder, for example) and never commit it. Nothing was restored.');
  const restoreDir = `${root}/${RESTORE_DIR}`;
  if (!await ignoredByGit(root, `${restoreDir}/x`)) fail(`git doesn't ignore ${RESTORE_DIR}/, so the readable backup could be committed. Check that .gitignore still has backups/. Nothing was restored.`);
  await Deno.mkdir(restoreDir, { recursive: true, mode: 0o700 });
  const work = await Deno.makeTempDir({ dir: restoreDir, prefix: 'full-restore-' });
  await Deno.chmod(work, 0o700);
  const db = { conn: null };
  try {
    const archiveFile = `${work}/${ARCHIVE}`;
    const dec = await run('age', ['--decrypt', '--identity', key, '--output', archiveFile, file]);
    if (dec.code !== 0) fail(`Decryption failed, so nothing was restored: ${dec.err.trim()}`);
    await Deno.chmod(archiveFile, 0o600);
    const { manifest, dump } = await openArchive(await Deno.readFile(archiveFile));
    await Deno.remove(archiveFile);
    const checkout = checkoutMigrationProblems(manifest, await repositoryMigrations(root));
    if (checkout.length) fail(checkout.join('\n'));
    const made = Number(/\(PostgreSQL\) (\d+)/.exec(manifest.tools.pg_dump)?.[1]);
    for (const tool of ['pg_restore', 'psql']) {
      const v = await pgToolVersion(tool);
      if (made && v.major < made) fail(`The backup was made with ${manifest.tools.pg_dump}; this ${tool} is ${v.text}. Install PostgreSQL ${made} or later's client tools. Nothing was restored.`);
    }
    const dumpFile = `${work}/${DUMP}`;
    await Deno.writeFile(dumpFile, dump, { mode: 0o600 });
    const listed = await run('pg_restore', ['--list', dumpFile]);
    if (listed.code !== 0) fail(`pg_restore can't read the backup's dump: ${listed.err.trim()}`);
    const entries = tocEntries(listed.out);
    const toc = tocProblems(entries, manifest);
    if (toc.length) fail(`The backup's dump holds more or less than its manifest says, so nothing was restored:\n${toc.join('\n')}`);
    await Deno.writeTextFile(`${work}/restore.list`, restoreList(entries), { mode: 0o600 });
    const unpacked = await run('pg_restore', ['--data-only', '--no-owner', '--no-privileges', '--exit-on-error', `--use-list=${work}/restore.list`, `--file=${work}/data.sql`, dumpFile]);
    if (unpacked.code !== 0) fail(`pg_restore couldn't unpack the dump: ${redact(unpacked.err)}`);
    await Deno.chmod(`${work}/data.sql`, 0o600);
    await Deno.remove(dumpFile);
    let sql = await Deno.readTextFile(`${work}/data.sql`);
    const sqlProblems = dataSqlProblems(sql, manifest);
    if (sqlProblems.length) fail(`The restore SQL holds something it shouldn't, so nothing was restored:\n${sqlProblems.join('\n')}`);
    log(`Backup from ${manifest.created_at} (commit ${manifest.source.commit ?? 'unknown'}, PostgreSQL ${manifest.source.server_version}) checked: ${manifest.scope.tables.length} tables, ${manifest.scope.sequences.length} sequences.`);

    // Stage 2: the destination, read only.
    db.conn = connect(target.url);
    const dest = await readDestination(db.conn, manifest);
    const problems = destinationProblems(dest, manifest);
    if (problems.length) fail(`${shown} can't take this backup, so nothing was restored:\n${problems.join('\n')}`);
    if (check) {
      log(`${shown} can take this backup. Nothing was written (--check).`);
      return { checked: true, manifest };
    }

    // Stage 3: one transaction.
    sql = forServer(sql, dest.server.num);
    await Deno.writeTextFile(`${work}/data.sql`, sql, { mode: 0o600 });
    await Deno.writeTextFile(`${work}/restore.sql`, restoreScript({ manifest, links: dest.links }), { mode: 0o600 });
    log(`Restoring into ${shown} in one transaction…`);
    const r = await run('psql', ['-X', '-q', '--no-psqlrc', '--single-transaction', '--output=/dev/null', '--file=restore.sql'], { env, cwd: work });
    if (r.code !== 0) fail(`The restore failed, so nothing was kept: ${redact(r.err, env)}${await afterFailure(db.conn, manifest, dest)}`);

    // Stage 4: read it back.
    const v = await verifyRestore(db.conn, manifest, dest.links);
    const report = {
      status: v.ok ? 'restored and verified' : 'restored, but verification failed',
      backup_created_at: manifest.created_at,
      source_commit: manifest.source.commit,
      source_postgres: manifest.source.server_version,
      target: shown,
      target_postgres: dest.server.version,
      tables: v.tables,
      auth_rows: v.tables.filter(t => t.table.startsWith('auth.')).reduce((n, t) => n + t.restored, 0),
      links_checked: v.links,
      broken_links: v.broken,
      sequences_checked: v.sequences,
      sequences_behind: v.behind,
      not_restored: {
        auth_tables: Object.fromEntries(manifest.scope.auth_excluded.map(t => [t, AUTH_EXCLUDED[t] ?? AUTH_EXCLUDED_OTHER])),
        schemas: manifest.scope.schemas_excluded,
        never_in_the_backup: NOT_BACKED_UP,
      },
    };
    log(formatReport(report));
    if (reportFile) await Deno.writeTextFile(reportFile, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    if (!v.ok) fail('The restored data doesn\'t match the backup (see the report above).');
    return report;
  } finally {
    await db.conn?.close().catch(() => {});
    await Deno.remove(work, { recursive: true }).catch(() => {});
  }
}

// After a failed restore: the transaction was rolled back, but the sequences it set (setval isn't
// transactional) are put back where they were, and only then is the destination called unchanged.
async function afterFailure(conn, manifest, before) {
  try {
    const after = await readDestination(conn, manifest);
    if (after.occupied.length) return ` The destination now holds data (${after.occupied.join(', ')}); check it before using it.`;
    const moved = sequenceResets(before.sequenceState, after.sequenceState);
    for (const m of moved) await conn.query('select setval($1::regclass, $2::bigint, $3::boolean)', [m.name, m.last_value, m.is_called]);
    const now = await readDestination(conn, manifest);
    const still = sequenceResets(before.sequenceState, now.sequenceState).map(m => m.name);
    if (still.length || now.occupied.length) return ` The transaction was rolled back, but the sequences ${still.join(', ')} couldn't be put back where they were; a new restore sets them anyway.`;
    return ` The transaction was rolled back${moved.length ? ` and the ${moved.length} sequences it had moved were put back` : ''}: the destination is as it was, and the restore can be run again.`;
  } catch {
    return ' The transaction was rolled back, but the destination couldn\'t be read afterwards to check it.';
  }
}

export function formatReport(r) {
  const lines = [
    `Status: ${r.status}`,
    `Backup made:       ${r.backup_created_at}`,
    `Source commit:     ${r.source_commit ?? 'unknown'}`,
    `Source PostgreSQL: ${r.source_postgres}; target ${r.target} on PostgreSQL ${r.target_postgres}`,
    'Rows restored (restored / in the backup):',
    ...r.tables.map(t => `  ${t.restored === t.expected ? ' ' : '!'} ${t.table.padEnd(36)} ${String(t.restored).padStart(8)} / ${t.expected}`),
    `Supabase Auth rows restored: ${r.auth_rows}`,
    `Links checked: ${r.links_checked}, broken: ${r.broken_links.length ? r.broken_links.join(', ') : 'none'}`,
    `Sequences checked: ${r.sequences_checked}, behind their rows: ${r.sequences_behind.length ? r.sequences_behind.join(', ') : 'none'}`,
    'Not restored (restore these separately, see docs/operations.md):',
    ...Object.entries(r.not_restored.auth_tables).map(([t, why]) => `  auth.${t}: ${why}`),
    `  other schemas: ${r.not_restored.schemas.join(', ') || 'none'}`,
    ...r.not_restored.never_in_the_backup.map(x => `  ${x}`),
  ];
  return lines.join('\n');
}
