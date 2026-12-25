// Signing in to the admin dashboard with a password: engine/admin-login.js, the admin function
// itself (supabase/functions/admin, run here with a stand-in for Supabase Auth and an in-memory
// database), and what the pages may and may not contain.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { PGLiteSocketServer } from 'npm:@electric-sql/pglite-socket@0.3.1';
import { createTestDb, makeUser } from './helpers/db.js';
import { createLocalAuth } from '../tools/local-auth.js';
import { callerAddress, createAuth, handleSignIn, sessionHours, signedInAt, LOGIN_LIMITS } from '../engine/admin-login.js';
import { handleAdmin } from '../engine/admin-api.js';

const PASSWORD = 'a long test password';
const EMAIL = 'keeper@example.com';
const HOUR = 3600e3;
const read = path => Deno.readTextFile(new URL(`../${path}`, import.meta.url));

async function setup(role = 'admin') {
  const db = await createTestDb();
  const user = await makeUser(db, role);
  await db.query('update auth.users set email = $2 where id = $1', [user, EMAIL]);
  const local = createLocalAuth({ user, email: EMAIL, password: PASSWORD });
  const auth = createAuth({ url: 'http://auth.test', key: 'anon', fetch: (url, init) => local.handle(new Request(url, init)) });
  const signIn = (password, address = '203.0.113.5', extra = {}) => handleSignIn(db, { password, address }, { auth, ...extra });
  return { db, user, local, auth, signIn };
}
const code = r => [r.status, r.body.error?.code ?? null];

Deno.test('the right password opens a session; wrong and empty ones don\'t', async () => {
  const s = await setup();
  const ok = await s.signIn(PASSWORD);
  assertEquals(ok.status, 200);
  assertEquals(Object.keys(ok.body.result).sort(), ['access_token', 'refresh_token']);
  assertEquals(s.local.userOf(ok.body.result.access_token), s.user);
  assertEquals(code(await s.signIn('not the password')), [401, 'wrong_password']);
  const tries = s.local.state.passwordTries;
  for (const empty of ['', undefined, null, 12345678, { a: 1 }]) assertEquals(code(await s.signIn(empty)), [400, 'password_required']);
  assertEquals(code(await s.signIn('x'.repeat(73))), [401, 'wrong_password']);
  assertEquals(s.local.state.passwordTries, tries, 'none of those reach Supabase Auth');
});

Deno.test('repeated tries are locked out, the right password too, until the window turns over', async () => {
  const s = await setup();
  const { max } = LOGIN_LIMITS.address;
  for (let i = 0; i < max; i++) assertEquals(code(await s.signIn(`guess ${i}`)), [401, 'wrong_password']);
  const over = await s.signIn(PASSWORD);
  assertEquals(code(over), [429, 'rate_limited']);
  assert(over.body.error.retryAfter > 0 && over.body.error.retryAfter <= LOGIN_LIMITS.address.seconds);
  assertEquals(s.local.state.passwordTries, max, 'a locked-out try never reaches Supabase Auth');
  assertEquals((await s.signIn(PASSWORD, '198.51.100.7')).status, 200, 'another address isn\'t locked out');
  await s.db.query(`update rate_limits set window_start = window_start - interval '1 hour'`);
  assertEquals((await s.signIn(PASSWORD)).status, 200);
});

Deno.test('tries sent at the same moment are all counted', async () => {
  const s = await setup();
  const all = await Promise.all(Array.from({ length: 12 }, (_, i) => s.signIn(`guess ${i}`)));
  assertEquals(all.filter(r => r.status === 429).length, 12 - LOGIN_LIMITS.address.max);
});

Deno.test('guesses spread over many addresses are limited together', async () => {
  const s = await setup();
  let refused = 0;
  for (let i = 0; i < LOGIN_LIMITS.everyone.max + 3; i++) if ((await s.signIn('guess', `10.0.0.${i}`)).status === 429) refused++;
  assertEquals(refused, 3);
});

