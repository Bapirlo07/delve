#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env
// The game on your own computer, playing the daily and Raids through the real server code with no
// Supabase project: an in-memory copy of the starting questions with today's challenge scheduled
// and locked, a stand-in for the anonymous sign-in, and the daily and raid functions on top.
//
//   deno task game-dev     then open http://127.0.0.1:8788/
//
// Shorter Raids for trying things out: deno task game-dev --seconds=20 --turn=8 --reveal=5 --rounds=3
// (also --countdown=N). Each sets the same-named Raid setting for every new room.
//
// The endless delve asks from the server's bank only when it holds at least as many questions as
// the game's own files, and the starting questions have never been played. To try it:
// deno task game-dev --bank=60 adds that many made-up questions ("Name a whole number from 300 to
// 399"), each as if a daily had asked it long ago.
//
// Each new browser gets its own anonymous player. To try a Raid with two players on one computer,
// open http://127.0.0.1:8788/ and http://localhost:8788/: they are separate sites to the browser,
// so each has its own player (a private window works too). Nothing is saved when it stops. Like
// admin-dev, it only answers this computer's own pages. tools/raid-visual.mjs starts it too.

import { createLocalDb } from './local-db.js';
import { scheduleDay, lockDue, currentDay } from '../engine/scheduler.js';
import { handleDaily } from '../engine/daily-api.js';
import { handleRaid } from '../engine/raid-api.js';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';

const ROOT = new URL('../', import.meta.url);
const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/manifest+json' };
// The game's own files only: never the repository's tools, tests, history or settings.
const SERVED = /^\/(index\.html|privacy\.html|sw\.js|manifest\.webmanifest|(js|css|engine|icons)\/[\w.-]+|data\/[\w./-]+\.json)$/;
// Command-line names for the Raid settings they change.
export const RAID_FLAGS = { seconds: 'seconds', turn: 'turn_seconds', reveal: 'reveal_seconds', rounds: 'rounds', countdown: 'countdown_seconds' };

// Made-up questions for the endless delve's bank: a hundred numbers each, a quarter in every tier.
async function addBank(db, n) {
  for (let i = 1; i <= n; i++) {
    const answers = Array.from({ length: 100 }, (_, k) => ({ canonical: String(i * 100 + k), provisionalTier: k % 4 }));
    const q = await createQuestion(db, { slug: `numbers-${i}`, text: `Name a whole number from ${i * 100} to ${i * 100 + 99}`, category: 'general-knowledge', difficulty: 1, answers });
    await setStatus(db, q.id, 'reviewing');
    await approveQuestion(db, q.id);
    // As if a daily had asked it long ago: endless delves ask only questions already played.
    await db.query(`insert into question_usage (question_id, used_on, context) values ($1, (now() at time zone 'utc')::date - 400, 'daily')`, [q.id]);
  }
}

