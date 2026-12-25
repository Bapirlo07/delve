// Where a restore may write (tools/restore-target.js): only the address given in RESTORE_DB_URL,
// never SUPABASE_DB_URL's database, and never the live project, however its address is written.
import { assert, assertEquals, assertMatch } from '@std/assert';
import { liveProjectRef, projectRefOf, restoreTargetProblem } from '../tools/restore-target.js';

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
