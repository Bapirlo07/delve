// The encrypted backup end to end, with the real age. Run it with `deno task backup-drill`; the
// main suite skips it, because it runs programs (bash, age, git, deno).
//
// It runs the backup workflow's own step scripts, read from .github/workflows/backup.yml, under
// bash the way the runner does (`bash --noprofile --norc -eo pipefail`), in a throwaway folder.
// `deno task backup` there backs up the seed (`--local`), never real data. Keys are temporary,
// made for each test and shredded afterwards. Decrypted files go to backups/restore/ through
// `deno task backup-decrypt`, as the docs say, and are removed when each test ends.
// Restores go through the real `deno task backup --restore` into in-memory databases served on
// 127.0.0.1, given only through RESTORE_DB_URL; one of them stands in for the live game, to show
// the restore refuses it.

import { assert, assertEquals, assertFalse, assertThrows } from '@std/assert';
import { parse } from '@std/yaml';
import { PGLiteSocketServer } from 'npm:@electric-sql/pglite-socket@0.3.1';
import { createLocalDb } from '../tools/local-db.js';
import { createBackup } from '../engine/backup.js';
import { currentDay, scheduleDay } from '../engine/scheduler.js';
import { submitAnswer } from '../engine/validate.js';
import { liveProjectRef } from '../tools/restore-target.js';
import { BACKUP_UPLOAD } from './helpers/workflow-policy.js';

const CAN_RUN = ['run', 'write'].every(name => Deno.permissions.querySync({ name }).state === 'granted');
const drill = (name, fn) => Deno.test({ name, ignore: !CAN_RUN, sanitizeOps: false, sanitizeResources: false, fn });

const ROOT = await Deno.realPath(decodeURIComponent(new URL('../', import.meta.url).pathname));
const RESTORE = `${ROOT}/backups/restore`;
// Folders this drill makes in the checkout are removed again; ones that were already there stay.
const exists = path => Deno.lstat(path).then(() => true, () => false);
const HAD = { backups: await exists(`${ROOT}/backups`), restore: await exists(RESTORE) };
const HEADER = 'age-encryption.org/v1';
const text = bytes => new TextDecoder().decode(bytes);

const steps = Object.values(parse(await Deno.readTextFile(`${ROOT}/.github/workflows/backup.yml`)).jobs)[0].steps;
const stepScript = id => steps.find(s => s.id === id).run;
const uploadPaths = String(steps.find(s => String(s.uses || '').startsWith('actions/upload-artifact@')).with.path)
  .split('\n').map(p => p.trim()).filter(Boolean);

function which(cmd) {
  for (const dir of (Deno.env.get('PATH') || '').split(':')) {
    try {
      if (Deno.statSync(`${dir}/${cmd}`).isFile) return `${dir}/${cmd}`;
    } catch { /* not here */ }
  }
  return null;
}
function tools() {
  const age = which('age');
  const keygen = which('age-keygen');
  if (!age || !keygen) throw new Error('age isn\'t installed (https://age-encryption.org); this drill needs the real one');
  return { age, keygen, ageDir: age.slice(0, age.lastIndexOf('/')) };
}

async function exec(cmd, args, { cwd = ROOT, env = {}, clear = false } = {}) {
  const base = clear ? {} : { PATH: Deno.env.get('PATH'), HOME: Deno.env.get('HOME') };
  const r = await new Deno.Command(cmd, { args, cwd, env: { ...base, ...env }, clearEnv: clear, stdout: 'piped', stderr: 'piped' }).output();
  return { code: r.code, out: text(r.stdout), log: text(r.stdout) + text(r.stderr) };
}
async function files(dir, rel = '') {
  const out = [];
  for await (const e of Deno.readDir(dir)) {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory) out.push(...await files(`${dir}/${e.name}`, path));
    else out.push(path);
  }
  return out.sort();
}
const sha256 = async path => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await Deno.readFile(path))), b => b.toString(16).padStart(2, '0')).join('');
// What GitHub shows of a step's output: `::add-mask::` lines are taken by the runner, not shown.
const shown = log => log.split('\n').filter(l => !l.startsWith('::add-mask::')).join('\n');

