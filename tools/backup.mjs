#!/usr/bin/env -S deno run --allow-net --allow-read --allow-write --allow-env
// Backs up the question bank to a JSON file, or restores one (see engine/backup.js for what is
// and isn't included).
//
//   deno task backup                        writes backups/delve-content-<date>.json
//   deno task backup --out file.json        writes there instead
//   deno task backup --local                backs up an in-memory copy of the seed (a dry run)
//   RESTORE_DB_URL='<scratch project>' deno task backup --restore file.json
//                                           loads a backup into a fresh, empty project
//
// A backup reads SUPABASE_DB_URL (unless --local). A restore never does: it writes only to the
// address given in RESTORE_DB_URL, refuses the live project's (tools/restore-target.js), and
// refuses any database that already holds data (engine/backup.js).

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions } from '../engine/db.js';
import { createBackup, restoreBackup } from '../engine/backup.js';
import { createLocalDb } from './local-db.js';
import { liveProjectRef, restoreTargetProblem } from './restore-target.js';

const args = Deno.args;
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const connect = url => fromPostgresJs(postgres(url, postgresOptions({ max: 1, prepare: false, onnotice: () => {}, connect_timeout: 15 })));

const restore = opt('--restore');
if (restore) {
  const config = await Deno.readTextFile(new URL('../js/config.js', import.meta.url)).catch(() => '');
  const restoreUrl = Deno.env.get('RESTORE_DB_URL');
  const problem = args.includes('--local')
    ? '--local is for dry-run backups; a restore needs RESTORE_DB_URL.'
    : restoreTargetProblem({ restoreUrl, liveUrl: Deno.env.get('SUPABASE_DB_URL'), liveRef: liveProjectRef(config) });
  if (problem) {
    console.error(`${problem} Nothing was restored.`);
    Deno.exit(1);
  }
  const backup = JSON.parse(await Deno.readTextFile(restore));
  const db = connect(restoreUrl);
  try {
    const restored = await restoreBackup(db, backup);
    console.log(`Restored from ${restore} (made ${backup.createdAt}):`);
    for (const [t, n] of Object.entries(restored)) console.log(`  ${t}: ${n} of ${backup.counts?.[t] ?? '?'} rows added`);
  } catch (e) {
    console.error(e.message);
    Deno.exitCode = 1;
  } finally {
    await db.close?.();
  }
  Deno.exit();
}

let db;
if (args.includes('--local')) {
  db = await createLocalDb();
  await db.exec(await Deno.readTextFile(new URL('../supabase/seed.sql', import.meta.url)));
} else {
  const url = Deno.env.get('SUPABASE_DB_URL');
  if (!url) {
    console.log('SUPABASE_DB_URL is not set; nothing to back up. Use --local for a dry run.');
    Deno.exit(0);
  }
  db = connect(url);
}

try {
  const backup = await createBackup(db);
  const out = opt('--out') || `backups/delve-content-${backup.createdAt.slice(0, 10)}.json`;
  const dir = out.includes('/') ? out.slice(0, out.lastIndexOf('/')) : null;
  if (dir) await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(out, JSON.stringify(backup));
  console.log(`Backup written to ${out}`);
  for (const [t, n] of Object.entries(backup.counts)) console.log(`  ${t}: ${n}`);
} finally {
  await db.close?.();
}
