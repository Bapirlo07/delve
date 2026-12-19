(() => {
  'use strict';

  const $ = s => document.querySelector(s);
  const TIERS = [
    { id: 'copper', name: 'Copper', pts: 10 },
    { id: 'silver', name: 'Silver', pts: 30 },
    { id: 'gold', name: 'Gold', pts: 60 },
    { id: 'relic', name: 'Relic', pts: 100 },
  ];
  const ROUND = 7;
  const SECONDS = 25;

  // ---------- storage ----------
  const store = {
    get(k, d) { try { const v = localStorage.getItem('delve.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('delve.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  };
  const motionQuery = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
  const savedSettings = store.get('settings', {});
  const savedMotionOverride = store.get('motionOverride', null);
  let motionPreferenceOverride = typeof savedMotionOverride === 'boolean';
  const settings = Object.assign({ sound: true, reducedMotion: !!motionQuery?.matches }, savedSettings);
  settings.reducedMotion = motionPreferenceOverride ? savedMotionOverride : !!motionQuery?.matches;

  // ---------- dates and randomness ----------
  function dayKey(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  // The day before a YYYY-MM-DD key, as a key (date arithmetic only, no time zone involved).
  function prevDayKey(key) {
    const t = Date.parse(`${key}T00:00:00Z`) - 864e5;
    return new Date(t).toISOString().slice(0, 10);
  }
  function dayNum(d = new Date()) {
    return Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(2026, 0, 1)) / 864e5);
  }
  function strHash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function mulberry32(a) {
    return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  const shuffle = Deal.shuffle;

  // ---------- answer matching ----------
  const SMALL = new Set(['and', 'of', 'the', 'in', 'on', 'a', 'an', 'to', 'for', 'with', 'du', 'de', 'la', 'af', 'van', 'von', 'der', 'di', 'del']);
  const UPPER = new Set(['drc', 'dr', 'us', 'uk', 'usa']);
  function titleCase(s) {
    return s.split(' ').map((w, i) => {
      if (UPPER.has(w)) return w.toUpperCase();
      if (i > 0 && /^[ivx]+$/.test(w) && w.length <= 4) return w.toUpperCase();
      if (i > 0 && SMALL.has(w)) return w;
      return w.charAt(0).toUpperCase() + w.slice(1);
    }).join(' ').replace(/-(\w)/g, (m, c) => '-' + c.toUpperCase());
  }
  // Matching lives in engine/match.js, shared with the server: an answer counts if it is one of
  // the stored ways to write it, its plural, or a close spelling of exactly one answer.
  // index.html loads the module and exposes it as window.DelveMatch.
  const matcher = () => window.DelveMatch;
  function norm(s) {
    return matcher() ? matcher().normalizeAnswer(s) : String(s).toLowerCase().trim();
  }
  // By prompt, not by id: an endless delve can hold a question under its id with answers added
  // (Deal.distinct), while the daily file has it as it was written.
  const indexCache = new WeakMap();
  function indexOf(p) {
    let index = indexCache.get(p);
    if (!index) { index = matcher().indexFromTiers(p.t); indexCache.set(p, index); }
    return index;
  }
  function judge(p, raw) {
    const m = matcher();
    if (!m) return null;
    // An answer to another built-in question is what the player meant, not a misspelling here.
    // (A matcher still cached from before it had this helper goes without the check.)
    const known = m.answersElsewhere && m.answersElsewhere(() => PROMPTS.filter(o => o.id !== p.id).map(indexOf));
    const r = m.lookup(indexOf(p), raw, { known });
    return r.entry ? { display: r.entry.display, tier: r.entry.tier } : null;
  }
  function rarest(p, exclude) {
    const rnd = mulberry32(strHash(p.id + dayKey()));
    // Same capitalisation as the matcher's display names, and compared by normalised form, so the
    // player's own answer is never shown back to them as a "rarest find".
    const show = x => (matcher() ? matcher().displayName(x) : (/[A-Z]/.test(x) ? x : titleCase(x)));
    const skip = exclude ? norm(exclude) : null;
    const names = g => (p.t[g] || '').split(',').map(e => e.split('|')[0].trim()).filter(Boolean)
      .map(show).filter(x => norm(x) !== skip);
    let out = shuffle(names(3), rnd).slice(0, 3).map(d => ({ d, tier: 3 }));
    if (out.length < 3) out = out.concat(shuffle(names(2), rnd).slice(0, 3 - out.length).map(d => ({ d, tier: 2 })));
    return out;
  }

  // ---------- question sources ----------
  function validPrompt(p) {
    return p && typeof p.id === 'string' && typeof p.q === 'string' && Array.isArray(p.t) && p.t.length === 4 && p.t.every(x => typeof x === 'string');
  }
  async function fetchJSON(url) {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
  // Today's prompts from the server when a locked challenge exists: prompt text only, checked
  // and scored there (js/online.js). The list carries the day's details for the run.
  async function onlineDaily() {
    const O = window.DelveOnline;
    if (!O || !O.available()) return null;
    try {
      const t = await O.today();
      if (!t || !t.available || !Array.isArray(t.prompts) || t.prompts.length < ROUND) return null;
      const list = t.prompts.slice(0, ROUND).map(p => ({
        id: 'srv-' + p.questionId, q: String(p.text), server: { challengeId: t.challengeId, questionId: p.questionId },
      }));
      list.daily = { day: t.day, n: t.number, answered: Array.isArray(t.answered) ? t.answered : [] };
      return list;
    } catch { return null; }
  }
  async function dailyPrompts() {
    const online = await onlineDaily();
    if (online) return online;
    try {
      const data = await fetchJSON(`data/daily/${dayKey()}.json`);
      const list = (data.prompts || []).filter(validPrompt);
      if (list.length >= ROUND) return list.slice(0, ROUND);
      if (list.length) return list.concat(bankDaily().filter(b => !list.some(l => l.id === b.id))).slice(0, ROUND);
    } catch { /* fall back to the built-in bank */ }
    return bankDaily();
  }
  function bankDaily() {
    const rnd = mulberry32((dayNum() * 2654435761) >>> 0);
    return shuffle(PROMPTS.slice(), rnd).slice(0, ROUND);
  }
  // The device's own questions for an endless delve: the built-in bank and the prompts of past
  // days (data/pool.json), each question once (Deal.distinct). They come with their answers, so
  // they are checked here and need no connection.
  async function ownPool() {
    const all = PROMPTS.slice();
    try {
      const data = await fetchJSON('data/pool.json');
      const ids = new Set(all.map(p => p.id));
      (data.prompts || []).filter(validPrompt).forEach(p => { if (!ids.has(p.id)) { ids.add(p.id); all.push(p); } });
    } catch { /* bank only */ }
    return Deal.distinct(all);
  }

  // The server's question bank, for one endless delve (js/online.js, engine/endless.js). It
  // hands the run a batch of prompts at a time, text only, in the order to ask them: the server
  // deals by the same rules as Deal.order, from everything this player has been asked. Each
  // answer is checked there. ask() fetches the next batch unless one is on its way; what comes
  // back waits in `ready` and `onBatch` is called. Nothing here ever stops a run: with no
  // connection, a server that doesn't answer, or one that has no endless delves, the run asks
  // the device's own questions instead (see ownPool).
  const BANK_BATCH = 12;    // questions asked for at a time
  const BANK_LOW = 3;       // more are asked for when fewer than this are waiting
  const BANK_REST = 30000;  // after a request failed, how long until the next, in ms
  function openBank(poolReady) {
    const O = window.DelveOnline;
    const bank = { ready: [], busy: false, off: !(O && O.endless && O.enabled), restUntil: 0, onBatch: null };
    // holding: the server's questions the run has been handed and hasn't asked yet.
    bank.ask = holding => {
      if (bank.off || bank.busy || !O.available() || Date.now() < bank.restUntil) return null;
      bank.busy = true;
      const sent = Date.now();
      return (async () => {
        try {
          // What the device has shown from its own files, each question under every id it stands
          // for (Deal.twins), so the server counts it as seen whichever id it knows it by.
          const pool = await poolReady;
          const r = await O.endless.questions({ count: BANK_BATCH, holding, seen: Deal.hints(Deal.twins(ownSeen(), pool)) });
          // A bank smaller than the game's own questions would make a run shorter, not longer.
          if (!(r.bank >= pool.length)) { bank.off = true; return; }
          const list = (Array.isArray(r.questions) ? r.questions : [])
            .filter(q => q && typeof q.questionId === 'string' && typeof q.text === 'string' && q.text)
            // A question the game also has in its own files has the same id in both (its slug),
            // so the device remembers it as one question.
            .map(q => ({ id: q.slug ? String(q.slug) : 'srv-' + q.questionId, q: q.text, server: { questionId: q.questionId } }));
          if (list.length) bank.ready.push({ sent, list });
        } catch (e) {
          // No connection or a busy server: try again in a while. Anything else (a server that
          // doesn't know endless delves, a sign-in it refuses) won't mend during this run.
          if (mayMend(e)) bank.restUntil = Date.now() + BANK_REST;
          else bank.off = true;
        } finally {
          bank.busy = false;
          if (bank.onBatch) bank.onBatch();
        }
      })();
    };
    return bank;
  }
  // Whether trying a failed request again could help: a dropped connection, a busy or failing
  // server, an expired sign-in. A plain refusal (the question is no longer in play) stays one.
  const mayMend = e => !e || e.code === 'network' || !(e.status >= 400 && e.status < 500) || e.status === 401 || e.status === 429;

  // An endless delve's first questions: the device's own in a random order (Deal.order), with the
  // bank asked for its first batch at the same time. Nothing waits for it: a batch that comes
  // during the entrance walk takes the places of these, and a later one comes in after the
  // question on screen (bankBatch). The list carries the pool and the bank for the run.
  async function endlessPrompts() {
    const poolReady = ownPool();
    const bank = openBank(poolReady);
    bank.ask([]);
    const pool = await poolReady;
    const list = Deal.order(pool, seenMap());
    list.pool = pool;
    list.bank = bank;
    return list;
  }
  // Puts what the bank has sent into the run: in place of the device's own questions while none
  // has been shown yet (the entrance walk), otherwise after the question on screen.
  function bankBatch(me) {
    if (run !== me || me.phase === 'done') return;
    const at = me.phase === 'intro' ? -1 : me.i;
    const seen = Deal.twins(seenMap(), me.pool);
    for (const b of me.bank.ready.splice(0)) me.prompts = Deal.take(me.prompts, at, b.list, seen, b.sent);
  }
  // Asks the bank for more when the run is about to run out of its questions.
  function topUp(me) {
    if (!me.bank) return;
    const held = me.prompts.slice(me.i).filter(p => p.server);
    if (held.length - (me.prompts[me.i].server ? 1 : 0) < BANK_LOW) me.bank.ask(held.slice(0, 20).map(p => p.server.questionId));
  }
  // The server couldn't be reached for an answer: its questions still waiting can't be checked
  // either, so the run goes on with the device's own, and asks the bank again in a while.
  function bankLost(me) {
    if (!me.bank) return;
    me.prompts = me.prompts.slice(0, me.i + 1);
    me.bank.restUntil = Date.now() + BANK_REST;
  }
  // Which questions this device has shown, and when: { [id]: time }. The device's own questions
  // (and the daily's) are kept under 'seen'; questions only the server's bank has, under
  // 'seenBank', with a limit of their own, so a long run from the bank never pushes out the times
  // of the device's own. Both are kept in memory for this visit too, so the order still knows
  // what a run has asked where the browser stores nothing.
  const SEEN = { seen: 800, seenBank: 200 };
  const shownNow = { seen: {}, seenBank: {} };
  const ownSeen = () => Object.assign({}, store.get('seen', {}), shownNow.seen);
  const seenMap = () => Object.assign({}, store.get('seenBank', {}), shownNow.seenBank, ownSeen());
  // A question from the server's bank (not a daily prompt) that the device's own pool doesn't
  // have under any id.
  const bankOnly = (p, pool) => !!(p.server && p.server.challengeId == null)
    && !(pool || []).some(o => o.id === p.id || (o.also || []).includes(p.id));
  function markSeen(p, pool) {
    const key = bankOnly(p, pool) ? 'seenBank' : 'seen';
    const seen = store.get(key, {});
    seen[p.id] = shownNow[key][p.id] = Date.now();
    const keys = Object.keys(seen);
    if (keys.length > SEEN[key]) keys.sort((a, b) => seen[a] - seen[b]).slice(0, keys.length - SEEN[key]).forEach(k => delete seen[k]);
    store.set(key, seen);
  }

  // ---------- odometer ----------
  // A counter of `digits` wheels. A number too long for them gets more (an endless delve goes
  // past 999 steps), and they go again when it no longer needs them.
  function Odometer(el, digits) {
    el.innerHTML = '';
    const strips = [];
    let least = digits;
    const fit = n => {
      while (strips.length < n) {
        const d = document.createElement('span');
        d.className = 'd';
        const s = document.createElement('span');
        s.className = 'strip';
        for (let k = 0; k < 10; k++) { const c = document.createElement('span'); c.textContent = k; s.appendChild(c); }
        d.appendChild(s); el.prepend(d); strips.unshift({ d, s });
      }
      while (strips.length > n) strips.shift().d.remove();
    };
    fit(digits);
    let current = -1;
    return {
      // Makes room for a number up front, so the counter keeps its width while it runs up to it.
      size(max) { least = Math.max(digits, String(Math.round(max)).length); current = -1; },
      set(v) {
        v = Math.max(0, Math.round(v));
        if (v === current) return;
        current = v;
        fit(Math.max(least, String(v).length));
        const str = String(v).padStart(strips.length, '0');
        const lead = str.length - String(v).length;
        strips.forEach((o, i) => {
          o.s.style.transform = `translateY(${-Number(str[i]) * 10}%)`;
          o.d.classList.toggle('lead', i < lead);
        });
        el.setAttribute('aria-label', String(v));
      },
    };
  }

  // ---------- ui helpers ----------
  const ui = {
    home: $('#screenHome'), play: $('#screenPlay'), results: $('#screenResults'),
    hudLayer: $('#hudLayer'), input: $('#answerInput'), err: $('#answerErr'), reveal: $('#reveal'),
    tablet: $('#tablet'), promptText: $('#promptText'), promptNum: $('#promptNum'), secs: $('#secs'), candle: $('#candle'),
    floatLayer: $('#floatLayer'), flash: $('#flash'), slab: $('#slab'), slabName: $('#slabName'), toast: $('#toast'),
  };
  const hudOdo = Odometer($('#hudOdo'), 3);
  const resOdo = Odometer($('#resOdo'), 3);

  // Shows one screen of the panel: 'home', 'play' or 'results', or any other screen by its id
  // (the Raid screens). A screen with data-layout="play" gets the play layout too.
  function show(name) {
    const el = ui[name] || document.getElementById(name);
    document.querySelectorAll('#panel > .screen').forEach(s => { s.hidden = s !== el; });
    $('#app').classList.toggle('home', name === 'home');
    $('#app').classList.toggle('play', name === 'play' || el.dataset.layout === 'play');
    el.classList.remove('enter'); void el.offsetWidth; el.classList.add('enter');
    $('#panel').scrollTop = 0;
    showUpdate();
  }
  // A new version, installed in the background (sw.js): offered between runs, never during one.
  let updateReady = false;
  function showUpdate() {
    const bar = $('#updateBar');
    bar.hidden = !(updateReady && (!ui.home.hidden || !ui.results.hidden));
    if (!bar.hidden) requestAnimationFrame(placeUpdate);
  }
  // Over the dungeon, covering nothing on screen: centred on the part of the scene the panel
  // leaves uncovered (all of it on a phone held upright, the side left of the menu otherwise),
  // in the first strip of it, top down, clear of the depth, the logo and the menu.
  function placeUpdate() {
    const bar = $('#updateBar');
    if (bar.hidden) return;
    const s = $('#stage').getBoundingClientRect(), p = $('#panel').getBoundingClientRect(), hud = $('.hud').getBoundingClientRect();
    const left = s.left, right = p.left > s.left + 40 ? Math.min(s.right, p.left) : s.right;
    bar.style.left = `${Math.round((left + right) / 2)}px`;
    bar.style.maxWidth = `${Math.round(right - left - 24)}px`;
    const screen = document.querySelector('#panel > .screen:not([hidden])');
    // What is on screen there: the depth, and the shown screen's parts where the panel shows them.
    const blocks = [...document.querySelectorAll('.hud > *')].map(el => el.getBoundingClientRect())
      .concat([...(screen ? screen.children : [])].map(el => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: Math.max(r.top, p.top), bottom: Math.min(r.bottom, p.bottom) };
      }))
      .filter(r => r.bottom > r.top && r.left < right && r.right > left)
      .sort((a, b) => a.top - b.top);
    const h = bar.offsetHeight;
    let y = Math.max(s.top, 0) + 8;
    for (const r of blocks) {
      if (r.top - 8 >= y + h) break;
      y = Math.max(y, r.bottom + 8);
    }
    // No room anywhere: just under the depth.
    if (y + h > Math.min(s.bottom, innerHeight)) y = Math.max(hud.bottom, s.top) + 8;
    bar.style.top = `${Math.round(y)}px`;
  }
  addEventListener('resize', placeUpdate);
  let toastTimer;
  function toast(msg) {
    ui.toast.textContent = msg;
    ui.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ui.toast.classList.remove('show'), 2400);
  }
  function retrigger(el, cls) { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); }
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isTouch = window.matchMedia && window.matchMedia('(hover: none)').matches;

  // Each layer of the dungeon has its own colour, which the panel's edge, the HUD and the pills pick up.
  const LAYER_COLOURS = ['#e8915a', '#9fb4ff', '#5fd39a', '#ff6a3d', '#b08cff'];
  // dungeon: how many dungeons lie above this one (an endless delve below the dragon).
  function setLayerHud(depth, dungeon = 0) {
    const li = Scene.layerIndex(depth);
    const name = li < 0 ? 'The Surface' : Scene.LAYERS[li].name;
    ui.hudLayer.textContent = dungeon ? `Dungeon ${dungeon + 1} · ${name}` : name;
    $('#app').style.setProperty('--layer', li < 0 ? 'var(--amber)' : LAYER_COLOURS[li] || 'var(--amber)');
  }
  function floatText(text, cls = '') {
    const p = Scene.playerScreen();
    const el = document.createElement('div');
    el.className = 'float ' + cls;
    el.textContent = text;
    el.style.left = p.x + 'px';
    el.style.top = p.y + 'px';
    ui.floatLayer.appendChild(el);
    setTimeout(() => el.remove(), 1600);
  }
  function flash() { ui.flash.classList.remove('dark'); retrigger(ui.flash, 'go'); }

  // The stone that drops in with the name of a layer. words: { small, name } to say something
  // else on it (a new dungeon of an endless delve).
  async function slab(layerIdx, brief = false, words = null) {
    const L = Scene.LAYERS[layerIdx];
    $('#slabSmall').textContent = words ? words.small : 'You enter';
    ui.slabName.textContent = words ? words.name : L.name;
    ui.slab.dataset.layer = layerIdx;
    if (settings.reducedMotion) {
      retrigger(ui.slab, 'show');
      await wait(600);
      ui.slab.classList.remove('show', 'brief');
      return;
    }
    ui.slab.classList.toggle('brief', brief);
    retrigger(ui.slab, 'show');
    await wait(brief ? 220 : 520);
    Sfx.gong();
    Scene.bump(0.45);
    const s = ui.slab.querySelector('.slab').getBoundingClientRect();
    for (let i = 0; i < 14; i++) {
      const d = document.createElement('i');
      d.className = 'dust';
      d.style.left = (s.left + Math.random() * s.width) + 'px';
      d.style.top = (s.bottom - 4) + 'px';
      d.style.setProperty('--dx', ((Math.random() - 0.5) * 140).toFixed(0) + 'px');
      d.style.setProperty('--dy', (-10 - Math.random() * 40).toFixed(0) + 'px');
      document.body.appendChild(d);
      setTimeout(() => d.remove(), 900);
    }
    await wait(brief ? 580 : 1700);
    ui.slab.classList.remove('show', 'brief');
  }

  // ---------- logo ----------
  (() => {
    const logo = $('#logo');
    logo.innerHTML = [...'Delve'].map((ch, i) => `<span style="--i:${i}" aria-hidden="true">${ch}</span>`).join('');
  })();
  // ---------- how to play ----------
  // Three short pages: answering and the candle, rarity and steps, the three ways to delve.
  // The pages share one place in the dialog, so it keeps its size as they turn.
  const RARITY = ['Common', 'Uncommon', 'Rare', 'Very rare'];
  $('#tierList').innerHTML = TIERS.map((t, i) => `<li>${Pix.icon(t.id)}<b class="t-${t.id}">${t.name}</b><small>${RARITY[i]}</small><span>+${t.pts} steps</span></li>`).join('');
  $('#howCandle').innerHTML = Pix.icon('candle');
  $('#howSecs').textContent = `${SECONDS} seconds`;
  document.querySelectorAll('#howModes li').forEach(li => li.insertAdjacentHTML('afterbegin', Pix.icon(li.dataset.icon)));
  const howPages = [...document.querySelectorAll('#howPages .how-page')];
  let howAt = 0;
  function howPage(n) {
    howAt = Math.max(0, Math.min(howPages.length - 1, n));
    const last = howAt === howPages.length - 1;
    howPages.forEach((p, i) => p.classList.toggle('on', i === howAt));
    $('#howCount').textContent = `${howAt + 1} / ${howPages.length}`;
    document.querySelectorAll('#howDots i').forEach((d, i) => d.classList.toggle('on', i === howAt));
    // Back keeps its place when there is nothing before, so Next never moves under a finger.
    const back = $('#howBack');
    if (howAt === 0 && document.activeElement === back) $('#howNext').focus();
    back.classList.toggle('off', howAt === 0);
    back.tabIndex = howAt === 0 ? -1 : 0;
    $('#howNext').textContent = last ? 'Got it' : 'Next';
    $('#howSkip').hidden = last;
  }
  // Opened, by the first visit or from the entrance, it counts as read.
  function openHow() {
    store.set('seenHow', true);
    howPage(0);
    $('#dlgHow').showModal();
    $('#howNext').focus();
  }
  $('#howNext').addEventListener('click', () => {
    Sfx.click();
    if (howAt === howPages.length - 1) $('#dlgHow').close();
    else howPage(howAt + 1);
  });
  $('#howBack').addEventListener('click', () => { Sfx.click(); howPage(howAt - 1); });
  $('#dlgHow').addEventListener('keydown', e => {
    if (e.key === 'ArrowRight' && howAt < howPages.length - 1) { e.preventDefault(); howPage(howAt + 1); }
    if (e.key === 'ArrowLeft' && howAt > 0) { e.preventDefault(); howPage(howAt - 1); }
  });

  // ---------- stats ----------
  // best: the deepest delve of 7 prompts. endless: the deepest endless delve, which has no floor.
  function stats() { return Object.assign({ best: 0, played: 0, streak: 0, lastDaily: null, endless: 0 }, store.get('stats', {})); }
  function refreshHome() {
    const s = stats();
    $('#statBest').textContent = s.best;
    // Days are the server's when played online, the device's otherwise; they differ by at most
    // one around midnight, so a streak counts until the day after the last one played.
    const today = dayKey();
    const live = s.lastDaily && (s.lastDaily >= prevDayKey(today));
    $('#statStreak').textContent = live ? s.streak : 0;
    $('#statPlayed').textContent = s.played;
    const rec = store.get('daily.' + today, null) || (s.lastDaily && s.lastDaily > today ? store.get('daily.' + s.lastDaily, null) : null);
    $('#dailySub').textContent = rec ? `Done · ${rec.depth} steps · See your result` : `7 prompts · ${SECONDS} seconds each`;
    $('#endlessSub').textContent = s.endless ? `Your deepest · ${s.endless} steps` : 'Random prompts, no end';
  }

  // ---------- run ----------
  // kind: 'daily' (7 prompts) or 'endless' (prompts until the player ends it).
  let run = null;

  // An endless delve goes on below the dragon, one dungeon under another (Deal.place in
  // js/deal.js). dungeon: how many lie above a depth. at: how deep into its own it is.
  const place = (kind, depth) => Deal.place(kind === 'endless', depth, Scene.MAX);
  // The finds of a run as marks on the stairs of the dungeon it ended in.
  const marksOf = rec => Deal.marks(rec.results, rec.kind === 'endless', Scene.MAX);
  // An endless delve has no last prompt, and many end with the app being closed. So the run is
  // counted at its first answer, and its depth is kept as it goes.
  function noteEndless(me, depth) {
    const s = stats();
    if (!me.counted) { me.counted = true; s.played += 1; }
    s.endless = Math.max(s.endless, depth);
    store.set('stats', s);
  }
  const promptLabel = (kind, i) => (kind === 'endless' ? `Prompt ${i + 1}` : `Prompt ${i + 1} of ${ROUND}`);

  async function startRun(kind) {
    Sfx.unlock();
    // Offline, today is the device's date. Online, it is the server's day, which may differ
    // around midnight, so that check waits until the server has said which day it is.
    if (kind === 'daily' && !(window.DelveOnline && window.DelveOnline.available())) {
      const rec = store.get('daily.' + dayKey(), null);
      if (rec) { showRecord(rec, 'daily'); return; }
    }
    const btns = [$('#btnDaily'), $('#btnEndless')];
    btns.forEach(b => b.setAttribute('aria-busy', 'true'));
    const promptsPromise = kind === 'daily' ? dailyPrompts() : endlessPrompts();
    let cancelStart;
    const cancelled = new Promise(resolve => { cancelStart = () => resolve({ cancelled: true }); });
    // shown: the dungeon on screen (an endless delve). counted: the run is in the stats already.
    // was: the player's records before this run, to tell a new one when it ends.
    const before = stats();
    run = { kind, prompts: [], i: 0, depth: 0, results: [], cancelled: false, timer: null, phase: 'intro', cancelStart, shown: 0, counted: false,
      was: kind === 'endless' ? before.endless : before.best };
    const me = run;
    Scene.clearMarkers();
    hudOdo.set(0);
    show('play');
    ui.play.classList.add('entering');
    ui.reveal.innerHTML = '';
    ui.play.classList.remove('showing-reveal');
    ui.promptText.textContent = '';
    ui.tablet.classList.add('empty');
    ui.input.value = '';
    ui.input.disabled = true;
    $('#btnDescend').disabled = true;
    ui.promptNum.textContent = promptLabel(kind, 0);
    setCandle(1);

    Sfx.gate();
    const entered = Scene.enter(() => Sfx.step());
    const result = await Promise.race([
      Promise.all([promptsPromise, entered]).then(([prompts]) => ({ prompts })),
      cancelled,
    ]);
    btns.forEach(b => b.removeAttribute('aria-busy'));
    if (result.cancelled || me.cancelled) {
      ui.play.classList.remove('entering');
      return;
    }
    me.prompts = result.prompts;
    me.pool = result.prompts.pool;
    me.bank = result.prompts.bank;
    // A batch that comes late (the first, or any later one) joins the run when it arrives.
    if (me.bank) { me.bank.onBatch = () => bankBatch(me); bankBatch(me); }
    if (kind === 'daily') {
      // The day this run belongs to: the server's when online, the device's otherwise.
      const key = me.prompts.daily ? me.prompts.daily.day : dayKey();
      const rec = store.get('daily.' + key, null);
      if (rec) { ui.play.classList.remove('entering'); run = null; showRecord(rec, 'daily'); return; }
    }
    if (me.prompts.daily) {
      me.day = me.prompts.daily;
      // Answers already given today on the server (an interrupted run, or another device) stand.
      const done = new Map(me.day.answered.map(a => [a.questionId, a]));
      while (me.i < ROUND && done.has(me.prompts[me.i].server.questionId)) {
        const a = done.get(me.prompts[me.i].server.questionId);
        const tier = a.outcome === 'correct' && Number.isInteger(a.tier) ? a.tier : -1;
        me.results.push({ q: me.prompts[me.i].q, answer: a.answer || '', display: a.display || a.answer || '', tier, pts: a.points || 0 });
        me.depth += a.points || 0;
        me.i++;
      }
      if (me.i > 0) {
        let d = 0;
        const marks = [];
        me.results.forEach(r => { d += r.pts; if (r.pts) marks.push({ d, tier: r.tier }); });
        Scene.showDepth(me.depth, marks);
        hudOdo.set(me.depth);
        if (me.i >= ROUND) { ui.play.classList.remove('entering'); finishRun(); return; }
        toast(`Picking up where you left off: prompt ${me.i + 1} of ${ROUND}`);
      }
    }
    setLayerHud(me.depth);
    await slab(Scene.layerIndex(me.depth), true);
    if (me.cancelled) {
      ui.play.classList.remove('entering');
      return;
    }
    ui.play.classList.remove('entering');
    loadPrompt();
  }

  function setCandle(frac) {
    const h = Math.max(3, Math.round(frac * 20) * 3);
    const low = frac <= 5 / SECONDS && frac > 0;
    ui.candle.style.setProperty('--h', h + 'px');
    ui.candle.classList.toggle('low', low);
    ui.candle.classList.toggle('out', frac <= 0);
    // The seconds on the tablet warn too, for anyone who isn't watching the candle.
    ui.secs.classList.toggle('low', low);
  }
  // Read out to screen readers: the seconds left, now and then, and what's happening.
  const say = text => { const el = $('#playAnnounce'); el.textContent = ''; setTimeout(() => { el.textContent = text; }, 30); };

  // While an answer is on its way to the server: the button says so, and nothing can be sent twice.
  function setChecking(on) {
    const form = $('#answerForm'), go = $('#btnDescend');
    form.classList.toggle('pending', on);
    if (on) go.setAttribute('aria-busy', 'true'); else go.removeAttribute('aria-busy');
    go.querySelector('.go-label').textContent = on ? 'Checking…' : 'Descend';
  }

  function loadPrompt() {
    const p = run.prompts[run.i];
    run.phase = 'answer';
    topUp(run);
    ui.play.classList.remove('entering');
    ui.promptNum.textContent = promptLabel(run.kind, run.i);
    ui.promptText.textContent = p.q;
    ui.tablet.classList.remove('empty');
    retrigger(ui.tablet, 'in');
    ui.reveal.innerHTML = '';
    ui.play.classList.remove('showing-reveal');
    ui.err.textContent = '';
    ui.input.value = '';
    ui.input.disabled = false;
    ui.input.classList.remove('shake', 'good', 'bad');
    setChecking(false);
    $('#btnDescend').disabled = false;
    if (!isTouch) setTimeout(() => ui.input.focus(), 60);
    else ui.input.focus();

    const start = performance.now();
    let lastSec = SECONDS;
    ui.secs.textContent = SECONDS;
    setCandle(1);
    clearInterval(run.timer);
    run.timer = setInterval(() => {
      const left = Math.max(0, SECONDS - (performance.now() - start) / 1000);
      const sec = Math.ceil(left);
      if (sec !== lastSec) {
        lastSec = sec;
        ui.secs.textContent = sec;
        if (sec <= 5 && sec > 0) Sfx.tick();
        if (sec === 10 || sec === 5) say(`${sec} seconds left`);
      }
      setCandle(left / SECONDS);
      if (left <= 0) { clearInterval(run.timer); resolveAnswer(null); }
    }, 100);
  }

  async function resolveAnswer(raw) {
    if (!run || run.phase !== 'answer') return;
    const me = run;
    run.phase = 'reveal';
    clearInterval(run.timer);
    // The prompt is answered: an earlier "Type an answer first" no longer applies, and the
    // seconds, stopped, no longer warn.
    ui.err.textContent = '';
    ui.secs.classList.remove('low');
    const p = run.prompts[run.i];
    markSeen(p, run.pool);
    ui.input.disabled = true;
    $('#btnDescend').disabled = true;
    ui.input.blur();
    let hit = null;
    let finds = null;
    let later = false;
    let lost = false;
    if (p.server) {
      // The server checks and scores the answer; the game only shows what it says. If it can't
      // be reached, the player can try again: resending is safe, because the server keeps the
      // first answer it received for a daily prompt and returns that, and an endless answer
      // counts for nothing but this run.
      const endless = me.kind === 'endless';
      let r = await serverJudge(p, raw);
      // An endless delve only asks about trying again when that could help and there is an
      // answer to check: a candle that burned out scores nothing either way.
      while (r.error && !me.cancelled && (!endless || (raw && mayMend(r.error))) && await askRetry(r.error)) r = await serverJudge(p, raw);
      if (me.cancelled) return;
      if (r.error) {
        if (endless && mayMend(r.error)) bankLost(me);
        if (raw || !endless) lost = true; else finds = [];
      } else ({ hit, finds, later } = r);
    } else {
      hit = raw ? judge(p, raw) : null;
    }
    const tier = hit ? hit.tier : -1;
    const pts = hit ? (Number.isInteger(hit.pts) ? hit.pts : TIERS[tier].pts) : 0;
    run.results.push({ q: p.q, answer: raw || '', display: hit ? hit.display : (raw || ''), tier, pts });
    if (run.kind === 'endless') noteEndless(run, run.depth + pts);

    renderReveal(p, hit, raw, finds, lost, pts, later);

    if (pts) {
      ui.input.classList.add('good');
      Sfx.correct(TIERS[tier].id);
      Scene.celebrate(tier);
      if (tier === 3) flash();
      floatText(`+${pts}`, 't-' + TIERS[tier].id);
      const from = run.depth;
      run.depth += pts;
      await walkDown(me, from, run.depth);
      if (me.cancelled) return;
      hudOdo.set(run.depth);
      const was = place(run.kind, from), now = place(run.kind, run.depth);
      Scene.addMarker(now.at, tier);
      const newLayer = Scene.layerIndex(now.at);
      // A new dungeon has had its own stone already.
      if (newLayer > (now.dungeon > was.dungeon ? 0 : Scene.layerIndex(was.at))) await slab(newLayer);
    } else {
      ui.input.classList.add('bad');
      retrigger(ui.input, 'shake');
      if (raw) Sfx.wrong(); else Sfx.burnout();
      Scene.wrong();
      await wait(500);
    }
    if (me.cancelled) return;
    const endless = run.kind === 'endless';
    const last = !endless && run.i === ROUND - 1;
    const cont = document.createElement('button');
    cont.className = 'btn btn-main btn-continue';
    cont.innerHTML = `${last ? 'See how deep you went' : 'Next prompt'} <kbd>Enter</kbd>`;
    cont.addEventListener('click', () => {
      if (run !== me || me.phase !== 'reveal') return; // a button left over from a run that is over
      Sfx.click();
      if (last) { finishRun(); return; }
      run.i++;
      // Nothing left to ask: every one of the device's own questions, in a new order. (With
      // the server's bank the run rarely gets here: more arrive before it runs out, and take
      // the place of these when they do.)
      if (run.i >= run.prompts.length) run.prompts = run.prompts.concat(Deal.order(run.pool, seenMap()));
      loadPrompt();
    });
    ui.reveal.appendChild(cont);
    if (endless) {
      // An endless delve stops when the player says so, and keeps what it found. It asks first,
      // as Leave does: one tap on the wrong button must not end a long run.
      const end = document.createElement('button');
      end.className = 'btn btn-quiet btn-continue';
      end.textContent = 'End delve';
      end.addEventListener('click', () => { if (run === me && me.phase === 'reveal') { Sfx.click(); leaveDialog('delve'); } });
      ui.reveal.appendChild(end);
    }
    cont.focus({ preventScroll: true });
    (endless ? ui.reveal.lastChild : cont).scrollIntoView({ block: 'nearest', behavior: settings.reducedMotion ? 'auto' : 'smooth' });
  }

  // Walks the delver down from one depth to another, counting the steps. An endless delve can
  // reach the floor on the way: the delver comes down to the dragon, and the stairs go on at the
  // top of the dungeon below it.
  async function walkDown(me, from, to) {
    let { dungeon, at } = place(me.kind, from);
    let layer = Scene.layerIndex(at);
    const steps = {
      onStep: k => { if (k % 2 === 0) Sfx.step(); },
      onProgress: d => {
        hudOdo.set(dungeon * Scene.MAX + d);
        const li = Scene.layerIndex(d);
        if (li !== layer) { layer = li; setLayerHud(d, dungeon); }
      },
    };
    while (place(me.kind, to).dungeon > dungeon) {
      await Scene.descend(at, Scene.MAX, steps);
      if (me.cancelled) return;
      await wait(settings.reducedMotion ? 300 : 900); // the dragon opens an eye
      if (me.cancelled) return;
      dungeon++; at = 0; layer = 0;
      await nextDungeon(me, dungeon);
      if (me.cancelled) return;
    }
    const end = to - dungeon * Scene.MAX;
    if (end > at) await Scene.descend(at, end, steps);
  }

  // The change to the dungeon below: the view goes dark, and comes back at the top of its stairs.
  async function nextDungeon(me, dungeon) {
    if (!settings.reducedMotion) {
      ui.flash.classList.remove('go');
      retrigger(ui.flash, 'dark');
      await wait(420);
      if (me.cancelled) return;
    }
    Scene.showDepth(0, [], { below: true, snap: true });
    me.shown = dungeon;
    hudOdo.set(dungeon * Scene.MAX);
    setLayerHud(0, dungeon);
    await slab(0, false, { small: 'Past the dragon', name: `Dungeon ${dungeon + 1}` });
  }

  async function serverJudge(p, raw) {
    setChecking(true);
    say('Checking your answer');
    try {
      const O = window.DelveOnline;
      // A daily prompt belongs to its challenge; an endless one comes from the question bank.
      const r = p.server.challengeId != null
        ? await O.submit({ challengeId: p.server.challengeId, questionId: p.server.questionId, answer: raw || '' })
        : await O.endless.submit({ questionId: p.server.questionId, answer: raw || '' });
      const ok = r.result.outcome === 'correct' && Number.isInteger(r.result.tier);
      return {
        hit: ok ? { display: r.result.display, tier: r.result.tier, pts: r.result.points } : null,
        finds: Array.isArray(r.finds) ? r.finds.map(f => ({ d: String(f.answer), tier: Math.min(3, Math.max(0, f.tier | 0)) })) : [],
        // A daily prompt's rarest answers are kept until the day is over (engine/daily-api.js).
        later: r.findsLater === true,
      };
    } catch (e) {
      return { error: e };
    } finally {
      setChecking(false);
    }
  }

  // What went wrong, in words: only a failed request is "no connection"; the server's own
  // refusals say what they are.
  function problem(e) {
    if (!e || e.code === 'network') return { title: 'No connection', text: 'Your answer couldn\'t reach the dungeon.' };
    if (e.code === 'challenge_closed') return { title: 'Day is over', text: 'Today\'s delve ended at midnight (UTC) before this answer arrived.' };
    if (e.status === 429) return { title: 'Too fast', text: 'The dungeon needs a moment. Try again in a few seconds.' };
    return { title: 'Not checked', text: `The dungeon couldn't check this answer: ${e.message || 'server error'}.` };
  }

  // Asks whether to try sending the answer again. Resolves true for Try again, false for Skip.
  function askRetry(error) {
    const why = problem(error);
    ui.play.classList.add('showing-reveal');
    ui.reveal.innerHTML = `<div class="verdict"><span class="badge t-miss">${Pix.icon('miss')}${esc(why.title)}</span></div>
      <p class="you muted">${esc(why.text)}</p>`;
    return new Promise(resolve => {
      const again = document.createElement('button');
      again.className = 'btn btn-main btn-continue';
      again.textContent = 'Try again';
      const skip = document.createElement('button');
      skip.className = 'btn btn-quiet btn-continue';
      skip.textContent = 'Skip this answer';
      again.addEventListener('click', () => { Sfx.click(); resolve(true); });
      skip.addEventListener('click', () => { Sfx.click(); resolve(false); });
      ui.reveal.append(again, skip);
      again.focus({ preventScroll: true });
    });
  }

  // pts: the steps the answer earned, as the server scored it (or the tier's, checked here).
  // later: the server keeps this prompt's rarest answers until the day is over.
  function renderReveal(p, hit, raw, serverFinds = null, lost = false, pts = 0, later = false) {
    ui.play.classList.add('showing-reveal');
    let head;
    if (lost) {
      head = `<div class="verdict"><span class="badge t-miss">${Pix.icon('miss')}Not checked</span></div>
        <p class="you muted">This answer wasn't checked, so it scores nothing.</p>`;
      ui.reveal.innerHTML = head;
      return;
    }
    if (hit) {
      const T = TIERS[hit.tier];
      head = `<div class="verdict"><span class="badge t-${T.id}">${Pix.icon(T.id)}${T.name}</span><span class="plus">+${pts} steps<small> · ${RARITY[hit.tier]}</small></span></div>
        <p class="you">${esc(hit.display)}${norm(raw) !== norm(hit.display) ? ` <span class="muted">(you typed ${esc(raw)})</span>` : ''}</p>`;
    } else {
      // A miss costs nothing: the player stays where they are.
      head = `<div class="verdict"><span class="badge t-miss">${Pix.icon('miss')}${raw ? 'Not on the list' : 'Candle burned out'}</span><span class="plus none">+0 steps</span></div>
        ${raw ? `<p class="you muted">${esc(raw)}</p>` : ''}`;
    }
    const finds = serverFinds || rarest(p, hit ? hit.display : '');
    const cards = finds.map((f, i) => `<div class="card" style="--i:${i}">${Pix.icon(TIERS[f.tier].id)}<span>${esc(f.d)}</span></div>`).join('');
    ui.reveal.innerHTML = finds.length ? `${head}<p class="rare-h">${hit ? 'Rarest answers' : 'Answers that would have counted'}</p><div class="cards">${cards}</div>`
      : later ? `${head}<p class="rare-later">The rarest answers are revealed tomorrow, once today's delve is over.</p>` : head;
  }

  // ---------- yesterday's rarest answers ----------
  // The server sends a day's rarest answers only once that day is over, so the reveal during a
  // daily delve doesn't show them: they are here the day after, with the player's own answers.
  let rarestAsk = 0;
  const longDay = day => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'long', timeZone: 'UTC' });
  function rarestPrompt(p, played) {
    const cards = (p.finds || []).map((f, i) => {
      const T = TIERS[Math.min(3, Math.max(0, f.tier | 0))];
      return `<div class="card${f.mine ? ' mine' : ''}" style="--i:${i}">${Pix.icon(T.id)}<span>${esc(f.answer)}</span>${f.mine ? '<small>Yours</small>' : ''}</div>`;
    }).join('');
    const y = p.yours;
    let you = '';
    if (played) {
      you = !y ? '<p class="rarest-you muted">You didn\'t answer this one.</p>'
        : y.outcome === 'correct' && Number.isInteger(y.tier) && TIERS[y.tier]
          ? `<p class="rarest-you">You: <b class="t-${TIERS[y.tier].id}">${esc(y.display)}</b> · ${TIERS[y.tier].name}</p>`
          : `<p class="rarest-you muted">You: ${y.display ? `${esc(y.display)} · not on the list` : 'no answer in time'}</p>`;
    }
    return `<li><p class="rarest-q">${esc(p.text)}</p>${cards ? `<div class="cards">${cards}</div>` : '<p class="muted">No rare answers that day.</p>'}${you}</li>`;
  }
  async function openRarest() {
    const dlg = $('#dlgRarest');
    const body = $('#rarestBody');
    const ask = ++rarestAsk;
    $('#rarestSub').textContent = '';
    body.innerHTML = '<p class="muted">Opening yesterday\'s vault…</p>';
    body.setAttribute('aria-busy', 'true');
    if (!dlg.open) dlg.showModal();
    const O = window.DelveOnline;
    let day = null;
    let err = null;
    try {
      if (!O || !O.available()) throw Object.assign(new Error('offline'), { code: 'network' });
      day = await O.rarest();
    } catch (e) {
      err = e;
    }
    if (ask !== rarestAsk || !dlg.open) return;
    body.setAttribute('aria-busy', 'false');
    if (err || !day || !Array.isArray(day.prompts)) {
      const code = err && err.code;
      body.innerHTML = `<p class="muted">${code === 'not_found' ? 'There was no daily delve yesterday.'
        : code === 'network' ? 'Yesterday\'s rarest answers need a connection. Try again when you\'re online.'
        : 'Yesterday\'s rarest answers couldn\'t be fetched just now. Try again in a moment.'}</p>`;
      return;
    }
    const played = day.prompts.some(p => p.yours);
    $('#rarestSub').textContent = `Delve #${day.number} · ${longDay(day.day)}${played ? '' : ' · You didn\'t delve that day'}`;
    body.innerHTML = `<ol class="rarest-list">${day.prompts.map(p => rarestPrompt(p, played)).join('')}</ol>`;
  }

  // early: an endless delve ended by the player, perhaps in the middle of a prompt or of the
  // walk down. Whatever was still playing stops, and the dungeon is shown as the run left it.
  function finishRun(early = false) {
    clearInterval(run.timer);
    if (early) run.cancelled = true;
    const key = run.day ? run.day.day : dayKey();
    const rec = { date: key, n: run.day ? run.day.n : dayNum() + 1, kind: run.kind, depth: run.depth, results: run.results, online: !!run.day,
      record: run.depth > 0 && run.depth > (run.was || 0) };
    const s = stats();
    if (!run.counted) s.played += 1;
    // An endless delve has no floor, so it keeps a record of its own (noteEndless keeps it as
    // the run goes; this is the same number once more).
    if (run.kind === 'endless') s.endless = Math.max(s.endless, run.depth);
    else s.best = Math.max(s.best, run.depth);
    if (run.kind === 'daily') {
      // Only a day after the last one counted moves the streak. A day already counted, or an
      // earlier one (the server's day can trail the device's around midnight), leaves it alone.
      if (!s.lastDaily || key > s.lastDaily) {
        s.streak = s.lastDaily === prevDayKey(key) ? s.streak + 1 : 1;
        s.lastDaily = key;
      }
      store.set('daily.' + key, rec);
    }
    store.set('stats', s);
    Sfx.finish();
    run.phase = 'done';
    // Ended while the view was still on the dungeon above (on the way past the dragon): it
    // jumps to where the run is, instead of gliding up through a whole dungeon.
    showRecord(rec, run.kind, !early, early && place(run.kind, run.depth).dungeon !== run.shown);
  }

  // fresh: the dungeon already shows this run as it ended. Otherwise it is put there; snap: at
  // once, without the view gliding to it.
  function showRecord(rec, kind, fresh = false, snap = false) {
    run = run && run.phase === 'done' ? run : null;
    // The dungeon the run ended in, and how deep into it. The map and the stairs show that one.
    const { dungeon, at } = place(rec.kind, rec.depth);
    const marks = marksOf(rec);
    if (!fresh) {
      Scene.showDepth(at, marks, { below: dungeon > 0, snap });
      hudOdo.set(rec.depth);
    }
    setLayerHud(at, dungeon);
    const asked = rec.results.length;
    $('#resKind').textContent = kind === 'daily' ? `Today's delve · #${rec.n}` : `Endless delve · ${asked} ${asked === 1 ? 'prompt' : 'prompts'}`;
    const layer = Scene.LAYERS[Scene.layerIndex(at)].name;
    $('#resLayer').textContent = kind === 'daily' && rec.depth >= Scene.MAX
      ? 'You reached the deep vault floor. The dragon is awake.'
      : rec.depth === 0 ? 'You never left the cellar stairs.'
      : dungeon ? `You passed ${dungeon === 1 ? 'the dragon' : `${dungeon} dragons`} and reached ${layer} of dungeon ${dungeon + 1}.`
      : `You reached ${layer}.`;

    const map = $('#minimap');
    let html = '';
    Scene.LAYERS.forEach((L, i) => {
      html += `<div class="band b${i}" style="top:${(L.from / Scene.MAX) * 100}%;height:${((L.to - L.from) / Scene.MAX) * 100}%"></div>`;
    });
    marks.forEach(m => {
      html += `<i class="mark t-${TIERS[m.tier].id}" style="top:${(m.d / Scene.MAX) * 100}%;left:${m.i % 2 ? 62 : 22}%"></i>`;
    });
    html += `<i class="you-mark" style="top:${Math.min(100, (at / Scene.MAX) * 100)}%">${Pix.icon('torch')}</i>`;
    map.innerHTML = html;
    // A long run: the map keeps its size beside the list instead of stretching with it.
    $('#screenResults .res-body').classList.toggle('long', asked > ROUND);

    $('#resList').innerHTML = rec.results.map(r => {
      const id = r.tier >= 0 ? TIERS[r.tier].id : 'miss';
      return `<li class="t-${id}">${Pix.icon(id)}<div><small>${esc(r.q)}</small><b>${r.answer ? esc(r.display) : '<span class="muted">No answer</span>'}</b></div><span class="pts">${r.pts ? '+' + r.pts : '0'}</span></li>`;
    }).join('');

    // The run in a line: how many prompts found an answer, the player's record, the streak.
    const st = stats();
    const found = rec.results.filter(r => r.tier >= 0).length;
    const best = kind === 'daily' ? st.best : st.endless;
    const sum = [`<li><b>${found}</b> of ${asked} found</li>`];
    if (rec.record) sum.push(`<li class="rec">${Pix.icon('relic')}New best</li>`);
    else if (best > 0) sum.push(`<li>Best <b>${best}</b></li>`);
    if (kind === 'daily' && st.streak > 0 && st.lastDaily && st.lastDaily >= rec.date) sum.push(`<li class="streak">Streak <b>${st.streak}</b> ${st.streak === 1 ? 'day' : 'days'}</li>`);
    $('#resSum').innerHTML = sum.join('');
    $('#resDepth').setAttribute('aria-label', `${rec.depth} steps`);
    // Playing again: an endless delve after the daily (which is once a day), another after an endless one.
    $('#btnAgain').textContent = kind === 'endless' ? 'Delve again' : 'Endless delve';
    // Yesterday's rarest answers come from the server, so only when the game plays online.
    $('#btnRarest').hidden = !(kind === 'daily' && window.DelveOnline && window.DelveOnline.enabled);

    $('#resTally').innerHTML = TIERS.map((t, i) => {
      const n = rec.results.filter(r => r.tier === i).length;
      return `<span class="tl ${n ? '' : 'none'}">${Pix.icon(t.id)}<b>${n}</b> ${t.name}</span>`;
    }).join('');

    show('results');
    // Focus on the result, so a screen reader reads it and Tab goes on to the buttons.
    $('#resDepth').focus({ preventScroll: true });
    resOdo.size(rec.depth);
    resOdo.set(0);
    if (settings.reducedMotion) resOdo.set(rec.depth);
    else {
      const t0 = performance.now();
      const tick = now => {
        const k = Math.min(1, (now - t0) / 1200);
        resOdo.set(rec.depth * (1 - Math.pow(1 - k, 3)));
        if (k < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }
    lastRecord = rec;
    refreshHome();
  }
  let lastRecord = null;

  function shareText(rec) {
    // One letter a prompt, ten to a line: an endless delve can be long.
    const marks = rec.results.map(r => (r.tier < 0 ? '·' : 'CSGR'[r.tier]));
    const rows = [];
    for (let i = 0; i < marks.length; i += 10) rows.push(marks.slice(i, i + 10).join(' '));
    const { dungeon, at } = place(rec.kind, rec.depth);
    const where = `${dungeon ? `dungeon ${dungeon + 1}, ` : ''}${Scene.LAYERS[Scene.layerIndex(at)].name}`;
    const head = rec.kind === 'daily' ? `Delve #${rec.n}` : 'Delve (endless)';
    return `${head}: ${rec.depth} steps, ${where}\n${rows.join('\n')}\n${location.origin}${location.pathname}`;
  }

  function goHome() {
    if (window.DelveRaid) window.DelveRaid.close();
    if (run) { run.cancelled = true; run.cancelStart(); clearInterval(run.timer); }
    ui.play.classList.remove('entering', 'showing-reveal');
    [$('#btnDaily'), $('#btnEndless')].forEach(b => b.removeAttribute('aria-busy'));
    run = null;
    Scene.home();
    hudOdo.set(0);
    setLayerHud(-1);
    refreshHome();
    show('home');
  }

  // ---------- events ----------
  $('#btnDaily').addEventListener('click', () => { Sfx.click(); startRun('daily'); });
  $('#btnEndless').addEventListener('click', () => { Sfx.click(); startRun('endless'); });
  $('#btnAgain').addEventListener('click', () => { Sfx.click(); startRun('endless'); });
  $('#btnHome').addEventListener('click', () => { Sfx.click(); goHome(); });
  $('#btnRarest').addEventListener('click', () => { Sfx.click(); openRarest(); });
  $('#btnRaid').addEventListener('click', () => { Sfx.click(); Sfx.unlock(); window.DelveRaid.open(); });
  $('#btnHow').addEventListener('click', () => { Sfx.click(); openHow(); });
  $('#btnSettings').addEventListener('click', () => {
    $('#optSound').checked = settings.sound;
    $('#optMotion').checked = settings.reducedMotion;
    $('#dlgSettings').showModal();
  });
  $('#optSound').addEventListener('change', e => { settings.sound = e.target.checked; applySettings(); });
  $('#optMotion').addEventListener('change', e => {
    motionPreferenceOverride = true;
    settings.reducedMotion = e.target.checked;
    store.set('motionOverride', settings.reducedMotion);
    applySettings();
  });
  $('#btnForget').addEventListener('click', () => {
    $('#dlgSettings').close();
    $('#dlgForget').returnValue = '';
    $('#dlgForget').showModal();
  });
  $('#dlgForget').addEventListener('close', () => { if ($('#dlgForget').returnValue === 'delete') forgetMe(); });
  $('#btnLeave').addEventListener('click', () => leaveDialog('delve'));
  $('#dlgLeave').addEventListener('close', () => {
    if ($('#dlgLeave').returnValue !== 'leave') return;
    // What the dialog offered: an answer that came in while it was open doesn't change that.
    if (leaveEnds && endsWithResult()) finishRun(true);
    else goHome();
  });
  $('#btnShare').addEventListener('click', async () => {
    if (!lastRecord) return;
    const text = shareText(lastRecord);
    try {
      if (navigator.share && isTouch) { await navigator.share({ text }); return; }
      await navigator.clipboard.writeText(text);
      toast('Result copied');
    } catch { toast('Couldn’t share. Try again.'); }
  });

  $('#answerForm').addEventListener('submit', e => {
    e.preventDefault();
    if (!run || run.phase !== 'answer') return;
    const v = ui.input.value.trim();
    if (!v) {
      ui.err.textContent = 'Type an answer first';
      retrigger(ui.input, 'shake');
      return;
    }
    resolveAnswer(v);
  });
  let keyT = 0;
  ui.input.addEventListener('input', () => {
    ui.err.textContent = '';
    const now = performance.now();
    if (now - keyT > 40) { keyT = now; Sfx.key(); }
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && run && !ui.play.hidden && !$('#dlgLeave').open) { e.preventDefault(); leaveDialog('delve'); }
  });

  // Leaving an endless delve that has answered something ends it with its result. A daily delve
  // that is left is lost, and so is an endless one before its first answer.
  const endsWithResult = () => !!run && run.kind === 'endless' && run.phase !== 'done' && run.results.length > 0;
  let leaveEnds = false;

  // The leave dialog, worded for a delve or a Raid.
  function leaveDialog(kind) {
    const raid = kind === 'raid';
    const ends = leaveEnds = !raid && endsWithResult();
    $('#dlgLeaveTitle').textContent = raid ? 'Leave this Raid?' : ends ? 'End this delve?' : 'Leave this delve?';
    $('#dlgLeaveText').textContent = raid ? 'You can rejoin with the room code while the Raid lasts.'
      : ends ? 'It stops here, and you see how deep you went.'
      : run && run.kind === 'endless' ? 'You haven\'t answered a prompt yet.' : 'Your progress on this run will be lost.';
    $('#dlgLeaveStay').textContent = raid ? 'Keep raiding' : 'Keep delving';
    $('#dlgLeaveGo').textContent = ends ? 'End delve' : 'Leave';
    // Closing the dialog with Escape leaves the value of the last time it was answered.
    $('#dlgLeave').returnValue = '';
    $('#dlgLeave').showModal();
  }

  // "Delete my data": the server's copy first (js/online.js), then everything Delve keeps on this
  // device except its settings (sound, motion, How to play already shown). If the server can't
  // be reached nothing is deleted here, so the player can simply try again. (The server may
  // still have done its part if only its answer was lost, so the message doesn't say otherwise.)
  const KEEP = new Set(['delve.settings', 'delve.motionOverride', 'delve.seenHow']);
  let forgetting = false;
  async function forgetMe() {
    if (forgetting) return;
    forgetting = true;
    toast('Deleting your data…');
    try {
      if (window.DelveOnline) await window.DelveOnline.forget();
    } catch (e) {
      forgetting = false;
      toast(e?.code === 'network' ? 'No connection. Try again when you’re online.' : 'Couldn’t delete your data. Try again.');
      return;
    }
    try {
      for (const k of Object.keys(localStorage)) if (k.startsWith('delve.') && !KEEP.has(k)) localStorage.removeItem(k);
    } catch { /* storage unavailable */ }
    toast('Your data is deleted');
    await wait(1200);
    location.reload();
  }

  function applySettings() {
    Sfx.enabled = settings.sound;
    Scene.setReducedMotion(settings.reducedMotion);
    Campfire.setReducedMotion(settings.reducedMotion);
    document.documentElement.classList.toggle('rm', settings.reducedMotion);
    store.set('settings', settings);
  }

  if (motionQuery?.addEventListener) {
    motionQuery.addEventListener('change', e => {
      if (motionPreferenceOverride) return;
      settings.reducedMotion = e.matches;
      applySettings();
    });
  }

  // Shared with the Raid screens (js/raid.js).
  window.DelveGame = {
    show, toast, wait, esc, retrigger, flash, floatText, slab, setLayerHud, goHome, leaveDialog, isTouch,
    hudOdo, settings, TIERS, SECONDS,
  };

  // ---------- boot ----------
  Scene.init($('#scene'));
  // Tells the dungeon where the home page's menu lies over it, so the ground and the delver at
  // the gate can sit just above the buttons instead of behind them.
  const tellHomeMenu = () => {
    const s = $('#stage').getBoundingClientRect(), menu = $('#screenHome .menu').getBoundingClientRect(), brand = $('#screenHome .brand').getBoundingClientRect();
    Scene.setHomeMenu(menu.width ? {
      left: menu.left - s.left, right: menu.right - s.left, top: brand.bottom - s.top, bottom: menu.top - s.top,
      panel: $('#panel').getBoundingClientRect().top - s.top,
    } : null);
  };
  const homeWatch = new ResizeObserver(tellHomeMenu);
  [$('#stage'), $('#panel'), $('#screenHome')].forEach(el => homeWatch.observe(el));
  Campfire.init($('#camp'), $('#campOver'));
  applySettings();
  hudOdo.set(0);
  refreshHome();
  // A first visit opens How to play once the page has settled, at the entrance. If another
  // dialog is open it waits for it to close; away from the entrance (a run or a Raid already
  // started) it waits for the next visit. Seen only once it has opened (openHow).
  function firstHow() {
    if (store.get('seenHow', false) || ui.home.hidden) return;
    const open = document.querySelector('dialog[open]');
    if (open) { open.addEventListener('close', () => setTimeout(firstHow, 300), { once: true }); return; }
    openHow();
  }
  if (!store.get('seenHow', false)) setTimeout(firstHow, 700);

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  // A worker that takes over from one already in charge brings a newer version, which a reload
  // shows. index.html listens for it from the start; the takeover may have come already.
  const upd = globalThis.DelveUpdate;
  if (upd) {
    upd.on = () => { updateReady = true; showUpdate(); };
    if (upd.ready) upd.on();
  }
  $('#btnUpdate').addEventListener('click', () => location.reload());
})();
