// Raid server function (Supabase Edge Function). Checks the player's sign-in, then hands the
// request to engine/raid-api.js. Players can sign in anonymously; they just need a user id.
//
// Deploy:  npx supabase@latest functions deploy raid --use-api
//          (--use-api bundles on Supabase's side, which includes ../../../engine; Docker bundling doesn't)
// Supabase provides SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_DB_URL to every function.

import postgres from 'npm:postgres@4.2.0';
import { fromPostgresJs } from '../../../engine/db.js';
import { handleRaid } from '../../../engine/raid-api.js';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const db = fromPostgresJs(postgres(Deno.env.get('SUPABASE_DB_URL') ?? '', { max: 3, prepare: false, onnotice: () => {} }));

// The game is served from GitHub Pages; ALLOWED_ORIGINS (comma-separated) can narrow this.
const allowed = (Deno.env.get('ALLOWED_ORIGINS') ?? '*').split(',').map(s => s.trim()).filter(Boolean);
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

const json = (req: Request, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });

// The signed-in user's id, checked by Supabase Auth itself.
async function playerOf(req: Request): Promise<string | null> {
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

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== 'POST') return json(req, 405, { error: { code: 'method', message: 'Use POST' } });
  const player = await playerOf(req).catch(() => null);
  if (!player) return json(req, 401, { error: { code: 'signed_out', message: 'Sign in to play Raid mode' } });
  const text = await req.text();
  if (text.length > 4096) return json(req, 413, { error: { code: 'too_large', message: 'Request too large' } });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json(req, 400, { error: { code: 'bad_json', message: 'Send JSON' } });
  }
  try {
    const r = await handleRaid(db, player, body);
    return json(req, r.status, r.body);
  } catch (e) {
    console.error('raid error', e instanceof Error ? e.message : e);
    return json(req, 500, { error: { code: 'server', message: 'Something went wrong; try again' } });
  }
});