// A throwaway runner: a workspace, a RUNNER_TEMP, and a PATH with only the programs the steps use,
// so "age is missing" really means missing. Its `deno` backs up the seed instead of the production
// database, and keeps a copy of the readable file to compare with what comes back.
async function sandbox() {
  const dir = await Deno.makeTempDir({ prefix: 'delve-backup-drill-' });
  await Deno.chmod(dir, 0o700);
  const s = { dir, ws: `${dir}/workspace`, temp: `${dir}/runner-temp`, keep: `${dir}/keep`, shims: `${dir}/shims`, bin: `${dir}/bin`, keys: `${dir}/keys` };
  for (const d of [s.ws, s.temp, s.keep, s.shims, s.bin, s.keys]) await Deno.mkdir(d, { mode: 0o700 });
  for (const t of ['bash', 'mkdir', 'head', 'rm', 'cp', 'mv']) await Deno.symlink(which(t), `${s.bin}/${t}`);
  await Deno.writeTextFile(`${s.shims}/deno`, `#!/bin/bash
set -e
if [ "$1 $2 $3" = "task backup --out" ]; then
  "$REAL_DENO" task --config "$DRILL_ROOT/deno.json" backup --local --out "$4"
  if [ -n "$DRILL_FAIL_MIDWAY" ]; then head -c 1000 "$4" > "$4.cut"; mv "$4.cut" "$4"; echo "connection lost" >&2; exit 1; fi
  cp "$4" "$DRILL_KEEP/original.json"
  exit 0
fi
exec "$REAL_DENO" "$@"
`);
  await Deno.chmod(`${s.shims}/deno`, 0o755);
  return s;
}

// Runs one of the workflow's steps as the runner would, with that step's env given here.
async function runStep(s, id, env, { path } = {}) {
  const script = `${s.dir}/${id}.sh`;
  const outputs = `${s.dir}/${id}.outputs`;
  await Deno.writeTextFile(script, stepScript(id));
  await Deno.writeTextFile(outputs, '');
  const r = await exec(which('bash'), ['--noprofile', '--norc', '-eo', 'pipefail', script], {
    cwd: s.ws,
    clear: true,
    env: {
      PATH: path ?? `${s.shims}:${s.bin}:${tools().ageDir}`,
      HOME: Deno.env.get('HOME'),
      ...(Deno.env.get('DENO_DIR') ? { DENO_DIR: Deno.env.get('DENO_DIR') } : {}),
      REAL_DENO: Deno.execPath(),
      DRILL_ROOT: ROOT,
      DRILL_KEEP: s.keep,
      RUNNER_TEMP: s.temp,
      GITHUB_OUTPUT: outputs,
      ...env,
    },
  });
  const out = Object.fromEntries((await Deno.readTextFile(outputs)).split('\n').filter(Boolean).map(l => l.split('=')));
  return { ...r, outputs: out };
}

// age-keygen 1.3 and later make post-quantum keys (age1pq1…) unless told not to; the workflow
// takes only the classic ones, which is what the docs say to make.
async function keyPair(s, name = 'key') {
  const file = `${s.keys}/${name}.txt`;
  const classic = (await exec(tools().keygen, ['--help'])).log.includes('-pq=false') ? ['-pq=false'] : [];
  assertEquals((await exec(tools().keygen, [...classic, '-o', file])).code, 0);
  const pub = (await exec(tools().keygen, ['-y', file])).out.trim();
  const secret = (await Deno.readTextFile(file)).split('\n').find(l => l.startsWith('AGE-SECRET-KEY-'));
  assert(/^age1[02-9ac-hj-np-z]{58}$/.test(pub) && secret);
  return { file, pub, secret };
}

// Shreds the temporary private keys, then removes the sandbox.
async function cleanUp(s) {
  for (const f of await files(s.keys).catch(() => [])) {
    const path = `${s.keys}/${f}`;
    const shred = which('shred');
    if (shred) await exec(shred, ['--zero', '--remove', path]);
    else {
      await Deno.writeFile(path, new Uint8Array((await Deno.stat(path)).size));
      await Deno.remove(path);
    }
  }
  await Deno.remove(s.dir, { recursive: true });
}

