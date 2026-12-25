// A throwaway PostgreSQL cluster laid out like a Supabase project, for the full backup drill
// (tests/full-database-*.test.js). Nothing here touches a real project or real data.
//
// - The cluster's superuser is supabase_admin. The tools connect as `postgres`, which, as on
//   Supabase, isn't a superuser: it owns the game's tables, bypasses row-level security, may set
//   session_replication_role, and has every right on Supabase Auth's tables without owning them.
// - Each database gets an auth schema owned by supabase_auth_admin with the tables, columns,
//   generated columns, links, enums and row-level security of Supabase Auth's own migrations
//   (github.com/supabase/auth, late 2026), then Delve's migrations, applied by `postgres` and
//   recorded in supabase_migrations.schema_migrations as `supabase db push` records them.
// - It listens only on 127.0.0.1 and a socket in its own folder, with a password, and is
//   stopped and deleted by stop().

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions } from '../../engine/db.js';
import { currentDay, scheduleDay } from '../../engine/scheduler.js';
import { submitAnswer } from '../../engine/validate.js';
import { advance, createRoom, joinRoom, startRaid } from '../../engine/raid.js';
import { handleRaid } from '../../engine/raid-api.js';
import { lockDailyScoring, snapshotRarity } from '../../engine/rarity.js';
import { checkRateLimit } from '../../engine/rate-limit.js';
import { qualified } from '../../engine/full-backup.js';
import { AUTH_SCHEMA } from './supabase-auth.js';

const ROOT = await Deno.realPath(decodeURIComponent(new URL('../../', import.meta.url).pathname));
const text = bytes => new TextDecoder().decode(bytes);

// PostgreSQL's programs: on PATH (Arch, Homebrew), or in Debian and Ubuntu's versioned folder.
export function pgBin() {
  const onPath = (Deno.env.get('PATH') || '').split(':').find(d => {
    try {
      return Deno.statSync(`${d}/initdb`).isFile;
    } catch {
      return false;
    }
  });
  if (onPath) return onPath;
  try {
    const versions = [...Deno.readDirSync('/usr/lib/postgresql')].map(e => Number(e.name)).filter(Boolean).sort((a, b) => b - a);
    for (const v of versions) {
      try {
        if (Deno.statSync(`/usr/lib/postgresql/${v}/bin/initdb`).isFile) return `/usr/lib/postgresql/${v}/bin`;
      } catch { /* next */ }
    }
  } catch { /* no Debian layout */ }
  return null;
}

// Puts PostgreSQL's programs first on this process's PATH, so the tools find the same ones.
export function usePgBin() {
  const bin = pgBin();
  if (!bin) throw new Error('PostgreSQL isn\'t installed (initdb, postgres, pg_dump, pg_restore, psql); this drill needs the real one. Arch: sudo pacman -S postgresql');
  const path = Deno.env.get('PATH') || '';
  if (!path.split(':').includes(bin)) Deno.env.set('PATH', `${bin}:${path}`);
  return bin;
}

async function exec(cmd, args, { env = {}, input } = {}) {
  const c = new Deno.Command(cmd, { args, env: { PATH: Deno.env.get('PATH'), LC_ALL: 'C', ...env }, clearEnv: true, stdin: input ? 'piped' : 'null', stdout: 'piped', stderr: 'piped' });
  const p = c.spawn();
  if (input) {
    const w = p.stdin.getWriter();
    await w.write(new TextEncoder().encode(input));
    await w.close();
  }
  const r = await p.output();
  return { code: r.code, out: text(r.stdout), err: text(r.stderr) };
}

function freePort() {
  const l = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const port = l.addr.port;
  l.close();
  return port;
}

export const ADMIN = 'supabase_admin';

// The roles every Supabase project has (as far as the migrations and the tools need them).
const ROLES = (password) => `
create role postgres login password '${password}' createrole createdb bypassrls;
create role supabase_auth_admin nologin noinherit;
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
grant anon, authenticated, service_role to postgres;
grant set on parameter session_replication_role to postgres;
`;

