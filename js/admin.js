// Delve admin dashboard. Without a sign-in it goes to the sign-in page (admin/login/). It talks only
// to the admin server function, which checks the account's role and the age of the sign-in on every
// request. Everything shown is built with
// text nodes, never HTML strings, because much of it (answers, players' typing, AI output) is
// untrusted.

import { CFG, configured, framed, connect, callAdmin, currentSession, sayWaiting, signOut } from './admin-auth.js';

const $ = s => document.querySelector(s);
const main = $('#main');

// ---------------------------------------------------------------- tiny DOM helper
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const STATUS_LABEL = { pending: 'Pending', reviewing: 'Reviewing', approved: 'Approved', published: 'Published', rejected: 'Rejected', archived: 'Archived' };
const TIERS = ['Copper', 'Silver', 'Gold', 'Relic'];
const PLAYABLE_STATUS = ['approved', 'published'];
const DIFF = { 1: 'Easy', 2: 'Medium', 3: 'Hard' };
const statusChip = s => h('span', { class: `chip s-${s}` }, STATUS_LABEL[s] || s);
const tierChip = (t, active = true) => h('span', { class: `chip ${active ? 't' + t : 'off'}` }, t == null ? 'No tier' : TIERS[t]);
const when = iso => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';
// On a phone each row shows as a card, so every cell carries its column's name (data-label).
function table(head, rows, empty = 'Nothing here yet.') {
  if (!rows.length) return h('p', { class: 'empty' }, empty);
  const labels = head.map(c => c.label ?? c);
  for (const tr of rows) [...tr.children].forEach((td, i) => { if (labels[i]) td.dataset.label = labels[i]; });
  return h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, head.map(c => h('th', { class: c.num ? 'num' : null, scope: 'col' }, c.label ?? c)))), h('tbody', {}, rows)));
}

let toastTimer;
function toast(msg, error = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show' + (error ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast' + (error ? ' error' : ''); }, error ? 6000 : 3000);
}

// ---------------------------------------------------------------- auth + API
let supabase = null;
let session = null;
// While ticked items are being worked through, a change of address (Back, say) waits: the run
// shows that section when it ends.
let bulkRunning = false;
let me = null;
let categories = [];

async function api(action, fields = {}) {
  try {
    // This renews an access token that has run out, say while a phone was asleep.
    if (supabase) session = await currentSession(supabase);
    return await callAdmin(action, fields, session?.access_token);
  } catch (err) {
    // Signed out (an expired sign-in) or no longer staff: go to the right screen instead of
    // showing the same error on every click.
    if (me && (err.code === 'signed_out' || err.code === 'session_expired')) toSignIn('expired');
    else if (me && err.code === 'forbidden') { me = null; show('#denied'); }
    throw err;
  }
}

// Runs an action from a button: disables it meanwhile, shows the result or the error.
async function act(btn, fn, done) {
  if (btn) btn.disabled = true;
  try {
    const r = await fn();
    if (done) toast(typeof done === 'function' ? done(r) : done);
    return r;
  } catch (e) {
    toast(e.message, true);
    return undefined;
  } finally {
    if (btn) btn.disabled = false;
  }
}

let waited = () => {};
function show(id) {
  waited();
  for (const s of ['#setup', '#denied', '#shell']) $(s).hidden = s !== id;
  $('#who').hidden = !me;
}

// Off to the sign-in page, which comes back to this section afterwards. What was on the page goes
// at once, and so does this device's copy of the session.
// While ticked items are being worked through it waits for the run to end, which then says how far
// it got.
let leaving = null;
async function toSignIn(reason) {
  me = null;
  if (bulkRunning) { leaving = reason; return; }
  show(null);
  main.replaceChildren();
  await signOut(supabase, 'local');
  location.replace(`admin/login/${reason ? `?reason=${reason}` : ''}${reason === 'expired' ? location.hash : ''}`);
}

// The server ends a sign-in after a set time. The page leaves then too, rather than at the next
// click, and says so a few minutes before, while there is time to save. A device that was asleep
// catches up when the page is next looked at.
let sessionEndsAt = Infinity;
let endWarned = false;
function checkSessionEnd() {
  if (!me) return;
  const left = sessionEndsAt - Date.now();
  if (left <= 0) return toSignIn('expired');
  if (left > 5 * 60e3 || endWarned) return;
  endWarned = true;
  toast('Your session ends in less than 5 minutes. Save what you\'re working on.', true);
}
setInterval(checkSessionEnd, 15e3);
document.addEventListener('visibilitychange', () => document.hidden || checkSessionEnd());

// Not signed out, but the dashboard can't open: says why.
function cantStart(e) {
  show('#setup');
  $('#setup p').textContent = e.message;
}

async function start() {
  if (framed) return;
  if (!configured) return show('#setup');
  waited = sayWaiting($('#waiting'));
  if (!CFG.dev) {
    const badLink = /[#&]error/.test(location.hash);
    supabase = connect();
    try {
      session = await currentSession(supabase);
    } catch (e) {
      return cantStart(e);
    }
    supabase.auth.onAuthStateChange((_e, s) => {
      session = s;
      // Logged out in another tab: this one goes too.
      if (!s && me) toSignIn('out');
    });
    if (!session) return toSignIn(badLink ? 'link' : '');
  }
  return enter();
}

// Signed in: who is this, and in they go.
async function enter() {
  try {
    me = await api('me');
  } catch (e) {
    if (e.code === 'forbidden') return show('#denied');
    if (e.code === 'signed_out') return toSignIn('');
    if (e.code === 'session_expired') return toSignIn('expired');
    return cantStart(e);
  }
  sessionEndsAt = me.sessionEndsAt ? Date.parse(me.sessionEndsAt) : Infinity;
  // The emailed code, if that was the way in, is used up.
  try { localStorage.removeItem('delve-admin-sent'); } catch { /* nothing kept */ }
  $('#whoName').textContent = me.name || session?.user?.email || 'Signed in';
  $('#whoRole').textContent = me.role === 'admin' ? 'Admin' : 'Editor';
  document.body.classList.toggle('is-admin', me.role === 'admin');
  categories = await api('categories').catch(() => []);
  show('#shell');
  route();
  refreshReviewCount();
}

async function logOut() {
  me = null;
  show(null);
  main.replaceChildren();
  await signOut(supabase);
  location.replace('admin/login/?reason=out');
}
$('#btnSignOut').addEventListener('click', logOut);
$('#btnOther').addEventListener('click', logOut);

// ---------------------------------------------------------------- routing
// #overview, #questions, #question/<id>, #new, #review/<kind>, #schedule, #day/<YYYY-MM-DD>, #players,
// #answers/<YYYY-MM-DD>, #insights, #ai, #checker, #data, #activity, #settings, #password
const VIEWS = {
  overview: viewOverview, questions: viewQuestions, question: viewQuestion, new: viewNew, review: viewReview, schedule: viewSchedule, day: viewDay,
  players: viewPlayers, answers: viewAnswers, insights: viewInsights, ai: viewAi, checker: viewChecker, data: viewData, activity: viewActivity, settings: viewSettings, password: viewPassword,
};
document.querySelectorAll('.nav [data-view]').forEach(b => b.addEventListener('click', () => { location.hash = b.dataset.view; setMore(false); }));
window.addEventListener('hashchange', () => me && !bulkRunning && route());

// More, on a phone: the sections that don't fit in the bottom bar. It closes on a choice, a tap
// outside it, or Escape.
function setMore(open) {
  $('#nav').classList.toggle('open', open);
  $('#navMoreBtn').setAttribute('aria-expanded', String(open));
}
$('#navMoreBtn').addEventListener('click', () => setMore(!$('#nav').classList.contains('open')));
document.addEventListener('click', e => { if ($('#nav').classList.contains('open') && !$('#nav').contains(e.target)) setMore(false); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !$('#nav').classList.contains('open')) return;
  setMore(false);
  $('#navMoreBtn').focus();
});

// ---------------------------------------------------------------- ticking several items
const setBulkSpace = px => document.documentElement.style.setProperty('--bulk-space', `${px}px`);

// Tick items, then act on all of them at once. Each item is still its own request, checked by
// the server exactly like a single click, so one that can't be done (handled meanwhile, a move
// the database doesn't allow) is reported and the rest go ahead.
//   noun     what an item is called ("question")
//   actions  [{ label, cls, doing, done, applies(item), skipNote, none, confirm("3 questions"), run(item) }]
// Returns { box(item, name) for each item, all (a Select all box), bar (the action bar) }.
function bulk(noun, actions) {
  const picked = new Map();
  const boxes = [];
  const plural = n => `${n} ${noun}${n === 1 ? '' : 's'}`;
  // Says how many are ticked, then how far a run has got; read out as it changes.
  const count = h('b', { role: 'status' });
  let busy = false;
  const btns = actions.map(a => h('button', { class: `btn btn-small ${a.cls || ''}`, type: 'button', onclick: () => run(a) }, a.label));
  const clear = h('button', { class: 'btn btn-small btn-quiet', type: 'button', onclick: () => setAll(false) }, 'Clear');
  const bar = h('div', { class: 'bulk', hidden: true }, count, h('div', { class: 'actions' }, btns, clear));
  // The bar floats over the page, so the page gets that much more room at the bottom while it
  // shows: the last item and the pager can still be scrolled clear of it. A bar that isn't on the
  // page (its section was left, or dropped for a newer one) leaves the room alone: route() resets it.
  new ResizeObserver(() => bar.isConnected && setBulkSpace(bar.hidden ? 0 : bar.offsetHeight)).observe(bar);
  const allBox = h('input', { type: 'checkbox', onchange: e => setAll(e.currentTarget.checked) });

  function update() {
    bar.hidden = !picked.size;
    if (!busy) count.textContent = `${plural(picked.size)} selected`;
    allBox.checked = boxes.length > 0 && picked.size === boxes.length;
    allBox.indeterminate = picked.size > 0 && picked.size < boxes.length;
  }
  function setAll(on) {
    for (const [b, item] of boxes) {
      b.checked = on;
      if (on) picked.set(item.id, item); else picked.delete(item.id);
    }
    update();
  }
  // A click on the box must not also open the row it sits in.
  const stop = e => e.stopPropagation();
  function box(item, name) {
    const b = h('input', { type: 'checkbox', 'aria-label': `Select ${name}`, onchange: e => {
      if (e.currentTarget.checked) picked.set(item.id, item); else picked.delete(item.id);
      update();
    } });
    boxes.push([b, item]);
    return h('label', { class: 'pick', onclick: stop }, b);
  }
  async function run(a) {
    if (busy) return;
    const chosen = [...picked.values()];
    const items = a.applies ? chosen.filter(a.applies) : chosen;
    const skipped = chosen.length - items.length;
    if (!items.length) return toast(a.none || `That doesn't apply to any of the selected ${noun}s.`, true);
    if (a.confirm && !confirm(a.confirm(plural(items.length)))) return;
    busy = true;
    bulkRunning = true;
    for (const b of [...btns, clear, allBox, ...boxes.map(([x]) => x)]) b.disabled = true;
    // The rest of the dashboard waits too: an item's own buttons, or another section's, used
    // meanwhile would act on items this run is about to reach. The bar itself stays readable,
    // with the run's progress.
    const waiting = [$('#nav'), ...main.children].filter(el => el !== bar);
    for (const el of waiting) el.inert = true;
    document.body.classList.add('bulk-busy');
    let ok = 0;
    const failed = [];
    let stopped = null;
    try {
      for (const [i, it] of items.entries()) {
        count.textContent = `${a.doing} ${i + 1} of ${items.length}…`;
        try {
          await a.run(it);
          ok++;
        } catch (e) {
          failed.push(e.message);
          // Signed out, no longer staff or too many requests: the rest would fail the same way.
          if (['signed_out', 'session_expired', 'forbidden', 'admin_only', 'rate_limited'].includes(e.code)) { stopped = e.message; break; }
        }
      }
    } finally {
      for (const el of waiting) el.inert = false;
      document.body.classList.remove('bulk-busy');
      bulkRunning = false;
    }
    // Every ticked item is accounted for: done, skipped, failed, or left when the run stopped
    // (the one it stopped on included).
    const failedEarlier = failed.length - (stopped ? 1 : 0);
    const left = items.length - ok - failedEarlier;
    const parts = [`${a.done} ${plural(ok)}`];
    if (skipped) parts.push(`${skipped} skipped (${a.skipNote || 'not possible for them'})`);
    if (failedEarlier) parts.push(`${failedEarlier} couldn't be done: ${failed[0]}`);
    if (stopped) parts.push(`stopped: ${stopped} (${left} left undone)`);
    toast(parts.join(' · '), failed.length > 0);
    busy = false;
    if (leaving != null) {
      // The sign-in page shows it, since this one is going.
      try { sessionStorage.setItem('delve-admin-note', parts.join(' · ')); } catch { /* it goes unsaid */ }
      return toSignIn(leaving);
    }
    if (!me) return;
    refreshReviewCount();
    route();
  }
  return { box, all: h('label', { class: 'pick' }, allBox, 'Select all'), bar };
}

