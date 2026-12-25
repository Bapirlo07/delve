#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-env --allow-run=pg_dump,pg_restore,git
// Makes the full database backup archive (engine/full-backup.js says what is in it): every table
// of the game's own and the Supabase Auth records of players' accounts, from one snapshot, with a
// manifest, as one readable delve-full-database.tar.gz. The Full database backup Action encrypts
// it with age at once and uploads only the encrypted file (.github/workflows/full-database-backup.yml).
//
//   SUPABASE_DB_URL=… deno task full-backup --out <folder>/delve-full-database.tar.gz
//
// The archive is readable: it holds every player's data. Write it outside the checkout (the
// Action writes it in the runner's temporary folder) or under backups/, which git ignores, and
// encrypt or delete it straight away. Needs pg_dump and pg_restore at least as new as the
// database's PostgreSQL. It never prints the address, a row or a key.

import { FullBackupError } from '../engine/full-backup.js';
import { makeFullBackup, repoRoot, shownError } from './full-database.js';

const args = Deno.args;
const i = args.indexOf('--out');
const out = i >= 0 ? args[i + 1] : null;
const url = Deno.env.get('SUPABASE_DB_URL') ?? '';

try {
  if (args.length !== 2 || i !== 0) throw new FullBackupError('Usage: deno task full-backup --out <folder>/delve-full-database.tar.gz');
  await makeFullBackup({ url, out, root: await repoRoot() });
} catch (e) {
  // A driver error can name the host or user; neither is shown.
  console.error(shownError(e, url, 'The backup failed'));
  Deno.exit(1);
}