const DB = { SUPABASE_DB_URL: 'postgres://drill.invalid/none' };
const decrypt = (file, key, env = {}) =>
  exec(Deno.execPath(), ['task', '--quiet', '--config', `${ROOT}/deno.json`, 'backup-decrypt', file, key], { env });
const git = (...args) => exec('git', ['-C', ROOT, ...args]);
// The real restore command, with only the database addresses given here (none from the shell
// running the drill), so each case tests exactly what it says.
function restoreWith(file, env, extra = []) {
  const keep = Object.fromEntries(['PATH', 'HOME', 'DENO_DIR', 'XDG_CACHE_HOME'].flatMap(k => Deno.env.get(k) ? [[k, Deno.env.get(k)]] : []));
  return exec(Deno.execPath(), ['task', '--quiet', '--config', `${ROOT}/deno.json`, 'backup', ...extra, '--restore', file], { env: { ...keep, ...env }, clear: true });
}
// An in-memory database served on 127.0.0.1, as a restore would reach a real one.
async function serve(db) {
  const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' });
  await server.start();
  const port = server.server?.address?.()?.port ?? server.port;
  return { server, url: (user = 'postgres') => `postgres://${user}:drill-password@127.0.0.1:${port}/postgres` };
}
// Every row of every table, to show a refused restore changed nothing.
async function everything(db) {
  const { rows } = await db.query(`select n.nspname || '.' || c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and n.nspname in ('public', 'auth') order by 1`);
  const out = {};
  for (const { t } of rows) out[t] = (await db.query(`select * from ${t} order by 1`)).rows;
  return JSON.stringify(out);
}
// Files in backups/restore/ whose names start with this test's tag, partial ones included.
const leftovers = async tag => (await files(RESTORE).catch(() => [])).filter(f => f.startsWith(tag));
async function removeLeftovers(tag) {
  for (const f of await leftovers(tag)) await Deno.remove(`${RESTORE}/${f}`);
  if (!HAD.restore) await Deno.remove(RESTORE).catch(() => {});
  if (!HAD.backups) await Deno.remove(`${ROOT}/backups`).catch(() => {});
}

// Strings from the backup that must never show up in what is uploaded or logged.
function samples(backup) {
  const out = new Set(['"accepted_answers"', '"tables"', '"createdAt"']);
  for (const t of ['questions', 'accepted_answers', 'answer_aliases', 'daily_challenges']) {
    for (const row of (backup.tables[t] || []).slice(0, 25)) {
      for (const v of Object.values(row)) if (typeof v === 'string' && v.length >= 8 && !/^\d{4}-\d\d-\d\d/.test(v)) out.add(v);
    }
  }
  return [...out];
}

