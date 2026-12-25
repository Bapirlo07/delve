// The admin sign-in page (admin/login/). The password goes to the admin server function and
// nowhere else: it isn't checked, kept or logged here. The function answers with a session, which
// the dashboard uses from then on. The emailed link or code is the other way in: for setting the
// first password, a forgotten one, and editors.

import { CFG, configured, framed, connect, callAdmin, sayWaiting, signOut } from './admin-auth.js';

const $ = s => document.querySelector(s);
const note = $('#signinNote');
const password = $('#password');
const btn = $('#btnSignIn');
let supabase = null;

// Back to the section you were on when the session ended (a plain section name, nothing else).
const section = /^#[a-z]+(\/[\w-]+)?$/.test(location.hash) ? location.hash : '';
const dashboard = new URL('../../admin.html', location.href).href;
const enter = () => location.replace(dashboard + section);

function say(el, text, bad = false) {
  el.textContent = text;
  el.classList.toggle('bad', bad);
}

function busy(on) {
  btn.disabled = on;
  btn.classList.toggle('busy', on);
  btn.querySelector('.btn-label').textContent = on ? 'Signing in…' : 'Sign In';
  $('#signinForm').setAttribute('aria-busy', String(on));
}

function refuse(text) {
  say(note, text, true);
  password.setAttribute('aria-invalid', 'true');
  password.focus();
  password.select();
}

$('#signinForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (btn.disabled) return;
  if (!password.value) return refuse('Enter your password.');
  say(note, '');
  password.removeAttribute('aria-invalid');
  busy(true);
  try {
    const tokens = await callAdmin('signIn', { password: password.value });
    const { error } = await supabase.auth.setSession(tokens);
    if (error) throw new Error('Signed in, but the session couldn\'t be opened. Try again.');
    password.value = '';
    enter();
  } catch (err) {
    busy(false);
    // An admin function from before password sign-in answers every signed-out request this way.
    refuse(err.code === 'signed_out' ? 'Password sign-in isn\'t switched on yet. Use an email link below.' : err.message);
  }
});
password.addEventListener('input', () => {
  password.removeAttribute('aria-invalid');
  if (note.classList.contains('bad')) say(note, '');
});

$('#btnReveal').addEventListener('click', e => {
  const show = password.type === 'password';
  password.type = show ? 'text' : 'password';
  e.currentTarget.textContent = show ? 'Hide' : 'Show';
  e.currentTarget.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  password.focus();
});

// ---------------------------------------------------------------- the emailed link or code
// The address the last sign-in email went to. Kept for an hour, how long its code lasts, so the
// code can still be typed after the page reloads (a phone may reload a home-screen app while
// you're in your email, and a new email can't be asked for straight away).
const SENT_KEY = 'delve-admin-sent';
let sentTo = '';
function rememberSent(email) {
  sentTo = email;
  try { localStorage.setItem(SENT_KEY, JSON.stringify({ email, at: Date.now() })); } catch { /* private mode: this page load only */ }
}
function offerCode() {
  if (!sentTo) {
    try {
      const s = JSON.parse(localStorage.getItem(SENT_KEY) || 'null');
      if (s?.email && Date.now() - s.at < 3600e3) sentTo = s.email;
    } catch { /* nothing kept */ }
  }
  $('#codeForm').hidden = !sentTo;
  if (!sentTo) return;
  $('#emailWay').open = true;
  if (!$('#email').value) $('#email').value = sentTo;
}

$('#emailForm').addEventListener('submit', async e => {
  e.preventDefault();
  const email = $('#email').value.trim();
  const send = e.submitter || $('#emailForm button');
  send.disabled = true;
  const { error } = await supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: dashboard, shouldCreateUser: false } });
  send.disabled = false;
  say($('#emailNote'), error ? `Couldn't send the link: ${error.message}` : 'Check your email for the sign-in link and code.', !!error);
  if (error) return;
  rememberSent(email);
  offerCode();
});

// The code goes with the address the email went to, even if the field was changed since.
$('#codeForm').addEventListener('submit', async e => {
  e.preventDefault();
  const codeNote = $('#codeNote');
  // Spaces from copying it out of the email don't matter.
  const token = $('#code').value.replace(/\s+/g, '');
  if (!/^\d{6,10}$/.test(token)) return say(codeNote, 'The code is the number in the sign-in email, 6 digits or more.', true);
  const send = e.submitter || $('#codeForm button');
  send.disabled = true;
  say(codeNote, '');
  const { data, error } = await supabase.auth.verifyOtp({ email: sentTo, token, type: 'email' });
  send.disabled = false;
  if (error || !data?.session) {
    // A code works once, and the email's link is the same code: tapping it uses the code up.
    return say(codeNote, `That code didn't work (${error?.message || 'no session came back'}). If you tapped the link in the email, that used it up: send a new email and type its code instead.`, true);
  }
  $('#code').value = '';
  enter();
});

// ---------------------------------------------------------------- start
const REASONS = {
  expired: 'Your session has ended. Sign in again.',
  out: 'You\'re signed out.',
  link: 'That email link didn\'t work or was already used. Sign in again.',
};

async function start() {
  if (framed) return;
  if (!configured) {
    say(note, 'Not connected yet: js/config.js needs the Supabase project\'s URL and anon key. See docs/setup.md.', true);
    $('#login').hidden = false;
    btn.disabled = true;
    return;
  }
  // The local preview without a sign-in goes straight in.
  if (CFG.dev) return enter();
  supabase = connect();
  // Already signed in, and the server agrees: straight to the dashboard. The page shows meanwhile
  // only if there's something to do on it.
  const waited = sayWaiting($('#waiting'));
  const { data: { session } } = await supabase.auth.getSession();
  if (session) {
    try {
      await callAdmin('me', {}, session.access_token);
      return enter();
    } catch (e) {
      if (['signed_out', 'session_expired', 'forbidden'].includes(e.code)) await signOut(supabase, 'local');
    }
  }
  const reason = new URLSearchParams(location.search).get('reason');
  if (Object.hasOwn(REASONS, reason || '')) say(note, REASONS[reason]);
  // How far a run over several items got before the session ended.
  try {
    $('#runNote').textContent = sessionStorage.getItem('delve-admin-note') || '';
    sessionStorage.removeItem('delve-admin-note');
  } catch { /* nothing kept */ }
  waited();
  $('#login').hidden = false;
  offerCode();
  if (!sentTo) password.focus();
}

start();
