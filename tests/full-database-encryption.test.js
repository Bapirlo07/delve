// The full database backup workflow's own steps, with the real age and a real PostgreSQL. Run it
// with `deno task full-backup-drill`; the main suite skips it, because it runs programs.
//
// The key check and backup steps are read from .github/workflows/full-database-backup.yml and
// run under bash as the runner does (`bash --noprofile --norc -eo pipefail`), in a throwaway
// folder with only the programs the steps use. SUPABASE_DB_URL points at a throwaway database laid
// out like a Supabase project and filled with made-up players (tests/helpers/pg-cluster.js),
// never a real one. Keys are made for each test and shredded afterwards.

import { assert, assertEquals, assertFalse, assertMatch } from '@std/assert';
import { parse } from '@std/yaml';
import { FULL_UPLOAD } from './helpers/workflow-policy.js';
import { openArchive } from '../engine/full-backup.js';
import { populate, startCluster, supabaseDb, usePgBin } from './helpers/pg-cluster.js';
import { ageTools, drill, exec, files, HEADER, keyPair, ROOT, samples, scratch, sha256, text, which } from './helpers/full-drill.js';

const steps = Object.values(parse(await Deno.readTextFile(`${ROOT}/.github/workflows/full-database-backup.yml`)).jobs)[0].steps;
const stepScript = id => steps.find(s => s.id === id).run;
const uploadPaths = String(steps.find(s => String(s.uses || '').startsWith('actions/upload-artifact@')).with.path)
  .split('\n').map(p => p.trim()).filter(Boolean);

// A throwaway runner: a workspace, a RUNNER_TEMP, and a PATH with only the programs the steps
// use (so "age is missing" really means missing). Its `deno` runs the real `deno task
// full-backup` from this checkout, and keeps a copy of the readable archive to compare with what
// comes back. DRILL_FAIL_MIDWAY makes the backup die halfway through writing.
async function sandbox() {
  const s = await scratch('delve-full-drill-');
  Object.assign(s, { ws: `${s.dir}/workspace`, temp: `${s.dir}/runner-temp`, keep: `${s.dir}/keep`, shims: `${s.dir}/shims`, bin: `${s.dir}/bin`, pg: `${s.dir}/pg` });
  for (const d of [s.ws, s.temp, s.keep, s.shims, s.bin, s.pg]) await Deno.mkdir(d, { mode: 0o700 });
  for (const t of ['bash', 'mkdir', 'head', 'rm', 'cp', 'mv', 'mktemp', 'tar', 'gzip', 'sort', 'tr']) await Deno.symlink(which(t), `${s.bin}/${t}`);
  // pg_dump and pg_restore on their own, wherever this system keeps them (with age, on Arch).
  for (const t of ['pg_dump', 'pg_restore']) await Deno.symlink(`${usePgBin()}/${t}`, `${s.pg}/${t}`);
  await Deno.writeTextFile(`${s.shims}/deno`, `#!/bin/bash
set -e
if [ "$1 $2 $3" = "task full-backup --out" ]; then
  if [ -n "$DRILL_FAIL_MIDWAY" ]; then head -c 3000 /dev/urandom > "$4"; echo "connection lost" >&2; exit 1; fi
  "$REAL_DENO" task --quiet --config "$DRILL_ROOT/deno.json" full-backup --out "$4"
  cp "$4" "$DRILL_KEEP/original.tar.gz"
  exit 0
fi
exec "$REAL_DENO" "$@"
`);
  await Deno.chmod(`${s.shims}/deno`, 0o755);
  return s;
}

async function runStep(s, id, env, { path } = {}) {
  const script = `${s.dir}/${id}.sh`;
  const outputs = `${s.dir}/${id}.outputs`;
  await Deno.writeTextFile(script, stepScript(id));
  await Deno.writeTextFile(outputs, '');
  const r = await exec(which('bash'), ['--noprofile', '--norc', '-eo', 'pipefail', script], {
    cwd: s.ws,
    clear: true,
    env: {
      PATH: path ?? `${s.shims}:${s.bin}:${s.pg}:${ageTools().ageDir}`,
      HOME: Deno.env.get('HOME'),
      ...(Deno.env.get('DENO_DIR') ? { DENO_DIR: Deno.env.get('DENO_DIR') } : {}),
      REAL_DENO: Deno.execPath(),
      DRILL_ROOT: ROOT,
      DRILL_KEEP: s.keep,
      RUNNER_TEMP: s.temp,
      GITHUB_OUTPUT: outputs,
      GITHUB_SHA: 'c0ffee'.padEnd(40, '0'),
      ...env,
    },
  });
  const out = Object.fromEntries((await Deno.readTextFile(outputs)).split('\n').filter(Boolean).map(l => l.split('=')));
  return { ...r, outputs: out };
}
// What GitHub shows of a step's output: `::add-mask::` lines are taken by the runner, not shown.
const shown = log => log.split('\n').filter(l => !l.startsWith('::add-mask::')).join('\n');
// RUNNER_TEMP may keep only the public keys the check writes; never a readable archive or its folder.
const tempLeftovers = async s => (await files(s.temp)).filter(f => f !== 'backup-recipients.txt');