drill('a backup is encrypted, only ciphertext would be uploaded, and it decrypts and restores whole', async () => {
  const s = await sandbox();
  const tag = `drill-${crypto.randomUUID().slice(0, 8)}`;
  try {
    const key = await keyPair(s);

    // The workflow's key check and backup steps, with the real age.
    const check = await runStep(s, 'check', { ...DB, RECIPIENTS: key.pub });
    assertEquals(check.code, 0, check.log);
    assertEquals(check.outputs.ready, 'true');
    assertEquals(await Deno.readTextFile(`${s.temp}/backup-recipients.txt`), `${key.pub}\n`);
    const backup = await runStep(s, 'backup', DB);
    assertEquals(backup.code, 0, backup.log);
    assertEquals(backup.outputs.made, 'true');

    // The readable file is gone; the workspace holds only the encrypted file the upload names.
    assertFalse(await exists(`${s.temp}/delve-content.json`), 'the readable backup was left on the runner');
    assertEquals(await files(s.ws), [BACKUP_UPLOAD]);
    assertEquals(uploadPaths, [BACKUP_UPLOAD]);

    const original = JSON.parse(await Deno.readTextFile(`${s.keep}/original.json`));
    assert(original.counts.questions > 0 && original.counts.accepted_answers > 0, 'the test backup holds questions and answers');
    const pieces = samples(original);
    for (const p of uploadPaths) {
      const bytes = await Deno.readFile(`${s.ws}/${p}`);
      assertEquals(text(bytes.subarray(0, HEADER.length)), HEADER, 'what would be uploaded is age-encrypted');
      const raw = new TextDecoder('latin1').decode(bytes);
      for (const piece of pieces) assertFalse(raw.includes(piece), `the upload contains ${piece}`);
      assertThrows(() => JSON.parse(text(bytes)));
    }

    // Nothing the steps printed shows a key or any of the backup.
    const log = shown(check.log + backup.log);
    assertFalse(log.includes(key.pub), 'the log shows the public key');
    assertFalse(log.includes(key.secret), 'the log shows the private key');
    for (const piece of pieces) assertFalse(log.includes(piece), `the log shows ${piece}`);

    // Download, then decrypt with the restore task into backups/restore/.
    await Deno.mkdir(`${s.dir}/download`);
    const download = `${s.dir}/download/${tag}.json.age`;
    await Deno.copyFile(`${s.ws}/${BACKUP_UPLOAD}`, download);
    const before = (await git('status', '--porcelain', '--untracked-files=all')).out;
    const opened = await decrypt(download, key.file);
    assertEquals(opened.code, 0, opened.log);
    const rel = `backups/restore/${tag}.json`;
    const restored = `${ROOT}/${rel}`;
    assertEquals(await leftovers(tag), [`${tag}.json`], 'one file, no partial ones');
    assertEquals((await Deno.stat(restored)).mode & 0o777, 0o600);
    assertEquals((await Deno.stat(RESTORE)).mode & 0o777, 0o700);
    assertEquals(await sha256(restored), await sha256(`${s.keep}/original.json`), 'decrypted byte for byte');

    // git ignores it: it can't be added or committed, so GitHub Pages can't publish it.
    assertEquals((await git('check-ignore', '-q', '--', rel)).code, 0);
    const add = await git('add', '--dry-run', '--', rel);
    assert(add.code !== 0 && /ignored/.test(add.log), add.log);
    assertEquals((await git('status', '--porcelain', '--untracked-files=all')).out, before, 'git sees nothing new');

    // Restore it with the real command into a fresh project's database (migrations only), given
    // as RESTORE_DB_URL the way the docs say.
    const db = await createLocalDb();
    const { server, url } = await serve(db);
    try {
      assertEquals((await db.query('select count(*)::int n from questions')).rows[0].n, 0, 'the database starts empty');
      const r = await restoreWith(restored, { RESTORE_DB_URL: url() });
      assertEquals(r.code, 0, r.log);
      assert(r.log.includes('Restored from'), r.log);
      assertFalse(r.log.includes('drill-password'), 'the address was printed');
    } finally {
      await server.stop();
    }

    // Every table has every row, and the restored database backs up to the same rows.
    for (const [table, n] of Object.entries(original.counts)) {
      assertEquals((await db.query(`select count(*)::int n from ${table}`)).rows[0].n, n, table);
    }
    const again = JSON.parse(JSON.stringify(await createBackup(db)));
    await db.close();
    assertEquals(again.counts, original.counts);
    const changed = new Map();
    for (const [table, rows] of Object.entries(original.tables)) {
      assertEquals(again.tables[table].length, rows.length, table);
      for (const [i, row] of rows.entries()) {
        for (const field of new Set([...Object.keys(row), ...Object.keys(again.tables[table][i])])) {
          if (JSON.stringify(again.tables[table][i][field]) !== JSON.stringify(row[field])) {
            const k = `${table}.${field}`;
            changed.set(k, (changed.get(k) || 0) + 1);
          }
        }
      }
    }
    // Every field of every row comes back, except three timestamps the database sets itself:
    // the categories already exist in a fresh project (made by its migrations, and left as they
    // are by the restore), and the questions_updated_at and scoring_config_updated_at triggers
    // stamp rows with the time of the restore.
    const SET_BY_DATABASE = ['categories.created_at', 'questions.updated_at', 'scoring_config.updated_at'];
    assertEquals([...changed.keys()].filter(k => !SET_BY_DATABASE.includes(k)), [], 'fields that changed in the restore');
  } finally {
    await removeLeftovers(tag);
    await cleanUp(s);
  }
});

