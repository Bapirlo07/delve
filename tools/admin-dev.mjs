#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env
// The admin dashboard on your own computer, with no Supabase project: an in-memory copy of the
// starting questions, and you signed in as an admin. Nothing is saved when it stops.
//
//   deno task admin-dev            then open http://127.0.0.1:8787/admin.html
//   deno task admin-dev --editor   the same, signed in as an editor instead
//   deno task admin-dev --checker  also run the question checker's rule checks first
//   deno task admin-dev --signin   start signed out and sign in like the real page: any email, then
//                                  the code 123456 (loads the Supabase library from its CDN)
//   deno task admin-dev --quiet-game  skip the game activity it adds by default (scheduled days,
//                                  a few daily plays, a Raid lobby), so every approved question stays
//                                  approved
//
// It only listens on 127.0.0.1, so nobody else on the network can reach it. tools/admin-visual.mjs
// starts it too.

import { createLocalDb, makeUser } from './local-db.js';
import { handleAdmin } from '../engine/admin-api.js';
import { submitAnswer } from '../engine/validate.js';
import { processCheckerRuns } from '../engine/checker.js';
import { scheduleAhead, lockDue } from '../engine/scheduler.js';
import { createRoom, joinRoom } from '../engine/raid.js';

const ROOT = new URL('../', import.meta.url);
const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/manifest+json' };
// Only the files the dashboard needs.
const SERVED = /^\/(admin\.html|admin\.webmanifest|js\/(admin|config)\.js|css\/admin\.css|icons\/[\w.-]+\.(svg|png))$/;

// Some of the game going on, for the Daily schedule and Players & Raids pages: today and the next
// days scheduled (today and tomorrow locked, as the daily job leaves them), a few players' daily
// delves today, and a Raid waiting in its lobby. Scheduling publishes the questions it uses.
export async function addGameActivity(db) {
  await scheduleAhead(db);
  await lockDue(db);
  const { rows: prompts } = await db.query(
    `select dq.challenge_id, dq.question_id,
            (select canonical from accepted_answers a where a.question_id = dq.question_id and a.active order by a.id limit 1) as answer
       from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id
      where d.day = (select min(day) from daily_challenges) order by dq.position`);
  // Five players: three finish with the same first answers, one stops halfway, one answers once.
  for (const [n, upTo] of [[0, 7], [1, 7], [2, 7], [3, 4], [4, 1]]) {
    const player = crypto.randomUUID();
    for (const [i, p] of prompts.slice(0, upTo).entries()) {
      const raw = i % 2 === 0 || n < 2 ? p.answer : `guess ${n} ${i}`;
      await submitAnswer(db, { questionId: p.question_id, playerId: player, context: 'daily', challengeId: Number(p.challenge_id), raw });
    }
  }
  const { code } = await createRoom(db, { hostId: crypto.randomUUID(), displayName: 'Host' });
  await joinRoom(db, { code, playerId: crypto.randomUUID(), displayName: 'Guest' });
}

