// A throwaway PostgreSQL server for drills that need the real thing (a process killed in the
// middle of a transaction, which PGlite can't show): a cluster in a temporary folder, listening
// on a free port on 127.0.0.1 only, with databases laid out as the PGlite tests have them
// (tools/local-db.js: the same stand-in for Supabase, then every migration).

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions } from '../../engine/db.js';
import { migrationFiles, SUPABASE_STUB } from '../../tools/local-db.js';

const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);

// PostgreSQL's programs: on PATH (Arch, Homebrew), or in Debian and Ubuntu's versioned folder.
function pgBin() {
  for (const d of (Deno.env.get('PATH') || '').split(':')) {
    try {
      if (Deno.statSync(`${d}/initdb`).isFile) return d;
    } catch { /* next */ }
  }
  try {
    const versions = [...Deno.readDirSync('/usr/lib/postgresql')].map(e => Number(e.name)).filter(Boolean).sort((a, b) => b - a);
    for (const v of versions) {
      try {
        if (Deno.statSync(`/usr/lib/postgresql/${v}/bin/initdb`).isFile) return `/usr/lib/postgresql/${v}/bin`;
      } catch { /* next */ }
    }
  } catch { /* no Debian layout */ }
  throw new Error('PostgreSQL isn\'t installed (initdb, pg_ctl); this drill needs the real one. Arch: sudo pacman -S postgresql');
}

async function run(cmd, args) {
  const r = await new Deno.Command(cmd, { args, env: { LC_ALL: 'C' }, stdin: 'null', stdout: 'piped', stderr: 'piped' }).output();
  if (r.code !== 0) throw new Error(`${cmd} failed: ${new TextDecoder().decode(r.stderr)}`);
}

function freePort() {
  const l = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = l.addr.port;
  l.close();
  return port;
}

export async function startPostgres() {
  const bin = pgBin();
  const dir = await Deno.makeTempDir({ prefix: 'delve-drill-pg-' });
  const port = freePort();
  await run(`${bin}/initdb`, ['-D', `${dir}/data`, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--locale=C.UTF-8', '--no-sync']);
  const opts = `-c listen_addresses=127.0.0.1 -p ${port} -k ${dir} -c fsync=off -c synchronous_commit=off -c full_page_writes=off`;
  await run(`${bin}/pg_ctl`, ['-D', `${dir}/data`, '-o', opts, '-l', `${dir}/log`, '-w', 'start']);
  const url = name => `postgresql://postgres@127.0.0.1:${port}/${name}`;
  // Runs SQL that may hold several statements.
  async function exec(name, text) {
    const sql = postgres(url(name), { max: 1, onnotice: () => {} });
    try {
      await sql.unsafe(text);
    } finally {
      await sql.end();
    }
  }
  return {
    dir,
    url,
    exec,
    connect: name => fromPostgresJs(postgres(url(name), postgresOptions({ max: 2, onnotice: () => {} }))),
    // A database with the stand-in for Supabase and every migration.
    async createDb(name) {
      await exec('postgres', `create database ${name}`);
      await exec(name, SUPABASE_STUB);
      for (const file of await migrationFiles()) {
        try {
          await exec(name, await Deno.readTextFile(new URL(file, MIGRATIONS)));
        } catch (e) {
          throw new Error(`Migration ${file} failed: ${e.message}`);
        }
      }
    },
    async stop() {
      await run(`${bin}/pg_ctl`, ['-D', `${dir}/data`, '-m', 'immediate', '-w', 'stop']).catch(() => {});
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    },
  };
}