drill('the key check fails, and shows no key, when the key is missing, invalid or private', async () => {
  const s = await sandbox();
  try {
    const key = await keyPair(s);
    const recipients = `${s.temp}/backup-recipients.txt`;
    // The whole file age-keygen writes: two comment lines, then the private key.
    const keyFile = await Deno.readTextFile(key.file);
    assert(keyFile.startsWith('# created: ') && keyFile.includes(`# public key: ${key.pub}\n`) && keyFile.includes(key.secret));
    const crlf = t => t.replaceAll('\n', '\r\n');
    // Not a real key: the shape of one, to show any PEM or SSH private key is refused too. (Its
    // markers are put together here, so secret scanners don't take this file for a key.)
    const marker = end => `-----${end} OPENSSH ${'PRIVATE'} KEY-----`;
    const sshPrivate = `${marker('BEGIN')}\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n${marker('END')}\n`;

    // Without the database secret it stops quietly, and nothing runs after it.
    const none = await runStep(s, 'check', { SUPABASE_DB_URL: '', RECIPIENTS: key.pub });
    assertEquals(none.code, 0, none.log);
    assertEquals(none.outputs.ready, undefined);
    assertFalse(await exists(recipients));

    const PRIVATE = 'private';
    const INVALID = 'invalid';
    const cases = [
      ['no secret', '', INVALID],
      ['only spaces', '   \n  ', INVALID],
      ['only Windows line endings', '\r\n\r\n', INVALID],
      ['a word', 'hello', INVALID],
      ['a short key', 'age1qqqqqqqq', INVALID],
      ['a key in capitals', key.pub.toUpperCase(), INVALID],
      ['a key and a word', `${key.pub} extra`, INVALID],
      ['a key in quotes', `"${key.pub}"`, INVALID],
      ['a key with a non-breaking space', `${key.pub} `, INVALID],
      ['a glob', '*', INVALID],
      ['an SSH public key', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM1WpnEswJLPzvXJDiswowy48U+G+G1kmgwUE2eaRHZG', INVALID],
      ['only the comment lines of a key file', keyFile.split('\n').filter(l => l.startsWith('#')).join('\n'), INVALID],
      ['the private key', key.secret, PRIVATE],
      ['the private key in small letters', key.secret.toLowerCase(), PRIVATE],
      ['the private key with a Windows line ending', `${key.secret}\r\n`, PRIVATE],
      ['a public and a private key', `${key.pub}\n${key.secret}`, PRIVATE],
      ['a public and a private key on Windows lines', crlf(`${key.pub}\n${key.secret}\n`), PRIVATE],
      ['the whole key file', keyFile, PRIVATE],
      ['the whole key file with Windows line endings', crlf(keyFile), PRIVATE],
      ['a public key, then the whole key file', `${key.pub}\n${keyFile}`, PRIVATE],
      ['an SSH private key', sshPrivate, PRIVATE],
    ];
    // The words of age-keygen's comment lines, which the messages may share ("public key").
    const FORMAT = new Set(['#', 'created:', 'public', 'key:']);
    for (const [what, value, kind] of cases) {
      const r = await runStep(s, 'check', { ...DB, RECIPIENTS: value });
      assertEquals(r.code, 1, `${what}: ${r.log}`);
      assertEquals(r.outputs.ready, undefined, what);
      assertFalse(await exists(recipients), `${what}: a recipients file was written`);
      const log = shown(r.log);
      assertEquals(log.split('\n').filter(l => l.startsWith('::error::')).length, 1, `${what}: ${log}`);
      // No word of the secret shows, nor any part of a private key in it.
      for (const word of value.split(/\s+/).filter(w => w.length > 3 && !FORMAT.has(w))) assertFalse(log.includes(word), `${what}: the log shows ${word}`);
      const secrets = value.split(/\s+/).filter(w => /^age-secret-key-/i.test(w));
      for (const secret of secrets) {
        for (let i = 0; i + 12 <= secret.length; i += 6) assertFalse(log.includes(secret.slice(i, i + 12)), `${what}: the log shows part of the private key`);
      }
      // Every word long enough to be part of a key was masked before anything was looked at.
      const masks = r.log.split('\n').filter(l => l.startsWith('::add-mask::')).map(l => l.slice('::add-mask::'.length));
      // (Split as bash splits words: on spaces, tabs and new lines, with \r made a space.)
      assertEquals(masks, value.replaceAll('\r', ' ').split(/[ \t\n]+/).filter(w => w.length >= 8), `${what}: masks`);
      if (kind === PRIVATE) {
        assert(log.includes('holds a private key') && log.includes('must never be stored in GitHub'), `${what}: ${log}`);
      } else {
        assert(log.includes('must hold age public keys') && !log.includes('private key'), `${what}: ${log}`);
      }
    }

    // Public keys pass however they are laid out, Windows line endings included, and are written
    // one to a line, exactly.
    const other = await keyPair(s, 'second');
    const good = [
      ['one key', key.pub, [key.pub]],
      ['one key and a Windows line ending', `${key.pub}\r\n`, [key.pub]],
      ['two keys on Windows lines', crlf(`${key.pub}\n${other.pub}\n`), [key.pub, other.pub]],
      ['two keys on one line', `${key.pub} ${other.pub}`, [key.pub, other.pub]],
      ['two keys between tabs and blank lines', `\n\t${key.pub}\n\n${other.pub}\t\n`, [key.pub, other.pub]],
    ];
    for (const [what, value, keys] of good) {
      await Deno.remove(recipients).catch(() => {});
      const r = await runStep(s, 'check', { ...DB, RECIPIENTS: value });
      assertEquals(r.code, 0, `${what}: ${r.log}`);
      assertEquals(r.outputs.ready, 'true', what);
      assertEquals(await Deno.readTextFile(recipients), keys.map(k => `${k}\n`).join(''), what);
      assertEquals(r.log.split('\n').filter(l => l.startsWith('::add-mask::')).map(l => l.slice(12)), keys, `${what}: masks`);
      for (const k of keys) assertFalse(shown(r.log).includes(k), `${what}: the log shows a key`);
    }
  } finally {
    await cleanUp(s);
  }
});

drill('a failed backup leaves nothing readable and nothing to upload', async () => {
  const s = await sandbox();
  try {
    const key = await keyPair(s);
    // An age that "encrypts" by copying, to show the check after encrypting catches it.
    await Deno.mkdir(`${s.dir}/fake-age`);
    await Deno.writeTextFile(`${s.dir}/fake-age/age`, `#!/bin/bash
while [ $# -gt 1 ]; do case "$1" in --output) out=$2; shift 2 ;; --recipients-file) shift 2 ;; *) shift ;; esac; done
cp "$1" "$out"
`);
    await Deno.chmod(`${s.dir}/fake-age/age`, 0o755);

    const cases = [
      ['age is missing', {}, { path: `${s.shims}:${s.bin}` }, null],
      ['encryption fails (a broken recipients file)', {}, {}, 'not-a-recipient\n'],
      ['encryption fails (an empty recipients file)', {}, {}, ''],
      ['age gives back a readable file', {}, { path: `${s.shims}:${s.bin}:${s.dir}/fake-age` }, null],
      ['the database fails midway', { DRILL_FAIL_MIDWAY: '1' }, {}, null],
    ];
    for (const [what, env, opts, recipientsFile] of cases) {
      await Deno.remove(s.ws, { recursive: true });
      await Deno.mkdir(s.ws);
      const check = await runStep(s, 'check', { ...DB, RECIPIENTS: key.pub });
      assertEquals(check.code, 0, check.log);
      if (recipientsFile !== null) await Deno.writeTextFile(`${s.temp}/backup-recipients.txt`, recipientsFile);
      const r = await runStep(s, 'backup', { ...DB, ...env }, opts);
      assert(r.code !== 0, `${what}: the step passed\n${r.log}`);
      assertEquals(r.outputs.made, undefined, `${what}: the upload would run`);
      assertFalse(await exists(`${s.temp}/delve-content.json`), `${what}: the readable backup was left on the runner`);
      assertEquals(await files(s.ws), [], `${what}: something was left to upload`);
    }
  } finally {
    await cleanUp(s);
  }
});

drill('decryption keeps nothing when the key is wrong, the file is damaged or not encrypted', async () => {
  const s = await sandbox();
  const tag = `drill-${crypto.randomUUID().slice(0, 8)}`;
  try {
    const right = await keyPair(s, 'right');
    const wrong = await keyPair(s, 'wrong');
    assertEquals((await runStep(s, 'check', { ...DB, RECIPIENTS: right.pub })).code, 0);
    assertEquals((await runStep(s, 'backup', DB)).code, 0);
    const encrypted = await Deno.readFile(`${s.ws}/${BACKUP_UPLOAD}`);
    await Deno.mkdir(`${s.dir}/download`);
    const put = async (name, bytes) => {
      const path = `${s.dir}/download/${tag}-${name}.json.age`;
      await Deno.writeFile(path, bytes);
      return path;
    };
    const flip = at => {
      const b = encrypted.slice();
      b[at] ^= 0x01;
      return b;
    };

    const cases = [
      ['the wrong key', await put('wrong-key', encrypted), wrong.file, 'no identity matched'],
      ['a damaged ending', await put('damaged-end', flip(encrypted.length - 10)), right.file, 'Decryption failed'],
      ['a damaged middle', await put('damaged-middle', flip(Math.floor(encrypted.length / 2))), right.file, 'Decryption failed'],
      ['a damaged header', await put('damaged-header', flip(HEADER.length + 20)), right.file, 'Decryption failed'],
      ['a readable file named .age', await put('readable', await Deno.readFile(`${s.keep}/original.json`)), right.file, 'isn\'t age-encrypted'],
    ];
    for (const [what, file, key, message] of cases) {
      const r = await decrypt(file, key);
      assertEquals(r.code, 1, `${what}: ${r.log}`);
      assert(r.log.includes(message), `${what}: ${r.log}`);
      assertEquals(await leftovers(tag), [], `${what}: something was kept`);
    }

    // A key kept inside the checkout is refused (git ignores backups/, so this copy can't be
    // committed while the test runs; it is shredded right after).
    const inside = `${RESTORE}/${tag}-key.txt`;
    await Deno.mkdir(RESTORE, { recursive: true, mode: 0o700 });
    await Deno.copyFile(right.file, inside);
    await Deno.chmod(inside, 0o600);
    try {
      const r = await decrypt(await put('key-inside', encrypted), inside);
      assertEquals(r.code, 1, r.log);
      assert(r.log.includes('inside the repository folder'), r.log);
    } finally {
      await exec(which('shred') ?? 'rm', which('shred') ? ['--zero', '--remove', inside] : ['-f', inside]);
    }
    assertEquals(await leftovers(tag), []);

    // A file that is already there isn't replaced.
    const good = await put('twice', encrypted);
    assertEquals((await decrypt(good, right.file)).code, 0);
    const first = await sha256(`${RESTORE}/${tag}-twice.json`);
    const again = await decrypt(good, right.file);
    assertEquals(again.code, 1, again.log);
    assert(again.log.includes('already exists'), again.log);
    assertEquals(await sha256(`${RESTORE}/${tag}-twice.json`), first);
    assertEquals(await leftovers(tag), [`${tag}-twice.json`]);
  } finally {
    await removeLeftovers(tag);
    await cleanUp(s);
  }
});

drill('decryption refuses a restore folder git would not ignore', async () => {
  const s = await sandbox();
  try {
    const key = await keyPair(s);
    // A small backup, encrypted to the temporary key.
    const plain = `${s.dir}/small.json`;
    await Deno.writeTextFile(plain, JSON.stringify({ version: 1, createdAt: 'now', counts: {}, tables: {} }));
    const file = `${s.dir}/small.json.age`;
    assertEquals((await exec(tools().age, ['--encrypt', '--recipient', key.pub, '--output', file, plain])).code, 0);

    // A copy of the task in a fresh git checkout, with different ignore rules.
    const repo = `${s.dir}/repo`;
    await Deno.mkdir(`${repo}/tools`, { recursive: true });
    await Deno.copyFile(`${ROOT}/tools/backup-decrypt.mjs`, `${repo}/tools/backup-decrypt.mjs`);
    assertEquals((await exec('git', ['init', '-q', repo])).code, 0);
    const run = () =>
      exec(Deno.execPath(), ['run', '--allow-read', `--allow-write=${repo}/backups`, '--allow-run=age,git', `${repo}/tools/backup-decrypt.mjs`, file, key.file], {
        cwd: repo,
        env: { PATH: `${tools().ageDir}:${Deno.env.get('PATH')}` },
      });

    for (const [what, ignore] of [['no rule', ''], ['backups/restore/ un-ignored', 'backups/*\n!backups/restore/\n']]) {
      await Deno.writeTextFile(`${repo}/.gitignore`, ignore);
      const r = await run();
      assertEquals(r.code, 1, `${what}: ${r.log}`);
      assert(r.log.includes('doesn\'t ignore'), `${what}: ${r.log}`);
      assertEquals(await files(`${repo}/backups`).catch(() => []), [], `${what}: something was written`);
    }

    // With backups/ ignored, the same copy decrypts: the refusals were about the rule.
    await Deno.writeTextFile(`${repo}/.gitignore`, 'backups/\n');
    const ok = await run();
    assertEquals(ok.code, 0, ok.log);
    assertEquals(await files(`${repo}/backups`), ['restore/small.json']);
  } finally {
    await cleanUp(s);
  }
});

drill('the restore command refuses the live project, SUPABASE_DB_URL\'s database and any database in use', async () => {
  const s = await sandbox();
  try {
    // A backup of the seed, and a database standing in for the live game: questions, today's
    // challenge, a player who answered, a signed-up user, and its own settings.
    const seed = await Deno.readTextFile(`${ROOT}/supabase/seed.sql`);
    const src = await createLocalDb();
    await src.exec(seed);
    const file = `${s.keep}/backup.json`;
    await Deno.writeTextFile(file, JSON.stringify(await createBackup(src)));
    await src.close();
    const live = await createLocalDb();
    await live.exec(seed);
    await scheduleDay(live, await currentDay(live));
    const { rows: [q] } = await live.query(`select id from questions where status in ('approved', 'published') limit 1`);
    await submitAnswer(live, { questionId: q.id, playerId: crypto.randomUUID(), context: 'practice', raw: 'something' });
    await live.query('insert into auth.users (id) values ($1)', [crypto.randomUUID()]);
    await live.query(`update scoring_config set value = value || '{"cooldown_days": 5}' where key = 'daily'`);
    const before = await everything(live);

    const ref = liveProjectRef(await Deno.readTextFile(`${ROOT}/js/config.js`));
    assert(ref, 'js/config.js names the live project');
    const { server, url } = await serve(live);
    try {
      const cases = [
        ['only SUPABASE_DB_URL set, as for backups', { SUPABASE_DB_URL: url() }, [], /Set RESTORE_DB_URL/],
        ['RESTORE_DB_URL the same as SUPABASE_DB_URL', { SUPABASE_DB_URL: url(), RESTORE_DB_URL: url() }, [], /same database as SUPABASE_DB_URL/],
        // The live project's pooler address, pointed here: refused before connecting.
        ['the live project\'s address', { RESTORE_DB_URL: url(`postgres.${ref}`) }, [], /live project/],
        ['a database in use', { RESTORE_DB_URL: url() }, [], /already holds data \(.*questions/],
        ['--local', { RESTORE_DB_URL: url() }, ['--local'], /--local is for dry-run backups/],
      ];
      for (const [what, env, extra, why] of cases) {
        const r = await restoreWith(file, env, extra);
        assertEquals(r.code, 1, `${what}: ${r.log}`);
        assert(why.test(r.log), `${what}: ${r.log}`);
        assert(/nothing was restored/i.test(r.log), `${what}: ${r.log}`);
        assertFalse(r.log.includes('drill-password'), `${what}: the address was printed`);
        assertFalse(r.log.includes('Restored from'), what);
      }
    } finally {
      await server.stop();
    }
    assertEquals(await everything(live), before, 'the stand-in for the live game is exactly as it was');
    await live.close();
  } finally {
    await cleanUp(s);
  }
});
