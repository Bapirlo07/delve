#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env
// The admin dashboard on your own computer, with no Supabase project: an in-memory copy of the
// starting questions, and you signed in as an admin. Nothing is saved when it stops.
//
//   deno task admin-dev            then open http://127.0.0.1:8787/admin.html
//   deno task admin-dev --editor   the same, signed in as an editor instead
//   deno task admin-dev --checker  also run the question checker's rule checks first
//
// It only listens on 127.0.0.1, so nobody else on the network can reach it.

import { createLocalDb, makeUser } from './local-db.js';
import { handleAdmin } from '../engine/admin-api.js';
import { submitAnswer } from '../engine/validate.js';
import { processCheckerRuns } from '../engine/checker.js';

const PORT = 8787;
const ROOT = new URL('../', import.meta.url);
const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/manifest+json' };

const db = await createLocalDb();
await db.exec(await Deno.readTextFile(new URL('supabase/seed.sql', ROOT)));
const user = await makeUser(db, Deno.args.includes('--editor') ? 'editor' : 'admin');
await db.query(`update profiles set display_name = 'Local admin' where id = $1`, [user]);

// A few wrong answers so the review queue has something in it.
const { rows: [q] } = await db.query(`select id from questions where status in ('approved', 'published') order by text limit 1`);
const { rows: [a] } = q ? await db.query('select canonical from accepted_answers where question_id = $1 and active order by id limit 1', [q.id]) : { rows: [] };
if (a) {
  for (let i = 0; i < 3; i++) await submitAnswer(db, { questionId: q.id, playerId: crypto.randomUUID(), context: 'practice', raw: a.canonical.slice(0, -1) });
  await submitAnswer(db, { questionId: q.id, playerId: crypto.randomUUID(), context: 'practice', raw: 'asdfgh' });
}
// The question checker's rule checks (no AI here), so verdicts show up in Review.
if (Deno.args.includes('--checker')) {
  const r = await processCheckerRuns(db, {});
  console.log(`Question checker: ${r.answers?.checked ?? 0} answers and ${r.questions?.checked ?? 0} questions checked`);
}

// Only this computer's own pages may use it: other sites (including ones pointed at 127.0.0.1
// through DNS tricks) are refused, and only the files the dashboard needs are served.
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const SERVED = /^\/(admin\.html|js\/(admin|config)\.js|css\/admin\.css|icons\/[\w.-]+\.(svg|png))$/;

const config = `window.DELVE_CONFIG = { supabaseUrl: 'http://127.0.0.1:${PORT}', supabaseAnonKey: 'local', dev: true };\n`;

Deno.serve({ hostname: '127.0.0.1', port: PORT, onListen: () => console.log(`Admin dashboard: http://127.0.0.1:${PORT}/admin.html (signed in as ${Deno.args.includes('--editor') ? 'an editor' : 'an admin'})`) }, async req => {
  const url = new URL(req.url);
  if (!HOSTS.has(req.headers.get('host') || '')) return new Response('Forbidden', { status: 403 });
  const origin = req.headers.get('origin');
  if (origin && !HOSTS.has(origin.replace(/^https?:\/\//, ''))) return new Response('Forbidden', { status: 403 });
  if (url.pathname === '/functions/v1/admin' && req.method === 'POST') {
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