// Each route() gets a number, so a slow section that finishes after you've moved on is dropped
// instead of drawn over the section you moved to.
let routeSeq = 0;
async function route() {
  const seq = ++routeSeq;
  const [name, arg] = (location.hash.slice(1) || 'overview').split('/');
  const view = VIEWS[name] ? name : 'overview';
  const navName = { question: 'questions', new: 'questions', day: 'schedule', answers: 'players' }[view] || view;
  document.querySelectorAll('.nav [data-view]').forEach(b => { if (b.dataset.view === navName) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  setMore(false);
  setBulkSpace(0);
  $('#navMoreBtn').classList.toggle('here', !!$('#navMore').querySelector('[aria-current]'));
  main.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
  try {
    const content = await VIEWS[view](arg ? decodeURIComponent(arg) : undefined);
    if (seq !== routeSeq) return;
    main.replaceChildren(...[].concat(content).flat(Infinity).filter(x => x != null && x !== false));
  } catch (e) {
    if (seq !== routeSeq) return;
    main.replaceChildren(h('h1', {}, 'Something went wrong'), h('p', { class: 'bad' }, e.message), h('button', { class: 'btn', type: 'button', onclick: route }, 'Try again'));
  }
  main.focus({ preventScroll: true });
}

async function refreshReviewCount() {
  const o = await api('overview').catch(() => null);
  const n = o ? Object.values(o.review).reduce((a, b) => a + b, 0) : 0;
  $('#reviewCount').textContent = n ? String(n) : '';
}

const categorySelect = (id, value, { any = false } = {}) => h('select', { id },
  any ? h('option', { value: '' }, 'Any category') : null,
  categories.map(c => h('option', { value: c.slug, selected: c.slug === value }, c.name)));

// ---------------------------------------------------------------- overview
async function viewOverview() {
  const o = await api('overview');
  const q = o.questions;
  const playable = (q.approved || 0) + (q.published || 0);
  const reviewTotal = Object.values(o.review).reduce((a, b) => a + b, 0);
  // When the daily would first have to ask a question again before its usual wait is over.
  // (Missing from an admin function older than this page.)
  const r = o.repeats;
  const soon = r?.repeatsFrom && r.daysLeft < r.cooldownDays;
  const repeats = r && [
    `The daily asks ${r.perDay} questions a day and waits ${r.cooldownDays} days before asking one again, so ${r.needed} questions in play keep it from ever repeating sooner; there are ${r.playable}.`,
    r.repeatsFrom ? ` With these, ${r.scheduled ? 'a day already scheduled repeats one' : 'it has to repeat one'} from ${dayName(r.repeatsFrom)}.` : ' With these, it never has to repeat one sooner.',
    r.topUp
      ? (r.short ? ` Gemini is asked for more every day until the questions in play and those waiting for approval reach ${r.target}; ${r.short} to go, and each waits for you to approve it.`
        : ` Gemini is asked for more whenever the questions in play and those waiting for approval fall under ${r.target}.`)
      : ' Asking Gemini for more by itself is turned off.',
  ].join('');
  return [
    h('h1', {}, 'Overview'),
    h('div', { class: 'cards' },
      h('div', { class: 'card' }, h('b', {}, playable), h('span', {}, 'Playable questions')),
      h('div', { class: 'card' }, h('b', {}, (q.pending || 0) + (q.reviewing || 0)), h('span', {}, 'Waiting for approval')),
      h('div', { class: 'card' }, h('b', {}, reviewTotal), h('span', {}, 'Open review items')),
      h('div', { class: 'card' }, h('b', {}, (q.rejected || 0) + (q.archived || 0)), h('span', {}, 'Rejected or archived')),
      r ? h('div', { class: 'card' }, h('b', { class: `small ${soon ? 'bad' : 'good'}` }, r.repeatsFrom ? dayName(r.repeatsFrom) : 'None ahead'), h('span', {}, 'Repeats start')) : null),
    repeats ? h('p', { class: 'muted' }, repeats) : null,
    h('div', { class: 'grid2' },
      h('section', {},
        h('h2', {}, 'To review'),
        table(['Kind', { label: 'Open', num: true }], [
          ['generated_question', 'AI-generated questions'], ['unrecognised_answer', 'Unrecognised player answers'], ['imported_answers', 'Wikidata import changes'], ['reported_question', 'Live questions with problems'],
        ].map(([k, label]) => h('tr', { class: 'clickable', onclick: () => { location.hash = `review/${k}`; } }, h('td', {}, h('button', { class: 'row-link', type: 'button' }, label)), h('td', { class: 'num' }, o.review[k] || 0))))),
      h('section', {},
        h('h2', {}, 'Daily challenges'),
        table(['Day', 'Status', 'Rules relaxed'], o.days.map(d => h('tr', {}, h('td', {}, d.day), h('td', {}, d.status), h('td', {}, (d.relaxed || []).join(', ') || '–'))), 'No daily challenges scheduled yet.'))),
    h('h2', {}, 'Questions by category'),
    table(['Category', { label: 'Playable', num: true }, { label: 'All', num: true }], o.categories.map(c => h('tr', {}, h('td', {}, c.name), h('td', { class: 'num' }, c.playable), h('td', { class: 'num' }, c.total)))),
    h('h2', {}, 'Latest AI batches'),
    jobsTable(o.jobs),
  ];
}

// ---------------------------------------------------------------- questions
const qState = { search: '', category: '', difficulty: '', status: '', offset: 0 };

async function viewQuestions() {
  const limit = 50;
  const list = () => api('listQuestions', { ...qState, difficulty: qState.difficulty || undefined, limit, offset: qState.offset });
  let res = await list();
  // Past the end, say after the last page's questions were moved out of this filter: show the last
  // page there is (or the first, if none are left).
  if (!res.questions.length && qState.offset > 0) {
    qState.offset = Math.max(0, Math.ceil(res.total / limit) - 1) * limit;
    if (res.total) res = await list();
  }
  const reload = () => { qState.offset = 0; route(); };
  const form = h('form', { class: 'row panel', onsubmit: e => { e.preventDefault(); qState.search = $('#qSearch').value; qState.category = $('#qCat').value; qState.difficulty = $('#qDiff').value; qState.status = $('#qStatus').value; reload(); } },
    h('div', { class: 'field grow' }, h('label', { for: 'qSearch' }, 'Search question text'), h('input', { id: 'qSearch', type: 'search', value: qState.search, placeholder: 'e.g. planet' })),
    h('div', { class: 'field' }, h('label', { for: 'qCat' }, 'Category'), categorySelect('qCat', qState.category, { any: true })),
    h('div', { class: 'field' }, h('label', { for: 'qDiff' }, 'Difficulty'), h('select', { id: 'qDiff' }, h('option', { value: '' }, 'Any'), [1, 2, 3].map(d => h('option', { value: d, selected: String(d) === String(qState.difficulty) }, DIFF[d])))),
    h('div', { class: 'field' }, h('label', { for: 'qStatus' }, 'Status'), h('select', { id: 'qStatus' }, h('option', { value: '' }, 'Any'), Object.entries(STATUS_LABEL).map(([k, v]) => h('option', { value: k, selected: k === qState.status }, v)))),
    h('button', { class: 'btn btn-main', type: 'submit' }, 'Filter'));
  // Ticked questions move together; each only where the database allows that move from its status,
  // and only from the statuses the button is meant for (from): Start review is for pending
  // questions, never a way to take live ones out of play. Each move also sends the status shown
  // here, and the server refuses it if the question has moved since.
  const move = (to, label, extra = {}) => ({
    label, doing: extra.doing, done: extra.done, cls: extra.cls,
    applies: q => (!extra.from || extra.from.includes(q.status)) && (MOVES[q.status] || []).some(([t]) => t === to),
    skipNote: extra.skipNote || `can't go to ${STATUS_LABEL[to].toLowerCase()} from their status`,
    confirm: extra.confirm, run: q => api('setStatus', { id: q.id, status: to, from: q.status }),
  });
  const pick = bulk('question', [
    move('reviewing', 'Start review', { from: ['pending'], skipNote: 'only pending questions start review', doing: 'Moving', done: 'Moved to review' }),
    move('approved', 'Approve', { cls: 'btn-good', doing: 'Approving', done: 'Approved', confirm: p => `Approve ${p}? Approved questions can be picked for the daily and Raids.` }),
    move('published', 'Publish', { cls: 'btn-good', doing: 'Publishing', done: 'Published', confirm: p => `Publish ${p}?` }),
    move('rejected', 'Reject', { cls: 'btn-danger', doing: 'Rejecting', done: 'Rejected', confirm: p => `Reject ${p}? You can reopen them later.` }),
    move('archived', 'Archive', { cls: 'btn-quiet', doing: 'Archiving', done: 'Archived', confirm: p => `Archive ${p}? Live ones go out of play. You can restore them later.` }),
  ]);
  const rows = res.questions.map(q => h('tr', { class: 'clickable', onclick: () => { location.hash = `question/${q.id}`; } },
    h('td', { class: 'with-pick' }, pick.box(q, q.text), h('button', { class: 'row-link', type: 'button' }, q.text)),
    h('td', {}, q.category), h('td', {}, DIFF[q.difficulty]), h('td', {}, statusChip(q.status)),
    h('td', { class: 'num' }, q.answer_diversity), h('td', { class: 'num' }, q.times_used)));
  const page = Math.floor(qState.offset / limit) + 1;
  const pages = Math.max(1, Math.ceil(res.total / limit));
  return [
    h('div', { class: 'item-head' }, h('h1', {}, 'Questions'), h('button', { class: 'btn btn-main', type: 'button', onclick: () => { location.hash = 'new'; } }, 'Add a question')),
    form,
    rows.length ? h('div', { class: 'bulk-head' }, pick.all, h('span', { class: 'muted' }, 'Tick questions to move several at once.')) : null,
    table(['Question', 'Category', 'Difficulty', 'Status', { label: 'Answers', num: true }, { label: 'Days used', num: true }], rows, 'No questions match.'),
    pick.bar,
    h('div', { class: 'pager' },
      h('button', { class: 'btn btn-small', type: 'button', disabled: qState.offset === 0, onclick: () => { qState.offset = Math.max(0, qState.offset - limit); route(); } }, 'Previous'),
      h('span', {}, `Page ${page} of ${pages} · ${res.total} questions`),
      h('button', { class: 'btn btn-small', type: 'button', disabled: page >= pages, onclick: () => { qState.offset += limit; route(); } }, 'Next')),
  ];
}

// The moves the database allows, as buttons.
const MOVES = {
  pending: [['reviewing', 'Start review'], ['rejected', 'Reject'], ['archived', 'Archive']],
  reviewing: [['approved', 'Approve'], ['pending', 'Back to pending'], ['rejected', 'Reject'], ['archived', 'Archive']],
  approved: [['published', 'Publish'], ['reviewing', 'Send back for review'], ['archived', 'Archive']],
  published: [['reviewing', 'Send back for review'], ['archived', 'Archive']],
  rejected: [['pending', 'Reopen'], ['archived', 'Archive']],
  archived: [['reviewing', 'Restore for review']],
};

// "2: Sapphire | Saphire" → tier 2, answer Sapphire, alias Saphire. The tier is optional.
function parseAnswers(textValue) {
  return textValue.split('\n').map(l => l.trim()).filter(Boolean).map(line => {
    const m = line.match(/^([0-3])\s*:\s*(.+)$/);
    const [canonical, ...aliases] = (m ? m[2] : line).split('|').map(s => s.trim()).filter(Boolean);
    return { canonical, provisionalTier: m ? Number(m[1]) : undefined, aliases: aliases.map(t => ({ text: t, kind: 'alias' })) };
  }).filter(a => a.canonical);
}
const answersHelp = 'One answer per line. Add other spellings after a |, and a tier first if you know it: 0 Copper, 1 Silver, 2 Gold, 3 Relic. For example: 2: Sapphire | Saphire';

async function viewQuestion(id) {
  const [q, stats, history] = await Promise.all([api('getQuestion', { id }), api('questionStats', { id }), api('questionHistory', { id })]);
  const reload = () => route();

  const statusBtns = (MOVES[q.status] || []).map(([to, label]) => h('button', {
    class: `btn ${to === 'approved' || to === 'published' ? 'btn-good' : to === 'rejected' || to === 'archived' ? 'btn-quiet' : ''}`, type: 'button',
    onclick: e => act(e.currentTarget, () => api('setStatus', { id, status: to, from: q.status }).catch(err => {
      // Someone else moved it meanwhile: show it as it is now, with the moves it really has.
      if (err.code === 'status_changed') reload();
      throw err;
    }), `${STATUS_LABEL[to]}`).then(r => r && reload()),
  }, label));
  if (me.role === 'admin') statusBtns.push(h('button', { class: 'btn btn-danger', type: 'button', onclick: e => {
    if (!confirm('Delete this question for good? Questions that have been played can only be archived.')) return;
    act(e.currentTarget, () => api('deleteQuestion', { id }), 'Deleted').then(r => { if (r) location.hash = 'questions'; });
  } }, 'Delete'));

  const edit = h('form', { class: 'panel stack', onsubmit: e => {
    e.preventDefault();
    act(e.submitter, () => api('updateQuestion', { id, text: $('#eText').value, category: $('#eCat').value, difficulty: Number($('#eDiff').value), notes: $('#eNotes').value }),
      r => r.status === 'reviewing' && q.status !== 'reviewing' ? 'Saved. The question went back for review.' : 'Saved').then(r => r && reload());
  } },
    h('h2', {}, 'Edit'),
    h('div', { class: 'field' }, h('label', { for: 'eText' }, 'Question'), h('input', { id: 'eText', value: q.text, maxlength: 120, required: true })),
    h('div', { class: 'row' },
      h('div', { class: 'field' }, h('label', { for: 'eCat' }, 'Category'), categorySelect('eCat', q.category)),
      h('div', { class: 'field' }, h('label', { for: 'eDiff' }, 'Difficulty'), h('select', { id: 'eDiff' }, [1, 2, 3].map(d => h('option', { value: d, selected: d === q.difficulty }, DIFF[d]))))),
    h('div', { class: 'field' }, h('label', { for: 'eNotes' }, 'Notes for editors'), h('textarea', { id: 'eNotes', style: 'min-height:70px' }, q.notes || '')),
    h('p', { class: 'note' }, 'Changing the wording or category of a live question sends it back for review.'),
    h('div', {}, h('button', { class: 'btn btn-main', type: 'submit' }, 'Save changes')));

  const pop = new Map(stats.answers.map(a => [a.id, a]));
  const answerRows = q.answers.map(a => {
    const p = pop.get(Number(a.id));
    const aliasInput = h('input', { 'aria-label': `New spelling for ${a.canonical}`, placeholder: 'Add a spelling', class: 'alias-input' });
    return h('tr', {},
      h('td', {}, h('b', {}, a.canonical), h('div', { class: 'aliases' }, a.aliases.map(al => h('span', { class: 'chip', title: al.kind }, al.text)))),
      h('td', {}, tierChip(a.provisional_tier, a.active)),
      h('td', { class: 'num' }, p ? `${p.players}` : '0'),
      h('td', {}, h('div', { class: 'bar', title: p ? `${p.share}%` : '0%' }, h('i', { style: `width:${p ? p.share : 0}%` }))),
      h('td', {}, h('div', { class: 'actions' },
        h('form', { class: 'actions', onsubmit: e => { e.preventDefault(); act(e.submitter, () => api('addAlias', { answerId: a.id, text: aliasInput.value, kind: 'spelling' }), 'Spelling added').then(r => r && reload()); } },
          aliasInput, h('button', { class: 'btn btn-small', type: 'submit' }, 'Add')),
        h('button', { class: 'btn btn-small btn-quiet', type: 'button', onclick: e => act(e.currentTarget, () => api('setAnswerActive', { answerId: a.id, active: !a.active }), a.active ? 'Answer switched off' : 'Answer switched on').then(r => r && reload()) }, a.active ? 'Switch off' : 'Switch on'))));
  });
  const addBox = h('textarea', { id: 'newAnswers', 'aria-describedby': 'newAnswersHelp' });
  const addForm = h('form', { class: 'panel stack', onsubmit: e => {
    e.preventDefault();
    const answers = parseAnswers(addBox.value);
    if (!answers.length) return toast('Type at least one answer', true);
    act(e.submitter, () => api('addAnswers', { id, answers }), r => `Added ${r.added}, merged ${r.merged}${r.conflicts.length ? `, ${r.conflicts.length} clashed with other answers` : ''}`).then(r => r && reload());
  } }, h('h2', {}, 'Add answers'), h('label', { for: 'newAnswers' }, 'Answers'), addBox, h('p', { class: 'note', id: 'newAnswersHelp' }, answersHelp), h('div', {}, h('button', { class: 'btn btn-main', type: 'submit' }, 'Add answers')));

  const o = stats.outcomes;
  return [
    h('p', {}, h('a', { href: '#questions' }, '← All questions')),
    h('div', { class: 'item-head' }, h('h1', {}, q.text), statusChip(q.status)),
    h('p', { class: 'muted' }, `${q.category} · ${DIFF[q.difficulty]} · ${q.answer_diversity} active answers · created ${when(q.created_at)}`),
    h('div', { class: 'actions' }, statusBtns),
    q.bot?.check && !PLAYABLE_STATUS.includes(q.status)
      ? botNote(q.bot.check, { fix: ['pending', 'reviewing'].includes(q.status) ? { id, done: reload, answers: q.answers } : null }) : null,
    q.bot?.health && q.bot.health.verdict === 'needs_work' ? botNote(q.bot.health) : null,
    h('h2', {}, `Usage (last ${stats.windowDays} days)`),
    h('div', { class: 'cards' },
      h('div', { class: 'card' }, h('b', {}, stats.timesUsed), h('span', {}, 'Daily challenges')),
      h('div', { class: 'card' }, h('b', {}, stats.usage.find(u => u.context === 'raid')?.n || 0), h('span', {}, 'Raids')),
      h('div', { class: 'card' }, h('b', {}, stats.answered), h('span', {}, 'Answers typed')),
      h('div', { class: 'card' }, h('b', {}, stats.correctRate == null ? '–' : `${stats.correctRate}%`), h('span', {}, 'Correct')),
      h('div', { class: 'card' }, h('b', {}, `${stats.answersUsed}/${q.answer_diversity}`), h('span', {}, 'Answers anyone found'))),
    h('p', { class: 'muted' }, `Outcomes: ${['correct', 'incorrect', 'unrecognised', 'timeout'].map(k => `${o[k] || 0} ${k}`).join(' · ')}${stats.lastUsedOn ? ` · last daily ${stats.lastUsedOn}` : ''}`),
    h('h2', {}, `Answers (${q.answers.length})`),
    table(['Answer', 'Tier', { label: 'Players', num: true }, 'Popularity', ''], answerRows),
    addForm,
    stats.unrecognised.length ? [h('h2', {}, 'Common answers that didn\'t match'),
      table(['Typed', { label: 'Players', num: true }], stats.unrecognised.map(u => h('tr', {}, h('td', {}, u.sample), h('td', { class: 'num' }, u.players)))),
      h('p', { class: 'note' }, 'Accept or reject these from the Review tab.')] : null,
    edit,
    h('h2', {}, 'Sources'),
    table(['Kind', 'Where from', 'Licence', 'Fetched'], q.sources.map(s => h('tr', {}, h('td', {}, s.kind), h('td', {}, s.reference || '–', s.attribution ? h('div', { class: 'muted' }, s.attribution) : null), h('td', {}, s.license || '–'), h('td', {}, when(s.fetched_at)))), 'No source recorded.'),
    q.related.length ? [h('h2', {}, 'Similar questions'),
      h('p', { class: 'muted' }, 'The daily never asks two of these on one day, and keeps them apart for a while: the same question or the same answers for the full wait before a repeat, others for the shorter wait.'),
      table(['Question', 'How'], q.related.map(r => h('tr', { class: 'clickable', onclick: () => { location.hash = `question/${r.id}`; } }, h('td', {}, h('button', { class: 'row-link', type: 'button' }, r.text)),
        h('td', {}, relationLabel(r), r.note ? h('div', { class: 'muted' }, r.note) : null))))] : null,
    h('h2', {}, 'History'),
    actionsTable(history),
  ];
}

async function viewNew() {
  const box = h('textarea', { id: 'nAnswers', required: true, 'aria-describedby': 'nHelp', style: 'min-height:200px' });
  return [
    h('p', {}, h('a', { href: '#questions' }, '← All questions')),
    h('h1', {}, 'Add a question'),
    h('form', { class: 'panel stack', onsubmit: e => {
      e.preventDefault();
      const answers = parseAnswers(box.value);
      if (!answers.length) return toast('Add at least one answer', true);
      act(e.submitter, () => api('createQuestion', { text: $('#nText').value, category: $('#nCat').value, difficulty: Number($('#nDiff').value), answers, sourceReference: $('#nSource').value, notes: $('#nNotes').value }),
        r => `Created with ${r.added} answers${r.related.length ? `. Similar to ${r.related.length} existing question(s)` : ''}. It starts as pending.`)
        .then(r => { if (r) location.hash = `question/${r.id}`; });
    } },
      h('div', { class: 'field' }, h('label', { for: 'nText' }, 'Question (8 to 120 characters, usually starting with "Name")'), h('input', { id: 'nText', required: true, maxlength: 120, placeholder: 'Name a gemstone' })),
      h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', { for: 'nCat' }, 'Category'), categorySelect('nCat', categories[0]?.slug)),
        h('div', { class: 'field' }, h('label', { for: 'nDiff' }, 'Difficulty'), h('select', { id: 'nDiff' }, [1, 2, 3].map(d => h('option', { value: d, selected: d === 2 }, DIFF[d]))))),
      h('div', { class: 'field' }, h('label', { for: 'nAnswers' }, 'Answers'), box, h('p', { class: 'note', id: 'nHelp' }, answersHelp)),
      h('div', { class: 'field' }, h('label', { for: 'nSource' }, 'Where the answers come from (optional)'), h('input', { id: 'nSource', placeholder: 'A link or a book' })),
      h('div', { class: 'field' }, h('label', { for: 'nNotes' }, 'Notes for editors (optional)'), h('input', { id: 'nNotes' })),
      h('div', {}, h('button', { class: 'btn btn-main', type: 'submit' }, 'Create question'))),
  ];
}

// ---------------------------------------------------------------- review
const REVIEW_KINDS = [['generated_question', 'AI-generated'], ['unrecognised_answer', 'Player answers'], ['imported_answers', 'Wikidata changes'], ['reported_question', 'Live problems']];

// The question checker's verdict on an item, with its reasons.
const BOT_VERDICT = {
  spelling: 'a spelling of a known answer', new_answer: 'a correct answer that\'s missing', wrong: 'not correct', nonsense: 'not a real attempt',
  approve: 'ready to approve', fix: 'needs fixing first', reject: 'should be rejected', healthy: 'fine', needs_work: 'needs work', unsure: 'not sure',
};
const BOT_ACTED = { accepted_spelling: 'It accepted this as a spelling by itself.', rejected: 'It rejected this by itself.', reported: 'It reported this question.', undone: 'It rejected this by itself; an editor undid that.' };
// Page views, short: 1.2M, 34k, 512.
const viewCount = n => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const tierMove = t => `${t.answer}: ${t.from == null ? 'no tier' : TIERS[t.from]} → ${TIERS[t.to]}`;

// fix (optional): { id, done, answers } for a question waiting for approval, which turns the
// checker's suggestions into boxes to tick and apply (botFixes).
function botNote(bot, { fix = null } = {}) {
  if (!bot) return null;
  const d = bot.details || {};
  const ai = d.ai || {};
  const fixes = fix ? botFixes(bot, fix) : null;
  const list = (label, xs) => xs && xs.length ? h('li', {}, `${label}: ${xs.join(', ')}`) : null;
  const moves = d.tiers?.changes || [];
  const done = d.applied ? [[d.applied.off, 'switched off'], [d.applied.added, 'added'], [d.applied.tiers, 'moved to another tier']].filter(([n]) => n > 0) : [];
  const points = [
    ...(d.rules || []).map(r => h('li', {}, r)),
    ...(d.notes || []).map(r => h('li', {}, r)),
    // With boxes to tick, the answers are listed there instead.
    ...(fixes ? [] : [
      list('Wrong answers', ai.wrong), list('The AI and Wikidata disagree about', ai.disputed), list('Doubtful answers', ai.doubtful),
      list('Missing answers', ai.missing),
      moves.length ? h('li', {}, `By Wikipedia page views: ${moves.slice(0, 12).map(tierMove).join(', ')}${moves.length > 12 ? ` and ${moves.length - 12} more` : ''}`) : null,
    ]),
    ai.tiers ? h('li', {}, `Tiers: ${ai.tiers}`) : null, ai.wording ? h('li', {}, `Wording: ${ai.wording}`) : null,
    done.length ? h('li', {}, `Applied from this verdict: ${done.map(([n, what]) => `${n} ${what}`).join(', ')}. The checker looks at the question again on its next run.`) : null,
  ].filter(Boolean);
  const tone = ['approve', 'healthy', 'spelling', 'new_answer'].includes(bot.verdict) ? 'good' : ['reject', 'wrong', 'nonsense', 'needs_work'].includes(bot.verdict) ? 'bad' : 'warn';
  return h('div', { class: `bot bot-${tone}` },
    h('p', { style: 'margin:0' }, h('b', {}, 'Checker: '), `${BOT_VERDICT[bot.verdict] || bot.verdict}`,
      bot.confidence ? h('span', { class: 'muted' }, ` · ${bot.confidence} confidence`) : null,
      h('span', { class: 'muted' }, ` · ${bot.model || 'rules only'} · ${when(bot.checked_at)}`)),
    bot.summary ? h('p', { style: 'margin:0' }, bot.summary) : null,
    points.length ? h('ul', { class: 'reasons' }, points) : null,
    fixes,
    bot.acted && BOT_ACTED[bot.acted] ? h('p', { class: 'muted', style: 'margin:0' }, BOT_ACTED[bot.acted]) : null);
}

// What the checker suggests for a waiting question, as boxes to tick and apply in one go: answers
// to switch off, missing answers to add (each with a tier), and tier changes from page views.
// What it calls wrong, what it would add and its tier changes start ticked; answers it only
// doubts, or disputes with Wikidata, don't. `answers` (the question's own, on its page) hides
// what has been done by hand since. Returns null when there is nothing to tick.
function botFixes(bot, { id, done, answers = null }) {
  const d = bot.details || {};
  const ai = d.ai || {};
  const key = v => String(v).trim().toLowerCase();
  const have = answers ? new Map(answers.map(a => [key(a.canonical), a])) : null;
  const inPlay = name => !have || !!have.get(key(name))?.active;
  const offs = [
    ...(ai.wrong || []).filter(inPlay).map(name => ({ name, on: true, why: 'the AI says it isn\'t correct' })),
    ...(ai.disputed || []).filter(inPlay).map(name => ({ name, on: false, why: (ai.matched || []).includes(name)
      ? 'the question\'s Wikidata cross-check found it and the AI says it\'s wrong; check which is right'
      : 'Wikidata lists it and the AI says it\'s wrong; the AI may be out of date' })),
    ...(ai.doubtful || []).filter(inPlay).map(name => ({ name, on: false, why: 'the AI isn\'t sure' })),
  ];
  const adds = (ai.missing || []).filter(name => !have || !have.has(key(name)));
  const moves = (d.tiers?.changes || []).filter(t => {
    if (!answers) return true;
    const a = answers.find(x => Number(x.id) === Number(t.answerId));
    return !!a && a.active && a.provisional_tier !== t.to;
  });
  if (!offs.length && !adds.length && !moves.length) return null;

  const box = (name, value, on, label, note) => h('label', {},
    h('input', { type: 'checkbox', name, value, checked: on }), h('span', {}, label, note ? h('span', { class: 'muted' }, ` · ${note}`) : null));
  const group = (title, note, rows) => (rows.length
    ? h('fieldset', { class: 'checks fix-group' }, h('legend', {}, title, note ? h('span', { class: 'muted' }, ` · ${note}`) : null), rows) : null);
  const addRow = name => {
    const guess = d.tiers?.missing?.[name];
    // Gold when nothing is known about it: named as well known, but not seen on Wikipedia.
    const tier = Number.isInteger(guess?.tier) ? guess.tier : 2;
    return h('div', { class: 'fix-add' },
      box('add', name, true, name, guess ? `${viewCount(guess.views)} page views` : 'no Wikipedia page of its own found'),
      h('select', { 'aria-label': `Tier for ${name}` }, TIERS.map((t, i) => h('option', { value: i, selected: i === tier }, t))));
  };
  const said = r => {
    const parts = [];
    if (r.off) parts.push(`switched off ${r.off}`);
    if (r.added) parts.push(`added ${r.added}`);
    if (r.tiers) parts.push(`moved ${r.tiers} to another tier`);
    if (r.merged) parts.push(`${r.merged} already there`);
    if (r.conflicts) parts.push(`${r.conflicts} clashed with another answer's spelling`);
    return parts.length ? `Done: ${parts.join(', ')}` : 'Nothing left to do: these were done already';
  };
  return h('form', { class: 'fixes', onsubmit: e => {
    e.preventDefault();
    const f = e.currentTarget;
    const ticked = name => [...f.querySelectorAll(`input[name="${name}"]:checked`)];
    const switchOff = ticked('off').map(i => i.value);
    const add = ticked('add').map(i => ({ name: i.value, tier: Number(i.closest('.fix-add').querySelector('select').value) }));
    const tiers = ticked('tier').map(i => { const [answerId, to] = i.value.split(':').map(Number); return { answerId, to }; });
    if (!switchOff.length && !add.length && !tiers.length) return toast('Tick at least one suggestion', true);
    act(e.submitter, () => api('applyCheckerFixes', { id, switchOff, add, tiers }), said).then(r => r && done());
  } },
    group('Switch off', null, offs.map(o => box('off', o.name, o.on, o.name, o.why))),
    group('Add', 'pick each one\'s tier', adds.map(addRow)),
    group('Change tier', `by Wikipedia page views; ${d.tiers?.known ?? 0} of ${d.tiers?.of ?? 0} answers have a page of their own`,
      moves.map(t => box('tier', `${t.answerId}:${t.to}`, true, tierMove(t), `${viewCount(t.views)} page views`))),
    h('div', { class: 'actions' }, h('button', { class: 'btn btn-small btn-good', type: 'submit' }, 'Apply ticked'),
      h('span', { class: 'muted', style: 'align-self:center' }, 'Check them first: the AI can be wrong, and page views go by the answer\'s name.')));
}

async function viewReview(kind = 'generated_question') {
  if (!REVIEW_KINDS.some(([k]) => k === kind)) kind = 'generated_question';
  const items = await api('listReview', { kind, limit: 100 });
  const done = () => { refreshReviewCount(); route(); };
  const tabs = h('div', { class: 'actions', role: 'tablist', style: 'margin-bottom:14px' },
    REVIEW_KINDS.map(([k, label]) => h('button', { class: `btn btn-small ${k === kind ? 'btn-main' : ''}`, type: 'button', role: 'tab', 'aria-selected': String(k === kind), onclick: () => { location.hash = `review/${k}`; } }, label)));
  const pick = REVIEW_BULK[kind] ? bulk(REVIEW_BULK[kind].noun, REVIEW_BULK[kind].actions) : null;
  let list;
  if (kind === 'generated_question') list = items.map(it => generatedItem(it, done, pick));
  else if (kind === 'unrecognised_answer') {
    // The server lists counted spellings last: players have their points, so they can wait.
    list = await Promise.all(items.map(it => unrecognisedItem(it, done, pick)));
    const first = items.findIndex(isCounted);
    if (first >= 0) {
      list.splice(first, 0, h('div', { class: 'stack', style: 'gap:4px' },
        h('h2', { style: 'margin:8px 0 0' }, 'Already counted as close spellings'),
        h('p', { class: 'muted', style: 'margin:0' }, 'The game gives the answer for these, so nothing is waiting on you. Keep one as a spelling to stop it coming here, or mark it not correct to stop it counting.')));
    }
  }
  else if (kind === 'reported_question') list = items.map(it => reportedItem(it, done, pick));
  else list = items.map(it => importedItem(it, done));
  return [
    h('h1', {}, 'Review'), tabs,
    pick && list.length ? h('div', { class: 'bulk-head' }, pick.all, h('span', { class: 'muted' }, REVIEW_BULK[kind].hint)) : null,
    list.length ? list : h('p', { class: 'empty' }, 'Nothing waiting. Nice.'),
    pick ? pick.bar : null,
  ];
}

// What ticked review items can have done to them together. Wikidata changes have their own
// ticks inside each item, so they're handled one at a time.
const REVIEW_BULK = {
  generated_question: {
    noun: 'question', hint: 'Tick questions to approve or reject several at once.',
    actions: [
      { label: 'Approve', cls: 'btn-good', doing: 'Approving', done: 'Approved', confirm: p => `Approve ${p}? They can then be picked for the daily and Raids.`,
        run: it => api('resolveGenerated', { itemId: it.id, decision: 'approve' }) },
      { label: 'Reject', cls: 'btn-danger', doing: 'Rejecting', done: 'Rejected', confirm: p => `Reject ${p}?`,
        run: it => api('resolveGenerated', { itemId: it.id, decision: 'reject' }) },
    ],
  },
  unrecognised_answer: {
    noun: 'answer', hint: 'Tick answers to decide several at once.',
    actions: [
      { label: 'Accept the checker\'s spellings', cls: 'btn-good', doing: 'Accepting', done: 'Accepted as spellings:',
        applies: it => it.bot?.verdict === 'spelling' && !!it.bot.details?.suggestedAnswerId,
        skipNote: 'the checker didn\'t match them to an answer', none: 'The checker didn\'t match any of these to a known answer.',
        confirm: p => `Accept ${p} as spellings of the answers the checker picked? Past answers with them will count.`,
        run: it => api('acceptAsAlias', { itemId: it.id, answerId: it.bot.details.suggestedAnswerId }) },
      { label: 'Not correct', cls: 'btn-danger', doing: 'Rejecting', done: 'Rejected', confirm: p => `Mark ${p} as not correct? They won't be raised again.`,
        run: it => api('rejectAnswer', { itemId: it.id }) },
    ],
  },
  reported_question: {
    noun: 'question', hint: 'Tick reports to handle several at once.',
    actions: [
      { label: 'Send back for review', doing: 'Sending back', done: 'Sent back', confirm: p => `Send ${p} back for review? They go out of play until approved again.`,
        run: it => api('resolveReported', { itemId: it.id, decision: 'review' }) },
      { label: 'Dismiss', cls: 'btn-quiet', doing: 'Dismissing', done: 'Dismissed', confirm: p => `Dismiss the reports on ${p}?`,
        run: it => api('resolveReported', { itemId: it.id, decision: 'dismiss' }) },
    ],
  },
};

function generatedItem(it, done, pick) {
  const p = it.payload || {};
  const v = p.verification;
  return h('article', { class: 'item' },
    h('div', { class: 'item-head' }, h('span', {}, pick?.box(it, it.question || 'this question'), h('b', {}, it.question || '(deleted question)')), h('span', { class: 'muted' }, `${p.model || 'AI'} · ${when(it.created_at)}`)),
    botNote(it.bot, { fix: it.question_id ? { id: it.question_id, done } : null }),
    (p.warnings || []).length ? h('ul', { class: 'reasons warn' }, p.warnings.map(w => h('li', {}, w))) : h('p', { class: 'muted', style: 'margin:0' }, 'No warnings from the checks.'),
    v ? h('p', { class: v.share < 0.5 ? 'warn' : 'muted', style: 'margin:0' }, `Wikidata confirmed ${Math.round((v.share || 0) * 100)}% of the answers.`) : null,
    (p.related || []).length ? h('p', { class: 'warn', style: 'margin:0' }, `Similar to: ${p.related.map(r => r.text).join('; ')}`) : null,
    h('div', { class: 'actions' },
      h('a', { class: 'btn btn-small btn-quiet', href: `#question/${it.question_id}` }, 'Check answers first'),
      h('button', { class: 'btn btn-small btn-good', type: 'button', onclick: e => act(e.currentTarget, () => api('resolveGenerated', { itemId: it.id, decision: 'approve' }), 'Approved').then(r => r && done()) }, 'Approve'),
      h('button', { class: 'btn btn-small btn-danger', type: 'button', onclick: e => act(e.currentTarget, () => api('resolveGenerated', { itemId: it.id, decision: 'reject' }), 'Rejected').then(r => r && done()) }, 'Reject')));
}

// An answer the game counted as a close spelling of a known answer, kept in Review to be checked.
const isCounted = it => it.payload?.reason === 'accepted_as_spelling';

async function unrecognisedItem(it, done, pick) {
  const p = it.payload || {};
  const counted = isCounted(it) ? p.closest?.[0] : null;
  const closest = [...(p.closest || [])];
  const suggested = it.bot?.details?.suggestedAnswerId;
  if (suggested && it.bot.details.suggestedAnswer && !closest.some(c => c.answerId === suggested)) {
    closest.unshift({ answerId: suggested, answer: it.bot.details.suggestedAnswer });
  }
  const tier = h('select', { 'aria-label': 'Tier for the new answer' }, TIERS.map((t, i) => h('option', { value: i, selected: i === 3 }, t)));
  return h('article', { class: 'item' },
    h('div', { class: 'item-head' }, h('span', {}, pick?.box(it, `“${it.sample_text}”`), h('b', {}, `“${it.sample_text}”`)), h('span', { class: 'muted' }, `${it.occurrences} time${it.occurrences === 1 ? '' : 's'}`)),
    h('p', { class: 'muted', style: 'margin:0' }, 'For ', h('a', { href: `#question/${it.question_id}` }, it.question || 'a deleted question'),
      p.reason ? ` · ${{ close_to_known_answer: 'close to a known answer', accepted_as_spelling: `now counted as “${counted?.answer || 'a known answer'}”, a close spelling`, answer_pending_review: 'matches an answer waiting for review', given_by_several_players: 'given by several players' }[p.reason] || p.reason}` : ''),
    botNote(it.bot),
    h('div', { class: 'actions' },
      closest.map(c => h('button', { class: `btn btn-small ${c.answerId === suggested ? 'btn-main' : ''}`, type: 'button', onclick: e => act(e.currentTarget, () => api('acceptAsAlias', { itemId: it.id, answerId: c.answerId }), r => (counted?.answerId === c.answerId && !r.regraded ? `Kept as a spelling of ${c.answer}.` : `Added as a spelling of ${c.answer}. ${r.regraded} past answer(s) now count as it.`)).then(r => r && done()) }, `Spelling of “${c.answer}”`)),
      h('span', { class: 'actions' }, tier, h('button', { class: 'btn btn-small btn-good', type: 'button', onclick: e => act(e.currentTarget, () => api('acceptAsNewAnswer', { itemId: it.id, tier: Number(tier.value) }), r => `Added as a new answer. ${r.regraded} past answer(s) now count as it.`).then(r => r && done()) }, 'New answer')),
      h('button', { class: 'btn btn-small btn-danger', type: 'button', onclick: e => act(e.currentTarget, () => api('rejectAnswer', { itemId: it.id }), counted ? 'Rejected. It won\'t be counted again.' : 'Rejected. It won\'t be raised again.').then(r => r && done()) }, 'Not correct')));
}

function reportedItem(it, done, pick) {
  const p = it.payload || {};
  return h('article', { class: 'item' },
    h('div', { class: 'item-head' }, h('span', {}, pick?.box(it, it.question || 'this question'), h('a', { href: `#question/${it.question_id}` }, h('b', {}, it.question || 'Question'))), h('span', { class: 'muted' }, `${p.source === 'bot' ? 'Question checker' : 'Reported'} · ${when(it.created_at)}`)),
    (p.reasons || []).length ? h('ul', { class: 'reasons warn' }, p.reasons.map(r => h('li', {}, r.text || r))) : null,
    h('p', { class: 'note', style: 'margin:0' }, 'Sending it back for review takes it out of play until it\'s approved again.'),
    h('div', { class: 'actions' },
      h('a', { class: 'btn btn-small btn-quiet', href: `#question/${it.question_id}` }, 'Open the question'),
      h('button', { class: 'btn btn-small', type: 'button', onclick: e => act(e.currentTarget, () => api('resolveReported', { itemId: it.id, decision: 'review' }), 'Sent back for review').then(r => r && done()) }, 'Send back for review'),
      h('button', { class: 'btn btn-small btn-quiet', type: 'button', onclick: e => act(e.currentTarget, () => api('resolveReported', { itemId: it.id, decision: 'dismiss' }), 'Dismissed').then(r => r && done()) }, 'Dismiss')));
}

function importedItem(it, done) {
  const p = it.payload || {};
  const box = (name, value, label) => h('label', {}, h('input', { type: 'checkbox', name, value, checked: true }), label);
  const form = h('form', { class: 'stack', onsubmit: e => {
    e.preventDefault();
    const picked = n => [...form.querySelectorAll(`input[name="${n}"]:checked`)].map(i => i.value);
    const tiers = picked('t').map(v => { const [answerId, to] = v.split(':').map(Number); return { answerId, to }; });
    act(e.submitter, () => api('resolveImported', { itemId: it.id, activate: picked('a').map(Number), aliases: picked('s').map(Number), tiers }),
      r => `Switched on ${r.activated}, added ${r.aliases} spellings, changed ${r.tiers} tiers` +
        (r.changedMeanwhile.length ? `. ${r.changedMeanwhile.length} tier change(s) were updated by a newer import; check them and apply again.` : ''))
      .then(r => r && done());
  } },
    (p.new_answers || []).length ? [h('h3', {}, 'New answers (switched off until you tick them)'), h('div', { class: 'checks' }, p.new_answers.map(a => box('a', a.id, a.canonical || `Answer ${a.id}`)))] : null,
    (p.proposed_aliases || []).length ? [h('h3', {}, 'New spellings'), h('div', { class: 'checks' }, p.proposed_aliases.map((a, i) => box('s', i, `${a.alias} (for answer ${a.canonical || a.answer_id})`)))] : null,
    (p.proposed_tiers || []).length ? [h('h3', {}, 'Tier changes'), h('div', { class: 'checks' }, p.proposed_tiers.map(t => box('t', `${t.answer_id}:${t.to}`, `${t.canonical}: ${TIERS[t.from] ?? 'none'} → ${TIERS[t.to]}`)))] : null,
    (p.no_longer_returned || []).length ? [h('h3', {}, 'No longer listed by Wikidata (not changed)'), h('p', { class: 'muted', style: 'margin:0' }, p.no_longer_returned.map(m => m.canonical).join(', '))] : null,
    h('div', {}, h('button', { class: 'btn btn-main btn-small', type: 'submit' }, 'Apply ticked changes')));
  return h('article', { class: 'item' }, h('div', { class: 'item-head' }, h('a', { href: `#question/${it.question_id}` }, h('b', {}, it.question || 'Question')), h('span', { class: 'muted' }, when(it.created_at))), form);
}

// ---------------------------------------------------------------- insights
async function viewInsights() {
  const [rep, low] = await Promise.all([api('repetitive'), api('lowQuality')]);
  const link = (id, textValue) => h('a', { href: `#question/${id}` }, textValue);
  return [
    h('h1', {}, 'Insights'),
    h('h2', {}, 'Needs work'),
    h('p', { class: 'muted' }, 'Questions with signs of trouble, worst first.'),
    table(['Question', 'Status', 'Why'], low.map(q => h('tr', {}, h('td', {}, link(q.id, q.text), h('div', { class: 'muted' }, q.category)), h('td', {}, statusChip(q.status)),
      h('td', {}, h('ul', { class: 'reasons' }, q.reasons.map(r => h('li', {}, r.text)))))), 'No problems found.'),
    h('h2', {}, `Played most (last ${rep.windowDays} days)`),
    table(['Question', 'Category', { label: 'Uses', num: true }, 'Last'], rep.mostUsed.map(q => h('tr', {}, h('td', {}, link(q.id, q.text)), h('td', {}, q.category), h('td', { class: 'num' }, q.uses), h('td', {}, q.last))), 'Nothing played yet.'),
    h('h2', {}, 'Live questions that repeat each other'),
    table(['Question', 'Question', 'How'], rep.relatedLive.map(r => h('tr', {}, h('td', {}, link(r.a_id, r.a_text)), h('td', {}, link(r.b_id, r.b_text)),
      h('td', {}, relationLabel(r), r.note ? h('div', { class: 'muted' }, r.note) : null))), 'No live pairs. Good.'),
  ];
}

// ---------------------------------------------------------------- AI batches
function jobsTable(jobs) {
  return table(['#', 'Status', 'Category', { label: 'Created', num: true }, 'Model', 'When', 'Error'], jobs.map(j => h('tr', {},
    h('td', {}, j.id), h('td', {}, j.status), h('td', {}, j.category || 'auto'), h('td', { class: 'num' }, j.created),
    h('td', {}, j.model || '–'), h('td', {}, when(j.finished_at || j.created_at)), h('td', { class: j.error ? 'bad' : '' }, j.error || ''))), 'No batches yet.');
}

async function viewAi() {
  const jobs = await api('listJobs');
  const isAdmin = me.role === 'admin';
  return [
    h('h1', {}, 'AI batches'),
    h('p', { class: 'muted' }, 'Gemini suggests new questions in a batch. Every suggestion is checked, then waits in Review for an editor; nothing goes live by itself. Queued batches run within the hour.'),
    isAdmin ? h('form', { class: 'panel row', onsubmit: e => {
      e.preventDefault();
      act(e.submitter, () => api('queueBatch', { category: $('#aiCat').value || null, count: Number($('#aiCount').value) }), r => `Batch #${r.jobId} queued`).then(r => r && route());
    } },
      h('div', { class: 'field' }, h('label', { for: 'aiCat' }, 'Category'), categorySelect('aiCat', '', { any: true })),
      h('div', { class: 'field' }, h('label', { for: 'aiCount' }, 'Questions'), h('input', { id: 'aiCount', type: 'number', min: 1, max: 20, value: 5, style: 'width:90px' })),
      h('button', { class: 'btn btn-main', type: 'submit' }, 'Queue a batch')) : h('p', { class: 'note' }, 'Only full admins can start batches.'),
    h('h2', {}, 'Recent batches'),
    jobsTable(jobs),
  ];
}

// ---------------------------------------------------------------- question checker
const RUN_STATUS = { queued: 'Waiting to start', running: 'Running', succeeded: 'Done', failed: 'Failed' };
// While a run is waiting or going, the Checker page looks every ten seconds (for up to a quarter
// of an hour) and shows the new state as soon as it changes, but never while its settings have
// changes that aren't saved: redrawing the page would undo them.
let checkerWatch = null;
let checkerWatchId = 0;
function watchChecker(o) {
  clearTimeout(checkerWatch);
  // Only the newest watcher goes on: a look of an older one, still waiting for its reply when the
  // page was drawn again, stops when the reply comes.
  const mine = ++checkerWatchId;
  const state = x => `${x.queued}|${x.running}|${x.runs[0]?.id}|${x.runs[0]?.status}|${x.runs.find(r => r.status === 'queued')?.dispatched_at || ''}`;
  if (!o.queued && !o.running) return;
  const was = state(o);
  let looks = 0;
  const look = async () => {
    if (mine !== checkerWatchId || location.hash !== '#checker' || !me || ++looks > 90) return;
    const now = bulkRunning ? null : await api('checkerOverview').catch(() => null);
    if (mine !== checkerWatchId || location.hash !== '#checker') return;
    const form = main.querySelector('form.panel');
    const editing = !!form && (form.dataset.dirty === '1' || form.contains(document.activeElement));
    if (now && state(now) !== was && !editing) return route();
    checkerWatch = setTimeout(look, 10_000);
  };
  checkerWatch = setTimeout(look, 10_000);
}

async function viewChecker() {
  const o = await api('checkerOverview');
  watchChecker(o);
  const isAdmin = me.role === 'admin';
  const c = o.config;
  const last = o.runs.find(r => r.status === 'succeeded' || r.status === 'failed');
  const queuedRun = o.runs.find(r => r.status === 'queued');
  const runningRun = o.runs.find(r => r.status === 'running');
  // A waiting run that GitHub was asked to start in the last two minutes isn't asked for again.
  const justStarted = !!queuedRun?.dispatched_at && Date.now() - new Date(queuedRun.dispatched_at).getTime() < 2 * 60_000;
  const canAsk = !runningRun && (!queuedRun || (o.instant && !justStarted));
  const runLabel = runningRun ? 'Running…' : !queuedRun ? 'Run now' : canAsk ? 'Start it now' : 'Run waiting to start';
  const asked = r => (r.started ? 'Started on GitHub. It usually begins within a minute.'
    : r.instant ? `GitHub didn't start it (${r.startError}). It will start at the next hourly look instead.`
    : r.already ? 'A run is already waiting to start' : 'Run asked for. It usually starts within the hour.');
  const runNote = runningRun ? `Running since ${when(runningRun.started_at)}`
    : queuedRun ? `Asked for ${when(queuedRun.created_at)}${queuedRun.requested_by ? ` by ${queuedRun.requested_by}` : ''} · ` +
      (queuedRun.dispatched_at ? `started on GitHub ${when(queuedRun.dispatched_at)}, waiting for it to begin` : queuedRun.error || 'waits for the hourly look')
    : last ? checkerSummary(last.result) || last.error || '' : '';
  const sum = obj => Object.values(obj || {}).reduce((a, b) => a + b, 0);
  const verdicts = obj => Object.entries(obj || {}).sort((a, b) => b[1] - a[1])
    .map(([v, n]) => h('span', { class: 'chip' }, `${n} ${BOT_VERDICT[v] || v}`));

  // Changed but not saved yet (a tick doesn't always move the focus into the form, so focus
  // alone can't tell): the page isn't redrawn by itself meanwhile.
  const touched = e => { e.currentTarget.dataset.dirty = '1'; };
  const settings = h('form', { class: 'panel stack', oninput: touched, onchange: touched, onsubmit: e => {
    e.preventDefault();
    const f = e.currentTarget;
    const config = { max_items: Number(f.max_items.value), missed_answer_players: Number(f.missed_answer_players.value) };
    for (const k of ['enabled', 'auto_spelling', 'auto_nonsense', 'auto_duplicates', 'tier_checks', 'ai_similar']) config[k] = f[k].checked;
    act(e.submitter, () => api('setCheckerConfig', { config }), 'Settings saved').then(r => r && route());
  } },
    h('h2', {}, 'Settings'),
    h('fieldset', { class: 'checks', disabled: !isAdmin, style: 'border:0;padding:0;margin:0' },
      [['enabled', 'Run the checker', 'Off: scheduled and queued runs do nothing.'],
        ['auto_spelling', 'Accept obvious spellings by itself', 'Only when the spelling rule and a confident AI agree on the same answer.'],
        ['auto_nonsense', 'Reject keyboard mashing by itself', 'Answers with no letters, one letter repeated, or a run of keys like “asdf”.'],
        ['auto_duplicates', 'Reject duplicate questions by itself', 'Only a waiting question that repeats a live one and adds no answers.'],
        ['tier_checks', 'Compare tiers with Wikipedia page views', 'Proposes tier changes on waiting questions for you to tick; it changes none by itself.'],
        ['ai_similar', 'Ask the AI which questions repeat each other', 'Each new or changed question is compared with the whole bank. The daily keeps the pairs it finds apart; it never stops an approval.'],
      ].map(([k, label, help]) => h('label', {}, h('input', { type: 'checkbox', name: k, checked: !!c[k] }), h('span', {}, label, h('span', { class: 'muted' }, ` · ${help}`))))),
    h('div', { class: 'row' },
      h('div', { class: 'field' }, h('label', { for: 'ckMax' }, 'Items per run'), h('input', { id: 'ckMax', name: 'max_items', type: 'number', min: 1, max: 200, value: c.max_items, disabled: !isAdmin, style: 'width:110px' })),
      h('div', { class: 'field' }, h('label', { for: 'ckMissed' }, 'Players before a missed answer is reported'), h('input', { id: 'ckMissed', name: 'missed_answer_players', type: 'number', min: 2, max: 100, value: c.missed_answer_players, disabled: !isAdmin, style: 'width:110px' }))),
    isAdmin ? h('div', {}, h('button', { class: 'btn btn-main', type: 'submit' }, 'Save settings')) : h('p', { class: 'note' }, 'Only full admins can change the settings.'));

  const actedRows = o.acted.map(a => {
    const what = a.target_type === 'answer'
      ? (a.acted === 'accepted_spelling' ? 'Accepted a spelling' : 'Rejected an answer')
      : 'Rejected a duplicate question';
    const item = a.target_type === 'answer'
      ? [h('b', {}, `“${a.sample_text ?? '?'}”`), ' for ', h('a', { href: `#question/${a.question_id}` }, a.question || 'a deleted question')]
      : [h('a', { href: `#question/${a.question_id}` }, a.question || 'a deleted question')];
    const undo = a.acted === 'undone' ? h('span', { class: 'muted' }, 'Undone')
      : a.acted === 'rejected' ? h('button', { class: 'btn btn-small', type: 'button', onclick: e => act(e.currentTarget,
        () => api('undoChecker', { type: a.target_type, id: a.target_id }),
        a.target_type === 'answer' ? 'Back in Review' : 'Back to pending').then(r => r && route()) }, 'Undo')
      : h('a', { class: 'btn btn-small btn-quiet', href: `#question/${a.question_id}`, title: 'Edit or switch off the spelling on the question\'s page' }, 'Open');
    return h('tr', {}, h('td', {}, when(a.checked_at)), h('td', {}, what), h('td', {}, item, h('div', { class: 'muted' }, a.summary)), h('td', {}, undo));
  });

  return [
    h('h1', {}, 'Question checker'),
    h('p', { class: 'muted' }, 'A bot that checks player answers the game didn\'t recognise, questions waiting for approval, and live questions players struggle with. It leaves a verdict with its reasons on each item in Review, and acts by itself only in clear-cut cases. It never approves a question. It runs every day at 05:30 UTC. ',
      o.instant ? 'Run now starts a run on GitHub, which usually begins within a minute.'
        : 'A run you ask for starts at the checker\'s next hourly look, which GitHub sometimes delays; with a GitHub token added to the admin function (docs/setup.md, step 8), it starts within a minute instead.',
      ' One that hasn\'t started after 3 hours is marked failed, and you can ask again.'),
    h('div', { class: 'cards' },
      h('div', { class: 'card' }, h('b', { class: c.enabled ? 'good' : 'bad' }, c.enabled ? 'On' : 'Off'), h('span', {}, 'Checker')),
      h('div', { class: 'card' }, h('b', { class: 'small' }, last ? when(last.finished_at || last.started_at) : 'Never'), h('span', {}, last ? `Last run · ${RUN_STATUS[last.status]}` : 'Last run')),
      h('a', { class: 'card', href: '#review/unrecognised_answer' }, h('b', {}, sum(o.waiting.answers)), h('span', {}, 'Answers with a verdict')),
      h('a', { class: 'card', href: '#review/generated_question' }, h('b', {}, sum(o.waiting.questions)), h('span', {}, 'Waiting questions with a verdict')),
      h('a', { class: 'card', href: '#review/reported_question' }, h('b', {}, o.waiting.liveProblems), h('span', {}, 'Live problems'))),
    h('div', { class: 'actions' },
      isAdmin ? h('button', { class: 'btn btn-main', type: 'button', disabled: !canAsk, onclick: async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const r = await api('queueCheckerRun');
          toast(asked(r), r.instant && !r.started);
          route();
        } catch (err) {
          toast(err.message, true);
          btn.disabled = false;
        }
      } }, runLabel) : null,
      runNote ? h('span', { class: 'muted', style: 'align-self:center' }, runNote) : null),
    h('h2', {}, 'Waiting for you'),
    h('div', { class: 'stack' },
      h('p', { style: 'margin:0' }, h('a', { href: '#review/unrecognised_answer' }, 'Player answers'), ': ', sum(o.waiting.answers) ? verdicts(o.waiting.answers) : h('span', { class: 'muted' }, 'none')),
      h('p', { style: 'margin:0' }, h('a', { href: '#questions' }, 'Questions waiting for approval'), ': ', sum(o.waiting.questions) ? verdicts(o.waiting.questions) : h('span', { class: 'muted' }, 'none'))),
    h('h2', {}, 'What it did by itself'),
    table(['When', 'What', 'Item', ''], actedRows, 'Nothing yet.'),
    settings,
    h('h2', {}, 'Recent runs'),
    table(['When', 'Started by', 'Status', 'Result'], o.runs.map(r => h('tr', {},
      h('td', {}, when(r.finished_at || r.started_at || r.created_at)),
      h('td', {}, r.trigger === 'dashboard' ? (r.requested_by || 'Dashboard') : 'Schedule'),
      h('td', { class: r.status === 'failed' ? 'bad' : '' }, RUN_STATUS[r.status] || r.status),
      h('td', { class: 'muted' }, r.status === 'failed' ? r.error || '' : checkerSummary(r.result)))), 'No runs yet.'),
  ];
}