export async function startCluster() {
  const bin = usePgBin();
  const dir = await Deno.makeTempDir({ prefix: 'delve-full-drill-pg-' });
  await Deno.chmod(dir, 0o700);
  const password = crypto.randomUUID().replaceAll('-', '');
  await Deno.writeTextFile(`${dir}/pw`, password, { mode: 0o600 });
  const init = await exec(`${bin}/initdb`, ['-D', `${dir}/data`, '-U', ADMIN, '--auth=scram-sha-256', `--pwfile=${dir}/pw`, '-E', 'UTF8', '--locale=C.UTF-8', '--no-sync']);
  if (init.code !== 0) throw new Error(`initdb failed: ${init.err}`);
  const port = freePort();
  const opts = `-c listen_addresses=127.0.0.1 -p ${port} -k ${dir} -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=40`;
  const start = await exec(`${bin}/pg_ctl`, ['-D', `${dir}/data`, '-o', opts, '-l', `${dir}/log`, '-w', 'start']);
  if (start.code !== 0) throw new Error(`postgres didn't start: ${start.err}\n${await Deno.readTextFile(`${dir}/log`).catch(() => '')}`);
  const cluster = {
    dir,
    port,
    password,
    url: (db, user = 'postgres') => `postgresql://${user}:${password}@127.0.0.1:${port}/${db}`,
    // Runs SQL through psql, stopping at the first error.
    async psql(db, sql, { user = 'postgres', file } = {}) {
      const r = await exec('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', ...(file ? ['-f', file] : [])], {
        env: { PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: user, PGPASSWORD: password, PGDATABASE: db },
        input: file ? undefined : sql,
      });
      if (r.code !== 0) throw new Error(`psql failed in ${db}: ${r.err}`);
      return r.out;
    },
    connect(db, user = 'postgres') {
      return fromPostgresJs(postgres(this.url(db, user), postgresOptions({ max: 2, onnotice: () => {} })));
    },
    async stop() {
      await exec(`${bin}/pg_ctl`, ['-D', `${dir}/data`, '-m', 'immediate', '-w', 'stop']);
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    },
  };
  await cluster.psql('postgres', ROLES(password), { user: ADMIN });
  return cluster;
}

export async function migrationFiles() {
  const names = [];
  for await (const e of Deno.readDir(`${ROOT}/supabase/migrations`)) if (e.isFile && e.name.endsWith('.sql')) names.push(e.name);
  return names.sort();
}

// A database laid out like a fresh Supabase project with Delve's migrations pushed to it.
// auth: SQL run after AUTH_SCHEMA (as supabase_auth_admin) to change it; migrations: how many to
// apply (all by default); seed: load the starting questions.
export async function supabaseDb(cluster, name, { auth = '', migrations = null, seed = false } = {}) {
  await cluster.psql('postgres', `create database ${name} owner postgres;`, { user: ADMIN });
  await cluster.psql(name, `create schema auth authorization supabase_auth_admin;
    set role supabase_auth_admin;
    ${AUTH_SCHEMA}
    ${auth}
    reset role;
    grant usage on schema auth to postgres, anon, authenticated, service_role;
    grant all on all tables in schema auth to postgres;
    grant all on all sequences in schema auth to postgres;
    grant execute on all functions in schema auth to postgres, anon, authenticated, service_role;
    create publication supabase_realtime;
    alter publication supabase_realtime owner to postgres;`, { user: ADMIN });
  await cluster.psql(name, `create schema supabase_migrations;
    create table supabase_migrations.schema_migrations (version text not null primary key, statements text[], name text);`);
  const files = await migrationFiles();
  for (const file of files.slice(0, migrations ?? files.length)) {
    await cluster.psql(name, null, { file: `${ROOT}/supabase/migrations/${file}` });
    const [, version, label] = /^(\d+)_(.+)\.sql$/.exec(file);
    await cluster.psql(name, `insert into supabase_migrations.schema_migrations (version, name) values ('${version}', '${label}');`);
  }
  if (seed) await cluster.psql(name, null, { file: `${ROOT}/supabase/seed.sql` });
}

const uuid = () => crypto.randomUUID();
const token = (n = 12) => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
const hmacKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

