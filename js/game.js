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
  function shuffle(arr, rnd = Math.random) {
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }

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
  const indexCache = new Map();
  function indexOf(p) {
    let index = indexCache.get(p.id);
    if (!index) { index = matcher().indexFromTiers(p.t); indexCache.set(p.id, index); }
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
  async function practicePrompts() {
    let pool = PROMPTS.slice();
    try {
      const data = await fetchJSON('data/pool.json');
      const extra = (data.prompts || []).filter(validPrompt);
      const ids = new Set(pool.map(p => p.id));
      extra.forEach(p => { if (!ids.has(p.id)) { ids.add(p.id); pool.push(p); } });
    } catch { /* bank only */ }
    const seen = store.get('seen', {});
    const unseen = shuffle(pool.filter(p => !seen[p.id]));
    const old = pool.filter(p => seen[p.id]).sort((a, b) => seen[a.id] - seen[b.id]);
    return unseen.concat(old).slice(0, ROUND);
  }
  function markSeen(id) {
    const seen = store.get('seen', {});
    seen[id] = Date.now();
    const keys = Object.keys(seen);
    if (keys.length > 800) keys.sort((a, b) => seen[a] - seen[b]).slice(0, keys.length - 800).forEach(k => delete seen[k]);
    store.set('seen', seen);
  }

  // ---------- odometer ----------
  function Odometer(el, digits) {
    el.innerHTML = '';
    const strips = [];
    for (let i = 0; i < digits; i++) {
      const d = document.createElement('span');
      d.className = 'd';
      const s = document.createElement('span');
      s.className = 'strip';
      for (let n = 0; n < 10; n++) { const c = document.createElement('span'); c.textContent = n; s.appendChild(c); }
      d.appendChild(s); el.appendChild(d); strips.push({ d, s });
    }
    let current = -1;
    return {
      set(v) {
        v = Math.max(0, Math.round(v));
        if (v === current) return;
        current = v;
        const str = String(v).padStart(digits, '0');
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
  }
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
  function setLayerHud(depth) {
    const li = Scene.layerIndex(depth);
    ui.hudLayer.textContent = li < 0 ? 'The Surface' : Scene.LAYERS[li].name;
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
  function flash() { retrigger(ui.flash, 'go'); }

  async function slab(layerIdx, brief = false) {
    const L = Scene.LAYERS[layerIdx];
    ui.slabName.textContent = L.name;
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
  $('#tierList').innerHTML = TIERS.map(t => `<li>${Pix.icon(t.id)}<b class="t-${t.id}">${t.name}</b><span>+${t.pts} steps</span></li>`).join('');

  // ---------- stats ----------
  function stats() { return Object.assign({ best: 0, played: 0, streak: 0, lastDaily: null }, store.get('stats', {})); }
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
  }

  // ---------- run ----------
  let run = null;

  async function startRun(kind) {
    Sfx.unlock();
    // Offline, today is the device's date. Online, it is the server's day, which may differ
    // around midnight, so that check waits until the server has said which day it is.
    if (kind === 'daily' && !(window.DelveOnline && window.DelveOnline.available())) {
      const rec = store.get('daily.' + dayKey(), null);
      if (rec) { showRecord(rec, 'daily'); return; }
    }
    const btns = [$('#btnDaily'), $('#btnPractice')];
    btns.forEach(b => b.setAttribute('aria-busy', 'true'));
    const promptsPromise = kind === 'daily' ? dailyPrompts() : practicePrompts();
    let cancelStart;
    const cancelled = new Promise(resolve => { cancelStart = () => resolve({ cancelled: true }); });
    run = { kind, prompts: [], i: 0, depth: 0, results: [], cancelled: false, timer: null, phase: 'intro', cancelStart };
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
    ui.promptNum.textContent = `Prompt 1 of ${ROUND}`;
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
    ui.candle.style.setProperty('--h', h + 'px');
    ui.candle.classList.toggle('low', frac <= 5 / SECONDS && frac > 0);
    ui.candle.classList.toggle('out', frac <= 0);
  }

  function loadPrompt() {
    const p = run.prompts[run.i];
    run.phase = 'answer';
    ui.play.classList.remove('entering');
    ui.promptNum.textContent = `Prompt ${run.i + 1} of ${ROUND}`;
    ui.promptText.textContent = p.q;
    ui.tablet.classList.remove('empty');
    retrigger(ui.tablet, 'in');
    ui.reveal.innerHTML = '';
    ui.play.classList.remove('showing-reveal');
    ui.err.textContent = '';
    ui.input.value = '';
    ui.input.disabled = false;
    ui.input.classList.remove('shake', 'good', 'bad');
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
    const p = run.prompts[run.i];
    markSeen(p.id);
    ui.input.disabled = true;
    $('#btnDescend').disabled = true;
    ui.input.blur();
    let hit = null;
    let finds = null;
    let lost = false;
    if (p.server) {
      // The server checks and scores the answer; the game only shows what it says. If it can't
      // be reached, the player can try again: resending is safe, because the server keeps the
      // first answer it received for a prompt and returns that.
      let r = await serverJudge(p, raw);
      while (r.error && !me.cancelled && await askRetry(r.error)) r = await serverJudge(p, raw);
      if (me.cancelled) return;
      if (r.error) lost = true; else ({ hit, finds } = r);
    } else {
      hit = raw ? judge(p, raw) : null;
    }
    const tier = hit ? hit.tier : -1;
    const pts = hit ? (Number.isInteger(hit.pts) ? hit.pts : TIERS[tier].pts) : 0;
    run.results.push({ q: p.q, answer: raw || '', display: hit ? hit.display : (raw || ''), tier, pts });

    renderReveal(p, hit, raw, finds, lost);

    if (pts) {
      ui.input.classList.add('good');
      Sfx.correct(TIERS[tier].id);
      Scene.celebrate(tier);
      if (tier === 3) flash();
      floatText(`+${pts}`, 't-' + TIERS[tier].id);
      const from = run.depth;
      run.depth += pts;
      let lastLayer = Scene.layerIndex(from);
      await Scene.descend(from, run.depth, {
        onStep: k => { if (k % 2 === 0) Sfx.step(); },
        onProgress: d => {
          hudOdo.set(d);
          const li = Scene.layerIndex(d);
          if (li !== lastLayer) { lastLayer = li; setLayerHud(d); }
        },
      });
      if (me.cancelled) return;
      hudOdo.set(run.depth);
      Scene.addMarker(run.depth, tier);
      const newLayer = Scene.layerIndex(run.depth);
      if (newLayer > Scene.layerIndex(from)) await slab(newLayer);
    } else {
      ui.input.classList.add('bad');
      retrigger(ui.input, 'shake');
      if (raw) Sfx.wrong(); else Sfx.burnout();
      Scene.wrong();
      await wait(500);
    }
    if (me.cancelled) return;
    const last = run.i === ROUND - 1;
    const cont = document.createElement('button');
    cont.className = 'btn btn-main btn-continue';
    cont.innerHTML = `${last ? 'See how deep you went' : 'Next prompt'} <kbd>Enter</kbd>`;
    cont.addEventListener('click', () => {
      Sfx.click();
      if (last) finishRun();
      else { run.i++; loadPrompt(); }
    });
    ui.reveal.appendChild(cont);
    cont.focus({ preventScroll: true });
    cont.scrollIntoView({ block: 'nearest', behavior: settings.reducedMotion ? 'auto' : 'smooth' });
  }

  async function serverJudge(p, raw) {
    ui.err.textContent = 'Checking…';
    try {
      const r = await window.DelveOnline.submit({ challengeId: p.server.challengeId, questionId: p.server.questionId, answer: raw || '' });
      const ok = r.result.outcome === 'correct' && Number.isInteger(r.result.tier);
      return {
        hit: ok ? { display: r.result.display, tier: r.result.tier, pts: r.result.points } : null,
        finds: Array.isArray(r.finds) ? r.finds.map(f => ({ d: String(f.answer), tier: Math.min(3, Math.max(0, f.tier | 0)) })) : [],
      };
    } catch (e) {
      return { error: e };
    } finally {
      ui.err.textContent = '';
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

  function renderReveal(p, hit, raw, serverFinds = null, lost = false) {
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
      head = `<div class="verdict"><span class="badge t-${T.id}">${Pix.icon(T.id)}${T.name}</span><span class="plus">+${T.pts} steps</span></div>
        <p class="you">${esc(hit.display)}${norm(raw) !== norm(hit.display) ? ` <span class="muted">(you typed ${esc(raw)})</span>` : ''}</p>`;
    } else {
      head = `<div class="verdict"><span class="badge t-miss">${Pix.icon('miss')}${raw ? 'Not on the list' : 'Candle burned out'}</span></div>
        ${raw ? `<p class="you muted">${esc(raw)}</p>` : ''}`;
    }
    const finds = serverFinds || rarest(p, hit ? hit.display : '');
    const cards = finds.map((f, i) => `<div class="card" style="--i:${i}">${Pix.icon(TIERS[f.tier].id)}<span>${esc(f.d)}</span></div>`).join('');
    ui.reveal.innerHTML = finds.length ? `${head}<p class="rare-h">Rarest finds</p><div class="cards">${cards}</div>` : head;
  }

  function finishRun() {
    const key = run.day ? run.day.day : dayKey();
    const rec = { date: key, n: run.day ? run.day.n : dayNum() + 1, kind: run.kind, depth: run.depth, results: run.results, online: !!run.day };
    const s = stats();
    s.played += 1;
    s.best = Math.max(s.best, run.depth);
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
    showRecord(rec, run.kind, true);
  }

  function showRecord(rec, kind, fresh = false) {
    run = run && run.phase === 'done' ? run : null;
    if (!fresh) {
      let d = 0;
      const marks = [];
      rec.results.forEach(r => { d += r.pts; if (r.pts) marks.push({ d, tier: r.tier }); });
      Scene.showDepth(rec.depth, marks);
      hudOdo.set(rec.depth);
    }
    setLayerHud(rec.depth);
    $('#resKind').textContent = kind === 'daily' ? `Today's delve · #${rec.n}` : 'Practice delve';
    const li = Scene.layerIndex(rec.depth);
    $('#resLayer').textContent = rec.depth >= Scene.MAX
      ? 'You reached the deep vault floor. The dragon is awake.'
      : rec.depth === 0 ? 'You never left the cellar stairs.' : `You reached ${Scene.LAYERS[li].name}.`;

    const map = $('#minimap');
    let html = '';
    Scene.LAYERS.forEach((L, i) => {
      html += `<div class="band b${i}" style="top:${(L.from / Scene.MAX) * 100}%;height:${((L.to - L.from) / Scene.MAX) * 100}%"></div>`;
    });
    let acc = 0;
    rec.results.forEach((r, i) => {
      acc += r.pts;
      if (r.pts) html += `<i class="mark t-${TIERS[r.tier].id}" style="top:${(acc / Scene.MAX) * 100}%;left:${i % 2 ? 62 : 22}%"></i>`;
    });
    html += `<i class="you-mark" style="top:${Math.min(100, (rec.depth / Scene.MAX) * 100)}%">${Pix.icon('torch')}</i>`;
    map.innerHTML = html;

    $('#resList').innerHTML = rec.results.map(r => {
      const id = r.tier >= 0 ? TIERS[r.tier].id : 'miss';
      return `<li class="t-${id}">${Pix.icon(id)}<div><small>${esc(r.q)}</small><b>${r.answer ? esc(r.display) : '<span class="muted">No answer</span>'}</b></div><span class="pts">${r.pts ? '+' + r.pts : '0'}</span></li>`;
    }).join('');

    $('#resTally').innerHTML = TIERS.map((t, i) => {
      const n = rec.results.filter(r => r.tier === i).length;
      return `<span class="tl ${n ? '' : 'none'}">${Pix.icon(t.id)}<b>${n}</b> ${t.name}</span>`;
    }).join('');

    show('results');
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
    const marks = rec.results.map(r => (r.tier < 0 ? '·' : 'CSGR'[r.tier])).join(' ');
    const li = Scene.layerIndex(rec.depth);
    const head = rec.kind === 'daily' ? `Delve #${rec.n}` : 'Delve (practice)';
    return `${head}: ${rec.depth} steps, ${Scene.LAYERS[li].name}\n${marks}\n${location.origin}${location.pathname}`;
  }

  function goHome() {
    if (window.DelveRaid) window.DelveRaid.close();
    if (run) { run.cancelled = true; run.cancelStart(); clearInterval(run.timer); }
    ui.play.classList.remove('entering', 'showing-reveal');
    [$('#btnDaily'), $('#btnPractice')].forEach(b => b.removeAttribute('aria-busy'));
    run = null;
    Scene.home();
    hudOdo.set(0);
    setLayerHud(-1);
    refreshHome();
    show('home');
  }

  // ---------- events ----------
  $('#btnDaily').addEventListener('click', () => { Sfx.click(); startRun('daily'); });
  $('#btnPractice').addEventListener('click', () => { Sfx.click(); startRun('practice'); });
  $('#btnAgain').addEventListener('click', () => { Sfx.click(); startRun('practice'); });
  $('#btnHome').addEventListener('click', () => { Sfx.click(); goHome(); });
  $('#btnRaid').addEventListener('click', () => { Sfx.click(); Sfx.unlock(); window.DelveRaid.open(); });
  $('#btnHow').addEventListener('click', () => $('#dlgHow').showModal());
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
  $('#dlgLeave').addEventListener('close', () => { if ($('#dlgLeave').returnValue === 'leave') goHome(); });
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

  // The leave dialog, worded for a delve or a Raid.
  function leaveDialog(kind) {
    const raid = kind === 'raid';
    $('#dlgLeaveTitle').textContent = raid ? 'Leave this Raid?' : 'Leave this delve?';
    $('#dlgLeaveText').textContent = raid ? 'You can rejoin with the room code while the Raid lasts.' : 'Your progress on this run will be lost.';
    $('#dlgLeaveStay').textContent = raid ? 'Keep raiding' : 'Keep delving';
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
  if (!store.get('seenHow', false)) { store.set('seenHow', true); setTimeout(() => $('#dlgHow').showModal(), 700); }

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
