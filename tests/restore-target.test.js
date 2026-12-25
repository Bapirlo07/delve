// Where a restore may write (tools/restore-target.js): only the address given in RESTORE_DB_URL,
// never SUPABASE_DB_URL's database, and never the live project, however its address is written.
// The full database restore (tools/full-database.js) refuses all of that and more.
import { assert, assertEquals, assertMatch, assertRejects } from '@std/assert';
import { liveProjectRef, projectRefOf, restoreTargetProblem } from '../tools/restore-target.js';
import { fullRestoreTargetProblem, libpqEnv, restoreFullBackup } from '../tools/full-database.js';

// The live project, read from the game's own config like the restore does.
const LIVE = liveProjectRef(await Deno.readTextFile(new URL('../js/config.js', import.meta.url)));
const SCRATCH = 'abcdefghijklmnopqrst';
// Made-up passwords: the checks never need a real one.
const direct = ref => `postgresql://postgres:not-a-password@db.${ref}.supabase.co:5432/postgres`;
const pooler = (ref, port = 6543) => `postgresql://postgres.${ref}:not-a-password@aws-0-eu-west-2.pooler.supabase.com:${port}/postgres`;

Deno.test('the live project is the one the game uses', () => {
  assertMatch(LIVE, /^[a-z0-9]{20}$/);
  assert(LIVE !== SCRATCH);
  assertEquals(liveProjectRef(`supabaseUrl: 'https://${SCRATCH}.supabase.co',`), SCRATCH);
  assertEquals(liveProjectRef('supabaseUrl: \'\','), null);
  assertEquals(projectRefOf(direct(SCRATCH)), SCRATCH);
  assertEquals(projectRefOf(pooler(SCRATCH)), SCRATCH);
  assertEquals(projectRefOf('postgres://postgres@127.0.0.1:5432/postgres'), null);
});

Deno.test('a restore needs its own address, given for it', () => {
  for (const restoreUrl of [undefined, '', '   ']) {
    for (const liveUrl of [undefined, direct(LIVE)]) {
      assertMatch(restoreTargetProblem({ restoreUrl, liveUrl, liveRef: LIVE }) ?? '', /Set RESTORE_DB_URL/);
    }
  }
});

Deno.test('a restore refuses the live project, however its address is written', () => {
  for (const restoreUrl of [
    direct(LIVE),
    pooler(LIVE),
    pooler(LIVE, 5432),
    direct(LIVE).toUpperCase().replace('POSTGRESQL:', 'postgresql:'),
    direct(LIVE).replace('postgresql:', 'postgres:'),
    ` ${direct(LIVE)} `,
    `postgresql://postgres:x@aws-0-eu-west-2.pooler.supabase.com:6543/postgres?options=reference%3D${LIVE}`,
    `host=db.${LIVE}.supabase.co user=postgres password=x dbname=postgres`,
  ]) {
    assertMatch(restoreTargetProblem({ restoreUrl, liveRef: LIVE }) ?? '', /live project/, restoreUrl);
  }
});

Deno.test('a restore refuses the database SUPABASE_DB_URL names, and its project', () => {
  const liveUrl = 'postgres://admin:one@db.example.com:5432/delve';
  for (const restoreUrl of [liveUrl, 'postgres://admin:other@db.example.com:6432/delve', 'postgresql://ADMIN:x@DB.EXAMPLE.COM/delve']) {
    assertMatch(restoreTargetProblem({ restoreUrl, liveUrl, liveRef: null }) ?? '', /same database as SUPABASE_DB_URL/, restoreUrl);
  }
  // A Supabase project named only by SUPABASE_DB_URL (no js/config.js), through either address.
  for (const restoreUrl of [direct(SCRATCH), pooler(SCRATCH)]) {
    assertMatch(restoreTargetProblem({ restoreUrl, liveUrl: pooler(SCRATCH), liveRef: null }) ?? '', /same database|live project/, restoreUrl);
  }
  assertMatch(restoreTargetProblem({ restoreUrl: direct(SCRATCH), liveUrl: pooler(SCRATCH), liveRef: null }) ?? '', /live project/);
});

Deno.test('a scratch project or a local database may be restored into', () => {
  for (const restoreUrl of [direct(SCRATCH), pooler(SCRATCH), 'postgres://postgres@127.0.0.1:54322/postgres']) {
    assertEquals(restoreTargetProblem({ restoreUrl, liveUrl: direct(LIVE), liveRef: LIVE }), null, restoreUrl);
    assertEquals(restoreTargetProblem({ restoreUrl, liveRef: LIVE }), null, restoreUrl);
  }
  // A password that happens to contain the live project's name doesn't count.
  assertEquals(restoreTargetProblem({ restoreUrl: `postgresql://postgres:${LIVE}@db.${SCRATCH}.supabase.co:5432/postgres`, liveRef: LIVE }), null);
});

// ------------------------------------------------------------------ the full database restore

Deno.test('the full restore refuses every address the question bank restore refuses', () => {
  const refused = [
    [undefined, undefined], ['', direct(LIVE)], ['   ', undefined],
    [direct(LIVE), undefined], [pooler(LIVE), undefined], [pooler(LIVE, 5432), undefined],
    [`postgresql://postgres:x@aws-0-eu-west-2.pooler.supabase.com:6543/postgres?options=reference%3D${LIVE}`, undefined],
    ['postgres://admin:one@db.example.com:5432/delve', 'postgres://admin:one@db.example.com:5432/delve'],
    [direct(SCRATCH), pooler(SCRATCH)],
  ];
  for (const [restoreUrl, liveUrl] of refused) {
    assert(restoreTargetProblem({ restoreUrl, liveUrl, liveRef: LIVE }), restoreUrl);
    assert(fullRestoreTargetProblem({ restoreUrl, liveUrl, liveRef: LIVE }), restoreUrl);
  }
});

