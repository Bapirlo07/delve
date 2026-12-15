#!/usr/bin/env -S deno run --allow-read --allow-write=backups --allow-run=age,git
// Decrypts an encrypted question-bank backup (delve-content.json.age, from the Question bank
// backup Action) into backups/restore/, and nowhere else. git ignores that folder, so the
// readable backup can't be committed, and GitHub Pages publishes only committed files.
//
//   deno task backup-decrypt <file.json.age> <private key file>
//
// Then `RESTORE_DB_URL='<scratch project>' deno task backup --restore backups/restore/<file>.json`,
// and delete the readable file.
//
// It refuses, and writes nothing, if git doesn't ignore the folder, if the key file is inside this
// checkout, if the file isn't age-encrypted or if a file of that name is already there. If
// decryption fails, nothing is left behind.

const HEADER = 'age-encryption.org/v1';
const DIR = 'backups/restore';

function fail(message) {
  console.error(message);
  Deno.exit(1);
}

const [input, identity, ...extra] = Deno.args;
if (!input || !identity || extra.length) fail('Usage: deno task backup-decrypt <file.json.age> <private key file>');

const root = await Deno.realPath(decodeURIComponent(new URL('../', import.meta.url).pathname));

// The file must be an age file.
const name = input.split('/').pop().replace(/\.age$/, '');
if (!input.endsWith('.age') || !/^[\w-][\w.-]*$/.test(name)) fail(`${input} isn't an encrypted backup (a .age file).`);
let head = '';
try {
  const f = await Deno.open(input);
  const buf = new Uint8Array(HEADER.length);
  const n = await f.read(buf);
  f.close();
  head = new TextDecoder().decode(buf.subarray(0, n ?? 0));
} catch (e) {
  fail(`Can't read ${input}: ${e.message}`);
}
if (head !== HEADER) fail(`${input} isn't age-encrypted, so nothing was decrypted.`);

// The private key stays outside the checkout, where it can't be committed.
let key;
try {
  key = await Deno.realPath(identity);
} catch {
  fail(`Can't find the key file ${identity}.`);
}
if (key === root || key.startsWith(root + '/')) {
  fail('The private key file is inside the repository folder, so nothing was decrypted. Move it outside (your home folder, for example) and never commit it.');
}

// The readable file may only go where git ignores it.
const rel = `${DIR}/${name}`;
const out = `${root}/${rel}`;
async function git(...args) {
  try {
    return (await new Deno.Command('git', { args: ['-C', root, ...args], stdout: 'null', stderr: 'null' }).output()).code;
  } catch {
    return -1;
  }
}
if (await git('rev-parse', '--is-inside-work-tree') !== 0) fail('This folder isn\'t a git checkout, so the restore folder can\'t be checked. Nothing was decrypted.');
if (await git('check-ignore', '-q', '--', rel) !== 0) {
  fail(`git doesn't ignore ${DIR}/, so a readable backup there could be committed and published. Nothing was decrypted; check that .gitignore still has backups/.`);
}
if (await git('ls-files', '--error-unmatch', '--', rel) === 0) fail(`${rel} is tracked by git. Nothing was decrypted.`);
try {
  await Deno.lstat(out);
  fail(`${rel} already exists. Move or delete it first.`);
} catch (e) {
  if (!(e instanceof Deno.errors.NotFound)) throw e;
}

await Deno.mkdir(`${root}/${DIR}`, { recursive: true, mode: 0o700 });
await Deno.chmod(`${root}/${DIR}`, 0o700);

// Decrypt beside the final name, and keep the result only if it is whole and is a backup.
const partial = `${out}.partial-${Deno.pid}`;
const discard = () => Deno.remove(partial).catch(() => {});
let result;
try {
  result = await new Deno.Command('age', { args: ['--decrypt', '--identity', key, '--output', partial, input], stdout: 'null', stderr: 'piped' }).output();
} catch (e) {
  await discard();
  fail(e instanceof Deno.errors.NotFound ? 'age isn\'t installed (https://age-encryption.org). Nothing was decrypted.' : `age didn't run: ${e.message}`);
}
if (result.code !== 0) {
  await discard();
  fail(`Decryption failed, and nothing was kept: ${new TextDecoder().decode(result.stderr).trim()}`);
}
try {
  await Deno.chmod(partial, 0o600);
  const backup = JSON.parse(await Deno.readTextFile(partial));
  if (!backup || typeof backup.tables !== 'object' || !backup.version) throw new Error();
} catch {
  await discard();
  fail('The decrypted file isn\'t a Delve backup, so it wasn\'t kept.');
}
await Deno.rename(partial, out);

console.log(`Decrypted to ${rel}. git ignores it, so it can't be committed or published.`);
console.log(`Restore it into a fresh scratch project (never the live one) with: RESTORE_DB_URL='<scratch project address>' deno task backup --restore ${rel}`);
console.log(`Then delete it:  rm ${rel}`);
