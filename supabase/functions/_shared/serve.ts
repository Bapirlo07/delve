// What every Delve server function does around its own work: answer CORS preflights, check the
// player's Supabase sign-in, read a small JSON body, and turn the handler's { status, body } into
// a response. Errors the handler doesn't expect become a plain 500 without details.
//
// Supabase provides SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_DB_URL to every function.
// ALLOWED_ORIGINS (comma-separated, optional) limits which sites may call them.

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs } from '../../../engine/db.js';

type Db = ReturnType<typeof fromPostgresJs>;
type Handler = (db: Db, userId: string, body: unknown) => Promise<{ status: number; body: unknown }>;

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const allowed = (Deno.env.get('ALLOWED_ORIGINS') ?? '*').split(',').map(s => s.trim()).filter(Boolean);

let db: Db | null = null;
const database = () => db ??= fromPostgresJs(postgres(Deno.env.get('SUPABASE_DB_URL') ?? '', { max: 3, prepare: false, onnotice: () => {} }));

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

// The signed-in user's id, checked by Supabase Auth itself.
async function userOf(req: Request): Promise<string | null> {
  const auth = req.headers.get('Authorization') ?? '';
  if (!/^Bearer \S+$/.test(auth)) return null;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: ANON_KEY },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  const user = await res.json();
  return typeof user?.id === 'string' ? user.id : null;
}

export function serveJson(name: string, handler: Handler, { maxBody = 4096 } = {}) {
  const json = (req: Request, status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });

  Deno.serve(async req => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    if (req.method !== 'POST') return json(req, 405, { error: { code: 'method', message: 'Use POST' } });
    const user = await userOf(req).catch(() => null);
    if (!user) return json(req, 401, { error: { code: 'signed_out', message: 'Sign in first' } });
    const text = await req.text();
    if (text.length > maxBody) return json(req, 413, { error: { code: 'too_large', message: 'Request too large' } });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json(req, 400, { error: { code: 'bad_json', message: 'Send JSON' } });
    }
    try {
      const r = await handler(database(), user, body);
      return json(req, r.status, r.body);
    } catch (e) {
      console.error(`${name} error`, e instanceof Error ? e.message : e);
      return json(req, 500, { error: { code: 'server', message: 'Something went wrong; try again' } });
    }
  });
}
