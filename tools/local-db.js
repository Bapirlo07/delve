// A fresh in-memory Postgres with Delve's migrations applied, for tests and local tools.
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS = new URL('../supabase/migrations/', import.meta.url);

// Supabase provides the auth schema, the anon/authenticated roles and default table grants.
// This reproduces the parts the migrations rely on. Also used on a real PostgreSQL by
// tests/helpers/local-postgres.js.
export const SUPABASE_STUB = `
  create schema auth;
  create table auth.users (id uuid primary key, email varchar(255));
  -- Supabase Auth's sign-in log, as Supabase defines it (no link to auth.users).
  create table auth.audit_log_entries (instance_id uuid, id uuid primary key, payload json,
    created_at timestamptz default now(), ip_address varchar(64) not null default '');
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
  end $$;
  grant usage on schema public, auth to anon, authenticated;
  alter default privileges in schema public grant all on tables to anon, authenticated;
  alter default privileges in schema public grant all on sequences to anon, authenticated;
  alter default privileges in schema public grant execute on functions to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
`;

export async function migrationFiles() {
  const names = [];
  for await (const e of Deno.readDir(MIGRATIONS)) if (e.isFile && e.name.endsWith('.sql')) names.push(e.name);
  return names.sort();
}

export async function createLocalDb() {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const name of await migrationFiles()) {
    const sql = await Deno.readTextFile(new URL(name, MIGRATIONS));
    try {
      await db.exec(sql);
    } catch (e) {
      throw new Error(`Migration ${name} failed: ${e.message}`);
    }
  }
  return db;
}

// Runs fn with the session acting as a Supabase role (and optionally a signed-in user).
export async function asRole(db, role, userId, fn) {
  await db.exec(`set role ${role}`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId || '']);
  try {
    return await fn();
  } finally {
    await db.exec('reset role');
    await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
  }
}

export async function makeUser(db, role = 'player') {
  const id = crypto.randomUUID();
  await db.query('insert into auth.users (id) values ($1)', [id]);
  await db.query('update profiles set role = $2, display_name = $3 where id = $1', [id, role, role]);
  return id;
}