// Starts the dashboard's server. Returns the database (so tools can set things up or look things
// up), the signed-in user's id, the page's address and a way to stop.
// signin: start signed out, with stand-ins for Supabase Auth's email sign-in, so the sign-in screen
// works as it does live; every email gets the code SIGNIN_CODE.
export const SIGNIN_CODE = '123456';
export async function startAdmin({ port = 8787, editor = false, checker = false, signin = false, quiet = false } = {}) {
  const db = await createLocalDb();
  await db.exec(await Deno.readTextFile(new URL('supabase/seed.sql', ROOT)));
  const user = await makeUser(db, editor ? 'editor' : 'admin');
  await db.query(`update profiles set display_name = 'Local admin' where id = $1`, [user]);

  // A few wrong answers so the review queue has something in it.
  const { rows: [q] } = await db.query(`select id from questions where status in ('approved', 'published') order by text limit 1`);
  const { rows: [a] } = q ? await db.query('select canonical from accepted_answers where question_id = $1 and active order by id limit 1', [q.id]) : { rows: [] };
  if (a) {
    for (let i = 0; i < 3; i++) await submitAnswer(db, { questionId: q.id, playerId: crypto.randomUUID(), context: 'practice', raw: a.canonical.slice(0, -1) });
    await submitAnswer(db, { questionId: q.id, playerId: crypto.randomUUID(), context: 'practice', raw: 'asdfgh' });
  }
  // The question checker's rule checks (no AI here), so verdicts show up in Review.
  if (checker) {
    const r = await processCheckerRuns(db, {});
    if (!quiet) console.log(`Question checker: ${r.answers?.checked ?? 0} answers and ${r.questions?.checked ?? 0} questions checked`);
  }

  // Only this computer's own pages may use it: other sites (including ones pointed at 127.0.0.1
  // through DNS tricks) are refused.
  const HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const config = `window.DELVE_CONFIG = { supabaseUrl: 'http://127.0.0.1:${port}', supabaseAnonKey: 'local'${signin ? '' : ', dev: true'} };\n`;
  // Sign-in mode's sessions: access and refresh tokens handed out by the stand-in verify step.
  const tokens = new Set();
  const refreshTokens = new Set();
  const session = email => {
    const access = crypto.randomUUID();
    const refresh = crypto.randomUUID();
    tokens.add(access);
    refreshTokens.add(refresh);
    return { access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: user, aud: 'authenticated', role: 'authenticated', email } };
  };

  const server = Deno.serve({
    hostname: '127.0.0.1', port,
    onListen: () => quiet || console.log(`Admin dashboard: http://127.0.0.1:${port}/admin.html (${signin ? `sign in with any email and the code ${SIGNIN_CODE}, as` : 'signed in as'} ${editor ? 'an editor' : 'an admin'})`),
  }, async req => {
    const url = new URL(req.url);
    if (!HOSTS.has(req.headers.get('host') || '')) return new Response('Forbidden', { status: 403 });
    const origin = req.headers.get('origin');
    if (origin && !HOSTS.has(origin.replace(/^https?:\/\//, ''))) return new Response('Forbidden', { status: 403 });
    if (signin && req.method === 'POST' && url.pathname.startsWith('/auth/v1/')) {
      const body = await req.json().catch(() => ({}));
      if (url.pathname === '/auth/v1/otp') return Response.json({});
      if (url.pathname === '/auth/v1/verify') {
        if (body.type === 'email' && body.email && body.token === SIGNIN_CODE) return Response.json(session(body.email));
        return Response.json({ code: 403, error_code: 'otp_expired', msg: 'Token has expired or is invalid' }, { status: 403 });
      }
      if (url.pathname === '/auth/v1/token' && refreshTokens.has(body.refresh_token)) return Response.json(session('local@example.com'));
      if (url.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });
      return Response.json({ code: 400, msg: 'Not available here' }, { status: 400 });
    }
    if (url.pathname === '/functions/v1/admin' && req.method === 'POST') {
      // In sign-in mode only a signed-in page gets in, like the real admin function.
      if (signin && !tokens.has((req.headers.get('authorization') || '').replace(/^Bearer /, ''))) {
        return Response.json({ error: { code: 'signed_out', message: 'Sign in first' } }, { status: 401 });
      }
      try {
        const r = await handleAdmin(db, user, await req.json());
        return Response.json(r.body, { status: r.status });
      } catch (e) {
        console.error(e);
        return Response.json({ error: { code: 'server', message: e.message } }, { status: 500 });
      }
    }
    if (url.pathname === '/js/config.js') return new Response(config, { headers: { 'Content-Type': 'text/javascript' } });
    const path = url.pathname === '/' ? '/admin.html' : url.pathname;
    if (!SERVED.test(path)) return new Response('Not found', { status: 404 });
    try {
      const body = await Deno.readFile(new URL('.' + path, ROOT));
      return new Response(body, { headers: { 'Content-Type': TYPES[path.split('.').pop()] || 'application/octet-stream', 'Cache-Control': 'no-store' } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
  return { db, user, url: `http://127.0.0.1:${port}/admin.html`, stop: () => server.shutdown() };
}

if (import.meta.main) {
  const admin = await startAdmin({ editor: Deno.args.includes('--editor'), checker: Deno.args.includes('--checker'), signin: Deno.args.includes('--signin') });
  if (!Deno.args.includes('--quiet-game')) await addGameActivity(admin.db);
}