// ---------------------------------------------------------------- daily schedule
const RELAXED = { difficulty_mix: 'difficulty mix', category_limit: 'category limit', variant_cooldown: 'gap for close variants', cooldown: 'repeat gap', raid_cooldown: 'gap after a Raid' };
const dayName = day => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const isDayKey = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
// Where a day stands, as the schedule shows it.
function dayState(d, today) {
  if (d.day < today) return ['Played', 'chip'];
  if (d.day === today) return ['Today', 'chip s-published'];
  if (d.canSwap) return ['Can change', 'chip s-reviewing'];
  return ['Locked', 'chip s-approved'];
}

async function viewSchedule() {
  const s = await api('dailySchedule');
  const card = d => {
    const [label, cls] = dayState(d, s.today);
    return h('article', { class: 'item' },
      h('div', { class: 'item-head' },
        h('b', {}, `${dayName(d.day)} · Delve #${d.number}`),
        h('span', { class: 'actions' }, d.players ? h('span', { class: 'muted' }, plural(d.players, 'player')) : null, h('span', { class: cls }, label))),
      d.relaxed.length ? h('p', { class: 'warn', style: 'margin:0' }, `Rules relaxed to fill it: ${d.relaxed.map(r => RELAXED[r] || r).join(', ')}.`) : null,
      d.swaps ? h('p', { class: 'muted', style: 'margin:0' }, `${plural(d.swaps, 'question')} swapped.`) : null,
      h('ol', { class: 'day-list' }, d.questions.map(q => h('li', {},
        h('a', { href: `#question/${q.id}` }, q.text), h('span', { class: 'muted' }, ` · ${q.category} · ${DIFF[q.difficulty] || ''}`)))),
      h('div', { class: 'actions' }, h('a', { class: 'btn btn-small', href: `#day/${d.day}` }, d.canSwap ? 'Preview or swap a question' : 'Preview')));
  };
  const coming = s.days.filter(d => d.day >= s.today);
  const earlier = s.days.filter(d => d.day < s.today).reverse();
  return [
    h('h1', {}, 'Daily schedule'),
    h('p', { class: 'muted' }, 'Days are scheduled a few days ahead and locked the day before: a locked day\'s scoring is fixed and its question file is published, so it stays as it is. A day marked Can change can still have a question swapped.'),
    coming.length ? coming.map(card) : h('p', { class: 'empty' }, 'No days scheduled yet. The daily job schedules them every night.'),
    earlier.length ? [h('h2', {}, 'Earlier days'), earlier.map(card)] : null,
  ];
}

