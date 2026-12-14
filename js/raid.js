// Raid mode: 2 to 8 adventurers around one campfire, taking turns on one question per round.
//
// The server (supabase/functions/raid) runs the Raid: whose turn it is, the shared 60-second
// clock, every answer, the hearts and the scores. This file only shows what it says. While in a
// room the game asks for the room's state every second ("tick"); whichever player's tick
// arrives first moves the Raid on. Times come from the server's clock, corrected for this
// device's, so everyone's fuse burns down together.
//
// The campfire (js/campfire.js) fills the stage for the whole Raid, with every player's hero
// around it; the panel shows the lobby, the turn (question, timer, answer box), the round's
// reveal and the Deep Vault. Every name and answer on screen comes from other players, so text
// is always set with textContent, never as HTML.
(() => {
  'use strict';
  const G = window.DelveGame;
  const O = window.DelveOnline;
  const $ = s => document.querySelector(s);
  const TICK_MS = 1000;
  // After the last round the game still asks now and then, for a while, so the players hear when
  // someone lights a new fire (Raid again).
  const FINAL_TICK_MS = 3000, FINAL_WATCH_MS = 10 * 60 * 1000;
  const STORE = 'delve.raid';
  const TIERS = () => G.TIERS;

  // ---------- small DOM helper: text is always text ----------
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style') el.setAttribute('style', v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'html') el.innerHTML = v; // only ever our own markup (icons, hearts)
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }

  // ---------- heroes and hearts ----------
  const HERO_IDS = ['knight', 'ranger', 'mage', 'rogue', 'dwarf'];
  // A hero as a small picture, in its player's colour (left out: the hero's own). size 30 or 60
  // is the whole hero, pixel for pixel or doubled; bust is just its head and shoulders.
  const heroSvg = (id, { size = 30, seat, bust = false, cls = '' } = {}) =>
    h('span', { class: `hero${cls ? ' ' + cls : ''}`, 'aria-hidden': 'true', html: Heroes.icon(HERO_IDS.includes(id) ? id : 'knight', seat, size, bust) });
  // The colour each player wears, from the order they joined. In the lobby it can change when
  // someone who joined earlier leaves; once the Raid starts nobody is taken off the list, so
  // from then on it stays theirs.
  const seatsOf = st => Heroes.seats(st.players);
  // of = 0: unlimited hearts.
  const hearts = (left, of, size = 12) => h('span', { class: 'hearts-wrap', html: Campfire.heartsHtml(left, of, size) });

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
    out_of_lives: 'You\'re out of hearts. Watch the rest of the Raid from the fire.',
    invalid_lives: 'Hearts are 1 to 10, or unlimited.',
    not_your_turn: 'It\'s not your turn any more.',
    round_closed: 'Time\'s up for this round.',
    empty_answer: 'Type an answer first.',
    network: 'No connection. Check your internet and try again.',
  };
  const message = e => MESSAGES[e?.code] || e?.message || 'Something went wrong. Try again.';

  // ---------- the room ----------
  // room: { id, code, state, offset (server minus device, ms), ... }
  let room = null;
  const me = () => room?.state.players.find(p => p.playerId === room.state.you);
  const serverNow = () => Date.now() + (room?.offset || 0);
  const present = st => st.players.filter(p => !p.left);
  const total = p => (p.points || 0) + (p.bonus || 0);
  const isHost = st => st.hostId === st.you;
  const heartsOf = st => (st.rules.unlimited ? 0 : st.rules.lives ?? 3);

  // Screen readers hear what changed: a new round, their turn, a heart lost, the results.
  // Messages that come together are read together.
  let said = [], sayTimer = 0;
  function announce(text) {
    said.push(text);
    clearTimeout(sayTimer);
    sayTimer = setTimeout(() => {
      const el = $('#raidAnnounce');
      if (!el) return;
      el.textContent = '';
      const all = said.join('. ');
      said = [];
      setTimeout(() => { el.textContent = all; }, 30);
    }, 60);
  }

  // ---------- the stage: the campfire takes over from the dungeon ----------
  function stageOn() {
    $('#app').classList.add('raid');
    Scene.setPaused(true);
    Campfire.setReducedMotion(G.settings.reducedMotion);
    Campfire.start();
  }
  function stageOff() {
    $('#app').classList.remove('raid', 'raid-dim');
    Campfire.stop();
    Scene.setPaused(false);
  }
  // Everyone in the room around the fire, with their hearts; whose turn it is in the spotlight.
  function campFrom(st, { mode = 'camp', active = null } = {}) {
    const of = heartsOf(st), seats = seatsOf(st);
    let list = present(st).map(p => ({
      playerId: p.playerId, name: p.name, hero: p.hero, seat: seats.get(p.playerId), connected: p.connected, out: p.out,
      lives: st.status === 'lobby' ? (of || null) : p.lives, of,
    }));
    if (mode === 'vault') list = [...st.players].sort((a, b) => total(b) - total(a) || a.name.localeCompare(b.name))
      .map(p => ({ playerId: p.playerId, name: p.name, hero: p.hero, seat: seats.get(p.playerId), out: false, lives: p.lives, of }));
    Campfire.set({ mode, players: list, active, you: st.you, unlimited: !of });
  }

  function floatOver(playerId, text, cls) {
    const at = Campfire.headOf(playerId);
    if (!at) return;
    const el = h('div', { class: `float ${cls}`, style: `left:${at.x}px;top:${at.y}px` }, text);
    $('#floatLayer').appendChild(el);
    setTimeout(() => el.remove(), 1600);
  }

  async function enter(state) {
    room = { id: state.roomId, code: state.code, state: null, offset: 0, seenRound: null, revealedRound: null, failures: 0, finished: false, lastTurn: null, lives: new Map() };
    remember({ roomId: state.roomId, code: state.code });
    if (history.replaceState && /[?&]raid=/.test(location.search)) history.replaceState(null, '', location.pathname);
    stageOn();
    apply(state);
    loop(room);
  }

  // Asks the server for the room's state, one request at a time, until the room is left.
  async function loop(r) {
    while (room === r) {
      if (r.finished && (r.state.next || Date.now() > r.finishedAt + FINAL_WATCH_MS)) return;
      await G.wait(r.finished ? FINAL_TICK_MS : TICK_MS);
      if (room !== r) return;
      try {
        const res = await O.raid.tick(r.id);
        r.failures = 0;
        setOffline(false);
        if (room === r) apply(res.state);
      } catch (e) {
        if (room !== r) return;
        const gone = ['not_in_room', 'room_not_found', 'forbidden'].includes(e.code);
        // The Raid is over: a lost connection is tried again; a closed room ends the watch quietly.
        if (r.finished) { if (gone) return; continue; }
        if (gone) {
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
    const before = room.state;
    room.state = state;
    const t = Date.parse(state.serverNow);
    if (Number.isFinite(t)) room.offset = t - Date.now();
    // Another player's heart lost: everyone sees the heart go, never the answer.
    if (before && state.status === 'playing') {
      for (const p of state.players) {
        const was = room.lives.get(p.playerId);
        if (was != null && p.lives != null && p.lives < was && p.playerId !== state.you) {
          Campfire.hurt(p.playerId, p.lives);
          floatOver(p.playerId, '−1 ♥', 'bad');
          if (p.out) announce(`${p.name} is out of hearts`);
        }
      }
    }
    room.lives = new Map(state.players.map(p => [p.playerId, p.lives]));
    if (state.status === 'lobby') return renderLobby();
    if (state.status === 'abandoned') {
      G.toast('This Raid was closed');
      forget();
      open();
      return;
    }
    if (state.status === 'finished') {
      if (room.finished) return showNewFire();
      room.finished = true;
      room.finishedAt = Date.now();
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
    stageOn();
    if (!O || !O.enabled) {
      Campfire.set({ mode: 'camp', players: [], active: null });
      el.append(h('h2', { class: 'raid-title' }, 'Raid'), h('p', { class: 'muted' }, 'Raids are played online, and this copy of Delve isn\'t connected to a server.'),
        h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => G.goHome() }, h('span', { class: 'btn-label' }, 'Back to the entrance')));
      G.show('screenRaid');
      return;
    }
    let hero = HERO_IDS.includes(s.hero) ? s.hero : 'knight';
    const name = h('input', { id: 'raidName', maxlength: 24, value: s.name || '', placeholder: 'Your name', autocomplete: 'nickname', enterkeyhint: 'done' });
    // Your hero at the fire, waiting for the others.
    const preview = () => Campfire.set({ mode: 'camp', active: null, unlimited: false, you: 'me',
      players: [{ playerId: 'me', name: name.value.trim() || 'You', hero, lives: 3, of: 3, connected: true }] });
    const heroes = h('div', { class: 'heroes', role: 'radiogroup', 'aria-label': 'Your hero' },
      HERO_IDS.map(id => h('button', {
        type: 'button', class: 'hero-pick', role: 'radio', 'aria-checked': String(id === hero), 'aria-label': Heroes.LABELS[id], 'data-hero': id,
        onclick: e => {
          hero = id;
          remember({ hero });
          heroes.querySelectorAll('.hero-pick').forEach(b => b.setAttribute('aria-checked', String(b.dataset.hero === id)));
          Sfx.click();
          e.currentTarget.focus();
          preview();
        },
        // the whole hero, or on a short window (see .hero-pick in the stylesheet) its head and shoulders
      }, heroSvg(id, { size: 60, cls: 'full' }), heroSvg(id, { size: 40, bust: true, cls: 'bust' }), h('small', {}, Heroes.LABELS[id]))));
    const err = h('p', { class: 'err', role: 'alert' });
    const codeIn = h('input', { id: 'raidCode', class: 'code-in', maxlength: 4, value: (code || '').toUpperCase(), placeholder: 'CODE', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Room code' });
    codeIn.addEventListener('input', () => { codeIn.value = codeIn.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4); err.textContent = ''; });
    name.addEventListener('input', () => { err.textContent = ''; preview(); });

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
    } }, h('span', { class: 'btn-label' }, 'Host a Raid'), h('small', {}, 'Light a fire, get a code'));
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
      h('div', { class: 'raid-head' }, h('h2', { class: 'raid-title' }, 'Raid'), h('p', { class: 'muted' }, 'Gather around one fire with 2 to 8 friends, and take turns answering.')),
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
    preview();
    if (!G.isTouch) setTimeout(() => (name.value ? (code ? join.querySelector('button') : host) : name).focus(), 60);
  }

  // ---------- lobby ----------
  function renderLobby() {
    const st = room.state;
    const el = $('#screenRaidLobby');
    const players = present(st);
    campFrom(st);
    // Rebuilt only when something on it changes, so a tap on a button is never lost to a refresh.
    const sig = JSON.stringify([st.hostId, st.rules.lives, players.map(p => [p.playerId, p.name, p.hero, p.connected])]);
    if (room.lobbySig === sig && !el.hidden) return;
    room.lobbySig = sig;
    const host = st.players.find(p => p.host);
    const lives = st.rules.lives ?? 3, unlimited = !!st.rules.unlimited;
    // 0 is unlimited. Taps step from the last value asked for, so quick taps all count.
    const asked = () => room.wantLives ?? (unlimited ? 0 : lives);
    const step = d => {
      const c = asked(), n = c === 0 ? (d < 0 ? 10 : 0) : Math.min(10, Math.max(1, c + d));
      if (n !== c) { Sfx.click(); askLives(n); }
    };
    const control = isHost(st)
      ? h('div', { class: 'lives-set' },
        h('button', { class: 'lv-step', type: 'button', 'aria-label': 'Fewer hearts', disabled: !unlimited && lives <= 1, onclick: () => step(-1) }, '−'),
        h('span', { class: 'lv', 'aria-live': 'polite' }, hearts(1, 1, 18), unlimited ? ' ∞' : ` ${lives}`),
        h('button', { class: 'lv-step', type: 'button', 'aria-label': 'More hearts', disabled: !unlimited && lives >= 10 || unlimited, onclick: () => step(1) }, '+'),
        h('button', { class: 'chip', type: 'button', 'aria-pressed': String(unlimited), onclick: () => { Sfx.click(); askLives(asked() === 0 ? 3 : 0); } }, 'Unlimited'))
      : h('div', { class: 'lives-set' }, hearts(unlimited ? 1 : lives, unlimited ? 0 : lives, 16), h('span', { class: 'small' }, unlimited ? 'unlimited hearts' : `${lives} ${lives === 1 ? 'heart' : 'hearts'} each`));
    const start = isHost(st)
      ? h('button', { class: 'btn btn-main', type: 'button', disabled: players.length < 2, onclick: e => {
        const btn = e.currentTarget;
        if (btn.disabled) return;
        btn.disabled = true;
        btn.setAttribute('aria-busy', 'true');
        Sfx.click();
        O.raid.start(room.id).then(res => apply(res.state)).catch(x => {
          btn.disabled = false;
          // Started already (a second tap on a redrawn button): the next check-in shows round 1.
          if (x.code !== 'already_started') { G.toast(message(x)); Sfx.wrong(); }
        }).finally(() => btn.removeAttribute('aria-busy'));
      } }, h('span', { class: 'btn-label' }, 'Start the Raid'), h('small', {}, players.length < 2 ? 'Waiting for a friend' : `${players.length} adventurers`))
      : h('p', { class: 'waiting' }, h('span', { class: 'dots' }, `Waiting for ${host ? host.name : 'the host'} to start`));
    el.replaceChildren(
      h('div', { class: 'raidbar lobbybar' },
        h('span', { class: 'raid-title tiny' }, 'RAID'),
        h('span', { class: 'field-l', style: 'margin:0' }, 'Room code'),
        h('div', { class: 'code-tiles small', 'aria-label': `Room code ${st.code.split('').join(' ')}` }, st.code.split('').map(c => h('span', { 'aria-hidden': 'true' }, c)))),
      h('div', { class: 'raid-row' }, h('h2', { class: 'raid-title small' }, 'At the fire ', h('span', { class: 'fire-count' }, `${players.length} of 8`)),
        h('button', { class: 'link', type: 'button', onclick: () => share(`Join my Delve Raid with code ${st.code}`, `${location.origin}${location.pathname}?raid=${st.code}`) }, 'Share the code')),
      h('div', { class: 'lives-box' }, h('p', { class: 'field-l', style: 'margin-top:0' }, isHost(st) ? 'Hearts each (you choose)' : 'Hearts each (the host chooses)'), control,
        isHost(st) ? h('p', { class: 'small hint' }, '1 to 10, or unlimited. Fixed once the Raid starts.') : null),
      h('div', { class: 'rules three' },
        h('span', { class: 'rule' }, h('b', {}, st.rules.rounds ?? 7), h('small', {}, 'rounds')),
        h('span', { class: 'rule' }, h('b', {}, `${st.rules.seconds ?? 60}s`), h('small', {}, 'shared timer')),
        h('span', { class: 'rule lone' }, h('b', {}, `+${st.rules.loneFindBonus ?? 15}`), h('small', {}, 'Lone Find'))),
      h('p', { class: 'muted small-p' }, `One question a round. Take turns around the fire, one answer each, until the ${st.rules.seconds ?? 60} seconds run out. ${unlimited ? 'With unlimited hearts nobody is ever out; a ' : 'A wrong answer costs a heart; a '}`,
        h('b', { class: 't-relic' }, 'Lone Find'), ' (an answer nobody else gave) earns a bonus.'),
      h('p', { class: 'raid-offline', hidden: true }, 'Reconnecting…'),
      start,
      // Who is here, by name (the nameplates over the fire are small on a phone); under Start, so
      // a full fire doesn't push the button off a phone's screen.
      h('ul', { class: 'lobby-players', 'aria-label': 'Adventurers at the fire' }, players.map(p => h('li', {
        class: `${p.playerId === st.you ? 'is-you' : ''}${p.connected === false ? ' away' : ''}` },
      heroSvg(p.hero, { size: 20, seat: seatsOf(st).get(p.playerId), bust: true }), h('span', { class: 'lp-name' }, p.name),
      p.playerId === st.hostId ? h('small', {}, 'host') : null, p.playerId === st.you ? h('small', {}, 'you') : null,
      p.connected === false ? h('small', {}, 'away') : null))),
      h('div', { class: 'foot' }, h('button', { class: 'link', type: 'button', onclick: () => G.leaveDialog('raid') }, 'Leave the room')),
    );
    if (el.hidden) G.show('screenRaidLobby');
  }

  // The host's choice of hearts (0: unlimited). One request at a time: a value asked for while
  // one is out is sent when it comes back, so the last tap always wins.
  function askLives(v) {
    const r = room;
    r.wantLives = v;
    if (r.livesBusy) return;
    r.livesBusy = true;
    O.raid.lives({ roomId: r.id, lives: v === 0 ? 'unlimited' : v })
      .then(res => { if (room === r) apply(res.state); })
      .catch(x => { r.wantLives = undefined; if (room === r) { G.toast(message(x)); Sfx.wrong(); } })
      .finally(() => {
        r.livesBusy = false;
        if (r.wantLives !== undefined && r.wantLives !== v && room === r) askLives(r.wantLives);
        else r.wantLives = undefined;
      });
  }

  async function share(text, url) {
    try {
      if (navigator.share && G.isTouch) { await navigator.share({ text, url }); return; }
      await navigator.clipboard.writeText(url ? `${text}: ${url}` : text);
      G.toast('Copied');
    } catch { /* cancelled */ }
  }

  // ---------- a round: turns around the fire ----------
  function fmt(sec) { const s = Math.max(0, Math.ceil(sec)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

  function timerEl() {
    return h('div', { class: 'timer', role: 'timer', 'aria-label': 'Time left in this round' },
      h('span', { class: 't-num' }, '1:00'),
      h('div', { class: 'fuse', 'aria-hidden': 'true' }, h('i'), h('span', { class: 'spark' })));
  }

  function renderRound() {
    const st = room.state;
    const round = st.round;
    const el = $('#screenRaidRound');
    $('#app').classList.remove('raid-dim');
    if (room.seenRound !== round.roundId) {
      room.seenRound = round.roundId;
      room.feedback = null;
      buildRound(el, st, round);
    }
    if (el.hidden) G.show('screenRaidRound');
    campFrom(st, { active: round.phase === 'open' || round.phase === 'countdown' ? round.turn : null });
    updateRound(el, st, round);
  }

  function buildRound(el, st, round) {
    announce(`Round ${round.position} of ${round.of}: ${round.text}`);
    const input = h('input', { id: 'raidAnswer', type: 'text', maxlength: 48, placeholder: 'Type your answer', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'go', 'aria-label': 'Your answer' });
    const err = h('p', { class: 'err', role: 'alert' });
    const form = h('form', { class: 'answer', autocomplete: 'off', onsubmit: e => { e.preventDefault(); send(input, err); } },
      input, h('button', { class: 'btn btn-main btn-go', type: 'submit' }, 'Descend ', h('kbd', {}, 'Enter')));
    input.addEventListener('input', () => { err.textContent = ''; });
    el.replaceChildren(
      h('div', { class: 'raidbar' },
        h('div', { class: 'rb-left' }, h('span', { class: 'raid-title tiny' }, 'RAID'), h('span', { class: 'round-pill' }, `Round ${round.position} / ${round.of}`)),
        timerEl()),
      h('div', { class: 'tablet q' }, h('p', { class: 'prompt' }, round.text), h('span', { class: 'secs' }, 'one question, the whole round')),
      h('div', { class: 'who' }, h('b', { class: 'who-name' }), h('span', { class: 'yt', hidden: true }, 'YOUR TURN')),
      h('div', { class: 'turnbar', 'aria-hidden': 'true' }, h('i')),
      h('ol', { class: 'order', 'aria-label': 'Turn order' }),
      form, err,
      h('div', { class: 'feedback', 'aria-live': 'polite' }),
      h('div', { class: 'raid-foot' }, h('span', { class: 'score' }), h('span', { class: 'my-hearts' }),
        h('button', { class: 'link pass', type: 'button', onclick: () => pass() }, 'Pass turn')),
      h('div', { class: 'mine' }, h('span', { class: 'field-l', style: 'margin:0' }, 'Your finds this round'), h('div', { class: 'mine-list' })),
      h('p', { class: 'raid-offline', hidden: true }, 'Reconnecting…'),
      h('div', { class: 'foot' }, h('button', { class: 'link', type: 'button', onclick: () => G.leaveDialog('raid') }, 'Leave the Raid')),
    );
    clearInterval(room.clock);
    let lastSec = null;
    room.clock = setInterval(() => {
      if (!room || room.seenRound !== round.roundId) return;
      const s = room.state, rd = s.round;
      if (!rd || rd.roundId !== round.roundId) return;
      const now = serverNow();
      const starts = Date.parse(rd.startsAt), ends = Date.parse(rd.endsAt), span = Math.max(1, (ends - starts) / 1000);
      // The clock moves the round on here too, so no screen waits a tick to open or close it.
      if ((rd.phase === 'countdown' && now >= starts) || (rd.phase === 'open' && now > ends)) {
        rd.phase = rd.phase === 'countdown' ? 'open' : 'closed';
        renderRound();
      }
      const left = now < starts ? span : Math.max(0, (ends - now) / 1000);
      const timer = el.querySelector('.timer');
      timer.querySelector('.t-num').textContent = now < starts ? `${Math.ceil((starts - now) / 1000)}` : fmt(left);
      const frac = left / span;
      timer.querySelector('.fuse i').style.width = `${frac * 100}%`;
      timer.querySelector('.spark').style.left = `calc(${frac * 100}% - 3px)`;
      timer.classList.toggle('warn', left <= 20 && left > 10);
      timer.classList.toggle('urgent', left <= 10 && now >= starts);
      // whose turn, and how long it has left
      const tbar = el.querySelector('.turnbar i');
      const ts = Date.parse(rd.turnStartedAt), tlen = (s.rules.turnSeconds || 20) * 1000;
      const tleft = rd.turn && now >= starts ? Math.max(0, Math.min(ts + tlen, ends) - now) : 0;
      tbar.style.width = rd.turn ? `${Math.min(100, (tleft / tlen) * 100)}%` : '0%';
      const sec = Math.ceil(left);
      if (sec !== lastSec) {
        lastSec = sec;
        if (rd.turn === s.you && sec <= 5 && sec > 0) Sfx.tick();
      }
    }, 100);
  }

  function updateRound(el, st, round) {
    const mine = me();
    const turn = round.turn;
    const myTurn = turn === st.you && round.phase === 'open';
    const turnPlayer = st.players.find(p => p.playerId === turn);
    const out = !!mine?.out;
    // who
    const whoName = el.querySelector('.who-name');
    whoName.textContent = round.phase === 'countdown' ? 'Get ready…' : round.phase === 'closed' ? 'Time\'s up!'
      : out ? 'You\'re out of hearts' : myTurn ? `Your turn, ${mine.name}` : turnPlayer ? `${turnPlayer.name} is answering…` : 'Waiting…';
    el.querySelector('.who').classList.toggle('mine-turn', myTurn);
    el.querySelector('.yt').hidden = !myTurn;
    // the order, round and round; who's next for me
    const order = round.order.map(id => st.players.find(p => p.playerId === id)).filter(Boolean);
    const list = el.querySelector('.order');
    list.replaceChildren(...order.flatMap((p, i) => [
      h('li', { class: `${p.playerId === turn ? 'now' : ''}${p.out || p.left ? ' gone' : ''}${p.playerId === st.you ? ' is-you' : ''}`,
        'aria-current': p.playerId === turn ? 'true' : null }, p.name,
        p.playerId === st.you ? h('span', { class: 'sr-only' }, ' (you)') : null,
        p.playerId === turn ? h('span', { class: 'sr-only' }, ' (answering)') : null,
        p.out ? h('span', { class: 'sr-only' }, ' (out)') : null),
      i < order.length - 1 ? h('li', { class: 'arr', 'aria-hidden': 'true' }, '▸') : h('li', { class: 'arr', 'aria-hidden': 'true' }, '↻'),
    ]));
    // the answer box: only on your turn
    const input = el.querySelector('#raidAnswer'), go = el.querySelector('.btn-go');
    const was = !input.disabled;
    input.disabled = !myTurn; go.disabled = !myTurn;
    input.placeholder = out ? 'You\'re watching from the fire' : myTurn ? 'Type your answer' : round.phase === 'countdown' ? 'The round is about to start' : nextFor(order, turn, st.you);
    if (myTurn && !was && !room.sending) {
      input.value = '';
      if (room.lastTurn !== `${round.roundId}:${round.turnNo}`) { Sfx.gate(); announce('Your turn'); }
      setTimeout(() => input.focus({ preventScroll: false }), 30);
    }
    room.lastTurn = `${round.roundId}:${round.turnNo}`;
    el.querySelector('.pass').hidden = !myTurn;
    // Out of hearts: no answer box, just the fire to watch.
    el.querySelector('form.answer').hidden = out;
    // score, hearts, your finds
    const roundPts = round.yours.reduce((a, x) => a + (x.points || 0), 0);
    el.querySelector('.score').replaceChildren('Depth ', h('b', {}, mine ? total(mine) : 0), ` · this round +${roundPts}`);
    el.querySelector('.my-hearts').replaceChildren(mine ? hearts(mine.lives, heartsOf(st), 13) : '');
    const finds = round.yours.filter(x => x.outcome === 'correct');
    el.querySelector('.mine-list').replaceChildren(...(finds.length ? finds.map(x => tierChip(x)) : [h('span', { class: 'small' }, 'None yet')]));
    if (out) el.querySelector('.feedback').replaceChildren(h('p', { class: 'spectate' }, 'You\'re watching from the fire. Your steps still count.'));
  }

  function nextFor(order, turn, you) {
    const alive = order.filter(p => !p.out && !p.left);
    const at = alive.findIndex(p => p.playerId === turn), mine = alive.findIndex(p => p.playerId === you);
    if (mine < 0) return 'Wait for your turn';
    const gap = (mine - at + alive.length) % alive.length;
    return gap === 1 ? 'You\'re next' : `${gap - 1} ${gap - 1 === 1 ? 'turn' : 'turns'} until yours`;
  }

  function tierChip(x) {
    const T = TIERS()[x.tier] || TIERS()[0];
    return h('span', { class: `chipt t-${T.id}`, html: Pix.icon(T.id) }, ` ${x.answer || ''} +${x.points}`);
  }

  async function send(input, err) {
    const r = room;
    const st = r.state, round = st.round;
    const v = input.value.trim();
    if (!v) { err.textContent = 'Type an answer first'; G.retrigger(input, 'shake'); return; }
    if (r.sending) return;
    r.sending = true;
    input.disabled = true;
    input.form.querySelector('.btn-go').disabled = true;
    try {
      const res = await O.raid.submit({ roomId: r.id, roundId: round.roundId, answer: v });
      if (room !== r) return;
      input.value = '';
      showResult(res.result, v);
      apply(res.state);
      // Everyone else is away or out: the turn comes straight back.
      if (room === r && !input.disabled) { input.value = ''; input.focus(); }
    } catch (e) {
      if (room !== r) return;
      err.textContent = message(e);
      // The box opens again with the answer still in it; the next check-in closes it if the
      // turn has moved on.
      input.disabled = false; input.form.querySelector('.btn-go').disabled = false;
    } finally {
      r.sending = false;
    }
  }

  // Only the player who answered sees this: their answer's verdict.
  function showResult(res, typed) {
    const fb = $('#screenRaidRound .feedback');
    const you = room.state.you;
    const T = TIERS();
    let card;
    if (res.outcome === 'correct' && res.tier != null) {
      const tier = T[res.tier];
      card = h('div', { class: `verdict-card t-${tier.id}` }, h('span', { class: `badge t-${tier.id}`, html: Pix.icon(tier.id) }, ` ${tier.name} +${res.points}`),
        h('span', { class: 'v-ans' }, res.answer || typed), res.points === 0 ? h('span', { class: 'small' }, 'round max reached') : h('span', { class: 'small' }, 'only you see this'));
      Sfx.correct(tier.id);
      Campfire.cheer(you);
      if (res.points) floatOver(you, `+${res.points}`, `t-${tier.id}`);
      if (res.tier === 3) G.flash();
    } else if (res.outcome === 'duplicate') {
      card = h('div', { class: 'verdict-card t-miss' }, h('span', { class: 'badge t-miss' }, 'Already found'), h('span', { class: 'v-ans' }, typed), h('span', { class: 'small' }, 'no heart lost'));
      Sfx.click();
    } else {
      card = h('div', { class: 'verdict-card t-miss bad' }, h('span', { class: 'badge t-miss', html: Pix.icon('miss') }, ' Not on the list'), h('span', { class: 'v-ans' }, typed),
        h('span', { class: 'small' }, res.lives == null ? 'no hearts to lose' : res.out ? 'out of hearts' : '−1 heart'));
      Sfx.wrong();
      G.retrigger($('#raidAnswer'), 'shake');
      if (res.lives != null) { Campfire.hurt(you, res.lives); floatOver(you, '−1 ♥', 'bad'); }
      if (res.out) G.toast('You\'re out of hearts. Watch the rest from the fire.');
    }
    fb.replaceChildren(card);
  }

  async function pass() {
    const r = room;
    if (!r || r.sending) return;
    r.sending = true;
    Sfx.click();
    try { apply((await O.raid.pass({ roomId: r.id, roundId: r.state.round.roundId })).state); } catch (e) { G.toast(message(e)); } finally { r.sending = false; }
  }

  // ---------- the reveal: everyone's answers at once ----------
  function renderReveal() {
    const st = room.state;
    const round = st.round;
    const el = $('#screenRaidReveal');
    campFrom(st, { active: null });
    $('#app').classList.add('raid-dim');
    const first = room.revealedRound !== round.roundId;
    if (!first) { if (el.hidden) G.show('screenRaidReveal'); updateRevealControls(el, st); return; }
    room.revealedRound = round.roundId;
    clearInterval(room.clock);
    Sfx.gong();
    // Everyone who scored this round jumps for joy.
    for (const x of st.results || []) if (x.points + (x.bonus || 0) > 0) Campfire.cheer(x.playerId);
    const mineNow = (st.results || []).find(x => x.playerId === st.you);
    announce(`Time's up. ${mineNow ? `You scored ${mineNow.points + (mineNow.bonus || 0)} this round` : 'Results are in'}`);
    const T = TIERS();
    const seats = seatsOf(st);
    const rows = (st.results || []).map((x, i) => {
      const p = st.players.find(q => q.playerId === x.playerId) || {};
      const cards = x.answers.length ? x.answers.map((a, k) => {
        const ok = a.outcome === 'correct' && a.tier != null;
        return h('span', { class: `rcard ${ok ? `t-${T[a.tier].id}` : 't-miss'}`, style: `--k:${k}` },
          ok ? '' : '✕ ', a.answer || '…', ok ? ` +${a.points}` : '', a.loneFind ? h('b', { class: 'lone-star', title: 'Lone Find' }, ' ★') : null);
      }) : [h('span', { class: 'small' }, p.out && p.eliminatedRound < round.position ? 'watching from the fire' : 'no answers')];
      return h('li', { class: `rv${x.playerId === st.you ? ' is-you' : ''}`, style: `--i:${i}` },
        h('div', { class: 'rv-top' }, heroSvg(p.hero, { seat: seats.get(x.playerId) }), h('b', {}, x.name), p.lives !== undefined ? hearts(p.lives, heartsOf(st), 9) : null,
          x.bonus ? h('span', { class: 'lone-tag' }, `Lone Find +${x.bonus}`) : null, h('span', { class: 'rv-pts' }, `+${x.points}`)),
        h('div', { class: 'rcards' }, cards),
        p.eliminatedRound === round.position ? h('span', { class: 'small out-note' }, 'out of hearts this round') : null);
    });
    const standings = [...present(st)].sort((a, b) => total(b) - total(a));
    const last = round.position >= round.of || endsEarly(st);
    el.replaceChildren(
      h('div', { class: 'raidbar' }, h('div', { class: 'rb-left' }, h('span', { class: 'raid-title tiny' }, 'RAID'), h('span', { class: 'round-pill' }, `Round ${round.position} / ${round.of} · results`)),
        h('span', { class: 'small', style: 'color:var(--amber-hi)' }, 'Time\'s up')),
      h('div', { class: 'tablet q small' }, h('p', { class: 'prompt' }, round.text)),
      h('ol', { class: 'reveal-list' }, rows),
      h('ol', { class: 'standings', 'aria-label': 'Standings' }, standings.map(p => h('li', { class: `${p.playerId === st.you ? 'is-you' : ''}${p.out ? ' out' : ''}` },
        h('span', {}, p.name), h('b', {}, total(p))))),
      h('div', { class: 'next' }, h('span', { class: 'field-l next-label' }, last ? 'Deep Vault in' : 'Next round in'), h('b', { class: 'next-count' }, ''),
        h('div', { class: 'drain', 'aria-hidden': 'true' }, h('i')),
        h('button', { class: 'btn btn-quiet btn-small cont', type: 'button', hidden: !isHost(st), onclick: e => {
          const btn = e.currentTarget;
          btn.disabled = true; Sfx.click();
          O.raid.continue(room.id).then(res => apply(res.state)).catch(x => { btn.disabled = false; G.toast(message(x)); });
        } }, 'Continue')),
      h('p', { class: 'raid-offline', hidden: true }, 'Reconnecting…'),
    );
    G.show('screenRaidReveal');
    const revealed = Date.parse(round.revealedAt);
    const span = (st.rules.revealSeconds || 12) * 1000;
    const count = el.querySelector('.next-count'), bar = el.querySelector('.drain i');
    room.clock = setInterval(() => {
      const left = Math.max(0, revealed + span - serverNow());
      count.textContent = Math.ceil(left / 1000);
      bar.style.width = `${Math.min(100, (left / span) * 100)}%`;
    }, 100);
    const mine = (st.results || []).find(x => x.playerId === st.you);
    if (mine?.bonus) setTimeout(() => floatOver(st.you, `Lone Find +${mine.bonus}`, 't-relic'), 600);
  }

  // Whether the server will end the Raid after this reveal (engine/raid.js earlyEnd): nobody
  // left with a heart, or, with limited hearts, one adventurer left standing.
  function endsEarly(st) {
    const alive = present(st).filter(p => !p.out);
    return !alive.length || (!st.rules.unlimited && alive.length === 1 && st.players.some(p => p.out));
  }

  function updateRevealControls(el, st) {
    const c = el.querySelector('.cont');
    if (c) c.hidden = !isHost(st);
  }

  // ---------- the Deep Vault ----------
  function renderFinal() {
    const st = room.state;
    const el = $('#screenRaidFinal');
    clearInterval(room.clock);
    $('#app').classList.remove('raid-dim');
    campFrom(st, { mode: 'vault' });
    const T = TIERS();
    const seats = seatsOf(st);
    const ranked = [...st.players].sort((a, b) => total(b) - total(a) || a.name.localeCompare(b.name));
    const f = st.final || {};
    const lead = ranked[0];
    const standing = st.ended === 'last_standing' ? st.players.find(p => !p.out && !p.left) : null;
    const best = ranked.map(p => ({ p, s: f[p.playerId] })).filter(x => x.s?.bestAnswer)
      .sort((a, b) => (b.s.bestTier ?? -1) - (a.s.bestTier ?? -1))[0];
    const place = ranked.findIndex(p => p.playerId === st.you) + 1;
    const you = me();
    const goAgain = e => {
      const btn = e.currentTarget;
      const old = room;
      if (!old || old.goingAgain) return; // one request at a time
      old.goingAgain = true;
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      Sfx.click();
      O.raid.again(old.id).then(res => {
        if (room === old) { forget(); enter(res.state); return; }
        // Left the Raid while waiting: give the new seat back instead of pulling them in (unless
        // they have since gone into that same room some other way).
        if (room?.id !== res.roomId) O.raid.leave(res.roomId).catch(() => {});
      }).catch(x => {
        old.goingAgain = false;
        btn.disabled = false;
        G.toast(message(x));
      }).finally(() => btn.removeAttribute('aria-busy'));
    };
    el.replaceChildren(...[
      h('p', { class: 'eyebrow' }, `The Deep Vault · Raid ${st.code}`),
      h('h2', { class: 'final-title' }, standing ? (standing.playerId === st.you ? 'You\'re the last adventurer standing!' : `${standing.name} is the last adventurer standing`)
        : lead ? (lead.playerId === st.you ? 'You lead the descent!' : `${lead.name} leads the descent`) : 'The Raid is over'),
      h('div', { class: 'table-wrap' }, h('table', { class: 'final-table' },
        h('caption', {}, `Final table · ${st.round ? st.round.position : 0} of ${st.rules.rounds ?? 7} rounds`),
        h('thead', {}, h('tr', {}, ...['#', 'Adventurer', 'Depth', 'Finds', 'Best', 'Lone', 'Hearts'].map((c, i) => h('th', { scope: 'col', class: [2, 3, 5].includes(i) ? 'num' : '' }, c)))),
        h('tbody', {}, ranked.map((p, i) => {
          const s = f[p.playerId] || {};
          const bt = s.bestTier != null ? T[s.bestTier] : null;
          return h('tr', { class: `${p.playerId === st.you ? 'is-you' : ''}${p.left ? ' left' : ''}` },
            h('td', { class: `rank r${i + 1}` }, i + 1),
            h('td', { class: 'who-cell' }, heroSvg(p.hero, { size: 20, seat: seats.get(p.playerId), bust: true }), ' ', p.name),
            h('td', { class: 'num tot' }, total(p)),
            h('td', { class: 'num' }, s.finds || 0),
            h('td', { class: 'best' }, bt ? h('span', { class: `t-${bt.id}` }, bt.name) : '–', s.bestAnswer ? h('small', {}, s.bestAnswer) : null),
            h('td', { class: 'num lone' }, s.loneFinds || 0),
            h('td', {}, p.left ? h('small', { class: 'muted' }, 'left') : hearts(p.lives, heartsOf(st), 8),
              p.eliminatedRound ? h('small', { class: 'muted' }, ` out R${p.eliminatedRound}`) : null));
        })))),
      best ? h('p', { class: 'deepest' }, 'Deepest find: ', h('b', {}, best.s.bestAnswer), ` (${T[best.s.bestTier].name}) by ${best.p.name}`) : null,
      h('div', { class: 'menu menu-row' },
        h('button', { class: 'btn btn-main', type: 'button', onclick: goAgain }, h('span', { class: 'btn-label' }, 'Raid again')),
        h('button', { class: 'btn btn-raid', type: 'button', onclick: () => { Sfx.click(); forget(); open(); } }, h('span', { class: 'btn-label' }, 'New Raid')),
        h('button', { class: 'btn', type: 'button', onclick: () => share(`Delve Raid: ${place ? `I came ${ordinal(place)} of ${st.players.length}` : 'finished'} at ${you ? total(you) : 0} steps deep`, `${location.origin}${location.pathname}`) }, h('span', { class: 'btn-label' }, 'Share result')),
        h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => { Sfx.click(); G.goHome(); } }, h('span', { class: 'btn-label' }, 'Return home'))),
      h('p', { class: 'small hint new-fire', hidden: true }),
    ].filter(Boolean));
    showNewFire();
    if (el.hidden) G.show('screenRaidFinal');
    if (!room.finalShown) {
      room.finalShown = true;
      Sfx.finish();
      if (place === 1) G.flash();
      announce(`The Raid is over. ${el.querySelector('.final-title').textContent}. You came ${ordinal(place)} of ${st.players.length}`);
    }
  }
  // Someone pressed Raid again: their new room, which Raid again now joins.
  function showNewFire() {
    const p = $('#screenRaidFinal .new-fire'), next = room?.state?.next;
    if (!p || !next || !p.hidden) return;
    p.textContent = `${next.by || 'Someone'} has lit a new fire: room ${next.code}. Raid again to join them.`;
    p.hidden = false;
    announce(p.textContent);
  }
  const ordinal = n => n + (['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) ? 0 : Math.min(n % 10, 4) % 4] || 'th');

  // ---------- leaving ----------
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !room || $('#dlgLeave').open) return;
    if (!$('#screenRaidRound').hidden || !$('#screenRaidReveal').hidden || !$('#screenRaidLobby').hidden) { e.preventDefault(); G.leaveDialog('raid'); }
  });

  window.DelveRaid = {
    open,
    // Going back to the entrance stops following the room (and leaves it unless it has finished),
    // and puts the dungeon back.
    close() { if (room) forget({ leave: !room.finished }); stageOff(); },
  };

  // A shared link (?raid=CODE) opens the Raid entrance with the code filled in.
  const linked = new URLSearchParams(location.search).get('raid');
  if (linked && /^[A-Za-z]{4}$/.test(linked)) setTimeout(() => open({ code: linked }), 0);
})();