// An anonymous player as Supabase Auth makes one: the user, its session with the newer refresh
// token's per-session key, the 'anonymous' sign-in record and, for older tokens, refresh tokens.
async function anonymousPlayer(db, i, { legacyTokens = false } = {}) {
  const id = uuid();
  const sid = uuid();
  await db.query(`insert into auth.users (instance_id, id, aud, role, created_at, updated_at, last_sign_in_at, raw_app_meta_data, raw_user_meta_data, is_anonymous)
    values ('00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', now() - make_interval(days => $2), now(), now(), '{"provider":"anonymous","providers":["anonymous"]}', '{}', true)`, [id, i]);
  await db.query(`insert into auth.sessions (id, user_id, created_at, updated_at, aal, refreshed_at, user_agent, ip, refresh_token_hmac_key, refresh_token_counter)
    values ($1, $2, now(), now(), 'aal1', now()::timestamp, 'Mozilla/5.0 (drill)', $3::inet, $4, $5)`, [sid, id, `203.0.113.${10 + i}`, hmacKey(), i + 1]);
  await db.query(`insert into auth.mfa_amr_claims (session_id, created_at, updated_at, authentication_method, id) values ($1, now(), now(), 'anonymous', $2)`, [sid, uuid()]);
  if (legacyTokens) {
    const first = token();
    await db.query(`insert into auth.refresh_tokens (instance_id, token, user_id, revoked, created_at, updated_at, parent, session_id)
      values ('00000000-0000-0000-0000-000000000000', $1, $2, true, now(), now(), null, $3)`, [first, id, sid]);
    await db.query(`insert into auth.refresh_tokens (instance_id, token, user_id, revoked, created_at, updated_at, parent, session_id)
      values ('00000000-0000-0000-0000-000000000000', $1, $2, false, now(), now(), $3, $4)`, [token(), id, first, sid]);
  }
  await db.query('update profiles set display_name = $2 where id = $1', [id, `Delver ${i + 1}`]);
  return id;
}

// An editor who signs in with an email code: a user with an email identity.
async function editor(db) {
  const id = uuid();
  const sid = uuid();
  await db.query(`insert into auth.users (instance_id, id, aud, role, email, email_confirmed_at, created_at, updated_at, last_sign_in_at, raw_app_meta_data, raw_user_meta_data, is_anonymous)
    values ('00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', 'editor@example.test', now(), now(), now(), now(), '{"provider":"email","providers":["email"]}', '{"email_verified":true}', false)`, [id]);
  await db.query(`insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values ($1::text, $1::uuid, $2, 'email', now(), now(), now())`, [id, JSON.stringify({ sub: id, email: 'Editor@Example.test', email_verified: true })]);
  await db.query(`insert into auth.sessions (id, user_id, created_at, updated_at, aal, refreshed_at, user_agent, ip, refresh_token_hmac_key, refresh_token_counter)
    values ($1, $2, now(), now(), 'aal1', now()::timestamp, 'Mozilla/5.0 (editor)', '198.51.100.7', $3, 1)`, [sid, id, hmacKey()]);
  await db.query(`insert into auth.mfa_amr_claims (session_id, created_at, updated_at, authentication_method, id) values ($1, now(), now(), 'otp', $2)`, [sid, uuid()]);
  await db.query(`update profiles set role = 'admin', display_name = 'Editor' where id = $1`, [id]);
  return id;
}