// One day as players get it, with every answer's tier. On a day that can still change, each
// question can be swapped: for one the scheduler picks, or one chosen from those meeting every rule.
async function viewDay(day) {
  const p = await api('dailyPreview', { day });
  const reload = () => route();
  const swapper = q => {
    const box = h('div', { class: 'stack', hidden: true });
    const swap = (btn, questionId) => act(btn, () => api('swapDailyQuestion', { day, position: q.position, questionId }),
      r => (r.relaxed.length ? `Swapped. Rules relaxed: ${r.relaxed.map(x => RELAXED[x] || x).join(', ')}.` : 'Swapped.')).then(r => r && reload());
    const open = async btn => {
      if (!box.hidden) { box.hidden = true; btn.setAttribute('aria-expanded', 'false'); return; }
      const c = await act(btn, () => api('swapChoices', { day, position: q.position }));
      if (!c) return;
      box.replaceChildren(
        h('div', { class: 'actions' }, h('button', { class: 'btn btn-small btn-main', type: 'button', onclick: e => swap(e.currentTarget) }, 'Let the scheduler pick'),
          h('span', { class: 'muted', style: 'align-self:center' }, 'It picks the way it builds a day, never brings back a question taken off this day, and says if it had to relax a rule.')),
        c.choices.length
          ? table(['Question', 'Category', 'Difficulty', 'Last used', ''], c.choices.map(x => h('tr', {},
            h('td', {}, h('a', { href: `#question/${x.id}` }, x.text)), h('td', {}, x.category), h('td', {}, DIFF[x.difficulty] || ''),
            h('td', {}, x.takenOff ? 'Taken off this day' : x.lastUsed ? dayName(x.lastUsed) : 'Never'),
            h('td', {}, h('button', { class: 'btn btn-small', type: 'button', onclick: e => swap(e.currentTarget, x.id) }, 'Use this')))))
          : h('p', { class: 'muted', style: 'margin:0' }, 'No question meets every rule for this place. The scheduler can still pick one by relaxing a rule.'));
      box.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
    };
    return [h('div', { class: 'actions' }, h('button', { class: 'btn btn-small', type: 'button', 'aria-expanded': 'false', onclick: e => open(e.currentTarget) }, 'Swap')), box];
  };
  const tiers = answers => [3, 2, 1, 0].map(t => [t, answers.filter(a => a.tier === t)]).filter(([, list]) => list.length)
    .map(([t, list]) => h('p', { style: 'margin:0' }, tierChip(t), ' ', list.map(a => a.text).join(', ')));
  return [
    h('p', { style: 'margin:0 0 6px' }, h('a', { href: '#schedule' }, '← Daily schedule')),
    h('h1', {}, `Delve #${p.number}`),
    h('p', { class: 'muted' }, `${dayName(p.day)} · ${p.locked
      ? 'Locked: its scoring is fixed and players get it as it is.'
      : p.canSwap ? 'Not locked yet: the tiers below can still change until it locks the day before, and any question can be swapped.'
        : 'Not locked yet, and too close to change.'}`),
    p.prompts.map(q => h('article', { class: 'item' },
      h('div', { class: 'item-head' }, h('b', {}, `${q.position}. `, h('a', { href: `#question/${q.questionId}` }, q.text)), h('span', { class: 'muted' }, `${q.category} · ${DIFF[q.difficulty] || ''}`)),
      h('details', {}, h('summary', {}, plural(q.answers.length, 'answer')), h('div', { class: 'stack', style: 'margin-top:8px' }, tiers(q.answers))),
      p.canSwap ? swapper(q) : null)),
  ];
}

