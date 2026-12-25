// The full database backup and restore end to end, with the real PostgreSQL tools and age. Run it
// with `deno task full-backup-drill`; the main suite skips it, because it runs programs.
//
// A throwaway PostgreSQL cluster (tests/helpers/pg-cluster.js) holds databases laid out like
// Supabase projects: Supabase Auth's tables, Delve's migrations, and one of them filled with
// made-up players, an editor, answers, a Raid and the admin records. It is backed up with
// `deno task full-backup`, encrypted to throwaway keys, and restored with the real
// `deno task full-restore` into other, fresh databases given only through RESTORE_DB_URL, as
// docs/operations.md says. Nothing here reaches a real project, and everything is deleted at the end.

import { assert, assertEquals, assertFalse, assertMatch, assertRejects } from '@std/assert';
import { buildManifest, DUMP, dumpArgs, makeArchive, openArchive, planBackup, readDatabase, sha256 as sha256Bytes } from '../engine/full-backup.js';
import { libpqEnv, makeFullBackup, run } from '../tools/full-database.js';
import { populate, sequenceValues, startCluster, supabaseDb, tableContents } from './helpers/pg-cluster.js';
import { submitAnswer } from '../engine/validate.js';
import {
  drill, encrypt, exec, exists, files, fullBackup, fullRestore, keyPair, leftoversSince, RESTORE, restoreDirNow, ROOT, samples, scratch, tidy,
} from './helpers/full-drill.js';

const LIVE_REF = /supabaseUrl:\s*'https:\/\/([a-z0-9]+)\.supabase\.co/.exec(await Deno.readTextFile(`${ROOT}/js/config.js`))[1];
const names = m => m.scope.tables.map(t => `${t.schema}.${t.name}`);
const count = async (db, table) => Number((await db.query(`select count(*)::int as n from ${table}`)).rows[0].n);