// A home connection is often given 256 or 65,536 IPv6 networks. Going through them mustn't give
// one sender fresh tries, nor use up everyone's and keep the admin out.
Deno.test('one sender can\'t get more tries, or shut the page for everyone, by changing IPv6 networks', async () => {
  const s = await setup();
  const answers = [];
  for (let i = 0; i < LOGIN_LIMITS.everyone.max + 5; i++) {
    const address = callerAddress(new Headers({ 'cf-connecting-ip': `2001:db8:7:${i.toString(16)}::1` }));
    answers.push((await s.signIn('guess', address)).status);
  }
  assertEquals(answers.filter(x => x === 401).length, LOGIN_LIMITS.address.max);
  assertEquals((await s.signIn(PASSWORD, callerAddress(new Headers({ 'cf-connecting-ip': '203.0.113.9' })))).status, 200, 'the admin still gets in');
});

Deno.test('signing in clears the address\'s failed tries, and no address is stored', async () => {
  const s = await setup();
  for (let i = 0; i < 4; i++) await s.signIn('guess');
  const { rows } = await s.db.query('select key from rate_limits');
  assertEquals(rows.length, 2);
  assert(!rows.some(r => r.key.includes('203.0.113.5')));
  assertEquals((await s.signIn(PASSWORD)).status, 200);
  for (let i = 0; i < 4; i++) assertEquals((await s.signIn('guess')).status, 401);
});

Deno.test('only an admin\'s password works, and only for one chosen account', async () => {
  for (const role of ['editor', 'player']) {
    const s = await setup(role);
    assertEquals(code(await s.signIn(PASSWORD)), [503, 'no_password_account']);
    // Named by ADMIN_LOGIN_EMAIL but not an admin: refused, and the session just made is ended.
    assertEquals(code(await s.signIn(PASSWORD, 'a', { email: EMAIL })), [401, 'wrong_password']);
    assertEquals(s.local.sessions.size, 0);
  }
  const s = await setup();
  const second = await makeUser(s.db, 'admin');
  await s.db.query(`update auth.users set email = 'other@example.com' where id = $1`, [second]);
  assertEquals(code(await s.signIn(PASSWORD)), [503, 'no_password_account'], 'two admins and none chosen');
  assertEquals((await s.signIn(PASSWORD, 'b', { email: EMAIL })).status, 200);
});

Deno.test('Supabase Auth down or refusing is said plainly', async () => {
  const s = await setup();
  const answer = fetch => handleSignIn(s.db, { password: PASSWORD, address: crypto.randomUUID() }, { auth: createAuth({ url: 'http://auth.test', key: 'k', fetch }) });
  assertEquals(code(await answer(() => Promise.reject(new TypeError('down')))), [503, 'auth_unavailable']);
  assertEquals(code(await answer(() => Promise.resolve(new Response('oops', { status: 502 })))), [503, 'auth_unavailable']);
  assertEquals(code(await answer(() => Promise.resolve(Response.json({}, { status: 429 })))), [429, 'rate_limited']);
});

Deno.test('a sign-in ends after its hours, however often its tokens are renewed', async () => {
  const s = await setup();
  let ended = 0;
  const me = (at, hours = 12) => handleAdmin(s.db, s.user, { action: 'me' }, { session: { signedInAt: at, hours, end: () => { ended++; return Promise.resolve(); } } });
  const now = Date.now();
  const fresh = await me(now - 11 * HOUR);
  assertEquals(fresh.body.result.sessionEndsAt, new Date(now + HOUR).toISOString());
  assertEquals(code(await me(now - 13 * HOUR)), [401, 'session_expired']);
  assertEquals(code(await me(now - 2 * HOUR, 1)), [401, 'session_expired']);
  assertEquals(code(await me(null)), [401, 'session_expired'], 'a token that doesn\'t say when counts as run out');
  assertEquals(ended, 3);

  let time = now - 20 * HOUR;
  const local = createLocalAuth({ user: s.user, email: EMAIL, password: PASSWORD, clock: () => time });
  const first = local.start('password');
  time = now;
  const renewed = await (await local.handle(new Request('http://auth.test/auth/v1/token?grant_type=refresh_token', {
    method: 'POST', body: JSON.stringify({ refresh_token: first.refresh_token }),
  }))).json();
  assertEquals(Math.round((now - signedInAt(renewed.access_token)) / HOUR), 20);
});