// A game in use, played through the engine where it can be: players and an editor, a daily
// challenge answered by everyone, practice answers the bank doesn't know (review items), a Raid,
// rarity statistics, rate limits, and the AI, checker and admin records. Also rows the backup
// leaves out (the sign-in log, a one-time code, a half-finished sign-in). Every table ends up
// with rows, so a restore that drops any is noticed.
export async function populate(db) {
  const players = [];
  for (let i = 0; i < 6; i++) players.push(await anonymousPlayer(db, i, { legacyTokens: i % 2 === 0 }));
  const admin = await editor(db);

  const day = await currentDay(db);
  await scheduleDay(db, day);
  const { rows: [challenge] } = await db.query('select id from daily_challenges where day = $1', [day]);
  await lockDailyScoring(db, Number(challenge.id));
  const { rows: dqs } = await db.query('select question_id from daily_challenge_questions where challenge_id = $1 order by position', [challenge.id]);
  for (const [i, p] of players.entries()) {
    for (const [j, { question_id }] of dqs.slice(0, 3).entries()) {
      const { rows } = await db.query('select canonical from accepted_answers where question_id = $1 order by id', [question_id]);
      await submitAnswer(db, { questionId: question_id, playerId: p, context: 'daily', challengeId: challenge.id, raw: rows[(i + j) % rows.length].canonical });
    }
    await submitAnswer(db, { questionId: dqs[0].question_id, playerId: p, context: 'practice', raw: `zq${i}xv not an answer` });
  }
  for (const { question_id } of dqs.slice(0, 3)) await snapshotRarity(db, question_id);

  const { roomId, code } = await createRoom(db, { hostId: players[0], displayName: 'Host' });
  await joinRoom(db, { code, playerId: players[1], displayName: 'Guest' });
  await joinRoom(db, { code, playerId: players[2], displayName: 'Third' });
  await startRaid(db, { roomId, playerId: players[0] });
  // Past the round's countdown, with every player's game checking in; then whoever's turn it is
  // answers, as tests/raid.test.js plays a Raid.
  await db.query(`update raid_rounds set started_at = started_at - interval '4 seconds', ends_at = ends_at - interval '4 seconds',
      revealed_at = revealed_at - interval '4 seconds', turn_started_at = turn_started_at - interval '4 seconds' where room_id = $1`, [roomId]);
  for (const p of [players[1], players[2], players[0]]) await advance(db, { roomId, playerId: p });
  const { rows: [round] } = await db.query('select id, question_id, turn_player_id from raid_rounds where room_id = $1 order by id desc limit 1', [roomId]);
  const { rows: [ans] } = await db.query('select canonical from accepted_answers where question_id = $1 order by id limit 1', [round.question_id]);
  const turn = await handleRaid(db, round.turn_player_id, { action: 'submit', roomId, roundId: round.id, answer: ans.canonical });
  if (turn.status !== 200) throw new Error(`the drill's Raid turn was refused: ${JSON.stringify(turn.body)}`);

  for (const p of players.slice(0, 3)) await checkRateLimit(db, 'submit', p);

  const { rows: qs } = await db.query('select id from questions order by created_at, id limit 2');
  const { rows: [cat] } = await db.query('select min(id) as id from categories');
  await db.query(`insert into ai_content_jobs (kind, status, category_id, params, model, result, created_by, started_at, finished_at)
    values ('generate_questions', 'succeeded', $1, '{"count":3}', 'drill-model', '{"created":2}', $2, now() - interval '5 minutes', now())`, [cat.id, admin]);
  await db.query(`insert into ai_content_jobs (kind, status, params, error) values ('expand_answers', 'failed', '{}', 'drill: quota reached')`);
  await db.query(`insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'approve_question', 'question', $2, '{"from":"pending"}')`, [admin, qs[0].id]);
  await db.query(`insert into checker_runs (status, trigger, requested_by, result, started_at, finished_at, dispatched_at)
    values ('succeeded', 'dashboard', $1, '{"checked":4,"acted":1}', now() - interval '2 minutes', now(), now() - interval '3 minutes')`, [admin]);
  await db.query(`insert into bot_checks (target_type, target_id, fingerprint, verdict, confidence, summary, details, acted, model)
    values ('question', $1, 'fp-1', 'healthy', 'high', 'Reads well', '{"notes":[]}', null, 'drill-model')`, [qs[0].id]);
  await db.query(`insert into question_review_queue (kind, question_id, sample_text, payload) values ('reported_question', $1, 'drill report', '{"reason":"typo"}')`, [qs[0].id]);
  await db.query(`insert into question_relations (question_id, related_id, kind, similarity, source, note) values ($1, $2, 'overlap', 0.4, 'ai', 'drill')`, [qs[0].id, qs[1].id]);
  await db.query(`insert into question_similarity_checks (question_id, fingerprint, model, pairs) values ($1, 'fp-sim', 'drill-model', 3)`, [qs[0].id]);
  await db.query(`insert into question_sources (question_id, kind, reference, license, attribution) values ($1, 'manual', 'drill', 'CC0', 'Delve drill')`, [qs[0].id]);

  // Auth rows the backup leaves out.
  await db.query(`insert into auth.audit_log_entries (instance_id, id, payload, created_at, ip_address) values ('00000000-0000-0000-0000-000000000000', $1, '{"action":"login"}', now(), '203.0.113.10')`, [uuid()]);
  await db.query(`insert into auth.one_time_tokens (id, user_id, token_type, token_hash, relates_to) values ($1, $2, 'confirmation_token', 'drill-hash', 'editor@example.test')`, [uuid(), admin]);
  await db.query(`insert into auth.flow_state (id, user_id, auth_code, code_challenge_method, code_challenge, provider_type, authentication_method, created_at, updated_at)
    values ($1, $2, 'code', 's256', 'challenge', 'email', 'magiclink', now(), now())`, [uuid(), admin]);
  return { players, admin, challengeId: challenge.id, roomId };
}

// Every row of each table as text, in a fixed order: two databases hold the same rows exactly when
// these are equal.
export async function tableContents(db, tables) {
  const out = {};
  for (const t of tables) {
    const [schema, name] = t.split('.');
    const { rows: [r] } = await db.query(`select coalesce(string_agg(x::text, E'\\n' order by x::text), '') as v from ${qualified(schema, name)} x`);
    out[t] = r.v;
  }
  return out;
}

export async function sequenceValues(db, sequences) {
  const out = {};
  for (const s of sequences) {
    const { rows: [r] } = await db.query(`select last_value::text as v, is_called from ${qualified(s.schema, s.name)}`);
    out[`${s.schema}.${s.name}`] = `${r.v}/${r.is_called}`;
  }
  return out;
}
