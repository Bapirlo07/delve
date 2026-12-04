#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env
// The game on your own computer, playing the daily through the real server code with no
// Supabase project: an in-memory copy of the starting questions with today's challenge scheduled
// and locked, a stand-in for the anonymous sign-in, and the daily function on top.
//
//   deno task game-dev     then open http://127.0.0.1:8788/
//
// Each new browser gets its own anonymous player. Nothing is saved when it stops. Like
// admin-dev, it only answers this computer's own pages.

import { createLocalDb } from './local-db.js';
import { scheduleDay, lockDue, currentDay } from '../engine/scheduler.js';
import { handleDaily } from '../engine/daily-api.js';

const PORT = 8788;
const ROOT = new URL('../', import.meta.url);
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/manifest+json' };
// The game's own files only: never the repository's tools, tests, history or settings.
const SERVED = /^\/(index\.html|sw\.js|manifest\.webmanifest|(js|css|engine|icons)\/[\w.-]+|data\/[\w./-]+\.json)$/;

const db = await createLocalDb();
await db.exec(await Deno.readTextFile(new URL('supabase/seed.sql', ROOT)));
await db.query(`update scoring_config set value = value || '{"days_ahead": 0}' where key = 'daily'`);
const day = await currentDay(db);
const made = await scheduleDay(db, day);
await lockDue(db);

// Stand-in sessions: the token is the player's id.
const players = new Set();
const session = id => ({ access_token: id, refresh_token: id, expires_in: 3600, user: { id, is_anonymous: true } });
const cors = { 'Access-Control-Allow-Origin': `http://127.0.0.1:${PORT}`, 'Access-Control-Allow-Headers': 'authorization, apikey, content-type' };
const config = `window.DELVE_CONFIG = { supabaseUrl: 'http://127.0.0.1:${PORT}', supabaseAnonKey: 'local' };\n`;

Deno.serve({ hostname: '127.0.0.1', port: PORT, onListen: () => console.log(`Game: http://127.0.0.1:${PORT}/ (today's challenge ${day}${made.relaxed?.length ? `, relaxed: ${made.relaxed.join(', ')}` : ''})`) }, async req => {
  const url = new URL(req.url);
  if (!HOSTS.has(req.headers.get('host') || '')) return new Response('Forbidden', { status: 403 });
  const origin = req.headers.get('origin');
  if (origin && !HOSTS.has(origin.replace(/^https?:\/\//, ''))) return new Response('Forbidden', { status: 403 });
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
  if (req.method === 'POST' && url.pathname === '/functions/v1/daily') {
    const id = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
    if (!players.has(id)) return Response.json({ error: { code: 'signed_out', message: 'Sign in first' } }, { status: 401, headers: cors });
    const r = await handleDaily(db, id, await req.json().catch(() => null));
    return Response.json(r.body, { status: r.status, headers: cors });
  }

  if (url.pathname === '/js/config.js') return new Response(config, { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' } });
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  if (!SERVED.test(path) || path.includes('..')) return new Response('Not found', { status: 404 });
  try {
    const body = await Deno.readFile(new URL('.' + path, ROOT));
    return new Response(body, { headers: { 'Content-Type': TYPES[path.split('.').pop()] || 'application/octet-stream', 'Cache-Control': 'no-store' } });
  } catch {
    return new Response('Not found', { status: 404 });
  }
});