// ---------------------------------------------------------------- players & Raids
const RAID_STATUS = { lobby: 'In the lobby', playing: 'Playing', finished: 'Finished', abandoned: 'Closed early' };
async function viewPlayers() {
  const [st, raids] = await Promise.all([api('playStats'), api('raidActivity')]);
  const t = st.totals;
  const dash = v => (v == null ? '–' : v);
  return [
    h('h1', {}, 'Players & Raids'),
    h('p', { class: 'muted' }, 'Players are anonymous, and this page keeps them that way: counts and totals only, never who played, the names typed in Raids or room codes.'),
    h('div', { class: 'cards' },
      h('div', { class: 'card' }, h('b', {}, t.dailyWeek), h('span', {}, 'Daily players, last 7 days')),
      h('div', { class: 'card' }, h('b', {}, t.raidWeek), h('span', {}, 'Raid players, last 7 days')),
      h('div', { class: 'card' }, h('b', {}, t.allTime), h('span', {}, 'Players ever')),
      h('div', { class: 'card' }, h('b', {}, raids.week.started), h('span', {}, 'Raids started, last 7 days')),
      h('div', { class: 'card' }, h('b', {}, raids.week.finished), h('span', {}, 'Raids finished, last 7 days'))),
    h('h2', {}, 'Daily delve, day by day'),
    h('p', { class: 'muted' }, 'Finished: answered every prompt. Steps: the points of a day\'s answers added up, as in the game; the average is of those who finished.'),
    table(['Day', { label: 'Players', num: true }, { label: 'Finished', num: true }, { label: 'New', num: true }, { label: 'Returning', num: true }, { label: 'Average steps', num: true }, ''],
      st.days.map(d => h('tr', {},
        h('td', {}, `${dayName(d.day)} · #${d.number}`), h('td', { class: 'num' }, d.players), h('td', { class: 'num' }, d.finished),
        h('td', { class: 'num' }, d.newPlayers), h('td', { class: 'num' }, d.returning), h('td', { class: 'num' }, dash(d.avgSteps)),
        h('td', {}, d.players ? h('a', { class: 'btn btn-small', href: `#answers/${d.day}` }, 'Answers') : null))),
      'No daily delves played yet.'),
    h('h2', {}, 'Raids now'),
    table(['Status', { label: 'Players', num: true }, 'Round', 'Opened'], raids.live.map(r => h('tr', {},
      h('td', {}, RAID_STATUS[r.status] || r.status), h('td', { class: 'num' }, r.players),
      h('td', {}, r.status === 'playing' ? `${r.roundsPlayed} of ${dash(r.rounds)}` : '–'), h('td', {}, when(r.createdAt)))), 'No Raids going on.'),
    h('h2', {}, 'Recent Raids'),
    table(['Ended', 'Status', { label: 'Players', num: true }, 'Rounds played', { label: 'Best score', num: true }], raids.recent.map(r => h('tr', {},
      h('td', {}, when(r.endedAt)), h('td', {}, RAID_STATUS[r.status] || r.status), h('td', { class: 'num' }, r.players),
      h('td', {}, `${r.roundsPlayed} of ${dash(r.rounds)}`), h('td', { class: 'num' }, dash(r.bestScore)))), 'No Raids yet.'),
  ];
}