Deno.test('reading the sign-in time, the session length and the caller\'s address', () => {
  const token = amr => `x.${btoa(JSON.stringify({ amr }))}.y`;
  assertEquals(signedInAt(token([{ method: 'token_refresh', timestamp: 5 }, { method: 'totp', timestamp: 200 }, { method: 'password', timestamp: 100 }])), 100_000);
  for (const bad of ['', 'x', 'x.%%.y', token(undefined), token([]), token(['password']), null]) assertEquals(signedInAt(bad), null);

  assertEquals([undefined, '', ' ', 'soon', '8', '0', '-3', '9999', 'Infinity'].map(sessionHours), [12, 12, 12, 12, 8, 1, 1, 168, 12]);

  const from = h => callerAddress(new Headers(h));
  assertEquals(from({ 'cf-connecting-ip': '203.0.113.5', 'x-forwarded-for': '1.1.1.1' }), '203.0.113.5');
  assertEquals(from({ 'x-forwarded-for': 'made-up, 203.0.113.5' }), '203.0.113.5', 'what the sender put first is ignored');
  assertEquals(from({ 'cf-connecting-ip': '2001:db8:0:12:aaaa::1' }), from({ 'cf-connecting-ip': '2001:0db8::12:bbbb:1:2:3' }), 'one IPv6 network counts as one');
  assertEquals(from({ 'cf-connecting-ip': '2001:db8::1' }), '2001:db8:0');
  assertEquals(from({ 'cf-connecting-ip': '2001:db8:0:12::1' }), from({ 'cf-connecting-ip': '2001:db8:0:ff34::1' }), 'so does the range of them one home is given');
  assert(from({ 'cf-connecting-ip': '2001:db8:1::1' }) !== from({ 'cf-connecting-ip': '2001:db8:2::1' }), 'the next range is someone else');
  assertEquals(from({}), 'unknown');
});