// One database for the whole file: made once, filled with made-up players, dropped at the end.
const cluster = { c: null, url: null, samples: null };
async function source() {
  if (!cluster.c) {
    cluster.c = await startCluster();
    await supabaseDb(cluster.c, 'live', { seed: true });
    const db = cluster.c.connect('live');
    await populate(db);
    cluster.samples = await samples(db);
    await db.close();
    cluster.url = cluster.c.url('live');
  }
  return cluster;
}

drill('a full backup is made from one snapshot, encrypted, and only ciphertext would be uploaded', async () => {
  const s = await sandbox();
  const { url, samples: pieces, c } = await source();
  try {
    const key = await keyPair(s.keys);
    const second = await keyPair(s.keys, 'second');
    const check = await runStep(s, 'check', { RECIPIENTS: `${key.pub}\r\n${second.pub}` });
    assertEquals(check.code, 0, check.log);
    assertEquals(check.outputs.ready, 'true');
    const backup = await runStep(s, 'backup', { SUPABASE_DB_URL: url });
    assertEquals(backup.code, 0, backup.log);
    assertEquals(backup.outputs.made, 'true');

    // The readable archive and its folder are gone; the workspace holds only the upload.
    assertEquals(await tempLeftovers(s), [], 'the readable archive was left on the runner');
    assertEquals(await files(s.ws), ['encrypted-full-backup/', FULL_UPLOAD]);
    assertEquals(uploadPaths, [FULL_UPLOAD]);
    const upload = `${s.ws}/${FULL_UPLOAD}`;
    assertEquals((await Deno.stat(upload)).mode & 0o077, 0, 'the encrypted file is private to the runner user too (umask 077)');
    const bytes = await Deno.readFile(upload);
    assertEquals(text(bytes.subarray(0, HEADER.length)), HEADER, 'what would be uploaded is age-encrypted');
    const raw = new TextDecoder('latin1').decode(bytes);
    for (const p of pieces) assertFalse(raw.includes(p), `the upload contains ${p}`);
    for (const marker of ['manifest.json', 'database.pgdump', 'PGDMP', 'delve-full-database']) assertFalse(raw.includes(marker), marker);

    // Nothing the steps printed shows a key, the address or any row.
    const log = shown(check.log + backup.log);
    for (const secret of [key.pub, second.pub, key.secret, second.secret, c.password, url]) assertFalse(log.includes(secret), 'the log shows a key or the address');
    for (const p of pieces) assertFalse(log.includes(p), `the log shows ${p}`);
    assertMatch(log, /Backup written: 30 tables/);

    // Either key opens it, byte for byte, and the archive inside is whole.
    for (const k of [key, second]) {
      const out = `${s.dir}/opened-${k === key ? 1 : 2}.tar.gz`;
      const r = await exec(ageTools().age, ['--decrypt', '--identity', k.file, '--output', out, upload]);
      assertEquals(r.code, 0, r.log);
      assertEquals(await sha256(out), await sha256(`${s.keep}/original.tar.gz`));
      const { manifest } = await openArchive(await Deno.readFile(out));
      assertEquals(manifest.source.commit, 'c0ffee'.padEnd(40, '0'));
      assert(manifest.scope.tables.find(t => t.schema === 'auth' && t.name === 'users').rows >= 7);
      await Deno.remove(out);
    }
    // Another key doesn't.
    const stranger = await keyPair(s.keys, 'stranger');
    const r = await exec(ageTools().age, ['--decrypt', '--identity', stranger.file, '--output', `${s.dir}/nope`, upload]);
    assert(r.code !== 0);
    assertFalse(await Deno.lstat(`${s.dir}/nope`).then(() => true, () => false) && (await Deno.stat(`${s.dir}/nope`)).size > 0);
  } finally {
    await s.remove();
  }
});

// A fresh project in the drill's cluster, changed by SQL run as the cluster's superuser.
async function variant(name, sql) {
  const { c } = await source();
  await supabaseDb(c, name);
  await c.psql(name, sql, { user: 'supabase_admin' });
  return c.url(name);
}

