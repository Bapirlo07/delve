// What every Delve server function does around its own work: answer CORS preflights, check the
// player's Supabase sign-in, read a small JSON body, and turn the handler's { status, body } into
// a response. Errors the handler doesn't expect become a plain 500 without details.
//
// Supabase provides SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_DB_URL to every function.
// ALLOWED_ORIGINS (comma-separated, optional) limits which sites may call them.
//
// Reliability: database connections time out after 10 s, every statement after 15 s, and the
// sign-in check after 5 s. The statement limit is set inside each transaction (`set local`), not
// as a connection setting, because Supabase's connection pooler can refuse connection settings. Failed and slow requests are logged as one JSON line each (function,
// action, status, duration; never the request body), readable under Edge Functions > Logs.

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs, postgresOptions, withStatementTimeout } from '../../../engine/db.js';

// The small database interface the engine uses (engine/db.js).
type Q = { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };
type Db = Q & { transaction: <T>(fn: (tx: Q) => Promise<T>) => Promise<T>; close?: () => Promise<void> };
type Answer = { status: number; body: unknown };
type Handler = (db: Db, userId: string, body: unknown, token: string) => Promise<Answer>;
// An action anyone may ask for without being signed in (only the admin function has one: signing in).
type OpenHandler = (db: Db, body: Record<string, unknown>, req: Request) => Promise<Answer>;
const OPEN_MAX_BODY = 4096;
// maxBody counts characters, and one takes at most 3 bytes in UTF-8 (4-byte ones count as two).
const BYTES_PER_CHARACTER = 3;

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const allowed = (Deno.env.get('ALLOWED_ORIGINS') ?? '*').split(',').map(s => s.trim()).filter(Boolean);

let db: Db | null = null;
// Every query runs in a transaction that first sets a 15-second limit for its statements.
const database = (): Db => db ??= withStatementTimeout(fromPostgresJs(postgres(Deno.env.get('SUPABASE_DB_URL') ?? '', postgresOptions({
  max: 3, prepare: false, onnotice: () => {}, connect_timeout: 10, idle_timeout: 20,
}))), '15s') as unknown as Db;

const SLOW_MS = 2000;
function logLine(entry: Record<string, unknown>) {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
}

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  const allow = allowed.includes('*') ? '*' : allowed.includes(origin) ? origin : allowed[0] ?? '';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
}

// The signed-in user's id, checked by Supabase Auth itself. Null when it refuses the token; throws
// when it couldn't say (down, too slow or too busy), which doesn't mean the person is signed out.
async function userOf(req: Request): Promise<string | null> {
  const auth = req.headers.get('Authorization') ?? '';
  if (!/^Bearer \S+$/.test(auth)) return null;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: ANON_KEY },
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 429 || res.status >= 500) throw new Error(`Supabase Auth answered ${res.status}`);
  if (!res.ok) return null;
  const user = await res.json();
  return typeof user?.id === 'string' ? user.id : null;
}

// The request's text, or null once it's longer than max (without reading the rest).
async function readUpTo(req: Request, max: number): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body ?? []) {
    size += chunk.length;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return await new Blob(chunks as BlobPart[]).text();
}

// sayAuthDown: answer 503 when Supabase Auth can't say who is asking, for a page that would sign the
// person out on a 401. Without it that is a 401 too: the game renews its sign-in and asks again.
export function serveJson(name: string, handler: Handler, { maxBody = 4096, open = {}, sayAuthDown = false }: { maxBody?: number; open?: Record<string, OpenHandler>; sayAuthDown?: boolean } = {}) {
  const json = (req: Request, status: number, body: unknown, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'Content-Type': 'application/json', ...extra } });

  Deno.serve(async req => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    if (req.method !== 'POST') return json(req, 405, { error: { code: 'method', message: 'Use POST' } });
    const signedOut = () => json(req, 401, { error: { code: 'signed_out', message: 'Sign in first' } });
    // Without a sign-in only the open actions are answered, and only a small request is read.
    // Signed in, no more is read than the function accepts: every player is signed in.
    const authorization = req.headers.get('Authorization');
    const isOpen = !authorization && Object.keys(open).length > 0;
    let authDown = false;
    const user = isOpen ? null : await userOf(req).catch(() => { authDown = true; return null; });
    if (authDown && sayAuthDown) {
      logLine({ fn: name, status: 503, code: 'auth_unavailable' });
      return json(req, 503, { error: { code: 'auth_unavailable', message: 'Your sign-in couldn\'t be checked just now. Try again in a moment.' } });
    }
    if (!user && !isOpen) return signedOut();
    const text = await readUpTo(req, isOpen ? OPEN_MAX_BODY : maxBody * BYTES_PER_CHARACTER);
    if (text === null || text.length > maxBody) return json(req, 413, { error: { code: 'too_large', message: 'Request too large' } });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json(req, 400, { error: { code: 'bad_json', message: 'Send JSON' } });
    }
    const asked = (body as { action?: unknown })?.action;
    const openHandler = isOpen && typeof asked === 'string' && Object.hasOwn(open, asked) ? open[asked] : null;
    if (!user && !openHandler) return signedOut();
    const started = Date.now();
    const action = typeof asked === 'string' ? asked.slice(0, 40) : null;
    try {
      const r = openHandler
        ? await openHandler(database(), body as Record<string, unknown>, req)
        : await handler(database(), user as string, body, (authorization ?? '').slice('Bearer '.length));
      const ms = Date.now() - started;
      const code = (r.body as { error?: { code?: string } })?.error?.code ?? null;
      if (r.status >= 500 || r.status === 429 || ms > SLOW_MS) logLine({ fn: name, action, status: r.status, code, ms });
      const retry = (r.body as { error?: { retryAfter?: number } })?.error?.retryAfter;
      return json(req, r.status, r.body, retry ? { 'Retry-After': String(retry) } : {});
    } catch (e) {
      logLine({ fn: name, action, status: 500, ms: Date.now() - started, error: e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300) });
      return json(req, 500, { error: { code: 'server', message: 'Something went wrong; try again' } });
    }
  });
}