// ---------------------------------------------------------------- the admin function itself
// The real supabase/functions/admin/index.ts, reached with real requests: its own Supabase address
// is a server here that plays Supabase Auth, and its database is PGlite over a socket.
Deno.test({
  name: 'the admin function: signing in, every action refused without a sign-in, expiry, logout, and nothing secret in its log',
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const s = await setup();
    const pg = new PGLiteSocketServer({ db: s.db, port: 0, host: '127.0.0.1', maxConnections: 5 });
    await pg.start();
    const pgPort = pg.server?.address?.()?.port ?? pg.port;
    let authTrouble = null; // a status Supabase Auth answers everything with
    const authServer = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, req => (authTrouble ? new Response('{}', { status: authTrouble }) : s.local.handle(req)));
    const env = { SUPABASE_URL: `http://127.0.0.1:${authServer.addr.port}`, SUPABASE_ANON_KEY: 'anon', SUPABASE_DB_URL: `postgres://postgres@127.0.0.1:${pgPort}/postgres` };
    for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
    const realServe = Deno.serve;
    const realLog = console.log;
    const logged = [];
    let handler;
    try {
      Deno.serve = h => { handler = h; };
      await import('../supabase/functions/admin/index.ts');
      Deno.serve = realServe;
      console.log = (...a) => logged.push(a.join(' '));
      const send = async (body, token, headers = {}) => {
        const res = await handler(new Request('http://fn.test/admin', {
          method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.5', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }));
        return { status: res.status, body: await res.json(), headers: res.headers };
      };

      // Every action the dashboard has, asked for with no sign-in and with made-up ones.
      const actions = [...(await read('engine/admin-api.js')).match(/const ACTIONS = \{([\s\S]*?)\n\};/)[1].matchAll(/^ {2}(\w+): \['(?:editor|admin)'/gm)].map(m => m[1]);
      assert(actions.length > 35, `${actions.length} actions`);
      for (const action of [...actions, 'nope', 'constructor', '__proto__', 'toString']) assertEquals([action, ...code(await send({ action }))], [action, 401, 'signed_out']);
      for (const token of ['made-up', 'a.b.c', `x.${btoa(JSON.stringify({ sub: s.user, role: 'service_role' }))}.y`]) {
        assertEquals(code(await send({ action: 'exportQuestions' }, token)), [401, 'signed_out']);
      }
      assertEquals(code(await send({ action: 'signIn', password: 'x'.repeat(5000) })), [413, 'too_large']);
      assertEquals(code(await send('[')), [400, 'bad_json']);
      assertEquals(code(await send('null')), [401, 'signed_out']);

      assertEquals(code(await send({ action: 'signIn', password: 'wrong horse' })), [401, 'wrong_password']);
      assertEquals(code(await send({ action: 'signIn' })), [400, 'password_required']);
      const signedIn = await send({ action: 'signIn', password: PASSWORD });
      assertEquals(signedIn.status, 200);
      const { access_token: token } = signedIn.body.result;
      const me = await send({ action: 'me' }, token);
      assertEquals([me.status, me.body.result.role], [200, 'admin']);
      const left = Date.parse(me.body.result.sessionEndsAt) - Date.now();
      assert(left > 11.9 * HOUR && left <= 12 * HOUR);
      assertEquals((await send({ action: 'categories' }, token)).status, 200);

      // Being signed in (every player's game is) doesn't let anyone make the function take in more
      // than it accepts: it stops reading a request that is too long, whatever its length.
      const MB = 1 << 20;
      let sent = 0;
      const long = new ReadableStream({ pull(c) { sent += MB; c.enqueue(new Uint8Array(MB).fill(32)); if (sent >= 64 * MB) c.close(); } });
      const tooLong = await handler(new Request('http://fn.test/admin', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: long }));
      assertEquals([tooLong.status, (await tooLong.json()).error.code], [413, 'too_large']);
      assert(sent < 20 * MB, `it read ${sent / MB} MB of 64`);
      // The limit is still in characters: a request just within it, three bytes to each, is read whole.
      const most = { action: 'nope', x: '' };
      most.x = '€'.repeat(5_000_000 - JSON.stringify(most).length);
      assertEquals(code(await send(most, token)), [400, 'unknown_action']);
      assertEquals(code(await send({ ...most, x: `${most.x}€` }, token)), [413, 'too_large']);

      // Supabase Auth in trouble isn't a sign-out: the page is told to try again, and the token
      // still works afterwards.
      for (authTrouble of [500, 503, 429]) assertEquals([authTrouble, ...code(await send({ action: 'me' }, token))], [authTrouble, 503, 'auth_unavailable']);
      authTrouble = null;
      assertEquals((await send({ action: 'me' }, token)).status, 200);

      // Logged out: the same token is refused at once.
      await s.auth.endSession(token);
      assertEquals(code(await send({ action: 'me' }, token)), [401, 'signed_out']);

      // Too old: refused, and ended for good.
      const old = s.local.start('password').access_token;
      Deno.env.set('ADMIN_SESSION_HOURS', '1');
      const id = [...s.local.sessions.keys()].at(-1);
      s.local.sessions.get(id).at -= 2 * HOUR;
      const aged = (await (await s.local.handle(new Request('http://a.test/auth/v1/token?grant_type=refresh_token', {
        method: 'POST', body: JSON.stringify({ refresh_token: s.local.sessions.get(id).refresh }),
      }))).json()).access_token;
      assert(old !== aged);
      assertEquals(code(await send({ action: 'overview' }, aged)), [401, 'session_expired']);
      assertEquals(code(await send({ action: 'overview' }, aged)), [401, 'signed_out']);

      let last;
      for (let i = 0; i < 6; i++) last = await send({ action: 'signIn', password: `wrong horse ${i}` });
      assertEquals(code(last), [429, 'rate_limited']);
      assert(Number(last.headers.get('Retry-After')) > 0);
      const log = logged.join('\n');
      assert(log.includes('"action":"signIn"'), 'refusals over the limit are logged');
      for (const secret of [PASSWORD, 'wrong horse', token, aged, EMAIL, '203.0.113.5']) assert(!log.includes(secret), 'nothing secret is logged');
    } finally {
      Deno.serve = realServe;
      console.log = realLog;
      for (const k of [...Object.keys(env), 'ADMIN_SESSION_HOURS']) Deno.env.delete(k);
      await authServer.shutdown();
      await pg.stop();
    }
  },
});

// ---------------------------------------------------------------- the pages
Deno.test('a token that couldn\'t be renewed because the connection dropped isn\'t a sign-out', async () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = { DELVE_CONFIG: {} };
  globalThis.window.top = globalThis.window.self = globalThis.window;
  try {
    const { currentSession, renewingFetch } = await import('../js/admin-auth.js');
    const client = (session, name) => ({ auth: { getSession: () => Promise.resolve({ data: { session }, error: name ? { name } : null }) } });
    assertEquals(await currentSession(client({ access_token: 'a' })), { access_token: 'a' });
    assertEquals(await currentSession(client(null)), null, 'signed out');
    assertEquals(await currentSession(client(null, 'AuthApiError')), null, 'Supabase refused to renew it');
    await assertRejects(() => currentSession(client(null, 'AuthRetryableFetchError')), Error, 'Could not reach the server');

    // Supabase Auth busy or failing while renewing reads as a 503, which the library tries again;
    // a refusal, and every other request, comes through as it was.
    const real = globalThis.fetch;
    try {
      const seen = async (path, status) => {
        globalThis.fetch = () => Promise.resolve(new Response('{}', { status }));
        return (await renewingFetch(`http://auth.test/auth/v1/${path}`)).status;
      };
      const renewal = 'token?grant_type=refresh_token';
      for (const status of [429, 500, 502, 503]) assertEquals(await seen(renewal, status), 503, `renewing, ${status}`);
      for (const status of [200, 400, 403]) assertEquals(await seen(renewal, status), status);
      for (const path of ['token?grant_type=password', 'user', 'otp', 'verify']) assertEquals(await seen(path, 429), 429, path);
    } finally {
      globalThis.fetch = real;
    }
  } finally {
    if (had) Object.defineProperty(globalThis, 'window', had); else delete globalThis.window;
  }
});

