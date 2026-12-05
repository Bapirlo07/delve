// Raid mode: up to eight players delve together on the same prompts, live.
//
// The server (supabase/functions/raid) runs the Raid; this file only shows what it says. While in
// a room the game asks for the room's state every second or so ("tick"), and whichever player's
// tick arrives first moves the Raid on. Times come from the server's clock, corrected for this
// device's, so everyone's candle burns down together. Other players' answers are only shown once
// a round is revealed, and their wrong answers never.
//
// Screens: entrance (name, hero, host or join) → lobby (code and party) → round → reveal → … →
// final table. Every name and answer on screen comes from other players, so text is always set
// with textContent, never as HTML.
(() => {
  'use strict';
  const G = window.DelveGame;
  const O = window.DelveOnline;
  const $ = s => document.querySelector(s);
  const TICK_MS = 1200;
  const STORE = 'delve.raid';

  // ---------- small DOM helper: text is always text ----------
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style') el.setAttribute('style', v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'html') el.innerHTML = v; // only ever our own markup (icons)
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }

  // ---------- heroes ----------
  const HEROES = {
    knight: ['Knight', '<rect x="3" y="0" width="6" height="2" fill="#8d8a99"/><rect x="2" y="2" width="8" height="2" fill="#8d8a99"/><rect x="3" y="4" width="6" height="3" fill="#e0b48a"/><rect x="2" y="7" width="8" height="5" fill="#3f6fb0"/><rect x="10" y="4" width="2" height="2" fill="#f2a93b"/><rect x="3" y="12" width="2" height="4" fill="#5b4433"/><rect x="7" y="12" width="2" height="4" fill="#5b4433"/>'],
    ranger: ['Ranger', '<rect x="2" y="0" width="8" height="4" fill="#3f7a3a"/><rect x="3" y="4" width="6" height="3" fill="#c99a72"/><rect x="2" y="7" width="8" height="5" fill="#5c8f3e"/><rect x="0" y="5" width="2" height="7" fill="#7a5530"/><rect x="3" y="12" width="2" height="4" fill="#4a3a2a"/><rect x="7" y="12" width="2" height="4" fill="#4a3a2a"/>'],
    mage: ['Mage', '<rect x="5" y="0" width="2" height="1" fill="#7b5cc4"/><rect x="4" y="1" width="4" height="2" fill="#7b5cc4"/><rect x="2" y="3" width="8" height="1" fill="#7b5cc4"/><rect x="3" y="4" width="6" height="3" fill="#e9c39c"/><rect x="2" y="7" width="8" height="7" fill="#5b3fa0"/><rect x="10" y="3" width="1" height="9" fill="#8a6d52"/><rect x="9" y="2" width="3" height="2" fill="#33d6c4"/><rect x="3" y="14" width="6" height="2" fill="#3b2a6a"/>'],
    rogue: ['Rogue', '<rect x="2" y="0" width="8" height="4" fill="#2e2a38"/><rect x="3" y="4" width="6" height="3" fill="#d2a27a"/><rect x="3" y="5" width="6" height="1" fill="#1a1620"/><rect x="2" y="7" width="8" height="1" fill="#b33a3a"/><rect x="2" y="8" width="8" height="4" fill="#3a3346"/><rect x="10" y="9" width="2" height="1" fill="#c9d0da"/><rect x="3" y="12" width="2" height="4" fill="#2a2433"/><rect x="7" y="12" width="2" height="4" fill="#2a2433"/>'],
  };
  const heroSvg = (id, size = 28) => h('span', {
    class: 'hero', 'aria-hidden': 'true',
    html: `<svg viewBox="0 0 12 16" width="${Math.round(size * 0.75)}" height="${size}" shape-rendering="crispEdges">${(HEROES[id] || HEROES.knight)[1]}</svg>`,
  });

  // ---------- hearts (lives) ----------
  const HEART = '<rect x="1" y="0" width="2" height="1"/><rect x="4" y="0" width="2" height="1"/><rect x="0" y="1" width="7" height="2"/><rect x="1" y="3" width="5" height="1"/><rect x="2" y="4" width="3" height="1"/><rect x="3" y="5" width="1" height="1"/>';
  const heart = (full = true, size = 14) => h('span', { class: `heart${full ? '' : ' empty'}`, 'aria-hidden': 'true',
    html: `<svg viewBox="0 0 7 6" width="${size}" height="${Math.round(size * 6 / 7)}" shape-rendering="crispEdges">${HEART}</svg>` });
  // A row of hearts: `left` full ones out of `of`. Out of lives shows "Out".
  const hearts = (left, of, size) => left === 0
    ? h('span', { class: 'hearts out' }, h('span', { class: 'sr-only' }, 'out of lives'), 'Out')
    : h('span', { class: 'hearts', title: `${left} of ${of} lives` }, h('span', { class: 'sr-only' }, `${left} of ${of} lives`),
      Array.from({ length: of }, (_, i) => heart(i < left, size)));

  // ---------- what this device remembers: name, hero, the room it is in ----------
  const saved = () => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } };
  const remember = patch => { try { localStorage.setItem(STORE, JSON.stringify({ ...saved(), ...patch })); } catch { /* private mode */ } };

  const MESSAGES = {
    room_not_found: 'No Raid with that code. Check the letters.',
    room_full: 'That Raid is full (8 players).',
    name_taken: 'Someone in that Raid already has that name. Pick another.',
    already_started: 'That Raid has already started.',
    invalid_code: 'Room codes are four letters.',
    invalid_name: 'Names are 1 to 24 characters.',
    not_enough_players: 'A Raid needs at least 2 players.',
    not_enough_questions: 'Not enough questions for a Raid right now. Try again later.',
    rate_limited: 'Slow down a little and try again.',
    out_of_lives: 'You\'re out of lives. Watch the rest of the Raid.',
    invalid_lives: 'Lives are 1 to 5.',
    network: 'No connection. Check your internet and try again.',
  };
  const message = e => MESSAGES[e?.code] || e?.message || 'Something went wrong. Try again.';

  // ---------- the room ----------
  // room: { id, code, state, offset (server minus device, ms), loop, seenRound, depth, ... }
  let room = null;
  const me = () => room?.state.players.find(p => p.playerId === room.state.you);
  const serverNow = () => Date.now() + (room?.offset || 0);
  const active = st => st.players.filter(p => !p.left);
  const total = p => (p.points || 0) + (p.bonus || 0);

  async function enter(state) {
    room = { id: state.roomId, code: state.code, state: null, offset: 0, seenRound: null, revealedRound: null, depth: 0, failures: 0, entered: false, finished: false };
    remember({ roomId: state.roomId, code: state.code });
    if (history.replaceState && /[?&]raid=/.test(location.search)) history.replaceState(null, '', location.pathname);
    apply(state);
    loop(room);
  }

  // Asks the server for the room's state, one request at a time, until the room is left.
  async function loop(r) {
    while (room === r && !r.finished) {
      await G.wait(TICK_MS);
      if (room !== r || r.finished) return;
      try {
        const res = await O.raid.tick(r.id);
        r.failures = 0;
        setOffline(false);
        if (room === r) apply(res.state);
      } catch (e) {
        if (room !== r) return;
        if (['not_in_room', 'room_not_found', 'forbidden'].includes(e.code)) {
          G.toast('You are no longer in this Raid');
          forget();
          open();
          return;
        }
        if (++r.failures >= 2) setOffline(true);
      }
    }
  }

  function setOffline(on) {
    document.querySelectorAll('.raid-offline').forEach(el => { el.hidden = !on; });
  }

  // Leaves the room on the server (best effort) and forgets it here.
  function forget({ leave = false } = {}) {
    const r = room;
    room = null;
    clearInterval(r?.clock);
    if (leave && r) O.raid.leave(r.id).catch(() => {});
    remember({ roomId: null, code: null });
  }

  function apply(state) {
    if (!room) return;
    room.state = state;
    const t = Date.parse(state.serverNow);
    if (Number.isFinite(t)) room.offset = t - Date.now();
    if (state.status === 'lobby') return renderLobby();
    if (state.status === 'abandoned') {
      G.toast('This Raid was closed');
      forget();
      open();
      return;
    }
    if (state.status === 'finished') {
      room.finished = true;
      remember({ roomId: null, code: null });
      return renderFinal();
    }
    const round = state.round;
    if (!round) return renderLobby();
    if (round.phase === 'revealed') return renderReveal();
    return renderRound();
  }

  // ---------- entrance: name, hero, host or join ----------
  function open({ code = '' } = {}) {
    const s = saved();
    const el = $('#screenRaid');
    el.replaceChildren();
    if (!O || !O.enabled) {
      el.append(h('h2', { class: 'raid-title' }, 'Raid'), h('p', { class: 'muted' }, 'Raids are played online, and this copy of Delve isn\'t connected to a server.'),
        h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => G.goHome() }, h('span', { class: 'btn-label' }, 'Back to the entrance')));
      G.show('screenRaid');
      return;
    }
    let hero = HEROES[s.hero] ? s.hero : 'knight';
    const name = h('input', { id: 'raidName', maxlength: 24, value: s.name || '', placeholder: 'Your name', autocomplete: 'nickname', enterkeyhint: 'done' });
    const heroes = h('div', { class: 'heroes', role: 'radiogroup', 'aria-label': 'Your hero' },
      Object.entries(HEROES).map(([id, [label]]) => h('button', {
        type: 'button', class: 'hero-pick', role: 'radio', 'aria-checked': String(id === hero), 'aria-label': label, 'data-hero': id,
        onclick: e => {
          hero = id;
          heroes.querySelectorAll('.hero-pick').forEach(b => b.setAttribute('aria-checked', String(b.dataset.hero === id)));
          Sfx.click();
          e.currentTarget.focus();
        },
      }, heroSvg(id, 36), h('small', {}, label))));
    const err = h('p', { class: 'err', role: 'alert' });
    const codeIn = h('input', { id: 'raidCode', class: 'code-in', maxlength: 4, value: (code || '').toUpperCase(), placeholder: 'CODE', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Room code' });
    codeIn.addEventListener('input', () => { codeIn.value = codeIn.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4); err.textContent = ''; });
    name.addEventListener('input', () => { err.textContent = ''; });

    const who = () => {
      const n = name.value.replace(/\s+/g, ' ').trim();
      if (!n) { err.textContent = 'Type your name first'; G.retrigger(name, 'shake'); name.focus(); return null; }
      remember({ name: n, hero });
      return { name: n, hero };
    };
    const busy = async (btn, fn) => {
      if (btn.getAttribute('aria-busy') === 'true') return;
      btn.setAttribute('aria-busy', 'true');
      err.textContent = '';
      try { await fn(); } catch (e) { err.textContent = message(e); Sfx.wrong(); } finally { btn.removeAttribute('aria-busy'); }
    };
    const host = h('button', { class: 'btn btn-main', type: 'button', onclick: e => {
      const w = who(); if (!w) return;
      Sfx.click();
      busy(e.currentTarget, async () => enter((await O.raid.create(w)).state));
    } }, h('span', { class: 'btn-label' }, 'Host a Raid'), h('small', {}, 'Get a code to share'));
    const join = h('form', { class: 'join', onsubmit: e => {
      e.preventDefault();
      const w = who(); if (!w) return;
      if (!/^[A-Z]{4}$/.test(codeIn.value)) { err.textContent = 'Room codes are four letters'; G.retrigger(codeIn, 'shake'); codeIn.focus(); return; }
      Sfx.click();
      busy(e.submitter || join.querySelector('button'), async () => enter((await O.raid.join({ code: codeIn.value, ...w })).state));
    } }, codeIn, h('button', { class: 'btn btn-join', type: 'submit' }, 'Join'));

    const back = s.roomId && s.code ? h('button', { class: 'btn btn-relic', type: 'button', onclick: e => {
      Sfx.click();
      busy(e.currentTarget, async () => {
        try { enter((await O.raid.tick(s.roomId)).state); } catch (x) {
          if (x.code !== 'network') remember({ roomId: null, code: null });
          throw x.code === 'network' ? x : { message: 'That Raid has ended.' };
        }
      });
    } }, h('span', { class: 'btn-label' }, `Back to Raid ${s.code}`), h('small', {}, 'You were in this one')) : null;

    el.append(...[
      h('div', { class: 'raid-head' }, h('h2', { class: 'raid-title' }, 'Raid'), h('p', { class: 'muted' }, 'Delve together on the same prompts. 2 to 8 players.')),
      back,
      h('label', { class: 'field-l', for: 'raidName' }, 'Your name'), name,
      h('p', { class: 'field-l' }, 'Your hero'), heroes,
      host,
      h('div', { class: 'or' }, h('span', {}, 'or join one')),
      join,
      err,
      h('div', { class: 'foot' }, h('button', { class: 'link', type: 'button', onclick: () => { Sfx.click(); G.goHome(); } }, 'Back to the entrance')),
    ].filter(Boolean));
    G.show('screenRaid');
    if (!G.isTouch) setTimeout(() => (name.value ? (code ? join.querySelector('button') : host) : name).focus(), 60);
  }

  // ---------- lobby ----------
  function renderLobby() {
    const st = room.state;
    const el = $('#screenRaidLobby');
    const players = active(st);
    // Rebuilt only when something on it changes, so a tap on a button is never lost to a refresh.
    const sig = JSON.stringify([st.hostId, st.rules.lives, players.map(p => [p.playerId, p.name, p.hero, p.connected, p.host])]);
    if (room.lobbySig === sig && !el.hidden) return;
    room.lobbySig = sig;
    const isHost = st.hostId === st.you;
    const host = st.players.find(p => p.host);
    const seats = Array.from({ length: 8 }, (_, i) => {
      const p = players[i];
      if (!p) return h('li', { class: 'seat open', 'aria-hidden': 'true' }, 'Open seat');
      const you = p.playerId === st.you;
      const status = you ? (p.host ? 'Host · you' : 'You') : p.host ? 'Host' : p.connected ? 'Ready' : 'Reconnecting…';
      return h('li', { class: `seat${you ? ' you' : ''}${p.connected ? '' : ' away'}` }, heroSvg(p.hero, 28),
        h('span', { class: 'seat-text' }, h('b', {}, p.name), h('small', { class: p.connected || you ? (p.host ? 'host' : 'ready') : 'wait' }, status)));
    });
    const r = st.rules;
    const start = isHost
      ? h('button', { class: 'btn btn-main', type: 'button', disabled: players.length < 2, onclick: e => {
        const btn = e.currentTarget;
        btn.setAttribute('aria-busy', 'true');
        Sfx.click();
        O.raid.start(room.id).then(res => apply(res.state)).catch(x => { G.toast(message(x)); Sfx.wrong(); }).finally(() => btn.removeAttribute('aria-busy'));
      } }, h('span', { class: 'btn-label' }, 'Start the Raid'), h('small', {}, players.length < 2 ? 'Waiting for a friend' : `${players.length} delvers`))
      : h('p', { class: 'waiting' }, h('span', { class: 'dots' }, `Waiting for ${host ? host.name : 'the host'} to start`));
    el.replaceChildren(
      h('div', { class: 'code-box' },
        h('span', { class: 'field-l' }, 'Room code'),
        h('div', { class: 'code-tiles', 'aria-label': `Room code ${st.code.split('').join(' ')}` }, st.code.split('').map(c => h('span', { 'aria-hidden': 'true' }, c))),
        h('button', { class: 'btn btn-quiet btn-small', type: 'button', onclick: () => share(`Join my Delve Raid with code ${st.code}`, `${location.origin}${location.pathname}?raid=${st.code}`) }, 'Share the code')),
      h('div', { class: 'raid-row' }, h('h2', { class: 'raid-title small' }, 'The party'), h('span', { class: 'pill' }, `${players.length} of 8`)),
      h('ul', { class: 'party' }, seats),
      h('div', { class: 'rules' },
        h('span', { class: 'rule' }, h('b', {}, r.rounds ?? 7), h('small', {}, 'prompts')),
        h('span', { class: 'rule' }, h('b', {}, `${r.seconds ?? G.SECONDS}s`), h('small', {}, 'each')),
        h('span', { class: 'rule lives' }, h('b', {}, r.lives ?? 3), h('small', {}, (r.lives ?? 3) === 1 ? 'life' : 'lives')),
        h('span', { class: 'rule lone' }, h('b', {}, `+${r.loneFindBonus ?? 15}`), h('small', {}, 'Lone Find'))),
      isHost ? livesPicker(r.lives ?? 3) : null,
      h('p', { class: 'muted small' }, 'A ', h('b', { class: 't-relic' }, 'Lone Find'), ' is a correct answer nobody else in the party gave. It earns a bonus on top of its tier. ',
        'A round where you score nothing costs a ', h('b', { class: 't-rose' }, 'life'), '; with none left you watch the rest and keep your steps.'),
      h('p', { class: 'raid-offline', hidden: true }, 'Reconnecting…'),
      start,
      h('div', { class: 'foot' }, h('button', { class: 'link', type: 'button', onclick: () => G.leaveDialog('raid') }, 'Leave the room')),
    );
    if (el.hidden) G.show('screenRaidLobby');
  }

  // The host's choice of lives, 1 to 5, shown as hearts.
  function livesPicker(current) {
    const pick = n => {
      Sfx.click();
      O.raid.lives({ roomId: room.id, lives: n }).then(res => apply(res.state)).catch(x => { G.toast(message(x)); Sfx.wrong(); });
    };
    return h('div', { class: 'lives-pick', role: 'radiogroup', 'aria-label': 'Lives for each player' },
      h('span', { class: 'field-l' }, 'Lives each'),
      h('div', { class: 'lives-row' }, [1, 2, 3, 4, 5].map(n => h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(n === current), 'aria-label': `${n} ${n === 1 ? 'life' : 'lives'}`,
        class: 'life-btn', onclick: () => { if (n !== current) pick(n); },
      }, heart(n <= current, 18)))));
  }

  async function share(text, url) {
    try {
      if (navigator.share && G.isTouch) { await navigator.share({ text, url }); return; }
      await navigator.clipboard.writeText(url ? `${text}: ${url}` : text);
      G.toast('Copied');
    } catch { /* cancelled */ }
  }

  // ---------- a round ----------
  // The screen is built once per round; each tick only updates the torches and the answer state.
  async function renderRound() {
    const st = room.state;
    const round = st.round;
    const el = $('#screenRaidRound');
    if (room.seenRound !== round.roundId) {
      room.seenRound = round.roundId;
      room.sent = round.yourAnswer ? (round.yourAnswer.answer || '…') : null;
      buildRound(el, st, round);
      G.show('screenRaidRound');
      ensureEntered();
    } else if (el.hidden) {
      G.show('screenRaidRound');
    }
    updateRound(el, st, round);
  }

  // The first time this device sees the Raid underway (also after rejoining), the hero walks in
  // and starts at the depth the player already has.
  function ensureEntered() {
    if (room.entered) return;
    room.entered = true;
    room.depth = total(me() || {});
    Scene.clearMarkers();
    G.hudOdo.set(room.depth);
    G.setLayerHud(room.depth);
    Sfx.gate();
    Scene.enter(() => Sfx.step()).then(() => { if (room && room.depth) Scene.showDepth(room.depth, []); });
  }

  function buildRound(el, st, round) {
    const input = h('input', { id: 'raidAnswer', type: 'text', maxlength: 48, placeholder: 'Type your answer', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'go', 'aria-label': 'Your answer' });
    const err = h('p', { class: 'err', role: 'alert' });
    const form = h('form', { class: 'answer', autocomplete: 'off', onsubmit: e => { e.preventDefault(); send(input, err); } },
      input, h('button', { class: 'btn btn-main btn-go', type: 'submit' }, 'Descend ', h('kbd', {}, 'Enter')));
    input.addEventListener('input', () => { err.textContent = ''; });
    el.replaceChildren(
      h('div', { class: 'play-top' },
        h('span', { class: 'pill' }, `Round ${round.position} of ${round.of} · Raid ${st.code}`),
        h('span', { class: 'my-lives' }),
        h('button', { class: 'link', type: 'button', onclick: () => G.leaveDialog('raid') }, 'Leave')),
      h('div', { class: 'prompt-row' },
        h('div', { class: 'candle', 'aria-hidden': 'true' }, h('div', { class: 'flame' }), h('div', { class: 'wax' }), h('div', { class: 'dish' })),
        h('div', { class: 'tablet in' }, h('p', { class: 'prompt' }, round.text), h('span', { class: 'secs' }, ''))),
      h('ul', { class: 'torches', 'aria-label': 'Who has answered' }),
      h('p', { class: 'torch-note' }, 'A lit torch means they\'ve answered. Answers stay hidden until the reveal.'),
      form, err,
      h('p', { class: 'sealed', 'aria-live': 'polite' }),
      h('p', { class: 'raid-offline', hidden: true }, 'Reconnecting…'),
    );
    clearInterval(room.clock);
    let lastSec = null;
    room.clock = setInterval(() => {
      if (!room || room.seenRound !== round.roundId) return;
      const now = serverNow();
      const starts = Date.parse(round.startsAt), ends = Date.parse(round.endsAt);
      const total = Math.max(1, (ends - starts) / 1000);
      const candle = el.querySelector('.candle'), secs = el.querySelector('.secs');
      if (now < starts) {
        const n = Math.ceil((starts - now) / 1000);
        secs.textContent = `Get ready ${n}`;
        setCandle(candle, 1);
        lock(el, true, me()?.out ? null : 'The round starts in a moment');
        return;
      }
      const left = Math.max(0, (ends - now) / 1000);
      const sec = Math.ceil(left);
      if (sec !== lastSec) {
        lastSec = sec;
        secs.textContent = sec;
        if (sec <= 5 && sec > 0 && room.sent == null) Sfx.tick();
      }
      setCandle(candle, left / total);
      // room.sent: null while the player still can answer, their answer once sent (also after
      // rejoining), or '' when it's too late.
      if (room.sent != null) {
        lock(el, true);
      } else if (left <= 0) {
        lock(el, true);
        room.sent = '';
        el.querySelector('.sealed').textContent = 'Candle burned out. Waiting for the reveal…';
        Sfx.burnout();
      } else {
        lock(el, false);
      }
    }, 100);
  }

  function lock(el, on, why) {
    const input = el.querySelector('#raidAnswer'), btn = el.querySelector('.btn-go');
    if (!input) return;
    const was = input.disabled;
    input.disabled = on; btn.disabled = on;
    if (on && why) el.querySelector('.sealed').textContent = why;
    if (!on && was) {
      el.querySelector('.sealed').textContent = '';
      if (!G.isTouch) input.focus();
    }
  }

  function setCandle(candle, frac) {
    const hgt = Math.max(3, Math.round(frac * 20) * 3);
    candle.style.setProperty('--h', hgt + 'px');
    candle.classList.toggle('low', frac <= 5 / G.SECONDS && frac > 0);
    candle.classList.toggle('out', frac <= 0);
  }

  function updateRound(el, st, round) {
    const done = new Set(round.answered);
    const list = el.querySelector('.torches');
    list.replaceChildren(...active(st).map(p => {
      const lit = done.has(p.playerId);
      return h('li', { class: `torch${lit ? ' lit' : ''}${p.playerId === st.you ? ' you' : ''}${p.connected ? '' : ' away'}${p.out ? ' out' : ''}` },
        h('i', { 'aria-hidden': 'true' }), p.name, p.lives != null ? hearts(p.lives, st.rules.lives || 3, 9) : null,
        h('span', { class: 'sr-only' }, p.out ? ' is out' : lit ? ' has answered' : ' is thinking'));
    }));
    const mine = me();
    el.querySelector('.my-lives').replaceChildren(mine && mine.lives != null ? hearts(mine.lives, st.rules.lives || 3, 14) : '');
    if (mine?.out) {
      // Out of lives: watch, don't answer.
      room.sent = room.sent ?? '';
      el.querySelector('form.answer').hidden = true;
      el.querySelector('.sealed').textContent = 'You\'re out of lives. Watch the rest of the Raid; your steps still count.';
      return;
    }
    if (room.sent) el.querySelector('.sealed').textContent = `Your answer is in: ${room.sent}. Waiting for the others…`;
  }

  async function send(input, err) {
    const r = room;
    const st = r.state, round = st.round;
    const v = input.value.trim();
    if (!v) { err.textContent = 'Type an answer first'; G.retrigger(input, 'shake'); return; }
    if (r.sending || r.sent != null) return;
    r.sending = true;
    input.disabled = true;
    const btn = input.form.querySelector('.btn-go');
    btn.disabled = true;
    try {
      const res = await O.raid.submit({ roomId: r.id, roundId: round.roundId, answer: v });
      if (room !== r) return;
      r.sent = v;
      Sfx.click();
      apply(res.state);
    } catch (e) {
      if (room !== r) return;
      if (e.code === 'round_closed') { r.sent = ''; err.textContent = 'Too late: this round has closed.'; }
      else { err.textContent = message(e); input.disabled = false; btn.disabled = false; }
    } finally {
      r.sending = false;
    }
  }

  // ---------- the reveal ----------
  async function renderReveal() {
    const st = room.state;
    const round = st.round;
    const el = $('#screenRaidReveal');
    const first = room.revealedRound !== round.roundId;
    if (!first) { if (el.hidden) G.show('screenRaidReveal'); return; }
    room.revealedRound = round.roundId;
    clearInterval(room.clock);
    // Rejoining during a reveal: this round's points are already in the player's total.
    const rejoined = !room.entered;
    ensureEntered();
    const results = st.results || [];
    const mine = results.find(x => x.playerId === st.you);
    const lives = id => st.players.find(p => p.playerId === id)?.lives;
    const T = G.TIERS;
    const rows = results.map((x, i) => {
      const ok = x.outcome === 'correct' && Number.isInteger(x.tier);
      const said = ok ? x.answer : x.outcome === 'timeout' ? 'Candle burned out' : x.playerId === st.you && x.answer ? x.answer : 'Not on the list';
      return h('li', { class: `rv${x.playerId === st.you ? ' you' : ''}`, style: `--i:${i}` },
        h('span', { class: 'rv-who' }, h('b', {}, x.name, x.playerId === st.you ? h('small', { class: 'you-tag' }, ' you') : null), h('span', { class: ok ? '' : 'muted' }, said)),
        h('span', { class: 'rv-pts' },
          ok ? h('span', { class: `badge sm t-${T[x.tier].id}`, html: `${Pix.icon(T[x.tier].id)}` }, `${T[x.tier].name} +${x.points}`)
            : h('span', { class: 'badge sm t-miss' }, '0'),
          x.loneFind ? h('span', { class: 'lone-tag' }, `Lone Find +${x.bonus}`) : x.sharedWith > 0 ? h('small', { class: 'muted' }, `also ${x.sharedWith} other${x.sharedWith === 1 ? '' : 's'}`) : null,
          !ok && lives(x.playerId) != null ? h('span', { class: 'life-lost' }, lives(x.playerId) === 0 ? 'Out of lives!' : '−1 life') : null));
    });
    const standings = [...active(st)].sort((a, b) => total(b) - total(a));
    // The last reveal: round 7 of 7, or nobody left with a life (the Raid ends after this one).
    const last = round.position >= round.of || active(st).every(p => p.out);
    const bar = h('div', { class: 'drain', 'aria-hidden': 'true' }, h('i', {}));
    const count = h('b', {}, '');
    el.replaceChildren(
      h('div', { class: 'play-top' }, h('span', { class: 'pill' }, `Round ${round.position} of ${round.of} · results`), h('button', { class: 'link', type: 'button', onclick: () => G.leaveDialog('raid') }, 'Leave')),
      h('div', { class: 'tablet small' }, h('p', { class: 'prompt' }, round.text)),
      h('ol', { class: 'reveal-list' }, rows),
      h('p', { class: 'muted small' }, 'Lone Finds earn a bonus. Other players\' wrong answers stay private.'),
      h('div', { class: 'next' }, h('span', { class: 'field-l' }, last ? 'Final table in' : 'Next round in'), count),
      bar,
      h('ol', { class: 'standings' }, standings.map(p => h('li', { class: `${p.playerId === st.you ? 'you' : ''}${p.out ? ' out' : ''}` },
        h('span', {}, p.name), h('b', {}, total(p)), p.lives != null ? hearts(p.lives, st.rules.lives || 3, 8) : null))),
      h('p', { class: 'raid-offline', hidden: true }, 'Reconnecting…'),
    );
    if (el.hidden) G.show('screenRaidReveal');
    const revealed = Date.parse(round.revealedAt);
    const span = (st.rules.revealSeconds || 8) * 1000;
    room.clock = setInterval(() => {
      const left = Math.max(0, revealed + span - serverNow());
      count.textContent = Math.ceil(left / 1000);
      bar.firstChild.style.width = `${Math.min(100, (left / span) * 100)}%`;
    }, 100);
    if (mine && !rejoined) await celebrate(mine);
  }

  // Descends this player's hero by what they scored this round.
  async function celebrate(mine) {
    const r = room;
    const ok = mine.outcome === 'correct' && Number.isInteger(mine.tier);
    const pts = (mine.points || 0) + (mine.bonus || 0);
    if (!ok || !pts) {
      Sfx.wrong(); Scene.wrong();
      const left = me()?.lives;
      if (left != null) {
        G.floatText(left === 0 ? 'Out!' : '−1 ♥', 't-rose');
        if (left === 0) G.toast('You\'re out of lives. Watch the rest of the Raid.');
      }
      return;
    }
    const T = G.TIERS[mine.tier];
    Sfx.correct(T.id);
    Scene.celebrate(mine.tier);
    if (mine.tier === 3) G.flash();
    G.floatText(`+${pts}`, 't-' + T.id);
    const from = r.depth;
    r.depth += pts;
    let lastLayer = Scene.layerIndex(from);
    await Scene.descend(from, r.depth, {
      onStep: k => { if (k % 2 === 0) Sfx.step(); },
      onProgress: d => {
        G.hudOdo.set(d);
        const li = Scene.layerIndex(d);
        if (li !== lastLayer) { lastLayer = li; G.setLayerHud(d); }
      },
    });
    if (room !== r) return;
    G.hudOdo.set(r.depth);
    Scene.addMarker(r.depth, mine.tier);
  }

  // ---------- the final table ----------
  function renderFinal() {
    const st = room.state;
    const el = $('#screenRaidFinal');
    clearInterval(room.clock);
    const ranked = [...st.players].sort((a, b) => total(b) - total(a) || a.name.localeCompare(b.name));
    const medals = ['gold', 'silver', 'copper'];
    const podium = [1, 0, 2].map(i => ranked[i]).filter(Boolean).map(p => {
      const place = ranked.indexOf(p);
      return h('div', { class: `step p${place + 1}` }, heroSvg(p.hero, place === 0 ? 44 : 36), h('span', { class: 'pod-name' }, p.name),
        h('div', { class: `block t-${medals[place]}` }, h('b', {}, place + 1), h('small', {}, total(p))));
    });
    const you = st.players.find(p => p.playerId === st.you);
    const place = ranked.findIndex(p => p.playerId === st.you) + 1;
    const lead = ranked[0];
    el.replaceChildren(
      h('p', { class: 'eyebrow' }, `Raid ${st.code} · ${st.players.length} delvers`),
      h('h2', { class: 'final-title' }, lead ? (lead.playerId === st.you ? 'You lead the descent!' : `${lead.name} leads the descent`) : 'The Raid is over'),
      h('div', { class: 'podium' }, podium),
      h('table', { class: 'final-table' },
        h('caption', {}, 'Final table · steps plus Lone Finds'),
        h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, '#'), h('th', { scope: 'col' }, 'Delver'), h('th', { scope: 'col', class: 'num' }, 'Steps'), h('th', { scope: 'col', class: 'num' }, 'Lone'), h('th', { scope: 'col', class: 'num' }, 'Total'))),
        h('tbody', {}, ranked.map((p, i) => h('tr', { class: `${p.playerId === st.you ? 'you' : ''}${p.left ? ' left' : ''}` },
          h('td', { class: `rank r${i + 1}` }, i + 1),
          h('td', {}, p.name, p.left ? h('small', { class: 'muted' }, ' · left') : p.lives != null ? h('span', { class: 'final-lives' }, ' ', hearts(p.lives, st.rules.lives || 3, 9)) : null),
          h('td', { class: 'num' }, p.points || 0), h('td', { class: 'num lone' }, p.bonus ? `+${p.bonus}` : '0'), h('td', { class: 'num tot' }, total(p)))))),
      h('div', { class: 'menu menu-row' },
        h('button', { class: 'btn btn-main', type: 'button', onclick: () => { Sfx.click(); forget(); open(); } }, h('span', { class: 'btn-label' }, 'Raid again')),
        h('button', { class: 'btn', type: 'button', onclick: () => share(`Delve Raid ${st.code}: ${place ? `I came ${ordinal(place)} of ${st.players.length}` : 'finished'} with ${you ? total(you) : 0} steps`, `${location.origin}${location.pathname}`) }, h('span', { class: 'btn-label' }, 'Share result')),
        h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => { Sfx.click(); G.goHome(); } }, h('span', { class: 'btn-label' }, 'Back to the entrance'))),
    );
    G.show('screenRaidFinal');
    if (place === 1) { Sfx.correct('relic'); G.flash(); }
  }
  const ordinal = n => n + (['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) ? 0 : Math.min(n % 10, 4) % 4] || 'th');

  // ---------- leaving ----------
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !room || $('#dlgLeave').open) return;
    if (!$('#screenRaidRound').hidden || !$('#screenRaidReveal').hidden || !$('#screenRaidLobby').hidden) { e.preventDefault(); G.leaveDialog('raid'); }
  });

  window.DelveRaid = {
    open,
    // Going back to the entrance stops following the room (and leaves it unless it has finished).
    close() { if (room) forget({ leave: !room.finished }); },
  };

  // A shared link (?raid=CODE) opens the Raid entrance with the code filled in.
  const linked = new URLSearchParams(location.search).get('raid');
  if (linked && /^[A-Za-z]{4}$/.test(linked)) setTimeout(() => open({ code: linked }), 0);
})();
