#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write=backups --allow-env --allow-run=age,git,pg_restore,psql
// Restores a full database backup (delve-full-database.tar.gz.age, from the Full database backup
// Action) into a fresh Supabase project, never the live one. docs/operations.md, Full Database
// Backup and Recovery, has the whole procedure.
//
//   RESTORE_DB_URL='<fresh project's address>' deno task full-restore <file.tar.gz.age> <private key file> [--check]
//
// In order, stopping at the first problem with nothing written:
//   1. the archive: age-encrypted, decrypts with the key (kept outside the checkout), a known
//      format whose manifest matches its dump byte for byte, and a dump that holds only the rows
//      of the manifest's tables and its sequences' values;
//   2. the destination: given in RESTORE_DB_URL (never SUPABASE_DB_URL, the live project or its
//      pooler), empty but for what its migrations add, with the backup's migrations, columns and
//      a compatible Supabase Auth schema, and a user that may write each table;
//   3. the restore: one transaction (psql --single-transaction). The migrations' own rows give
//      way to the backup's, ordinary triggers stay off for that transaction only, and every row
//      count, link and sequence is checked before it commits. Any failure rolls it all back;
//   4. a report, read back from the restored database (also saved under backups/restore/).
// With --check it stops after step 2. The decrypted files live in one folder under
// backups/restore/ (ignored by git) and are removed when it ends, whether it worked or not. The
// encrypted file and the key are left as they are.

import { FullBackupError } from '../engine/full-backup.js';
import { liveProjectRef } from './restore-target.js';
import { repoRoot, restoreFullBackup, RESTORE_DIR, shownError } from './full-database.js';

const args = Deno.args.filter(a => a !== '--check');
const check = Deno.args.includes('--check');
const restoreUrl = Deno.env.get('RESTORE_DB_URL');

try {
  if (args.length !== 2 || Deno.args.length - args.length > 1) {
    throw new FullBackupError('Usage: RESTORE_DB_URL=\'<fresh project>\' deno task full-restore <delve-full-database.tar.gz.age> <private key file> [--check]');
  }
  const root = await repoRoot();
  const config = await Deno.readTextFile(`${root}/js/config.js`).catch(() => '');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await restoreFullBackup({
    file: args[0],
    identity: args[1],
    restoreUrl,
    liveUrl: Deno.env.get('SUPABASE_DB_URL'),
    liveRef: liveProjectRef(config),
    root,
    check,
    reportFile: `${root}/${RESTORE_DIR}/full-restore-report-${stamp}.json`,
  });
} catch (e) {
  console.error(shownError(e, restoreUrl, 'The restore failed'));
  Deno.exit(1);
}