// A day's prompts with the answers several players gave.
async function viewAnswers(day) {
  const a = await api('dayAnswers', { day });
  return [
    h('p', { style: 'margin:0 0 6px' }, h('a', { href: '#players' }, '← Players & Raids')),
    h('h1', {}, `Answers · Delve #${a.number}`),
    h('p', { class: 'muted' }, `${dayName(a.day)}. Only answers at least ${a.minPlayers} different players gave: matched answers by their name, others as typed (in lower case).`),
    a.prompts.map(p => h('article', { class: 'item' },
      h('div', { class: 'item-head' }, h('b', {}, `${p.position}. `, h('a', { href: `#question/${p.questionId}` }, p.text)),
        h('span', { class: 'muted' }, `${plural(p.players, 'player')} · ${p.found} found an answer`)),
      p.common.length
        ? h('ul', { class: 'common' }, p.common.map(c => h('li', {}, h('b', {}, c.answer), ' ',
          h('span', { class: `chip ${c.correct ? 's-approved' : 's-rejected'}` }, c.correct ? 'Found' : 'Not an answer'), h('span', { class: 'muted' }, ` · ${plural(c.players, 'player')}`))))
        : h('p', { class: 'muted', style: 'margin:0' }, `No answer given by ${a.minPlayers} or more players yet.`))),
  ];
}