Deno.test('the admin pages run only the site\'s own code, and the library is the published one', async () => {
  for (const page of ['admin.html', 'admin/login/index.html']) {
    const html = await read(page);
    const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)[1];
    assert(csp.includes("default-src 'none'") && /script-src 'self';/.test(csp), page);
    for (const [tag] of html.matchAll(/<script[^>]*>/g)) assert(/src="(\.\.\/\.\.\/)?js\//.test(tag), `${page}: ${tag}`);
    assert(!/\son\w+=/.test(html), `${page} has no inline handlers`);
  }
  // dist/umd/supabase.js of @supabase/supabase-js 2.45.4 on npm, unchanged.
  const lib = await Deno.readFile(new URL('../js/vendor/supabase-js-2.45.4.js', import.meta.url));
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', lib))].map(b => b.toString(16).padStart(2, '0')).join('');
  assertEquals(hash, '8596965fe918e656600a1b568d3a168f5c0d3d22a600886bb6f44a6555db01e7');
});

Deno.test('every element the sign-in script looks up by id is on the page', async () => {
  const ids = new Set([...(await read('admin/login/index.html')).matchAll(/\bid="([\w-]+)"/g)].map(m => m[1]));
  for (const [, id] of (await read('js/admin-login.js')).matchAll(/\$\('#([\w-]+)/g)) assert(ids.has(id), `js/admin-login.js uses #${id}, which the page doesn't have`);
});

// docs/setup.md, step 9, tells the owner to switch Supabase's own database interface off, because
// it takes a session without the admin function's checks. That is safe only while nothing uses it.
Deno.test('nothing in Delve uses Supabase\'s own database interface', async () => {
  const files = ['index.html', 'admin.html', 'admin/login/index.html', 'privacy.html'];
  const walk = async dir => {
    for await (const e of Deno.readDir(new URL(`../${dir}`, import.meta.url))) {
      const path = `${dir}/${e.name}`;
      if (e.isDirectory && e.name !== 'vendor') await walk(path);
      else if (/\.(?:js|mjs|ts)$/.test(e.name)) files.push(path);
    }
  };
  for (const dir of ['js', 'engine', 'supabase/functions', 'tools']) await walk(dir);
  assert(files.length > 50, `${files.length} files`);
  for (const path of files) {
    const found = /\/(?:rest|graphql|realtime)\/v1\b|\bsupabase\.(?:from|rpc|schema|channel)\(/.exec(await read(path));
    assertEquals(found?.[0] ?? null, null, path);
  }
});