// Starts the game server; raid holds Raid settings to use instead of the defaults
// (e.g. { seconds: 20 }), bank is how many made-up questions to add. Returns the database, so
// tools can look things up, and a way to stop.
// hosts: more names the server answers to (a browser told they mean 127.0.0.1), so the game can
// run where it registers its offline worker, which it doesn't on localhost (tools/offline-visual.mjs).
// files: the game's own files served differently, by path ('/sw.js'), as text: a newer version.
export async function startGame({ port = 8788, raid = {}, bank = 0, quiet = false, hosts = [], files = {} } = {}) {
  const HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...hosts.map(h => `${h}:${port}`)]);
  const db = await createLocalDb();
  await db.exec(await Deno.readTextFile(new URL('supabase/seed.sql', ROOT)));
  if (bank) await addBank(db, bank);
  await db.query(`update scoring_config set value = value || '{"days_ahead": 0}' where key = 'daily'`);
  if (Object.keys(raid).length) await db.query(`update scoring_config set value = value || $1::jsonb where key = 'raid'`, [JSON.stringify(raid)]);
  const day = await currentDay(db);
  const made = await scheduleDay(db, day);
  await lockDue(db);

  // Stand-in sessions: the token is the player's id.
  const players = new Set();
  const session = id => ({ access_token: id, refresh_token: id, expires_in: 3600, user: { id, is_anonymous: true } });
  // Pages talk to the host they came from, so 127.0.0.1 and localhost each work on their own.
  const corsFor = req => ({ 'Access-Control-Allow-Origin': `http://${req.headers.get('host')}`, 'Access-Control-Allow-Headers': 'authorization, apikey, content-type' });
  const configFor = req => `window.DELVE_CONFIG = { supabaseUrl: 'http://${req.headers.get('host')}', supabaseAnonKey: 'local' };\n`;

  const server = Deno.serve({
    hostname: '127.0.0.1', port,
    onListen: () => quiet || console.log(`Game: http://127.0.0.1:${port}/ (today's challenge ${day}${made.relaxed?.length ? `, relaxed: ${made.relaxed.join(', ')}` : ''})`),
  }, async req => {
    const url = new URL(req.url);
    if (!HOSTS.has(req.headers.get('host') || '')) return new Response('Forbidden', { status: 403 });
    const origin = req.headers.get('origin');
    if (origin && !HOSTS.has(origin.replace(/^https?:\/\//, ''))) return new Response('Forbidden', { status: 403 });
    const cors = corsFor(req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    if (req.method === 'POST' && url.pathname === '/auth/v1/signup') {
      const id = crypto.randomUUID();
      players.add(id);
      return Response.json(session(id), { headers: cors });
    }
    if (req.method === 'POST' && url.pathname === '/auth/v1/token') {
      const { refresh_token: id } = await req.json().catch(() => ({}));
      if (!players.has(id)) return Response.json({ error_description: 'Invalid refresh token' }, { status: 400, headers: cors });
      return Response.json(session(id), { headers: cors });
    }
    if (req.method === 'POST' && (url.pathname === '/functions/v1/daily' || url.pathname === '/functions/v1/raid')) {
      const id = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
      if (!players.has(id)) return Response.json({ error: { code: 'signed_out', message: 'Sign in first' } }, { status: 401, headers: cors });
      const handle = url.pathname.endsWith('/raid') ? handleRaid : handleDaily;
      const r = await handle(db, id, await req.json().catch(() => null));
      // "Delete my data" deletes the account, as Supabase Auth does when its row goes.
      if (r.body?.deleted && r.body.account === 'deleted') players.delete(id);
      return Response.json(r.body, { status: r.status, headers: cors });
    }

    if (url.pathname === '/js/config.js') return new Response(configFor(req), { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' } });
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (!SERVED.test(path) || path.includes('..')) return new Response('Not found', { status: 404 });
    if (Object.hasOwn(files, path)) return new Response(files[path], { headers: { 'Content-Type': TYPES[path.split('.').pop()] || 'text/plain', 'Cache-Control': 'no-store' } });
    try {
      const body = await Deno.readFile(new URL('.' + path, ROOT));
      return new Response(body, { headers: { 'Content-Type': TYPES[path.split('.').pop()] || 'application/octet-stream', 'Cache-Control': 'no-store' } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
  return { db, url: `http://127.0.0.1:${port}/`, stop: () => server.shutdown() };
}

if (import.meta.main) {
  const raid = {};
  let bank = 0;
  for (const arg of Deno.args) {
    const m = /^--(\w+)=(\d+)$/.exec(arg);
    if (m && m[1] === 'bank') { bank = Math.min(200, Number(m[2])); continue; }
    if (!m || !RAID_FLAGS[m[1]]) {
      console.error(`Unknown option ${arg}. Try --seconds=20 --turn=8 --reveal=5 --rounds=3 --countdown=3 --bank=60`);
      Deno.exit(1);
    }
    raid[RAID_FLAGS[m[1]]] = Number(m[2]);
  }
  await startGame({ raid, bank });
}
