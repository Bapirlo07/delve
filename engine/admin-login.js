// Signing in to the admin dashboard with only a password, and how long a sign-in lasts.
//
// The password belongs to the admin's own Supabase Auth account, which stores it hashed. The page
// sends the password here, never an email address: this looks the account up, asks Supabase Auth
// to check the password, and hands back the session Supabase makes. Nothing here stores, logs or
// returns the password.
//
// Which account: the one with the admin role. With more than one admin, ADMIN_LOGIN_EMAIL (a
// function secret) names the one the password page signs in; the others use the emailed link.
//
// Guessing is limited per address and over all addresses together. Every try is counted before
// the password is checked, so tries sent at the same moment can't slip past the limit. The emailed
// link doesn't go through here, so an admin locked out by someone else's guesses still gets in.

import { hitLimit, clearLimit, RateLimitError } from './rate-limit.js';

export const LOGIN_LIMITS = {
  address: { max: 5, seconds: 15 * 60 },
  everyone: { max: 40, seconds: 60 * 60 },
};
export const SESSION_HOURS = { default: 12, min: 1, max: 168 };

export class LoginError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'LoginError';
    this.code = code;
    this.status = status;
  }
}

// Supabase Auth over HTTP, as the server functions use it.
export function createAuth({ url, key, fetch = globalThis.fetch, timeout = 8000 }) {
  const base = `${String(url || '').replace(/\/$/, '')}/auth/v1`;
  const signal = () => AbortSignal.timeout(timeout);
  return {
    passwordSignIn: (email, password) => fetch(`${base}/token?grant_type=password`, {
      method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }), signal: signal(),
    }),
    // Ends the one session the token belongs to.
    async endSession(token) {
      const res = await fetch(`${base}/logout?scope=local`, { method: 'POST', headers: { apikey: key, Authorization: `Bearer ${token}` }, signal: signal() });
      await res.body?.cancel();
    },
  };
}

// Who is asking, for counting tries. Cloudflare, in front of Supabase, sets cf-connecting-ip and
// adds the real address to the end of x-forwarded-for; anything before that can be made up by the
// sender. An IPv6 address counts by its /48 network: a home is often given hundreds or thousands of
// the /64 ones, and each would otherwise be a new sender with tries of its own.
export function callerAddress(headers) {
  const ip = (headers.get('cf-connecting-ip') || (headers.get('x-forwarded-for') || '').split(',').at(-1)).trim().toLowerCase();
  if (!ip) return 'unknown';
  if (!ip.includes(':') || ip.includes('.')) return ip.slice(0, 64);
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 3).map(g => g.replace(/^0+(?=.)/, '')).join(':');
}

// The address itself is never stored, only this.
async function addressKey(address) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`delve admin sign-in ${address}`)));
  return `login:${[...hash.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('')}`;
}

async function countTry(db, key, { max, seconds }) {
  try {
    await hitLimit(db, key, max, seconds);
  } catch (e) {
    if (!(e instanceof RateLimitError)) throw e;
    const minutes = Math.ceil(e.retryAfter / 60);
    throw new RateLimitError(e.retryAfter, `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`);
  }
}

async function adminEmail(db, chosen) {
  if (chosen) return chosen;
  const { rows } = await db.query(
    `select u.email from profiles p join auth.users u on u.id = p.id where p.role = 'admin' and coalesce(u.email, '') <> '' limit 2`);
  return rows.length === 1 ? rows[0].email : null;
}

// Returns the new session's tokens. Throws LoginError or RateLimitError.
async function signIn(db, { password, address }, { auth, email }) {
  if (typeof password !== 'string' || !password) throw new LoginError('password_required', 'Enter your password.', 400);
  const key = await addressKey(address || 'unknown');
  // The address first: one that is already over its limit can't use up everyone else's.
  await countTry(db, key, LOGIN_LIMITS.address);
  await countTry(db, 'login:all', LOGIN_LIMITS.everyone);
  const wrong = () => new LoginError('wrong_password', 'That password isn\'t right.', 401);
  // Supabase Auth takes at most 72 bytes; a longer one can't be anybody's password.
  if (new TextEncoder().encode(password).length > 72) throw wrong();
  const account = await adminEmail(db, email);
  if (!account) throw new LoginError('no_password_account', 'Password sign-in isn\'t set up for one admin account. Use an email link instead.', 503);
  const unavailable = () => new LoginError('auth_unavailable', 'Sign-in isn\'t available right now. Try again in a moment.', 503);
  const res = await auth.passwordSignIn(account, password).catch(() => { throw unavailable(); });
  const body = await res.json().catch(() => ({}));
  if (res.status === 429) throw new RateLimitError(60, 'Too many attempts. Try again in a minute.');
  if (res.status >= 500) throw unavailable();
  if (!res.ok || !body.access_token || !body.refresh_token) throw wrong();
  // The password is right, but it only opens the dashboard for an admin.
  const { rows: [profile] } = await db.query('select role from profiles where id = $1', [body.user?.id ?? null]);
  if (profile?.role !== 'admin') {
    await auth.endSession(body.access_token).catch(() => {});
    throw wrong();
  }
  await clearLimit(db, key);
  return { access_token: body.access_token, refresh_token: body.refresh_token };
}

export async function handleSignIn(db, { password, address }, deps) {
  try {
    return { status: 200, body: { result: await signIn(db, { password, address }, deps) } };
  } catch (e) {
    if (e instanceof RateLimitError) return { status: 429, body: { error: { code: e.code, message: e.message, retryAfter: e.retryAfter } } };
    if (e instanceof LoginError) return { status: e.status, body: { error: { code: e.code, message: e.message } } };
    throw e;
  }
}

// ---------------------------------------------------------------- how long a sign-in lasts
// ADMIN_SESSION_HOURS, kept within sensible bounds.
export function sessionHours(value) {
  const n = Number(value);
  if (!String(value ?? '').trim() || !Number.isFinite(n)) return SESSION_HOURS.default;
  return Math.min(SESSION_HOURS.max, Math.max(SESSION_HOURS.min, n));
}

// When the person signed in, in milliseconds, from an access token Supabase Auth has already
// accepted (this doesn't check its signature). Refreshing a session makes new tokens but keeps
// this time. Null when the token doesn't say, which counts as run out.
export function signedInAt(token) {
  try {
    const part = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const { amr } = JSON.parse(atob(part));
    const times = amr.filter(a => a?.method !== 'token_refresh').map(a => Number(a?.timestamp)).filter(t => Number.isFinite(t) && t > 0);
    return times.length ? Math.min(...times) * 1000 : null;
  } catch {
    return null;
  }
}
