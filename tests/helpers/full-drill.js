// Shared by the full database backup drill (tests/full-database-encryption.test.js and
// tests/full-database-restore.test.js, `deno task full-backup-drill`): running the real tools with
// a clean environment, throwaway age keys, and tidying backups/restore/ afterwards.

import { assert, assertEquals } from '@std/assert';
import { pgBin } from './pg-cluster.js';

export const CAN_RUN = ['run', 'write'].every(name => Deno.permissions.querySync({ name }).state === 'granted');
export const drill = (name, fn) => Deno.test({ name, ignore: !CAN_RUN, sanitizeOps: false, sanitizeResources: false, fn });

export const ROOT = await Deno.realPath(decodeURIComponent(new URL('../../', import.meta.url).pathname));
export const RESTORE = `${ROOT}/backups/restore`;
export const HEADER = 'age-encryption.org/v1';
export const text = bytes => new TextDecoder().decode(bytes);
export const exists = path => Deno.lstat(path).then(() => true, () => false);
// Folders the drill makes in the checkout are removed again; ones that were already there stay.
const HAD = { backups: await exists(`${ROOT}/backups`), restore: await exists(RESTORE) };

export function which(cmd) {
  for (const dir of (Deno.env.get('PATH') || '').split(':')) {
    try {
      if (Deno.statSync(`${dir}/${cmd}`).isFile) return `${dir}/${cmd}`;
    } catch { /* not here */ }
  }
  return null;
}
export function ageTools() {
  const age = which('age');
  const keygen = which('age-keygen');
  if (!age || !keygen) throw new Error('age isn\'t installed (https://age-encryption.org); this drill needs the real one');
  return { age, keygen, ageDir: age.slice(0, age.lastIndexOf('/')) };
}
// PATH for the tools under test: PostgreSQL's programs, age, and the system's.
export function toolPath() {
  const bin = pgBin();
  if (!bin) throw new Error('PostgreSQL isn\'t installed; this drill needs the real one. Arch: sudo pacman -S postgresql');
  return [bin, ageTools().ageDir, '/usr/local/bin', '/usr/bin', '/bin'].join(':');
}

export async function exec(cmd, args, { cwd = ROOT, env = {}, clear = false } = {}) {
  const base = clear ? {} : { PATH: Deno.env.get('PATH'), HOME: Deno.env.get('HOME') };
  const r = await new Deno.Command(cmd, { args, cwd, env: { ...base, ...env }, clearEnv: clear, stdout: 'piped', stderr: 'piped' }).output();
  return { code: r.code, out: text(r.stdout), log: text(r.stdout) + text(r.stderr) };
}
// What Deno itself needs from the environment, and nothing else from the shell running the drill.
const denoEnv = () => Object.fromEntries(['HOME', 'DENO_DIR', 'XDG_CACHE_HOME'].flatMap(k => Deno.env.get(k) ? [[k, Deno.env.get(k)]] : []));

// The real commands, as the docs give them, with only the variables given here.
export const fullRestore = (file, key, env = {}, extra = []) =>
  exec(Deno.execPath(), ['task', '--quiet', '--config', `${ROOT}/deno.json`, 'full-restore', file, key, ...extra], {
    clear: true, env: { ...denoEnv(), PATH: toolPath(), ...env },
  });
export const fullBackup = (out, env = {}) =>
  exec(Deno.execPath(), ['task', '--quiet', '--config', `${ROOT}/deno.json`, 'full-backup', '--out', out], {
    clear: true, env: { ...denoEnv(), PATH: toolPath(), ...env },
  });

export async function files(dir, rel = '') {
  const out = [];
  for await (const e of Deno.readDir(dir)) {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory) out.push(`${path}/`, ...await files(`${dir}/${e.name}`, path));
    else out.push(path);
  }
  return out.sort();
}
export const sha256 = async path =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await Deno.readFile(path))), b => b.toString(16).padStart(2, '0')).join('');

