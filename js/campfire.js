// The Raid's shared world: a ruined courtyard at night, every player's hero gathered around one
// campfire. It stays on screen for the whole Raid: the lobby, every turn, every reveal. Only the
// spotlight (whose turn it is), the hearts and small effects change. After the last round it
// becomes the Deep Vault, with a podium for the top three.
//
// Drawn like the dungeon (js/scene.js): a small canvas scaled up by whole pixels, so the art
// stays crisp. The courtyard is drawn once per size into a cached layer; the fire, embers,
// idle heroes and the gliding spotlight are drawn over it each frame. Nameplates and hearts are
// HTML laid over the canvas, so they stay sharp and readable by screen readers.
const Campfire = (() => {
  'use strict';

  const HEROES = {
    knight: [[3,0,6,2,'#8d8a99'],[2,2,8,2,'#8d8a99'],[4,2,4,1,'#b7b4c4'],[3,4,6,3,'#e0b48a'],[4,5,1,1,'#2a1a14'],[7,5,1,1,'#2a1a14'],
      [2,7,8,5,'#3f6fb0'],[3,8,6,1,'#5a8ad0'],[5,7,2,5,'#f2c230'],[10,4,2,2,'#f2a93b'],[10,6,1,6,'#c9d0da'],
      [0,7,2,4,'#7a6a5a'],[3,12,2,4,'#5b4433'],[7,12,2,4,'#5b4433']],
    ranger: [[2,0,8,4,'#3f7a3a'],[3,1,6,1,'#5c9a50'],[3,4,6,3,'#c99a72'],[4,5,1,1,'#2a1a14'],[7,5,1,1,'#2a1a14'],
      [2,7,8,5,'#5c8f3e'],[2,9,8,1,'#7a5530'],[0,3,1,10,'#9a6a3a'],[1,3,1,1,'#9a6a3a'],[1,12,1,1,'#9a6a3a'],
      [10,5,2,6,'#7a5530'],[10,4,1,1,'#e8e0d0'],[3,12,2,4,'#4a3a2a'],[7,12,2,4,'#4a3a2a']],
    mage: [[5,0,2,1,'#7b5cc4'],[4,1,4,2,'#7b5cc4'],[2,3,8,1,'#7b5cc4'],[3,4,6,3,'#e9c39c'],[4,5,1,1,'#2a1a14'],[7,5,1,1,'#2a1a14'],
      [2,7,8,7,'#5b3fa0'],[5,7,2,7,'#7b5cc4'],[11,2,1,12,'#8a6d52'],[10,1,3,2,'#33d6c4'],[3,14,6,2,'#3b2a6a']],
    rogue: [[2,0,8,4,'#2e2a38'],[3,4,6,3,'#d2a27a'],[3,5,6,1,'#1a1620'],[4,5,1,1,'#e8e0d0'],[7,5,1,1,'#e8e0d0'],
      [2,7,8,1,'#b33a3a'],[2,8,8,4,'#3a3346'],[10,9,2,1,'#c9d0da'],[0,8,2,1,'#c9d0da'],[3,12,2,4,'#2a2433'],[7,12,2,4,'#2a2433']],
    dwarf: [[1,1,2,2,'#e8e0d0'],[9,1,2,2,'#e8e0d0'],[3,2,6,2,'#8d8a99'],[3,4,6,2,'#e0b48a'],[4,4,1,1,'#2a1a14'],[7,4,1,1,'#2a1a14'],
      [2,6,8,4,'#c8642a'],[3,10,6,1,'#c8642a'],[1,8,10,5,'#6b4a2e'],[2,10,8,1,'#f2c230'],[11,5,1,8,'#8a6d52'],[10,4,2,2,'#c9d0da'],
      [2,13,3,3,'#3a2a20'],[7,13,3,3,'#3a2a20']],
  };
  const LABELS = { knight: 'Knight', ranger: 'Archer', mage: 'Mage', rogue: 'Rogue', dwarf: 'Dwarf' };

  let cv, ctx, over, bg;
  let W = 140, H = 110, S = 3, offX = 0, offY = 0;
  let running = false, raf = 0, last = 0, t = 0, rm = false, built = '';
  let mode = 'camp'; // 'camp' | 'vault'
  let players = [], active = null, you = null, unlimited = false, podium = [];
  let spot = null; // { x, y, tx, ty }
  const shakes = new Map(); // playerId -> seconds left
  let embers = [];
  let sprites = {}, greys = {};

  // ---------- sprites ----------
  function sprite(rects, grey) {
    const c = document.createElement('canvas');
    c.width = 12; c.height = 16;
    const g = c.getContext('2d');
    for (const [x, y, w, h, col] of rects) {
      if (grey) {
        const n = parseInt(col.slice(1), 16), l = Math.round(((n >> 16) * 0.3 + ((n >> 8) & 255) * 0.59 + (n & 255) * 0.11) * 0.62);
        g.fillStyle = `rgb(${l},${l},${l + 8})`;
      } else g.fillStyle = col;
      g.fillRect(x, y, w, h);
    }
    return c;
  }
  function makeSprites() {
    for (const [id, rects] of Object.entries(HEROES)) { sprites[id] = sprite(rects, false); greys[id] = sprite(rects, true); }
  }

  // ---------- seeded randomness, so the courtyard looks the same every time ----------
  function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x ^= x + Math.imul(x ^ (x >>> 7), 61 | x); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }

  // ---------- layout ----------
  const fire = () => ({ x: Math.round(W / 2), y: Math.round(H * 0.68) });
  // A balanced ring; four players follow the classic table: top, left, right, bottom.
  function ring(n) {
    const f = fire(), rx = W * 0.33, ry = H * 0.2;
    const angles = n === 4 ? [-90, 180, 0, 90] : Array.from({ length: n }, (_, i) => -90 + (i * 360) / n);
    return angles.map(a => ({ x: Math.round(f.x + rx * Math.cos(a * Math.PI / 180)), y: Math.round(f.y + ry * Math.sin(a * Math.PI / 180)) }));
  }
  function places() {
    if (mode === 'vault') {
      const f = fire(), base = H - 18;
      // players come sorted by rank: the top three on the podium, the rest at the sides
      const top = [{ x: f.x, y: base - 28 }, { x: f.x - 24, y: base - 20 }, { x: f.x + 24, y: base - 14 }];
      const sides = [0.06, 0.94, 0.16, 0.84, 0.26];
      return players.map((p, i) => i < 3 ? top[i] : { x: Math.round(W * sides[(i - 3) % sides.length]), y: base });
    }
    return ring(players.length);
  }

  function resize() {
    const r = cv.parentElement.getBoundingClientRect();
    if (!r.width || !r.height) return;
    S = Math.max(2, Math.round(Math.min(r.width / 140, r.height / 108)));
    W = Math.ceil(r.width / S); H = Math.ceil(r.height / S);
    cv.width = W; cv.height = H;
    cv.style.width = W * S + 'px'; cv.style.height = H * S + 'px';
    offX = (r.width - W * S) / 2; offY = 0;
    ctx.imageSmoothingEnabled = false;
    built = '';
    buildBg();
    layoutOverlay();
  }

  // ---------- the courtyard (drawn once per size and mode) ----------
  function buildBg() {
    const key = `${mode}:${W}x${H}`;
    if (built === key) return;
    built = key;
    bg = document.createElement('canvas');
    bg.width = W; bg.height = H;
    const g = bg.getContext('2d');
    const r = (x, y, w, h, c) => { if (w > 0 && h > 0) { g.fillStyle = c; g.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h)); } };
    if (mode === 'vault') return drawVault(g, r);
    const rand = rng(7);
    const f = fire(), yh = Math.round(H * 0.38);
    const bands = ['#0b0816', '#100b1e', '#150f27', '#1b1431', '#22193c', '#2a1e46', '#33244f'];
    const bh = Math.ceil((yh + 4) / bands.length);
    bands.forEach((c, i) => r(0, i * bh, W, bh, c));
    for (let k = 0; k < (W * H) / 260; k++) r(Math.floor(rand() * W), Math.floor(rand() * Math.max(1, yh - 6)), 1, 1, ['#c9bfe6', '#8f86b0', '#fff3d6'][Math.floor(rand() * 3)]);
    const mx = Math.round(W * 0.84), my = Math.round(H * 0.1), mr = Math.max(4, Math.round(W / 32));
    for (let dy = -mr; dy <= mr; dy++) { const sp = Math.floor(Math.sqrt(mr * mr - dy * dy)); r(mx - sp, my + dy, sp * 2 + 1, 1, '#e8dfc0'); }
    r(mx - 1, my - 1, 2, 2, '#cfc39f'); r(mx + 2, my + 1, 1, 1, '#cfc39f');
    for (let x = -3; x < W;) {
      const h = 7 + Math.floor(rand() * 9), w = 5 + Math.floor(rand() * 4);
      for (let k = 0; k < h; k++) { const half = Math.round((k / h) * w / 2); r(x + Math.floor(w / 2) - half, yh - h + k, half * 2 + 1, 1, '#120d1c'); }
      x += 4 + Math.floor(rand() * 4);
    }
    const wt = yh - 5, wb = yh + 10;
    r(0, wt, W, wb - wt, '#2b2338');
    for (let cx = 0; cx < W; cx += 8) { r(cx, wt - 3, 5, 3, '#2b2338'); r(cx, wt - 3, 5, 1, '#3d3450'); }
    let row = 0;
    for (let yy = wt + 3; yy < wb; yy += 3, row++) {
      r(0, yy, W, 1, '#1c1626');
      for (let bx = (row % 2) * 4; bx < W; bx += 8) r(bx, Math.max(wt, yy - 3), 1, 3, '#1c1626');
    }
    for (const gx of [Math.round(W * 0.12), Math.round(W * 0.66)]) r(gx, wt - 3, 3, 4, '#22193c');
    for (const bx of [Math.round(W * 0.27), Math.round(W * 0.73) - 6]) {
      r(bx - 1, wt - 1, 8, 1, '#6b5340'); r(bx, wt, 6, 11, '#5b2a6e'); r(bx, wt, 6, 1, '#7a3a8e');
      r(bx + 2, wt + 3, 2, 3, '#f2c230'); r(bx + 1, wt + 4, 4, 1, '#f2c230');
      for (let k = 0; k < 6; k += 2) r(bx + k, wt + 11, 1, 1, '#5b2a6e');
    }
    const aw = 24, at = yh - 15, ax = Math.round(f.x - aw / 2);
    r(ax - 3, at + 3, aw + 6, wb - at - 3, '#4a4356'); r(ax - 1, at + 1, aw + 2, 2, '#5e566c');
    for (let k = 0; k < 4; k++) r(ax + k, at - 2 + (3 - k), aw - 2 * k, 1, '#5e566c');
    r(ax - 3, at + 3, aw + 6, 1, '#6e6680');
    r(ax + 3, at + 5, aw - 6, wb - at - 5, '#050308'); r(ax + 4, at + 6, aw - 8, wb - at - 7, '#140c22');
    for (let gx = ax + 4; gx < ax + aw - 4; gx += 3) r(gx, at + 5, 1, 8, '#3a3346');
    r(ax + 3, at + 12, aw - 6, 1, '#3a3346');
    for (const tx of [ax - 7, ax + aw + 6]) { r(tx, yh - 4, 2, 5, '#6b5340'); r(tx - 1, yh - 4, 4, 1, '#8a6d52'); }
    for (const [px, top] of [[Math.round(W * 0.03), wt - 8], [Math.round(W * 0.92) - 4, wt - 4]]) {
      const ph = H * 0.5;
      r(px, top, 8, ph, '#3d3450'); r(px, top, 2, ph, '#4f4566'); r(px + 6, top, 2, ph, '#2a2338');
      r(px - 1, top, 10, 2, '#5e566c'); r(px + 2, top - 2, 3, 2, '#3d3450');
      for (let yy = top + 6; yy < top + ph; yy += 6) r(px, yy, 8, 1, '#2a2338');
    }
    r(0, wb, W, H - wb, '#1a1422');
    for (let gx = 0; gx < W; gx += 3) if (rand() < 0.6) r(gx, wb + Math.floor(rand() * 3), 1, 2, '#2e3b2a');
    const rx = W * 0.47, ry = H * 0.26;
    for (let yy = Math.round(f.y - ry); yy <= Math.round(f.y + ry); yy++) {
      const dy = (yy - f.y) / ry;
      if (Math.abs(dy) > 1) continue;
      const span = rx * Math.sqrt(1 - dy * dy), x0 = Math.round(f.x - span), x1 = Math.round(f.x + span), rw = Math.floor(yy / 3);
      r(x0, yy, x1 - x0, 1, rw % 2 ? '#3a3344' : '#352f40');
      if (yy % 3 === 0) r(x0, yy, x1 - x0, 1, '#241e2e');
      else for (let bx = x0 - (x0 % 6) + (rw % 2) * 3; bx < x1; bx += 6) if (bx >= x0) r(bx, yy, 1, 1, '#241e2e');
    }
    const barrel = (bx, by) => { r(bx, by - 8, 7, 8, '#6b4a2e'); r(bx + 1, by - 9, 5, 1, '#6b4a2e'); r(bx, by - 7, 7, 1, '#8a8296'); r(bx, by - 3, 7, 1, '#8a8296'); r(bx + 1, by - 8, 1, 7, '#8a6340'); };
    const crate = (bx, by, s = 8) => { r(bx, by - s, s, s, '#7a5530'); r(bx, by - s, s, 1, '#9a7040'); r(bx, by - 1, s, 1, '#4a3220'); r(bx, by - s, 1, s, '#4a3220'); r(bx + s - 1, by - s, 1, s, '#4a3220'); for (let k = 1; k < s - 1; k++) r(bx + k, by - s + k, 1, 1, '#4a3220'); };
    const bench = (bx, by, w) => { r(bx, by - 3, w, 2, '#8a6340'); r(bx, by - 3, w, 1, '#a57a4a'); r(bx + 1, by - 1, 1, 2, '#4a3220'); r(bx + w - 2, by - 1, 1, 2, '#4a3220'); };
    barrel(W * 0.02, H * 0.95); barrel(W * 0.075, H * 0.99); crate(W * 0.9, H * 0.97); crate(W * 0.86, H * 0.99, 6);
    bench(W * 0.05, H * 0.6, W * 0.1); bench(W * 0.85, H * 0.6, W * 0.1);
  }

  function drawVault(g, r) {
    const rand = rng(3), f = fire();
    const bands = ['#0c0918', '#120c24', '#191030', '#1f143c', '#261848'];
    const bh = Math.ceil(H / bands.length);
    bands.forEach((c, i) => r(0, i * bh, W, bh, c));
    for (let ax = 4; ax < W; ax += 30) {
      r(ax, 6, 22, H, '#1a1230'); r(ax, 6, 22, 2, '#3a2a60');
      for (let k = 0; k < 6; k++) r(ax + k, 8 + 5 - k, 22 - 2 * k, 1, '#2a1d4a');
    }
    for (const cx of [8, 26, W - 30, W - 12, f.x - 40, f.x + 36]) {
      const h = 8 + Math.floor(rand() * 7);
      for (let k = 0; k < h; k++) { const half = Math.max(0, Math.round((1 - k / h) * 3)); r(cx - half, H - 24 - k, half * 2 + 1, 1, k % 3 ? '#33d6c4' : '#b8f5ee'); }
    }
    for (let k = 0; k < 40; k++) r(f.x - 50 + Math.floor(rand() * 100), H - 22 + Math.floor(rand() * 6), 2, 1, ['#f2c230', '#ffd27a', '#c99a20'][Math.floor(rand() * 3)]);
    r(0, H - 16, W, 16, '#140e26');
    const base = H - 18;
    for (const [bx, h, edge, fill] of [[f.x - 31, 22, '#c9d0da', '#2a2e36'], [f.x - 7, 30, '#f2c230', '#3a2c08'], [f.x + 17, 16, '#d07a3e', '#3a2216']]) {
      r(bx, base - h + 2, 14, h, fill); r(bx, base - h + 2, 14, 2, edge);
    }
  }

  // ---------- each frame ----------
  function drawHero(p, i, at, dt) {
    const isActive = mode === 'camp' && p.playerId === active;
    const id = Object.prototype.hasOwnProperty.call(HEROES, p.hero) ? p.hero : 'knight';
    const img = p.out ? greys[id] : sprites[id];
    let bob = 0;
    if (!rm && !p.out) bob = Math.floor((t * (isActive ? 3.3 : 1.6) + i * 0.37) % 2);
    let dx = 0;
    const sh = shakes.get(p.playerId);
    if (sh > 0) { dx = Math.round(Math.sin(t * 60) * 2); shakes.set(p.playerId, sh - dt); }
    ctx.fillStyle = '#0a0710'; ctx.fillRect(at.x - 5, at.y - 1, 10, 2);
    const flip = mode === 'camp' && at.x > fire().x + 1;
    const x = at.x - 6 + dx, y = at.y - 16 - bob;
    if (flip) { ctx.save(); ctx.translate(x + 12, y); ctx.scale(-1, 1); ctx.drawImage(img, 0, 0); ctx.restore(); }
    else ctx.drawImage(img, x, y);
  }

  function drawFire(f) {
    const a = rm || Math.floor(t / 0.18) % 2 === 0;
    for (let k = -9; k <= 9; k += 3) { ctx.fillStyle = k % 2 ? '#6e6680' : '#4a4356'; ctx.fillRect(f.x + k - 1, Math.round(f.y + 2 - Math.abs(k) / 4), 3, 2); }
    const rr = (x, y, w, h, c) => { ctx.fillStyle = c; ctx.fillRect(f.x + x, f.y + y, w, h); };
    rr(-6, -1, 12, 2, '#6b4a2e'); rr(-4, -2, 8, 1, '#8a6340'); rr(-5, 0, 10, 1, '#4a3220');
    if (a) {
      rr(-4, -9, 8, 8, '#e8602a'); rr(-3, -13, 6, 4, '#e8602a'); rr(-1, -16, 2, 3, '#e8602a');
      rr(-3, -8, 6, 7, '#f2a93b'); rr(-2, -11, 4, 3, '#f2a93b'); rr(-1, -6, 3, 5, '#ffe38a'); rr(0, -8, 1, 2, '#fff3c4');
    } else {
      rr(-5, -8, 9, 7, '#e8602a'); rr(-2, -14, 5, 6, '#e8602a'); rr(1, -17, 2, 3, '#e8602a');
      rr(-3, -9, 6, 8, '#f2a93b'); rr(-1, -12, 3, 3, '#f2a93b'); rr(-2, -6, 3, 5, '#ffe38a'); rr(-1, -7, 1, 1, '#fff3c4');
    }
  }

  function render(dt) {
    ctx.drawImage(bg, 0, 0);
    const f = fire(), at = places();
    if (mode === 'camp') {
      // torches by the gate
      const yh = Math.round(H * 0.38), ax = Math.round(f.x - 12);
      for (const tx of [ax - 7, ax + 30]) {
        const on = rm || Math.floor(t / 0.15 + tx) % 2;
        ctx.fillStyle = on ? '#f2a93b' : '#e8802a'; ctx.fillRect(tx - 1, yh - 8, 4, 4);
        ctx.fillStyle = '#ffd27a'; ctx.fillRect(tx, yh - 10 + (on ? 0 : 1), 2, 3);
      }
    }
    // spotlight glides between heroes
    const ai = players.findIndex(p => p.playerId === active);
    if (mode === 'camp' && ai >= 0 && at[ai]) {
      const target = at[ai];
      if (!spot || rm) spot = { x: target.x, y: target.y };
      else { const k = Math.min(1, dt * 9); spot.x += (target.x - spot.x) * k; spot.y += (target.y - spot.y) * k; }
      const sx = Math.round(spot.x), sy = Math.round(spot.y);
      const glow = ctx.createRadialGradient(sx, sy - 9, 1, sx, sy - 9, 18);
      glow.addColorStop(0, 'rgba(255,210,122,0.5)'); glow.addColorStop(1, 'rgba(255,210,122,0)');
      ctx.fillStyle = glow; ctx.fillRect(sx - 20, sy - 30, 40, 36);
      for (let k = -7; k <= 7; k++) {
        const dy = Math.round(2.2 * Math.sqrt(Math.max(0, 1 - (k / 7.5) ** 2)));
        ctx.fillStyle = '#ffd27a'; ctx.fillRect(sx + k, sy - dy, 1, 1);
        ctx.fillStyle = '#f2a93b'; ctx.fillRect(sx + k, sy + dy - 1, 1, 1);
      }
    } else spot = null;
    // heroes and the fire, back to front
    const order = players.map((p, i) => ({ y: at[i]?.y ?? 0, i })).sort((a, b) => a.y - b.y);
    let fireDrawn = mode !== 'camp';
    for (const { y, i } of order) {
      if (!fireDrawn && y > f.y) { drawFire(f); fireDrawn = true; }
      if (at[i]) drawHero(players[i], i, at[i], dt);
    }
    if (!fireDrawn) drawFire(f);
    // embers
    if (!rm) {
      if (embers.length < 14 && Math.random() < dt * 8) embers.push({ x: f.x + Math.round((Math.random() - 0.5) * 10), y: f.y - 14, v: 8 + Math.random() * 6, life: 0, max: 1.6 + Math.random() });
      ctx.fillStyle = mode === 'vault' ? '#33d6c4' : '#ffb347';
      embers = embers.filter(e => (e.life += dt) < e.max);
      for (const e of embers) ctx.fillRect(Math.round(e.x + Math.sin(e.life * 3) * 2), Math.round(e.y - e.life * e.v), 1, 1);
    }
    // warm light from the fire, darkness at the edges
    const flick = rm ? 1 : 0.92 + 0.08 * (Math.floor(t / 0.25) % 2);
    const lg = ctx.createRadialGradient(f.x, f.y, 2, f.x, f.y, Math.max(W, H) * 0.62);
    const warm = mode === 'vault' ? '255,210,122' : '255,179,71';
    lg.addColorStop(0, `rgba(${warm},${0.42 * flick})`); lg.addColorStop(0.35, `rgba(${warm},${0.16 * flick})`); lg.addColorStop(0.75, `rgba(${warm},0)`);
    ctx.fillStyle = lg; ctx.fillRect(0, 0, W, H);
    const dk = ctx.createRadialGradient(W / 2, H * 0.62, Math.min(W, H) * 0.3, W / 2, H * 0.62, Math.max(W, H) * 0.75);
    dk.addColorStop(0, 'rgba(7,5,11,0)'); dk.addColorStop(1, 'rgba(7,5,11,0.78)');
    ctx.fillStyle = dk; ctx.fillRect(0, 0, W, H);
  }

  function loop(now) {
    raf = 0;
    if (!running || document.hidden) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now; t += dt;
    render(dt);
    raf = requestAnimationFrame(loop);
  }

  // ---------- nameplates ----------
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function heartSvg(full, size, broken) {
    const fill = full ? '#ff6f91' : '#4b4160';
    const crack = broken ? '<rect x="3" y="1" width="1" height="2" fill="#1b1624"/><rect x="2" y="3" width="1" height="1" fill="#1b1624"/>' : '';
    return `<svg viewBox="0 0 7 6" width="${size}" height="${Math.round(size * 6 / 7)}" shape-rendering="crispEdges" aria-hidden="true"><g fill="${fill}"><rect x="1" y="0" width="2" height="1"/><rect x="4" y="0" width="2" height="1"/><rect x="0" y="1" width="7" height="2"/><rect x="1" y="3" width="5" height="1"/><rect x="2" y="4" width="3" height="1"/><rect x="3" y="5" width="1" height="1"/></g>${crack}</svg>`;
  }
  // Hearts as markup (our own; numbers only). of = 0: unlimited.
  function heartsHtml(left, of, size = 9, broken = -1) {
    if (!of || left == null) return `<span class="hearts" aria-label="unlimited hearts">${heartSvg(true, size)}<b class="inf" aria-hidden="true">&#8734;</b></span>`;
    let out = '';
    for (let i = 0; i < of; i++) out += heartSvg(i < left, size, i === broken);
    return `<span class="hearts" aria-label="${left} of ${of} hearts">${out}</span>`;
  }

  let broken = new Map(); // playerId -> heart index cracking just now
  function layoutOverlay() {
    if (!over) return;
    const at = places(), f = fire(), many = players.length > 6;
    const big = S >= 5;
    over.innerHTML = '';
    over.classList.toggle('big', big);
    players.forEach((p, i) => {
      const pos = at[i];
      if (!pos) return;
      const isActive = mode === 'camp' && p.playerId === active;
      const back = mode === 'camp' && pos.y < f.y - 2;
      const x = offX + pos.x * S;
      const plate = document.createElement('div');
      plate.className = `plate${isActive ? ' active' : ''}${p.out ? ' out' : ''}${back ? ' up' : ''}${p.playerId === you ? ' is-you' : ''}${p.connected === false && !p.out ? ' away' : ''}`;
      plate.style.left = x + 'px';
      plate.style.top = (back ? (pos.y - 17) * S - 2 : (pos.y + 1) * S) + offY + 'px';
      if (mode === 'vault' && i < 3) plate.style.top = (pos.y - 17) * S - 2 + offY + 'px', plate.classList.add('up');
      const of = unlimited ? 0 : p.of;
      const status = p.out ? 'eliminated' : isActive ? 'taking their turn' : p.connected === false ? 'reconnecting' : 'waiting';
      plate.setAttribute('aria-label', `${p.name}, ${status}`);
      // Out of hearts: the plate says so itself, so with eight players no badge lands on a neighbour.
      const below = mode !== 'camp' ? '' : p.out ? '<small class="elim-tag">ELIMINATED</small>'
        : heartsHtml(p.lives, of, big ? 14 : many ? 7 : 9, broken.get(p.playerId) ?? -1);
      plate.innerHTML = `<b>${esc(p.name)}</b>${below}`;
      over.appendChild(plate);
      if (isActive && !p.out) {
        const b = document.createElement('span');
        b.className = `turnbadge${back ? ' up' : ''}`;
        b.textContent = p.playerId === you ? 'YOUR TURN' : 'THEIR TURN';
        b.style.left = x + 'px';
        b.style.top = (back ? (pos.y - 17) * S - (big ? 44 : 30) : (pos.y + 1) * S + (big ? 46 : 32)) + offY + 'px';
        if (mode === 'camp') over.appendChild(b);
      }
    });
  }

  // ---------- public ----------
  function init(canvas, overlay) {
    cv = canvas; over = overlay;
    ctx = cv.getContext('2d');
    makeSprites();
    new ResizeObserver(() => { if (running) resize(); }).observe(cv.parentElement);
    document.addEventListener('visibilitychange', () => {
      if (running && !document.hidden && !raf) { last = performance.now(); raf = requestAnimationFrame(loop); }
    });
  }

  function start() {
    if (running) return;
    running = true;
    resize();
    last = performance.now();
    raf = requestAnimationFrame(loop);
  }
  function stop() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (over) over.innerHTML = '';
  }

  // players: [{ playerId, name, hero, lives, of, out, connected }]; active: whose turn.
  function set(next) {
    const before = JSON.stringify([mode, players.map(p => [p.playerId, p.name, p.hero, p.lives, p.out, p.connected]), active, unlimited]);
    if (next.mode && next.mode !== mode) { mode = next.mode; built = ''; if (running) buildBg(); }
    if (next.players) players = next.players;
    if ('active' in next) active = next.active;
    if ('you' in next) you = next.you;
    if ('unlimited' in next) unlimited = !!next.unlimited;
    const after = JSON.stringify([mode, players.map(p => [p.playerId, p.name, p.hero, p.lives, p.out, p.connected]), active, unlimited]);
    if (before !== after) layoutOverlay();
  }

  // Screen position (inside the stage) above a player's head, for floating text.
  function headOf(playerId) {
    const i = players.findIndex(p => p.playerId === playerId), at = places()[i];
    return at ? { x: offX + at.x * S, y: (at.y - 22) * S + offY } : null;
  }

  // A player's answer was wrong: their hero shakes and the heart they just lost cracks. lives is
  // what they have left now, so the lost heart is the one at that index.
  function hurt(playerId, lives) {
    if (!rm) shakes.set(playerId, 0.4);
    const p = players.find(x => x.playerId === playerId);
    if (!p || lives == null) return;
    p.lives = lives;
    broken.set(playerId, lives);
    layoutOverlay();
    setTimeout(() => { if (broken.get(playerId) === lives) { broken.delete(playerId); layoutOverlay(); } }, 900);
  }

  return {
    init, start, stop, set, headOf, hurt, heartsHtml, HEROES, LABELS,
    setReducedMotion(v) { rm = !!v; },
    get running() { return running; },
  };
})();
