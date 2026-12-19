// Online play: an invisible, anonymous account for this device, and calls to the server functions.
// No email or password: the first time it's needed, the game asks Supabase for an anonymous
// account and keeps its session on this device. The server only ever sees that account's id.
// Everything fails quietly: with no connection, no project settings or a server problem, the
// game plays offline as before.
(() => {
  'use strict';
  const CFG = window.DELVE_CONFIG || {};
  const BASE = String(CFG.supabaseUrl || '').replace(/\/$/, '');
  const KEY = CFG.supabaseAnonKey || '';
  const SESSION = 'delve.session';
  const enabled = !!(BASE && KEY);

  class OnlineError extends Error {
    constructor(code, message, status = 0) {
      super(message);
      this.code = code;
      this.status = status;
    }
  }

  // The session as stored, which another open tab may have refreshed since this one read it.
  function stored() {
    try { return JSON.parse(localStorage.getItem(SESSION)); } catch { return null; }
  }
  const valid = s => !!s && s.expires_at - 60 > Date.now() / 1000;
  let session = stored();
  function save(s) {
    session = s;
    try { if (s) localStorage.setItem(SESSION, JSON.stringify(s)); else localStorage.removeItem(SESSION); } catch { /* private mode */ }
  }

  async function request(url, init, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal });
    } catch {
      throw new OnlineError('network', 'No connection to the server');
    } finally {
      clearTimeout(timer);
    }
  }

  async function auth(path, body) {
    const res = await request(`${BASE}/auth/v1/${path}`, {
      method: 'POST',
      headers: { apikey: KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, 8000);
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new OnlineError('auth', j.msg || j.error_description || 'Sign-in failed', res.status);
    return {
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
    };
  }

  // A valid access token, refreshing or creating the anonymous account as needed. A new account
  // is made only when there is none or the server rejects the old one, never because of a
  // dropped connection, so a player keeps the same account (and the same day's answers).
  // With create: false there is no new account: 'no_account' is thrown instead. A caller that
  // may create one and finds such a call under way tries again once it's over.
  let pending = null;
  function token({ fresh = false, create = true } = {}) {
    if (!fresh && session && session.expires_at - 60 > Date.now() / 1000) return Promise.resolve(session.access_token);
    if (pending) {
      return create ? pending.catch(e => { if (e.code === 'no_account') return token({ fresh, create }); throw e; }) : pending;
    }
    pending = (async () => {
      try {
        // Another tab may already have refreshed the session: use its copy.
        const other = stored();
        if (!fresh && valid(other)) { session = other; return session.access_token; }
        if (other) session = other;
        if (session && session.refresh_token) {
          try {
            save(await auth('token?grant_type=refresh_token', { refresh_token: session.refresh_token }));
            return session.access_token;
          } catch (e) {
            if (e.code === 'network' || e.status >= 500) throw e;
            // Refresh tokens work once: if another tab used this one a moment ago, its new
            // session is in storage. Only when there's none is this account really gone.
            const newer = stored();
            if (newer && newer.refresh_token !== session.refresh_token) {
              session = newer;
              if (valid(newer)) return newer.access_token;
              save(await auth('token?grant_type=refresh_token', { refresh_token: newer.refresh_token }));
              return session.access_token;
            }
            save(null); // the server no longer accepts this session: start a new account
          }
        }
        if (!create) throw new OnlineError('no_account', 'There is no account on this device');
        save(await auth('signup', {}));
        return session.access_token;
      } finally {
        pending = null;
      }
    })();
    return pending;
  }

  async function call(fn, body, ms, { create = true } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        res = await request(`${BASE}/functions/v1/${fn}`, {
          method: 'POST',
          headers: { apikey: KEY, Authorization: `Bearer ${await token({ fresh: attempt > 0, create })}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }, ms);
      } catch (e) {
        if (attempt === 0 && e.code === 'network') continue; // one more try after a dropped request
        throw e;
      }
      const j = await res.json().catch(() => ({}));
      if (res.status === 401 && attempt === 0) continue; // expired sign-in: refresh and try again
      if (!res.ok) throw new OnlineError(j?.error?.code || 'server', j?.error?.message || `Request failed (${res.status})`, res.status);
      return j;
    }
    throw new OnlineError('server', 'The server did not answer');
  }

  // "Delete my data": the server deletes this device's account and everything under it, then the
  // session here is forgotten. Only this device's own account is used: with none (or one the
  // server no longer knows), there is nothing on the server to delete. Throws when the server
  // can't be reached, and then nothing is forgotten, so the player can try again.
  async function forget() {
    if (!enabled || (!session && !stored())) { save(null); return { server: false }; }
    try {
      await call('daily', { action: 'deleteMyData', confirm: true }, 20000, { create: false });
    } catch (e) {
      if (e.code !== 'no_account') throw e;
    }
    save(null);
    return { server: true };
  }

  window.DelveOnline = {
    enabled,
    // Worth trying: configured and the device thinks it's online.
    available: () => enabled && navigator.onLine !== false,
    today: () => call('daily', { action: 'today' }, 6000),
    submit: ({ challengeId, questionId, answer }) => call('daily', { action: 'submit', challengeId, questionId, answer }, 8000),
    // A daily delve that is over (yesterday's, unless an earlier day is named): each prompt's rarest
    // answers and this player's own. The server decides which days are over, by its own clock.
    rarest: ({ day } = {}) => call('daily', day ? { action: 'rarest', day } : { action: 'rarest' }, 6000),
    forget,
    // An endless delve from the server's question bank: a batch of prompts (text only), and each
    // answer checked there. holding: the questions the run has and hasn't asked yet; seen: what
    // this device has shown from its own files, and when.
    endless: {
      questions: ({ count, holding, seen }) => call('daily', { action: 'endlessQuestions', count, holding, seen }, 6000),
      submit: ({ questionId, answer }) => call('daily', { action: 'endlessSubmit', questionId, answer }, 5000),
    },
    // Raid: every call returns the room's state as this player may see it.
    raid: {
      create: ({ name, hero }) => call('raid', { action: 'create', name, hero }, 8000),
      join: ({ code, name, hero }) => call('raid', { action: 'join', code, name, hero }, 8000),
      leave: roomId => call('raid', { action: 'leave', roomId }, 6000),
      lives: ({ roomId, lives }) => call('raid', { action: 'lives', roomId, lives }, 6000),
      start: roomId => call('raid', { action: 'start', roomId }, 10000),
      tick: roomId => call('raid', { action: 'tick', roomId }, 5000),
      submit: ({ roomId, roundId, answer }) => call('raid', { action: 'submit', roomId, roundId, answer }, 8000),
      pass: ({ roomId, roundId }) => call('raid', { action: 'pass', roomId, roundId }, 6000),
      continue: roomId => call('raid', { action: 'continue', roomId }, 6000),
      again: roomId => call('raid', { action: 'again', roomId }, 8000),
    },
  };
})();
