// A stand-in for Supabase Auth with one account, for local tools and tests: password, emailed code,
// renewing tokens, changing the password and signing out, over the same addresses and answers as
// the real one. Sessions live in memory, and the tokens' signatures are made up.

const b64 = o => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function createLocalAuth({ user, email, password, code = null, clock = () => Date.now() }) {
  const sessions = new Map(); // session id -> { method, at, refresh }
  const state = { password, passwordTries: 0 };

  function tokens(id) {
    const s = sessions.get(id);
    const now = Math.floor(clock() / 1000);
    s.refresh = crypto.randomUUID();
    const claims = { sub: user, session_id: id, role: 'authenticated', aud: 'authenticated', iat: now, exp: now + 3600, jti: crypto.randomUUID(),
      amr: [{ method: s.method, timestamp: Math.floor(s.at / 1000) }] };
    return { access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.local`, refresh_token: s.refresh, token_type: 'bearer', expires_in: 3600, expires_at: now + 3600, user: account() };
  }
  const account = () => ({ id: user, aud: 'authenticated', role: 'authenticated', email });
  const start = method => {
    const id = crypto.randomUUID();
    sessions.set(id, { method, at: clock() });
    return tokens(id);
  };
  // The session a token belongs to, while it's still signed in.
  function sessionOf(token) {
    try {
      const claims = JSON.parse(atob(String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return sessions.has(claims.session_id) && claims.exp * 1000 > clock() ? claims.session_id : null;
    } catch {
      return null;
    }
  }
  const refuse = (status, error_code, msg) => Response.json({ code: status, error_code, msg }, { status });

  async function handle(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace('/auth/v1/', '');
    const session = sessionOf((req.headers.get('authorization') || '').replace(/^Bearer /, ''));
    const body = req.method === 'GET' ? {} : await req.json().catch(() => ({}));
    if (path === 'token' && url.searchParams.get('grant_type') === 'password') {
      state.passwordTries++;
      if (body.email === email && state.password && body.password === state.password) return Response.json(start('password'));
      return refuse(400, 'invalid_credentials', 'Invalid login credentials');
    }
    if (path === 'token') {
      const found = [...sessions].find(([, s]) => s.refresh === body.refresh_token);
      return found ? Response.json(tokens(found[0])) : refuse(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
    }
    if (path === 'otp') return Response.json({});
    if (path === 'verify') {
      if (code && body.type === 'email' && body.email && body.token === code) return Response.json(start('otp'));
      return refuse(403, 'otp_expired', 'Token has expired or is invalid');
    }
    if (!session) return refuse(403, 'session_not_found', 'Session from session_id claim in JWT does not exist');
    if (path === 'user' && req.method === 'PUT') {
      if (body.password === state.password) return refuse(422, 'same_password', 'New password should be different from the old password.');
      state.password = body.password;
      return Response.json(account());
    }
    if (path === 'user') return Response.json(account());
    if (path === 'logout') {
      const scope = url.searchParams.get('scope') || 'global';
      for (const id of [...sessions.keys()]) if (scope === 'global' || (scope === 'others') !== (id === session)) sessions.delete(id);
      return new Response(null, { status: 204 });
    }
    return refuse(404, 'not_found', 'Not available here');
  }

  return { handle, state, sessions, start, userOf: token => (sessionOf(token) ? user : null) };
}