// ---------------------------------------------------------------- game settings
const SETTING_FIELDS = {
  daily: [
    ['cooldown_days', 'Repeat gap', 'days', 'A question waits this long before a daily uses it again.'],
    ['variant_cooldown_days', 'Gap for close variants', 'days', 'A question close to one used lately waits this long.'],
    ['raid_cooldown_days', 'Gap after a Raid', 'days', 'A question played in a Raid waits this long, since the Raid showed its answers.'],
    ['max_per_category', 'Questions per category', '', 'At most this many from one category in a day.'],
    ['days_ahead', 'Days scheduled ahead', 'days', 'How far ahead days are made. Each locks the day before, so 2 or more leaves days whose questions can still be swapped.'],
  ],
  raid: [
    ['rounds', 'Rounds', '', 'Questions in a Raid.'],
    ['seconds', 'Round time', 'seconds', 'How long a round stays open.'],
    ['turn_seconds', 'Turn time', 'seconds', 'How long each player has on their turn.'],
    ['lives', 'Hearts', '', 'What a new room starts with; the host can still change it in the lobby.'],
    ['min_players', 'Fewest players', '', 'A Raid can start with this many.'],
    ['max_players', 'Most players', '', 'A room holds at most this many.'],
    ['lone_find_bonus', 'Lone find bonus', 'points', 'Extra for an answer nobody else in the room found.'],
    ['countdown_seconds', 'Countdown', 'seconds', 'Before each round opens.'],
    ['reveal_seconds', 'Results time', 'seconds', 'How long a round\'s results show before the next one.'],
    ['lobby_minutes', 'Lobby wait', 'minutes', 'A lobby nobody checks on closes after this.'],
    ['idle_minutes', 'Idle time', 'minutes', 'A Raid that stops moving closes after this.'],
  ],
};

// On or off, for how answers are checked.
const ANSWER_SWITCHES = [
  ['accept_spellings', 'Count close spellings', 'A misspelt answer that is clearly one answer counts as it, in the daily and in Raids, from the next answer on. Each one still comes to Review. Off, it scores nothing and waits in Review as before. Practice on the game\'s built-in questions is checked on the player\'s device and always forgives spelling.'],
];

// ---------------------------------------------------------------- password
// The password for the sign-in page. It goes from here straight to Supabase Auth, which keeps only
// a hash of it. The sign-in page takes any password; how long a new one must be is decided here.
const PASSWORD_MIN = 14;

function viewPassword() {
  if (me.role !== 'admin') return [h('h1', {}, 'Password'), h('p', {}, 'Only full admins sign in with a password. Use the emailed link or code.')];
  if (!supabase) return [h('h1', {}, 'Password'), h('p', { class: 'muted' }, 'This local preview has no sign-in. Start it with --signin to try this.')];
  const field = (id, label) => h('div', { class: 'field' }, h('label', { for: id }, label),
    h('input', { id, type: 'password', autocomplete: 'new-password', required: true, maxlength: 72, 'aria-describedby': 'pwNote' }));
  const note = h('p', { class: 'note', id: 'pwNote', role: 'status' });
  const reveal = h('input', { type: 'checkbox', onchange: e => { for (const id of ['#pwNew', '#pwAgain']) $(id).type = e.currentTarget.checked ? 'text' : 'password'; } });
  const form = h('form', { class: 'panel stack password-form', novalidate: true, onsubmit: async e => {
    e.preventDefault();
    const btn = e.submitter || form.querySelector('.btn');
    const password = $('#pwNew').value;
    const say = (text, bad = true) => { note.textContent = text; note.className = `note ${bad ? 'bad' : 'good'}`; };
    if ([...password].length < PASSWORD_MIN) return say(`Use at least ${PASSWORD_MIN} characters.`);
    if (new TextEncoder().encode(password).length > 72) return say('That\'s too long: use at most 72 characters.');
    if (password !== $('#pwAgain').value) return say('The two passwords don\'t match.');
    btn.disabled = true;
    say('Saving…', false);
    const { error } = await supabase.auth.updateUser({ password });
    btn.disabled = false;
    if (error) return say(`Not changed: ${error.message}`);
    form.reset();
    for (const id of ['#pwNew', '#pwAgain']) $(id).type = 'password';
    const { error: others } = await supabase.auth.signOut({ scope: 'others' });
    say(others ? 'Password saved. Other devices couldn\'t be signed out: log out and in again to be sure.' : 'Password saved. Every other device has been signed out.', !!others);
  } },
    field('pwNew', 'New password'), field('pwAgain', 'The same again'),
    h('label', { class: 'pick' }, reveal, 'Show passwords'),
    h('div', { class: 'actions' }, h('button', { class: 'btn btn-main', type: 'submit' }, 'Save password')),
    note);
  return [h('h1', {}, 'Password'),
    h('p', { class: 'muted' }, `Sets or changes the password for the sign-in page. At least ${PASSWORD_MIN} characters, used nowhere else; a password manager can make and keep one.`),
    form];
}