drill('a full backup restores whole into a fresh project, and only into one', async t => {
  const c = await startCluster();
  const s = await scratch('delve-full-restore-drill-');
  const before = await restoreDirNow();
  let n = 0;
  // A fresh project: Supabase Auth, the migrations and nothing else.
  const fresh = async (opts = {}) => {
    const name = `fresh${++n}`;
    await supabaseDb(c, name, opts);
    return { name, url: c.url(name), db: c.connect(name) };
  };
  const dbs = [];
  try {
    await supabaseDb(c, 'live', { seed: true });
    const live = c.connect('live');
    dbs.push(live);
    await populate(live);
    const pieces = await samples(live);
    const key = await keyPair(s.keys);
    const LIVE_URL = c.url('live');

    // The backup, made by the real command.
    const plain = `${s.dir}/delve-full-database.tar.gz`;
    const made = await fullBackup(plain, { SUPABASE_DB_URL: LIVE_URL, GITHUB_SHA: 'b'.repeat(40) });
    assertEquals(made.code, 0, made.log);
    for (const p of [...pieces, c.password]) assertFalse(made.log.includes(p), `the backup's output shows ${p}`);
    assertEquals((await Deno.stat(plain)).mode & 0o777, 0o600, 'the readable archive is private');
    const { manifest } = await openArchive(await Deno.readFile(plain));
    const file = await encrypt(plain, `${s.dir}/delve-full-database.tar.gz.age`, key.pub);
    await Deno.remove(plain);
    const original = await tableContents(live, names(manifest));
    const originalSeqs = await sequenceValues(live, manifest.scope.sequences);
    for (const table of names(manifest)) assert(original[table], `the drill database has rows in ${table}`);

    await t.step('it restores every row, account and sequence, and the game goes on', async () => {
      const dst = await fresh();
      dbs.push(dst.db);
      const r = await fullRestore(file, key.file, { RESTORE_DB_URL: dst.url, SUPABASE_DB_URL: LIVE_URL });
      assertEquals(r.code, 0, r.log);
      assertMatch(r.log, /Status: restored and verified/);
      assertMatch(r.log, /broken: none/);
      assertMatch(r.log, /behind their rows: none/);
      assertMatch(r.log, /auth\.audit_log_entries: the sign-in log/, 'the report says what wasn\'t restored');
      for (const p of [...pieces, c.password, key.secret]) assertFalse(r.log.includes(p), `the restore's output shows ${p}`);
      // Exactly the same rows, generated columns and all, and the same sequence positions.
      const restored = await tableContents(dst.db, names(manifest));
      assertEquals(names(manifest).filter(x => original[x] !== restored[x]), [], 'tables whose rows differ');
      assertEquals(await sequenceValues(dst.db, manifest.scope.sequences), originalSeqs);
      assertEquals(await tableContents(dst.db, ['auth.users']), await tableContents(live, ['auth.users']));
      assertEquals((await dst.db.query(`select count(*)::int n from auth.users where confirmed_at is not null`)).rows[0].n, 1, 'generated columns are worked out again');
      // What was left out stays out.
      for (const table of ['auth.audit_log_entries', 'auth.one_time_tokens', 'auth.flow_state']) assertEquals(await count(dst.db, table), 0, table);
      // Decrypted files are gone; only the report (counts, no rows) stays.
      assertEquals(await leftoversSince(before), [], 'decrypted files left in backups/restore/');
      const reports = [...await restoreDirNow()].filter(f => !before.has(f));
      assertEquals(reports.length, 1);
      const report = await Deno.readTextFile(`${RESTORE}/${reports[0]}`);
      for (const p of [...pieces, c.password]) assertFalse(report.includes(p), `the report shows ${p}`);
      // Triggers are back on, ids go on after the restored ones, links hold: the game works.
      const newPlayer = crypto.randomUUID();
      await dst.db.query(`insert into auth.users (id, aud, role, is_anonymous, created_at, updated_at) values ($1, 'authenticated', 'authenticated', true, now(), now())`, [newPlayer]);
      assertEquals(await count(dst.db, `profiles where id = '${newPlayer}'`), 1, 'the new-account trigger fires again');
      const { rows: [q] } = await dst.db.query('select question_id from daily_challenge_questions order by challenge_id, position limit 1');
      const maxBefore = Number((await dst.db.query('select max(id) as m from player_submissions')).rows[0].m);
      await submitAnswer(dst.db, { questionId: q.question_id, playerId: newPlayer, context: 'practice', raw: 'qqzz after restore' });
      assert(Number((await dst.db.query('select max(id) as m from player_submissions')).rows[0].m) > maxBefore, 'new ids come after the restored ones');
      const { rows: [old] } = await dst.db.query(`select id from auth.users where is_anonymous order by created_at limit 1`);
      await dst.db.query('delete from auth.users where id = $1', [old.id]);
      assertEquals(await count(dst.db, `profiles where id = '${old.id}'`), 0, 'links (on delete cascade) work on restored rows');
      await tidy(before);
    });

    await t.step('a second restore into the same database is refused, and changes nothing', async () => {
      const dst = await fresh();
      dbs.push(dst.db);
      assertEquals((await fullRestore(file, key.file, { RESTORE_DB_URL: dst.url })).code, 0);
      const was = await tableContents(dst.db, names(manifest));
      const again = await fullRestore(file, key.file, { RESTORE_DB_URL: dst.url });
      assert(again.code !== 0);
      assertMatch(again.log, /already holds data/);
      assertEquals(await tableContents(dst.db, names(manifest)), was);
      assertEquals(await leftoversSince(before), []);
      await tidy(before);
    });

    await t.step('it never writes to the live project, SUPABASE_DB_URL\'s database or a missing address', async () => {
      const liveBefore = await tableContents(live, names(manifest));
      const cases = [
        ['no RESTORE_DB_URL, only SUPABASE_DB_URL', { SUPABASE_DB_URL: LIVE_URL }, /Set RESTORE_DB_URL/],
        ['RESTORE_DB_URL is SUPABASE_DB_URL', { RESTORE_DB_URL: LIVE_URL, SUPABASE_DB_URL: LIVE_URL }, /same database as SUPABASE_DB_URL/],
        ['the same database as another user', { RESTORE_DB_URL: c.url('live', 'supabase_admin'), SUPABASE_DB_URL: LIVE_URL }, /same database as SUPABASE_DB_URL/],
        ['the live project\'s address', { RESTORE_DB_URL: `postgresql://postgres:x@db.${LIVE_REF}.supabase.co:5432/postgres` }, /live project/],
        ['the live project through the pooler', { RESTORE_DB_URL: `postgresql://postgres.${LIVE_REF}:x@aws-0-eu-west-2.pooler.supabase.com:5432/postgres` }, /live project/],
        ['a key=value address', { RESTORE_DB_URL: `host=127.0.0.1 port=${c.port} dbname=live user=postgres` }, /postgresql:\/\//],
      ];
      for (const [what, env, expected] of cases) {
        const r = await fullRestore(file, key.file, env);
        assert(r.code !== 0, what);
        assertMatch(r.log, expected, what);
        assertFalse(r.log.includes(c.password), `${what}: the output shows the password`);
        assertEquals(await leftoversSince(before), [], `${what}: it decrypted before checking the address`);
      }
      assertEquals(await tableContents(live, names(manifest)), liveBefore, 'the live database is unchanged');
      await tidy(before);
    });

    await t.step('a destination with other migrations or an incompatible Auth schema is refused before anything is written', async () => {
      const cases = [
        ['a migration missing', { migrations: -1 }, /migrations don't match the backup's; missing/],
        ['an Auth table missing', { auth: 'drop table auth.mfa_amr_claims;' }, /no auth\.mfa_amr_claims: its Supabase Auth schema isn't compatible/],
        ['an Auth column missing', { auth: 'alter table auth.users drop column is_anonymous cascade;' }, /auth\.users has no is_anonymous column/],
        ['an Auth column changed', { auth: 'alter table auth.refresh_tokens alter column token type text;' }, /refresh_tokens\.token is text/],
        ['a new Auth column that must be filled', { auth: 'alter table auth.sessions add column device text not null;' }, /sessions\.device must be filled/],
      ];
      for (const [what, opts, expected] of cases) {
        const files = (await import('./helpers/pg-cluster.js')).migrationFiles;
        const migrations = opts.migrations ? (await files()).length + opts.migrations : null;
        const dst = await fresh({ auth: opts.auth ?? '', migrations });
        dbs.push(dst.db);
        const was = await tableContents(dst.db, ['public.categories', 'public.scoring_config']);
        const r = await fullRestore(file, key.file, { RESTORE_DB_URL: dst.url });
        assert(r.code !== 0, what);
        assertMatch(r.log, expected, what);
        assertMatch(r.log, /nothing was restored/, what);
        assertEquals(await tableContents(dst.db, ['public.categories', 'public.scoring_config']), was, `${what}: the destination changed`);
        assertEquals(await count(dst.db, 'auth.users'), 0, what);
        assertEquals(await leftoversSince(before), [], what);
      }
      await tidy(before);
    });

    await t.step('a restore that fails partway is rolled back whole, and can be run again', async () => {
      const dst = await fresh();
      dbs.push(dst.db);
      // A rule the migrations don't have, which some restored rows break only once loaded.
      await c.psql(dst.name, `alter table public.profiles add constraint drill_no_delvers check (display_name not like 'Delver%') not valid;`);
      const was = await tableContents(dst.db, names(manifest));
      const r = await fullRestore(file, key.file, { RESTORE_DB_URL: dst.url });
      assert(r.code !== 0, r.log);
      assertMatch(r.log, /drill_no_delvers/);
      assertMatch(r.log, /rolled back: the destination is as it was/);
      for (const p of pieces) assertFalse(r.log.includes(p), `the error shows ${p}`);
      assertEquals(await tableContents(dst.db, names(manifest)), was, 'nothing was kept, not even the deleted categories');
      assertEquals((await dst.db.query(`select current_setting('session_replication_role') as v`)).rows[0].v, 'origin');
      assertEquals(await leftoversSince(before), []);
      await c.psql(dst.name, 'alter table public.profiles drop constraint drill_no_delvers;');
      const retry = await fullRestore(file, key.file, { RESTORE_DB_URL: dst.url });
      assertEquals(retry.code, 0, retry.log);
      assertEquals(await tableContents(dst.db, names(manifest)), original);
      await tidy(before);
    });

    await t.step('a backup whose rows don\'t add up is rolled back after loading', async () => {
      // The real dump with a manifest that claims one more profile: its checksum is right, so only
      // the count check after loading can catch it.
      const opened = await openArchive(await decryptTo(file, key.file, s.dir));
      const forged = structuredClone(opened.manifest);
      forged.scope.tables.find(x => x.name === 'profiles').rows += 1;
      const bad = await sealed(await makeArchive(forged, opened.dump), key.pub, s.dir, 'forged-count');
      const dst = await fresh();
      dbs.push(dst.db);
      const was = await tableContents(dst.db, names(manifest));
      const seqWas = await sequenceValues(dst.db, manifest.scope.sequences);
      const r = await fullRestore(bad, key.file, { RESTORE_DB_URL: dst.url });
      assert(r.code !== 0);
      assertMatch(r.log, /public\.profiles has \d+ rows after the restore; the backup has \d+/);
      assertEquals(await tableContents(dst.db, names(manifest)), was);
      // This failure comes after the sequences were set, which a rollback doesn't undo: the restore
      // puts them back before it says the destination is as it was.
      assertMatch(r.log, /sequences it had moved were put back: the destination is as it was/);
      assertEquals(await sequenceValues(dst.db, manifest.scope.sequences), seqWas, 'the sequences are where they were');
      assertEquals(await leftoversSince(before), []);
      await tidy(before);
    });

    await t.step('a dump that holds more than the manifest says is refused before it is loaded', async () => {
      const plan = planBackup(await readDatabase(live));
      const { env } = libpqEnv(LIVE_URL);
      const variants = [
        ['rows of a table the backup leaves out', ['--data-only', '--table=auth.audit_log_entries']],
        ['the tables\' definitions', ['--schema=public']],
        ['Supabase Auth\'s schema itself', ['--schema=auth']],
      ];
      for (const [what, extra] of variants) {
        const dumpFile = `${s.dir}/${what.replaceAll(/\W/g, '-')}.pgdump`;
        const args = dumpArgs(plan, { snapshot: '00000003-00000002-1', file: dumpFile }).filter(a => !a.startsWith('--snapshot') && a !== '--data-only');
        const r = await run('pg_dump', [...args, ...extra], { env });
        assertEquals(r.code, 0, r.err);
        const dump = await Deno.readFile(dumpFile);
        const forged = structuredClone(manifest);
        forged.files[DUMP] = { bytes: dump.length, sha256: await sha256Bytes(dump) };
        const bad = await sealed(await makeArchive(forged, dump), key.pub, s.dir, `forged-${n}`);
        const dst = await fresh();
        dbs.push(dst.db);
        const out = await fullRestore(bad, key.file, { RESTORE_DB_URL: dst.url });
        assert(out.code !== 0, what);
        assertMatch(out.log, /holds more or less than its manifest says|holds something a full backup never does/, what);
        assertEquals(await count(dst.db, 'auth.users'), 0, what);
        assertEquals(await leftoversSince(before), [], what);
      }
      await tidy(before);
    });

    await t.step('a damaged, foreign or wrongly keyed backup is refused, and nothing is left decrypted', async () => {
      const dst = await fresh();
      dbs.push(dst.db);
      const stranger = await keyPair(s.keys, 'stranger');
      const bytes = await Deno.readFile(file);
      const damaged = `${s.dir}/damaged.tar.gz.age`;
      const copy = bytes.slice();
      copy[copy.length - 100] ^= 0xff;
      await Deno.writeFile(damaged, copy);
      const notAge = `${s.dir}/plain.tar.gz.age`;
      await Deno.writeTextFile(notAge, 'not encrypted');
      const inRepo = `${ROOT}/backups/drill-key-${crypto.randomUUID()}.txt`;
      const cases = [
        ['the wrong key', file, stranger.file, /Decryption failed/],
        ['a damaged file', damaged, key.file, /Decryption failed/],
        ['a file that isn\'t encrypted', notAge, key.file, /isn't age-encrypted/],
        ['a key inside the repository', file, inRepo, /inside the repository folder/],
        ['no key', file, `${s.dir}/missing-key.txt`, /Can't find the key file/],
      ];
      try {
        await Deno.mkdir(`${ROOT}/backups`, { recursive: true }); // git ignores it: a fresh checkout has none
        await Deno.copyFile(key.file, inRepo);
        for (const [what, f, k, expected] of cases) {
          const r = await fullRestore(f, k, { RESTORE_DB_URL: dst.url });
          assert(r.code !== 0, what);
          assertMatch(r.log, expected, what);
          assertEquals(await count(dst.db, 'auth.users'), 0, what);
          assertEquals((await leftoversSince(before)).filter(x => !x.startsWith('drill-key-')), [], `${what}: files left in backups/restore/`);
        }
      } finally {
        await Deno.remove(inRepo).catch(() => {});
      }
      await tidy(before);
    });

    await t.step('--check looks at everything and writes nothing', async () => {
      const dst = await fresh();
      dbs.push(dst.db);
      const was = await tableContents(dst.db, names(manifest));
      const seqWas = await sequenceValues(dst.db, manifest.scope.sequences);
      const r = await fullRestore(file, key.file, { RESTORE_DB_URL: dst.url }, ['--check']);
      assertEquals(r.code, 0, r.log);
      assertMatch(r.log, /can take this backup. Nothing was written/);
      assertEquals(await tableContents(dst.db, names(manifest)), was);
      assertEquals(await sequenceValues(dst.db, manifest.scope.sequences), seqWas);
      assertEquals([...await restoreDirNow()].filter(f => !before.has(f)), []);
      await tidy(before);
    });

    await t.step('a destination whose user may set a sequence but not read it is refused by --check, before anything is written', async () => {
      // The restore reads every sequence back before it commits; --check used to pass here and the
      // restore then fail.
      const dst = await fresh();
      dbs.push(dst.db);
      await c.psql(dst.name, 'revoke select, usage on sequence auth.refresh_tokens_id_seq from postgres;', { user: 'supabase_admin' });
      const was = await tableContents(dst.db, names(manifest));
      const seqWas = await sequenceValues(dst.db, manifest.scope.sequences.filter(q => q.schema === 'public'));
      for (const extra of [['--check'], []]) {
        const r = await fullRestore(file, key.file, { RESTORE_DB_URL: dst.url }, extra);
        assert(r.code !== 0, `${extra.join(' ')}: ${r.log}`);
        assertMatch(r.log, /can't read the sequence auth\.refresh_tokens_id_seq/);
        assertMatch(r.log, /nothing was restored/);
      }
      assertEquals(await tableContents(dst.db, names(manifest)), was);
      assertEquals(await sequenceValues(dst.db, manifest.scope.sequences.filter(q => q.schema === 'public')), seqWas);
      assertEquals(await leftoversSince(before), []);
      await tidy(before);
    });

    await t.step('a restore from a checkout whose migrations aren\'t the backup\'s is refused before the destination is touched', async () => {
      // The same backup, but its manifest records one migration file with other contents (as if
      // the file had been edited since): this checkout's file no longer matches it.
      const opened = await openArchive(await decryptTo(file, key.file, s.dir));
      const forged = structuredClone(opened.manifest);
      const edited = forged.source.repository_migrations.at(-1);
      edited.sha256 = edited.sha256.replace(/^./, ch => ch === '0' ? '1' : '0');
      const bad = await sealed(await makeArchive(forged, opened.dump), key.pub, s.dir, 'other-migrations');
      const dst = await fresh();
      dbs.push(dst.db);
      const was = await tableContents(dst.db, names(manifest));
      const r = await fullRestore(bad, key.file, { RESTORE_DB_URL: dst.url }, ['--check']);
      assert(r.code !== 0, r.log);
      assertMatch(r.log, new RegExp(`This checkout's migrations aren't the ones the backup was made with \\(${edited.version}_${edited.name}\\.sql\\)`));
      assertEquals(await tableContents(dst.db, names(manifest)), was);
      assertEquals(await leftoversSince(before), []);
      await tidy(before);
    });

    await t.step('a pg_dump that dies halfway leaves no archive, no dump and no open transaction', async () => {
      // A real failure, not a stand-in: pg_dump's connection is ended by the server while it is
      // copying a table's rows, as a lost connection would end it.
      await supabaseDb(c, 'big');
      const big = c.connect('big');
      const admin = c.connect('big', 'supabase_admin');
      dbs.push(big, admin);
      await big.query(`insert into rate_limits (key, window_start, hits) select 'bulk:' || g, now(), g from generate_series(1, 400000) g`);
      const out = `${s.dir}/killed.tar.gz`;
      let killed = false;
      let stop = false;
      let watching = null;
      const watch = async () => {
        while (!stop && !killed) {
          const { rows } = await admin.query(`select pg_terminate_backend(pid) as ok from pg_stat_activity
            where datname = 'big' and query like 'COPY public.rate_limits %' and pid <> pg_backend_pid()`);
          if (rows.some(x => x.ok)) killed = true;
        }
      };
      const err = await assertRejects(() => makeFullBackup({ url: c.url('big'), out, root: ROOT, log: () => {}, afterSnapshot: () => { watching = watch(); } }));
      stop = true;
      await watching;
      assert(killed, 'pg_dump was stopped while it copied rows');
      assertMatch(err.message, /pg_dump failed, so no backup was made/);
      assertFalse(err.message.includes(c.password));
      assertFalse(await exists(out), 'no archive');
      assertEquals((await files(s.dir)).filter(f => /^\.delve-full-backup-|^killed/.test(f)), [], 'no dump or work folder left beside it');
      const { rows: [{ n }] } = await admin.query(`select count(*)::int as n from pg_stat_activity where datname = 'big' and state like 'idle in transaction%'`);
      assertEquals(n, 0, 'the backup\'s snapshot transaction was closed');
    });

    await t.step('the backup is one moment: rows written while it runs are in neither the counts nor the dump', async () => {
      const out = `${s.dir}/during.tar.gz`;
      let added = 0;
      const m = await makeFullBackup({
        url: LIVE_URL, out, root: ROOT, log: () => {},
        afterSnapshot: async () => {
          const other = c.connect('live');
          const id = crypto.randomUUID();
          await other.query(`insert into auth.users (id, aud, role, is_anonymous, created_at, updated_at) values ($1, 'authenticated', 'authenticated', true, now(), now())`, [id]);
          await other.query(`insert into rate_limits (key, window_start, hits) values ('during:' || $1, now(), 1)`, [id]);
          await other.close();
          added = 1;
        },
      });
      assertEquals(added, 1);
      const now = await count(live, 'auth.users');
      assertEquals(m.scope.tables.find(x => x.schema === 'auth' && x.name === 'users').rows, now - 1, 'counted in the snapshot');
      const sealedFile = await encrypt(out, `${out}.age`, key.pub);
      await Deno.remove(out);
      const dst = await fresh();
      dbs.push(dst.db);
      const r = await fullRestore(sealedFile, key.file, { RESTORE_DB_URL: dst.url });
      assertEquals(r.code, 0, r.log);
      assertEquals(await count(dst.db, 'auth.users'), now - 1, 'the dump is the same moment as the counts');
      assertEquals(await count(dst.db, `rate_limits where key like 'during:%'`), 0);
      await tidy(before);
    });
  } finally {
    for (const db of dbs) await db.close().catch(() => {});
    await c.stop();
    await s.remove();
    await tidy(before);
  }
});

// Decrypts with age into a private scratch folder (never backups/), for the tests that forge archives.
async function decryptTo(file, keyFile, dir) {
  const out = `${dir}/opened-${crypto.randomUUID()}.tar.gz`;
  const r = await exec('age', ['--decrypt', '--identity', keyFile, '--output', out, file]);
  assertEquals(r.code, 0, r.log);
  const bytes = await Deno.readFile(out);
  await Deno.remove(out);
  return bytes;
}
async function sealed(archive, pub, dir, name) {
  const plain = `${dir}/${name}.tar.gz`;
  await Deno.writeFile(plain, archive, { mode: 0o600 });
  await encrypt(plain, `${plain}.age`, pub);
  await Deno.remove(plain);
  return `${plain}.age`;
}

// The manifest the backup writes is built from the database it read, never from the shell.
drill('the manifest records the commit, the migrations and the tools, and nothing secret', async () => {
  const c = await startCluster();
  const s = await scratch('delve-full-manifest-drill-');
  try {
    await supabaseDb(c, 'live');
    const out = `${s.dir}/m.tar.gz`;
    const r = await fullBackup(out, { SUPABASE_DB_URL: c.url('live'), GITHUB_SHA: 'd'.repeat(40) });
    assertEquals(r.code, 0, r.log);
    const { manifest } = await openArchive(await Deno.readFile(out));
    assertEquals(manifest.source.commit, 'd'.repeat(40));
    const files = (await import('./helpers/pg-cluster.js')).migrationFiles;
    const migrations = await files();
    assertEquals(manifest.source.repository_migrations.map(m => `${m.version}_${m.name}.sql`), migrations);
    assertEquals(manifest.source.database_migrations, migrations.map(f => f.slice(0, 14)));
    for (const m of manifest.source.repository_migrations) {
      const bytes = await Deno.readFile(`${ROOT}/supabase/migrations/${m.version}_${m.name}.sql`);
      assertEquals(m.sha256, await sha256Bytes(bytes));
    }
    assertMatch(manifest.tools.pg_dump, /^pg_dump \(PostgreSQL\) \d+/);
    assertMatch(manifest.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert(manifest.scope.schemas_excluded.includes('supabase_migrations'));
    // A fresh project's backup: every table there, the migrations' own rows only.
    for (const t of manifest.scope.tables) {
      if (!(t.schema === 'public' && ['categories', 'scoring_config'].includes(t.name))) assertEquals(t.rows, 0, `${t.schema}.${t.name}`);
    }
    const text = JSON.stringify(manifest);
    for (const secret of [c.password, '127.0.0.1', String(c.port), '://']) assertFalse(text.includes(secret), secret);
    // An empty backup restores too.
    const key = await keyPair(s.keys);
    const sealedFile = await encrypt(out, `${out}.age`, key.pub);
    await supabaseDb(c, 'dst');
    const before = await restoreDirNow();
    try {
      const restored = await fullRestore(sealedFile, key.file, { RESTORE_DB_URL: c.url('dst') });
      assertEquals(restored.code, 0, restored.log);
    } finally {
      await tidy(before);
    }
    // buildManifest is the only way in: the backup never copies anything from its environment.
    assertFalse(buildManifest.toString().includes('Deno.env'));
  } finally {
    await c.stop();
    await s.remove();
  }
});