// age-keygen 1.3 and later make post-quantum keys (age1pq1…) unless told not to; the workflows,
// and the age Ubuntu's runners install, take only the classic ones (age1… and 58 characters).
let classic = null;
export async function keygenArgs() {
  classic ??= (await exec(ageTools().keygen, ['--help'])).log.includes('-pq=false') ? ['-pq=false'] : [];
  return classic;
}
export async function keyPair(dir, name = 'key') {
  const file = `${dir}/${name}.txt`;
  assertEquals((await exec(ageTools().keygen, [...await keygenArgs(), '-o', file])).code, 0);
  const pub = (await exec(ageTools().keygen, ['-y', file])).out.trim();
  const secret = (await Deno.readTextFile(file)).split('\n').find(l => l.startsWith('AGE-SECRET-KEY-'));
  assert(/^age1[02-9ac-hj-np-z]{58}$/.test(pub) && secret);
  return { file, pub, secret };
}
export async function encrypt(plain, out, ...pubs) {
  const r = await exec(ageTools().age, ['--encrypt', ...pubs.flatMap(p => ['-r', p]), '--output', out, plain]);
  assertEquals(r.code, 0, r.log);
  return out;
}

// A private folder for one test (keys, downloads), shredding its keys when done.
export async function scratch(prefix) {
  const dir = await Deno.makeTempDir({ prefix });
  await Deno.chmod(dir, 0o700);
  await Deno.mkdir(`${dir}/keys`, { mode: 0o700 });
  return {
    dir,
    keys: `${dir}/keys`,
    async remove() {
      const shred = which('shred');
      for (const f of await files(`${dir}/keys`).catch(() => [])) {
        const path = `${dir}/keys/${f}`;
        if (shred) await exec(shred, ['--zero', '--remove', path]);
        else {
          await Deno.writeFile(path, new Uint8Array((await Deno.stat(path)).size));
          await Deno.remove(path);
        }
      }
      await Deno.remove(dir, { recursive: true });
    },
  };
}

// What is in backups/restore/ now; tidy() removes whatever a test added there.
export const restoreDirNow = async () => new Set(await files(RESTORE).catch(() => []));
export async function tidy(before) {
  const now = await files(RESTORE).catch(() => []);
  for (const f of now.filter(f => !before.has(f) && !f.includes('/'))) await Deno.remove(`${RESTORE}/${f}`, { recursive: true }).catch(() => {});
  for (const f of now.filter(f => !before.has(f) && f.endsWith('/') && f.split('/').length === 2)) await Deno.remove(`${RESTORE}/${f}`, { recursive: true }).catch(() => {});
  if (!HAD.restore) await Deno.remove(RESTORE).catch(() => {});
  if (!HAD.backups) await Deno.remove(`${ROOT}/backups`).catch(() => {});
}
// New things in backups/restore/ that aren't a restore report: decrypted files left behind.
export async function leftoversSince(before) {
  return (await files(RESTORE).catch(() => [])).filter(f => !before.has(f) && !/^full-restore-report-[\w-]+\.json$/.test(f));
}

// Strings from the source database that must never appear in a log or an upload: players'
// names, an editor's email, sign-in tokens and keys, addresses, answers.
export async function samples(db) {
  const out = new Set();
  const add = v => typeof v === 'string' && v.length >= 6 && out.add(v);
  for (const r of (await db.query(`select display_name from profiles where display_name is not null`)).rows) add(r.display_name);
  for (const r of (await db.query(`select email from auth.users where email is not null`)).rows) add(r.email);
  for (const r of (await db.query(`select token from auth.refresh_tokens`)).rows) add(r.token);
  for (const r of (await db.query(`select refresh_token_hmac_key as k, host(ip) as ip from auth.sessions`)).rows) {
    add(r.k);
    add(r.ip);
  }
  for (const r of (await db.query(`select raw_text from player_submissions where context = 'practice'`)).rows) add(r.raw_text);
  assert(out.size >= 10, 'the drill database has data to look for');
  return [...out];
}