Deno.test('the full restore also refuses what it can\'t read for certain', () => {
  const cases = [
    // A key=value address: the question bank's restore lets one through unless it names the live
    // project; the full restore takes only postgresql:// addresses.
    ['host=127.0.0.1 user=postgres dbname=postgres', /postgresql:\/\//],
    ['127.0.0.1:5432', /postgresql:\/\//],
    ['mysql://root@127.0.0.1/delve', /postgresql:\/\//],
    ['postgresql:///postgres', /postgresql:\/\//],
    // A setting libpq would act on that this tool doesn't pass on, or one that would change where it goes.
    ['postgresql://postgres:x@127.0.0.1:5432/postgres?host=db.example.com', /doesn't know \(host\)/],
    ['postgresql://postgres:x@127.0.0.1:5432/postgres?service=live', /doesn't know \(service\)/],
    ['postgresql://postgres:x@127.0.0.1:5432/postgres?target_session_attrs=any', /doesn't know/],
  ];
  for (const [restoreUrl, expected] of cases) {
    assertMatch(fullRestoreTargetProblem({ restoreUrl, liveRef: LIVE }) ?? '', expected, restoreUrl);
  }
  // The live database through another user, port or letters is still the live database.
  const liveUrl = 'postgres://admin:one@db.example.com:5432/delve';
  for (const restoreUrl of ['postgres://reader:two@db.example.com:5432/delve', 'postgresql://other:x@DB.example.com:6000/delve']) {
    assertEquals(restoreTargetProblem({ restoreUrl, liveUrl, liveRef: null }), null, 'the question bank restore\'s check is unchanged');
    assertMatch(fullRestoreTargetProblem({ restoreUrl, liveUrl, liveRef: null }) ?? '', /same database as SUPABASE_DB_URL/, restoreUrl);
  }
  // Another project on the same shared pooler is a different database.
  assertEquals(fullRestoreTargetProblem({ restoreUrl: pooler(SCRATCH), liveUrl: pooler(LIVE), liveRef: LIVE }), null);
  for (const restoreUrl of [direct(SCRATCH), 'postgres://postgres:x@127.0.0.1:54322/postgres?sslmode=disable']) {
    assertEquals(fullRestoreTargetProblem({ restoreUrl, liveUrl: direct(LIVE), liveRef: LIVE }), null, restoreUrl);
  }
});

Deno.test('the full restore refuses every address when it can\'t tell which project is the live one', async () => {
  // A missing or unreadable js/config.js, or one without the project's address.
  for (const config of ['', 'window.DELVE = {};', `supabaseUrl: 'https://api.example.com'`]) {
    const liveRef = liveProjectRef(config);
    assertEquals(liveRef, null);
    for (const restoreUrl of [direct(LIVE), pooler(LIVE), direct(SCRATCH), 'postgres://postgres:x@127.0.0.1:54322/postgres']) {
      assertMatch(fullRestoreTargetProblem({ restoreUrl, liveRef }) ?? '', /doesn't say which Supabase project is the live one/, restoreUrl);
      // Before the backup or the key is read.
      await assertRejects(() => restoreFullBackup({ file: '/nonexistent/x.tar.gz.age', identity: '/nonexistent/key.txt', restoreUrl, liveRef, root: '/nonexistent' }),
        Error, 'which Supabase project is the live one');
    }
  }
});

Deno.test('the full restore hands its tools the address in their environment, and shows none of it', () => {
  const { env, shown } = libpqEnv(`postgresql://postgres.${SCRATCH}:p%40ss%3Aword@aws-0-eu-west-2.pooler.supabase.com:5432/postgres?pgbouncer=true`);
  assertEquals(env.PGPASSWORD, 'p@ss:word');
  assertEquals(env.PGUSER, `postgres.${SCRATCH}`);
  assertEquals(env.PGSSLMODE, 'require', 'Supabase only takes encrypted connections');
  assertEquals(shown, `Supabase project ${SCRATCH}`);
  const local = libpqEnv('postgres://drill:secret-word@127.0.0.1:6543/scratch');
  assertEquals(local.shown, '127.0.0.1:6543/scratch');
  assert(!JSON.stringify(local.shown).includes('secret-word'));
});

Deno.test('the full restore stops at the address, before it reads the backup or the key', async () => {
  for (const [restoreUrl, liveUrl, expected] of [
    [undefined, direct(LIVE), /Set RESTORE_DB_URL/],
    [direct(LIVE), undefined, /live project/],
    [pooler(LIVE), direct(SCRATCH), /live project/],
    ['postgres://admin:one@db.example.com:5432/delve', 'postgres://admin:one@db.example.com:5432/delve', /same database/],
    ['host=127.0.0.1 dbname=scratch', undefined, /postgresql:\/\//],
  ]) {
    await assertRejects(() => restoreFullBackup({
      file: '/nonexistent/delve-full-database.tar.gz.age', identity: '/nonexistent/key.txt', restoreUrl, liveUrl, liveRef: LIVE, root: '/nonexistent',
    }), Error, undefined, String(restoreUrl)).then(e => assertMatch(e.message, expected));
  }
});