async function viewSettings() {
  const s = await api('gameSettings');
  const isAdmin = me.role === 'admin';
  const field = (group, [key, label, unit, help]) => {
    const [lo, hi] = s.limits[group][key];
    const id = `set-${group}-${key}`;
    return h('div', { class: 'field setting' },
      h('label', { for: id }, label, unit ? ` (${unit})` : ''),
      h('input', { id, name: `${group}.${key}`, type: 'number', inputmode: 'numeric', min: lo, max: hi, step: 1, value: s[group][key], required: true, disabled: !isAdmin }),
      h('span', { class: 'muted small-note' }, `${help} ${lo} to ${hi}.`));
  };
  const mix = ['Easy', 'Medium', 'Hard'].map((label, i) => h('div', { class: 'field' },
    h('label', { for: `set-mix-${i}` }, label), h('input', { id: `set-mix-${i}`, name: `mix.${i}`, type: 'number', inputmode: 'numeric', min: 0, max: s.fixed.questions, step: 1, value: s.daily.difficulty_mix[i], required: true, disabled: !isAdmin, style: 'width:90px' })));
  // The server checks every value it's sent, so the browser's own checks are off (novalidate):
  // otherwise one value already out of range would stop any other setting from being saved.
  // A field left empty is sent empty, for the server to explain.
  const read = el => (el.value.trim() === '' ? '' : Number(el.value));
  const form = h('form', { class: 'stack', novalidate: true, onsubmit: e => {
    e.preventDefault();
    const f = e.currentTarget;
    const change = { daily: {}, raid: {} };
    for (const group of ['daily', 'raid']) {
      for (const [key] of SETTING_FIELDS[group]) {
        const v = read(f.elements[`${group}.${key}`]);
        if (v !== s[group][key]) change[group][key] = v;
      }
    }
    const m = [0, 1, 2].map(i => read(f.elements[`mix.${i}`]));
    if (m.join() !== s.daily.difficulty_mix.join()) change.daily.difficulty_mix = m;
    change.answers = {};
    for (const [key] of ANSWER_SWITCHES) {
      const on = f.elements[`answers.${key}`].checked;
      if (on !== s.answers[key]) change.answers[key] = on;
    }
    if (![change.daily, change.raid, change.answers].some(g => Object.keys(g).length)) return toast('Nothing changed.');
    act(e.submitter, () => api('setGameSettings', change), 'Settings saved').then(r => r && route());
  } },
    h('section', { class: 'panel stack' },
      h('h2', {}, 'Daily delve'),
      h('p', { class: 'muted', style: 'margin:0' }, `Fixed: ${s.fixed.questions} questions a day (the game is built around ${s.fixed.questions}), and a new day at ${String(s.fixed.reset_utc_hour).padStart(2, '0')}:00 UTC. Changes apply to days scheduled from now on; days already scheduled keep their questions.`),
      h('div', { class: 'settings-grid' }, SETTING_FIELDS.daily.map(f => field('daily', f))),
      h('fieldset', { class: 'mix' }, h('legend', {}, `Difficulty mix (adds up to ${s.fixed.questions})`), h('div', { class: 'row' }, mix))),
    h('section', { class: 'panel stack' },
      h('h2', {}, 'Raid'),
      h('p', { class: 'muted', style: 'margin:0' }, 'Rounds, times, hearts and the bonus apply to Raids that start from now on. Player limits and the lobby and idle times apply at once, to rooms already open too.'),
      h('div', { class: 'settings-grid' }, SETTING_FIELDS.raid.map(f => field('raid', f)))),
    h('section', { class: 'panel stack' },
      h('h2', {}, 'Answers'),
      ANSWER_SWITCHES.map(([key, label, help]) => h('div', { class: 'stack', style: 'gap:4px' },
        h('label', {}, h('input', { type: 'checkbox', name: `answers.${key}`, checked: s.answers[key], disabled: !isAdmin }), ` ${label}`),
        h('span', { class: 'muted small-note' }, help)))),
    isAdmin ? h('div', {}, h('button', { class: 'btn btn-main', type: 'submit' }, 'Save settings')) : h('p', { class: 'note' }, 'Only full admins can change the settings.'));
  return [h('h1', {}, 'Game settings'), form];
}

// ---------------------------------------------------------------- import / export
async function viewData() {
  const isAdmin = me.role === 'admin';
  const file = h('input', { id: 'dsFile', type: 'file', accept: '.json,application/json', required: true });
  const out = h('div', {});
  const exportStatus = h('select', { id: 'exStatus' }, h('option', { value: '' }, 'Playable (approved and published)'), Object.entries(STATUS_LABEL).map(([k, v]) => h('option', { value: k }, v)));
  return [
    h('h1', {}, 'Import & export'),
    h('section', { class: 'panel stack' },
      h('h2', {}, 'Export'),
      h('p', { class: 'muted', style: 'margin:0' }, 'Downloads questions with their answers, tiers and spellings as JSON. The same file can be imported again.'),
      h('div', { class: 'row' }, h('div', { class: 'field' }, h('label', { for: 'exStatus' }, 'Which questions'), exportStatus),
        h('button', { class: 'btn btn-main', type: 'button', onclick: e => act(e.currentTarget, async () => {
          const data = await api('exportQuestions', { status: exportStatus.value || undefined });
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
          const a = h('a', { href: URL.createObjectURL(blob), download: `delve-questions-${new Date().toISOString().slice(0, 10)}.json` });
          document.body.append(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
          return data;
        }, d => `Exported ${d.length} questions`) }, 'Download JSON'))),
    isAdmin ? h('form', { class: 'panel stack', onsubmit: async e => {
      e.preventDefault();
      const f = file.files[0];
      if (!f) return;
      if (f.size > 4_500_000) return toast('That file is too big. Split it into smaller files.', true);
      let questions;
      try { questions = JSON.parse(await f.text()); } catch { return toast('That file isn\'t valid JSON', true); }
      if (!Array.isArray(questions)) questions = questions?.questions;
      const r = await act(e.submitter, () => api('importDataset', { questions, reference: $('#dsRef').value, license: $('#dsLic').value, attribution: $('#dsAttr').value }),
        r => `Imported ${r.created.length}, ${r.failed.length} skipped`);
      if (!r) return;
      out.replaceChildren(
        h('h3', {}, `Imported ${r.created.length}. They are waiting in Questions with status Reviewing.`),
        r.created.some(c => c.related.length) ? h('p', { class: 'warn' }, 'Some look like questions you already have; check before approving.') : null,
        table(['#', 'Question', { label: 'Answers', num: true }, 'Similar to'], r.created.map(c => h('tr', {}, h('td', {}, c.index + 1), h('td', {}, h('a', { href: `#question/${c.id}` }, c.text)), h('td', { class: 'num' }, c.answers), h('td', {}, c.related.map(x => x.text).join('; ')))), 'None imported.'),
        r.failed.length ? [h('h3', {}, 'Skipped'), table(['#', 'Question', 'Why'], r.failed.map(x => h('tr', {}, h('td', {}, x.index + 1), h('td', {}, x.text || '–'), h('td', { class: 'bad' }, x.error))))] : null);
    } },
      h('h2', {}, 'Import a verified dataset'),
      h('p', { class: 'muted', style: 'margin:0' }, 'A JSON list of questions in the export format: text, category, difficulty, and answers (each a name, or { canonical, tier, aliases }). Up to 500 at a time. Every imported question waits for review.'),
      h('div', { class: 'field' }, h('label', { for: 'dsFile' }, 'Dataset file'), file),
      h('div', { class: 'field' }, h('label', { for: 'dsRef' }, 'Where it comes from (required)'), h('input', { id: 'dsRef', required: true, placeholder: 'A link or publication' })),
      h('div', { class: 'row' },
        h('div', { class: 'field grow' }, h('label', { for: 'dsLic' }, 'Licence'), h('input', { id: 'dsLic', placeholder: 'e.g. CC0, CC BY 4.0' })),
        h('div', { class: 'field grow' }, h('label', { for: 'dsAttr' }, 'Attribution'), h('input', { id: 'dsAttr' }))),
      h('div', {}, h('button', { class: 'btn btn-main', type: 'submit' }, 'Import'))) : h('p', { class: 'note' }, 'Only full admins can import datasets.'),
    out,
  ];
}

// ---------------------------------------------------------------- activity
const ACTION_LABEL = {
  create_question: 'Created question', update_question: 'Edited question', set_status: 'Changed status', delete_question: 'Deleted question',
  add_answers: 'Added answers', add_alias: 'Added spelling', remove_answer: 'Switched answer off', restore_answer: 'Switched answer on',
  accept_as_alias: 'Accepted as spelling', accept_as_answer: 'Accepted as answer', reject_answer: 'Rejected answer',
  approve_generated: 'Approved AI question', reject_generated: 'Rejected AI question', resolve_import: 'Applied import changes',
  import_dataset: 'Imported dataset', queue_ai_batch: 'Queued AI batch',
  wikidata_import: 'Wikidata import', wikidata_import_skipped: 'Wikidata list skipped',
  checker_run: 'Question checker ran', review_reported: 'Sent reported question back', dismiss_reported: 'Dismissed report',
  set_checker_config: 'Changed checker settings', queue_checker_run: 'Asked for a checker run', undo_checker: 'Undid a checker rejection',
  apply_checker_fixes: 'Applied the checker\'s suggestions',
  swap_daily_question: 'Swapped a daily question', set_game_settings: 'Changed game settings',
};
// Game settings by their name on the settings page.
const settingName = key => (key === 'difficulty_mix' ? 'Difficulty mix'
  : [...SETTING_FIELDS.daily, ...SETTING_FIELDS.raid, ...ANSWER_SWITCHES].find(([k]) => k === key)?.[1] || key.replace(/_/g, ' '));
function describe(a) {
  const d = a.details || {};
  if (a.action === 'set_status') return `${d.from} → ${d.to}`;
  if (a.action === 'update_question') return Object.keys(d.changed || {}).join(', ');
  if (a.action === 'import_dataset') return `${d.created} created, ${d.failed} skipped · ${d.reference}`;
  if (a.action === 'wikidata_import') {
    return [`${d.added ?? 0} new answers`, d.waiting_review ? `${d.waiting_review} waiting for review` : '',
      d.difficulty ? `${DIFF[d.difficulty.from] || d.difficulty.from} → ${DIFF[d.difficulty.to] || d.difficulty.to}` : ''].filter(Boolean).join(' · ');
  }
  // The list's key and why the import left it as it was.
  if (a.action === 'wikidata_import_skipped') return `${String(a.target_id || '').replace(/^wd-/, '')}: ${d.message || d.code || ''}`;
  if (a.action === 'add_alias' || a.action === 'accept_as_alias') return d.alias || '';
  if (a.action === 'accept_as_answer') return d.canonical || '';
  if (a.action === 'checker_run') return checkerSummary(d);
  if (a.action === 'set_checker_config') return Object.entries(d).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join(', ');
  if (a.action === 'apply_checker_fixes') {
    return [(d.off || []).length ? `switched off ${d.off.join(', ')}` : '', (d.added || []).length ? `added ${d.added.join(', ')}` : '',
      d.tiers ? `moved ${d.tiers} to another tier` : ''].filter(Boolean).join(' · ');
  }
  if (a.action === 'swap_daily_question') {
    const day = isDayKey(a.target_id) ? dayName(a.target_id) : a.target_id;
    return `${day}, question ${d.position}: ${d.fromText || 'one question'} → ${d.toText || 'another'}${d.relaxed?.length ? ` (relaxed: ${d.relaxed.map(r => RELAXED[r] || r).join(', ')})` : ''}`;
  }
  if (a.action === 'set_game_settings') {
    return [...Object.entries(d.daily || {}), ...Object.entries(d.raid || {}), ...Object.entries(d.answers || {})]
      .map(([k, v]) => `${settingName(k)}: ${Array.isArray(v) ? v.join('/') : typeof v === 'boolean' ? (v ? 'on' : 'off') : v}`).join(', ');
  }
  return '';
}
// One line for a question checker run's result.
// How two related questions are alike, and who found it: the rules or the AI (engine/repeats.js).
function relationLabel(r) {
  if (r.source === 'ai') return r.kind === 'duplicate' ? 'Same question (AI)' : 'Close (AI)';
  return { duplicate: 'Duplicate', overlap: 'Same answers', variant: 'Similar wording', reveals: 'Gives an answer away' }[r.kind] || r.kind;
}
function checkerSummary(d) {
  if (!d) return '';
  if (d.status === 'skipped') return 'Turned off; nothing checked';
  const n = (k, word) => `${k ?? 0} ${word}${(k ?? 0) === 1 ? '' : 's'}`;
  const waits = (d.answers?.retried ?? 0) + (d.questions?.retried ?? 0);
  return `${n(d.answers?.checked, 'answer')} (${d.answers?.autoAccepted ?? 0} accepted, ${d.answers?.autoRejected ?? 0} rejected) · ` +
    `${n(d.questions?.checked, 'question')} (${d.questions?.autoRejected ?? 0} rejected) · ${d.health?.reported ?? 0} reported` +
    `${d.questions?.tierChanges ? ` · ${n(d.questions.tierChanges, 'tier change')} proposed` : ''}` +
    `${d.similar?.compared ? ` · ${n(d.similar.compared, 'question')} compared for repeats, ${n(d.similar.pairs, 'pair')} found` : ''}` +
    `${waits ? ` · ${waits} waiting for the AI` : ''}${d.ai ? '' : ' · rules only'}` +
    `${(d.warnings || []).length ? ' · page views couldn\'t be read' : ''}` +
    `${(d.errors || []).length ? ` · ${d.errors.length} error(s)` : ''}`;
}
function actionsTable(rows) {
  return table(['When', 'Who', 'What', 'Details'], rows.map(a => h('tr', {},
    h('td', {}, when(a.created_at)), h('td', {}, a.actor || (a.actor_id ? a.actor_id.slice(0, 8) : 'system')),
    h('td', {}, ACTION_LABEL[a.action] || a.action,
      a.target_type === 'question' && a.target_id && !location.hash.startsWith('#question/') ? [' · ', h('a', { href: `#question/${a.target_id}` }, 'open')] : null),
    h('td', { class: 'muted' }, describe(a)))), 'No activity yet.');
}

async function viewActivity() {
  return [h('h1', {}, 'Activity'), h('p', { class: 'muted' }, 'Every change made from the dashboard, newest first.'), actionsTable(await api('listActions', { limit: 200 }))];
}

start();