drill('a full backup that fails leaves nothing to upload and nothing readable behind', async () => {
  const { url, c } = await source();
  const s = await sandbox();
  try {
    const key = await keyPair(s.keys);
    assertEquals((await runStep(s, 'check', { RECIPIENTS: key.pub })).code, 0);
    const cases = [
      ['no database secret', { SUPABASE_DB_URL: '' }, {}, /SUPABASE_DB_URL is not set/],
      ['a database that can\'t be reached', { SUPABASE_DB_URL: url.replace(`:${c.port}/`, ':1/') }, {}, /failed/],
      ['an address with a # in its password', { SUPABASE_DB_URL: url.replace(c.password, `${c.password}#x`) }, {}, /The database address must be a postgresql:\/\/ address/],
      ['a wrong password', { SUPABASE_DB_URL: url.replace(c.password, 'wrong-password-here') }, {}, /failed/],
      ['the backup dying halfway', { SUPABASE_DB_URL: url, DRILL_FAIL_MIDWAY: '1' }, {}, /connection lost/],
      // The real tool against databases it must refuse: nothing reaches the upload.
      ['Auth tables the database user may not read', { SUPABASE_DB_URL: await variant('drill_noread', 'revoke select on auth.sessions from postgres;') }, {}, /permission denied for table sessions/],
      ['a migration in the database that this commit doesn\'t have', { SUPABASE_DB_URL: await variant('drill_ahead', `insert into supabase_migrations.schema_migrations (version, name) values ('29990101000000', 'from_another_branch');`) }, {}, /The database has migrations this commit doesn't \(29990101000000\)(?![\s\S]*run by hand)/],
      // The live project as audited on 16 Dec 2026: the last six migrations' changes there, but not recorded.
      ['migrations run by hand and never recorded', { SUPABASE_DB_URL: await variant('drill_unrecorded', `delete from supabase_migrations.schema_migrations where version >= '20261216000100';`) }, {},
        /This commit has migrations the database doesn't \(20261216000100, 20261217000100, 20261218000100, 20261219000100, 20261220000100, 20261221000100\)[\s\S]*tables and columns already match this commit's migrations, so 20261216000100, [\s\S]*20261221000100 may have been run by hand[\s\S]*migration repair --status applied/],
      // Or not applied at all: the records and the tables both behind the commit.
      ['migrations not applied', { SUPABASE_DB_URL: await variant('drill_behind', `delete from supabase_migrations.schema_migrations where version >= '20261216000100';
          drop table public.question_similarity_checks; alter table public.checker_runs drop column dispatched_at;`) }, {},
        /This commit has migrations the database doesn't \(20261216000100[\s\S]*public\.checker_runs\.dispatched_at \(timestamp with time zone\) isn't in the database[\s\S]*public\.question_similarity_checks isn't in the database/],
      // Every migration recorded, but a table changed by hand since.
      ['a column added by hand', { SUPABASE_DB_URL: await variant('drill_handmade', 'alter table public.profiles add column guild text;') }, {},
        /public\.profiles\.guild \(text\) is in the database; this commit's migrations don't make it/],
      ['a table of the project\'s own outside public, owned by another role', { SUPABASE_DB_URL: await variant('drill_elsewhere', 'create role guild_owner; create schema guilds; create table guilds.halls (id int primary key); alter table guilds.halls owner to guild_owner;') }, {}, /guilds\.halls \(owned by guild_owner\)/],
      ['age missing', { SUPABASE_DB_URL: url }, { path: `${s.shims}:${s.bin}:${s.pg}` }, /age/],
    ];
    for (const [what, env, opts, expected] of cases) {
      const r = await runStep(s, 'backup', env, opts);
      assert(r.code !== 0, `${what}: the step passed`);
      assertEquals(r.outputs.made, undefined, what);
      assertMatch(r.log, expected, what);
      assertEquals(await tempLeftovers(s), [], `${what}: something readable was left on the runner`);
      const left = (await files(s.ws).catch(() => [])).filter(f => !f.endsWith('/'));
      assertEquals(left, [], `${what}: a file was left where the upload looks`);
      for (const secret of [c.password, 'wrong-password-here', url]) assertFalse(shown(r.log).includes(secret), `${what}: the log shows the address`);
      await Deno.remove(`${s.ws}/encrypted-full-backup`, { recursive: true }).catch(() => {});
    }
  } finally {
    await s.remove();
  }
});

drill('the full backup\'s key check refuses a private key, and shows no key', async () => {
  const s = await sandbox();
  try {
    const key = await keyPair(s.keys);
    const keyFile = await Deno.readTextFile(key.file);
    const cases = [
      ['no secret', '', /must hold age public keys/],
      ['a word', 'hello', /must hold age public keys/],
      ['a key and a word', `${key.pub} extra`, /must hold age public keys/],
      ['the private key', key.secret, /must never be stored in GitHub/],
      ['the private key in small letters', key.secret.toLowerCase(), /must never be stored in GitHub/],
      ['the whole key file, Windows line endings', keyFile.replaceAll('\n', '\r\n'), /must never be stored in GitHub/],
      ['a public and a private key', `${key.pub}\n${key.secret}`, /must never be stored in GitHub/],
    ];
    for (const [what, secret, expected] of cases) {
      await Deno.remove(`${s.temp}/backup-recipients.txt`).catch(() => {});
      const r = await runStep(s, 'check', { RECIPIENTS: secret });
      assert(r.code !== 0, what);
      assertEquals(r.outputs.ready, undefined, what);
      assertMatch(r.log, expected, what);
      assertFalse(await Deno.lstat(`${s.temp}/backup-recipients.txt`).then(() => true, () => false), `${what}: keys were written down`);
      const log = shown(r.log);
      for (const part of [key.pub, key.secret, key.secret.toLowerCase(), key.secret.slice(15, 40)]) assertFalse(log.includes(part), `${what}: the log shows the key`);
    }
  } finally {
    await s.remove();
  }
});

drill('the drill\'s database goes away', async () => {
  if (cluster.c) await cluster.c.stop();
  cluster.c = null;
});
