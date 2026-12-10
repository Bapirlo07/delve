// The dungeon: a low-resolution canvas scaled up with hard pixels.
// Everything is drawn in world pixels; 1 step of score = PX world pixels down.
// The delver is the player's hero (js/heroes.js): at the surface just as it stands around the
// Raid's campfire, and with a torch in hand once it goes down. Its pixels are finer than the
// dungeon's, so it has a small canvas of its own, laid over the dungeon and moved with the
// camera; the dungeon still takes its light from the torch.

const Scene = (() => {
  'use strict';

  const PX = 3;
  const MAX = 700;
  const TW = 6;

  const LAYERS = [
    { name: 'The Cellar',      from: 0,   to: 100, back: [62, 45, 36], side: [96, 70, 52], mortar: [34, 24, 19], stair: [128, 108, 88],  amb: 0.40, tint: [1.0, 0.86, 0.72] },
    { name: 'The Catacombs',   from: 100, to: 250, back: [46, 45, 54], side: [78, 76, 88], mortar: [24, 23, 30], stair: [116, 112, 126], amb: 0.30, tint: [0.82, 0.85, 1.0] },
    { name: 'The Crypt',       from: 250, to: 400, back: [32, 44, 40], side: [54, 72, 64], mortar: [18, 26, 23], stair: [92, 112, 102],  amb: 0.24, tint: [0.72, 1.0, 0.84] },
    { name: 'The Magma Forge', from: 400, to: 550, back: [48, 24, 21], side: [70, 36, 30], mortar: [22, 10, 9],  stair: [106, 66, 54],   amb: 0.27, tint: [1.08, 0.62, 0.5] },
    { name: 'The Deep Vault',  from: 550, to: 700, back: [30, 24, 54], side: [48, 38, 80], mortar: [14, 11, 28], stair: [88, 74, 128],   amb: 0.22, tint: [0.82, 0.74, 1.1] },
  ];
  const SURFACE = { amb: 0.64, tint: [0.72, 0.78, 1.0] };

  // light kinds: torch, candle, lava, crystal, ghost, gold
  const TINTS = [[1.12, 0.88, 0.6], [1.06, 0.9, 0.7], [1.22, 0.56, 0.34], [0.66, 0.92, 1.2], [0.72, 1.1, 0.88], [1.14, 0.98, 0.58]];
  const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => v / 16);
  const TIER_COL = ['#d07a3e', '#c9d0da', '#f2c230', '#33d6c4'];

  // ---------- small helpers ----------
  function hash(a, b) {
    let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }
  function rgb(c, f = 1) {
    return `rgb(${Math.min(255, c[0] * f) | 0},${Math.min(255, c[1] * f) | 0},${Math.min(255, c[2] * f) | 0})`;
  }
  const SH = LAYERS.map(L => ({
    back: [0.78, 0.86, 0.93, 1, 1.07, 1.14].map(f => rgb(L.back, f)),
    side: [0.82, 0.9, 0.96, 1, 1.06, 1.12].map(f => rgb(L.side, f)),
    mortar: rgb(L.mortar),
    edge: rgb(L.side, 1.3),
    edgeDark: rgb(L.side, 0.62),
    stairTop: rgb(L.stair, 1.28),
    stair: rgb(L.stair),
    stairDark: rgb(L.stair, 0.66),
    stairUnder: rgb(L.stair, 0.42),
    ledge: rgb(L.side, 1.4),
    ledgeMid: rgb(L.side, 1.05),
    ledgeDark: rgb(L.side, 0.5),
  }));

  function sprite(rows, pal) {
    const h = rows.length, w = rows[0].length;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const ch = rows[y][x];
      if (ch !== '.' && pal[ch]) { g.fillStyle = pal[ch]; g.fillRect(x, y, 1, 1); }
    }
    return c;
  }
  function flipped(src) {
    const c = document.createElement('canvas');
    c.width = src.width; c.height = src.height;
    const g = c.getContext('2d');
    g.translate(src.width, 0); g.scale(-1, 1); g.drawImage(src, 0, 0);
    return c;
  }

  const SPR = {};
  function makeSprites() {
    SPR.barrel = sprite(['.bBBBb.', 'bBBBBBb', 'kKKKKKk', 'bBBBBBb', 'bBBBBBb', 'kKKKKKk', 'bBBBBBb', '.bBBBb.'],
      { b: '#5e3b1e', B: '#8a5a2e', k: '#3a3a42', K: '#6a6a74' });
    SPR.crate = sprite(['dddddddd', 'dwWWWWwd', 'dWwWWwWd', 'dWWwwWWd', 'dWwWWwWd', 'dwWWWWwd', 'dddddddd'],
      { w: '#8a6438', W: '#6a4a26', d: '#3e2b18' });
    SPR.skull = sprite(['.www.', 'wwwww', 'wkwkw', 'wWkWw', '.w.w.'], { w: '#d8d2c0', W: '#a8a290', k: '#120e10' });
    SPR.coffin = sprite(['..ssss..', '.sSSSSs.', 'sSSggSSs', 'sSSggSSs', 'sSggggSs', 'sSSggSSs', 'sSSggSSs', '.sSSSSs.', '.sSSSSs.', '.sSSSSs.', '.sSSSSs.', '..sSSs..', '..sSSs..', '..dddd..'],
      { s: '#7a8a80', S: '#56645c', d: '#2f3833', g: '#b59a4a' });
    SPR.urn = sprite(['.ggg.', '..u..', '.uUu.', 'uUUUu', 'uUgUu', '.uUu.', '.uuu.'], { u: '#6a7a8a', U: '#4a5868', g: '#a89060' });
    SPR.anvil = sprite(['hhhhhhhh.', 'AAAAAAAAA', '.aAAAAAa.', '...aAa...', '..aAAAa..', '.aaaaaaa.'], { a: '#3a3a46', A: '#626270', h: '#8a8a9a' });
    SPR.chest = sprite(['.wwwwwww.', 'wWWWWWWWw', 'ggggggggg', 'wWWWgWWWw', 'wWWWkWWWw', 'wWWWWWWWw', 'ggggggggg'],
      { w: '#6a3e1e', W: '#8a5228', g: '#e0b040', k: '#2a1a0e' });
    const GP = { w: '#cfeee0', W: '#9fd8c0', k: '#1c3a30' };
    const gRows = ['..www..', '.wwwww.', 'wwkwkww', 'wwwwwww', 'wwwkwww', 'wWwwwWw', 'wwWwWww'];
    SPR.ghA = sprite(gRows.concat(['w.w.w.w']), GP);
    SPR.ghB = sprite(gRows.concat(['.w.w.w.']), GP);
    SPR.ghAf = flipped(SPR.ghA); SPR.ghBf = flipped(SPR.ghB);
  }

  // ---------- state ----------
  let cv, ctx, W = 160, H = 200, scale = 3, offX = 0;
  let cx, IH, left, right, xl, xr, nFlight;
  let lightBuf, tixBuf, vig;
  let camY = -120, t = 0, last = 0;
  let mode = 'home';
  let pd = 0, facing = 1;
  // The delver is the rogue. Its canvas: the hero with room around it for the flame. hp: screen
  // pixels to each of the hero's.
  const HERO = 'rogue';
  const HPAD = 3, HTOP = 8, HW = Heroes.CW + HPAD * 2, HH = Heroes.CH + HTOP;
  let hv, hctx, hp = 2, heroAt = '';
  let gateOpen = 0, gateTarget = 0;
  let torchDim = 0, shake = 0, shakeX = 0, shakeY = 0;
  let anim = null, intro = null, smokeT = 0, dragonAwake = 0;
  let parts = [], coins = [], markers = [];
  let rm = false;
  // An endless delve goes on under the dragon. In a dungeon below the first, rock lies over the
  // stairs where the surface and its gate would be.
  let below = false;

  const floorY = () => (MAX + 1) * PX + 2;
  function layerAtY(y) {
    for (let i = 0; i < LAYERS.length; i++) if (y < LAYERS[i].to * PX) return i;
    return LAYERS.length - 1;
  }
  function layerIndex(depth) {
    if (depth < 0) return -1;
    for (let i = 0; i < LAYERS.length; i++) if (depth < LAYERS[i].to) return i;
    return LAYERS.length - 1;
  }

  function tread(k) {
    const f = Math.floor(k / nFlight), i = k - f * nFlight;
    const dir = (f & 1) ? -1 : 1;
    return { x: dir > 0 ? xl + i * TW : xr - i * TW, y: k * PX, dir };
  }
  // dir: which way the stairs ahead lead. On the last tread of a flight the next one is straight
  // below, so there it is the way the flight after it runs.
  function posAt(d) {
    const k0 = Math.floor(d), u = d - k0;
    const a = tread(k0), b = tread(k0 + 1);
    const dir = b.x > a.x ? 1 : b.x < a.x ? -1 : b.dir;
    return { x: a.x + (b.x - a.x) * u + TW / 2, y: a.y + (b.y - a.y) * u, dir };
  }
  // Where the delver waits at the surface, looking at the gate: left of it, or right of it when
  // the screen has no room on the left. Either way its torch stops two pixels short of the gate.
  function homeX() {
    const half = Math.ceil((Heroes.CW / 2) * hp / scale), l = xl - 8 - half;
    return l - half >= 1 ? l : xl + TW * 3 + 7 + half;
  }
  const homeDir = () => (homeX() < xl ? 1 : -1);
  // How far down the screen the ground lies on the home page, in world pixels: two thirds of
  // the way, unless the home page's title or menu would cover the gate and the delver there.
  // Then it lies just above the menu's buttons if the gate fits between them and the title,
  // or else along the top edge of the menu's panel if the gate fits above that.
  let homeMenu = null; // { left, right, top, bottom, panel }, in the stage's CSS pixels: the buttons' sides, the clear gap over them, the panel's top
  function homeGround() {
    const base = Math.round(H * 0.68), m = homeMenu, g = base * scale, gate = 30 * scale;
    if (!m) return base;
    const x = offX + homeX() * scale, half = (Heroes.CW / 2) * hp;
    if (x + half <= m.left || x - half >= m.right) return base;
    if (g <= m.panel || (g - gate >= m.top && g <= m.bottom - 4)) return base;
    if (m.bottom - m.top >= gate) return Math.floor((m.bottom - 4) / scale);
    return m.panel >= gate + 40 ? Math.floor(m.panel / scale) : base;
  }
  function playerPos() {
    if (mode === 'home') return { x: homeX(), y: 0, dir: homeDir() };
    if (intro && intro.phase < 2) {
      const k = intro.phase === 1 ? Math.min(1, intro.t / intro.walk) : 0;
      return { x: homeX() + (xl + TW / 2 - homeX()) * k, y: 0, dir: homeDir() };
    }
    return posAt(pd);
  }
  // Where the camera rests for a delver at p: the surface on the home page, else just above the
  // middle of the view, and never past the floor.
  function camTarget(p) {
    const target = mode === 'home' ? -homeGround() : Math.round(p.y - H * 0.46);
    return Math.min(target, floorY() + 30 - H);
  }
  // The middle of the torch's flame, in world pixels.
  function flamePos(p) {
    const f = Heroes.flame(HERO), k = hp / scale;
    return { x: p.x + facing * (f.x + 1 - Heroes.CW / 2) * k, y: p.y - (Heroes.CH - f.y + 3) * k };
  }

  // ---------- sizing ----------
  function resize() {
    const r = cv.parentElement.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const worldWidth = mode === 'home' && r.width >= 768 ? r.width * 0.62 : r.width;
    scale = Math.max(2, Math.ceil(worldWidth / 180));
    // Whole screen pixels, but for the smallest dungeon on a sharp screen, where one would
    // leave the hero too small to make out.
    hp = scale > 2 ? Math.ceil(scale / 2) : (globalThis.devicePixelRatio || 1) >= 2 ? 1.5 : 1;
    hv.style.width = HW * hp + 'px'; hv.style.height = HH * hp + 'px';
    W = Math.ceil(r.width / scale);
    H = Math.ceil(r.height / scale);
    cv.width = W; cv.height = H;
    cv.style.width = W * scale + 'px';
    cv.style.height = H * scale + 'px';
    offX = (r.width - W * scale) / 2;
    ctx.imageSmoothingEnabled = false;

    cx = W >> 1;
    IH = Math.min(62, cx - 10);
    left = cx - IH; right = cx + IH;
    xl = left + 6;
    nFlight = Math.floor((right - 6 - TW - xl) / TW) + 1;
    xr = xl + (nFlight - 1) * TW;

    lightBuf = new Float32Array(W * H);
    tixBuf = new Uint8Array(W * H);
    vig = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const dx = (x - W / 2) / (W / 2), dy = (y - H / 2) / (H / 2);
      const d = Math.sqrt(dx * dx * 0.55 + dy * dy * 0.8);
      vig[y * W + x] = 1 - Math.max(0, d - 0.5) * 0.6;
    }
  }

  // ---------- particles ----------
  function addPart(p) { if (parts.length < 320) parts.push(p); }
  // Dust at the delver's feet, to either side of its boots.
  function puff(x, y) {
    for (let i = 0; i < 3; i++) addPart({ x: x + (Math.random() < 0.5 ? -1 : 1) * (4 + Math.random() * 4), y, vx: (Math.random() - 0.5) * 14, vy: -4 - Math.random() * 6, g: 20, life: 0, max: 0.45, c: '#b8a68a', em: 0, s: 1 });
  }
  function spawnAmbient(dt, p) {
    if (rm) return;
    const mid = camY + H / 2;
    if (mid > 0 && mid < MAX * PX + 20) {
      const li = layerAtY(mid);
      const rate = [5, 5, 10, 18, 7][li];
      let n = rate * dt;
      while (n > 0) { if (Math.random() < n) spawnFor(li); n -= 1; }
    }
    if (Math.random() < dt * 5) {
      const f = flamePos(p);
      addPart({ x: f.x, y: f.y - 2, vx: (Math.random() - 0.5) * 8, vy: -10 - Math.random() * 10, life: 0, max: 0.4 + Math.random() * 0.4, c: Math.random() < 0.5 ? '#ffd35a' : '#ff8a2a', em: 1, s: 1 });
    }
  }
  function spawnFor(li) {
    const x = left + Math.random() * (right - left);
    if (li <= 1) {
      addPart({ x, y: camY + Math.random() * H, vx: (Math.random() - 0.5) * 3, vy: (Math.random() - 0.3) * 2, life: 0, max: 4 + Math.random() * 3, c: '#e0cfae', em: 0, s: 1 });
    } else if (li === 2) {
      const fromLeft = Math.random() < 0.5;
      addPart({ x: fromLeft ? left - 2 : right + 2, y: camY + H * 0.25 + Math.random() * H * 0.75, vx: (fromLeft ? 1 : -1) * (5 + Math.random() * 6), vy: (Math.random() - 0.5), life: 0, max: 7 + Math.random() * 4, c: 'rgba(150,235,195,0.13)', em: 1, s: 2 + (Math.random() * 3 | 0) });
    } else if (li === 3) {
      addPart({ x, y: camY + H + 2, vx: (Math.random() - 0.5) * 8, vy: -16 - Math.random() * 18, life: 0, max: 2.5 + Math.random() * 2.5, c: Math.random() < 0.5 ? '#ffb347' : '#ff6a2a', em: 1, s: 1, flick: 1 });
    } else {
      addPart({ x, y: camY + Math.random() * H, vx: 0, vy: -1.5, life: 0, max: 1 + Math.random(), c: '#eaf6ff', em: 1, s: 1, star: 1 });
    }
  }
  function updateParts(dt) {
    for (let i = parts.length - 1; i >= 0; i--) {
      const q = parts[i];
      q.life += dt;
      if (q.life >= q.max) { parts.splice(i, 1); continue; }
      if (q.g) q.vy += q.g * dt;
      q.x += q.vx * dt; q.y += q.vy * dt;
      if (q.flick) q.vx += (Math.random() - 0.5) * 30 * dt;
    }
    for (let i = coins.length - 1; i >= 0; i--) {
      const c = coins[i];
      c.vy += 110 * dt; c.x += c.vx * dt; c.y += c.vy * dt; c.spin += dt * 14;
      if (c.y > H + 6) coins.splice(i, 1);
    }
  }

  // ---------- update ----------
  function update(dt) {
    t += dt;

    if (intro) {
      intro.t += dt;
      if (intro.phase === 0) {
        gateTarget = 1;
        if (intro.t > 0.65) { intro.phase = 1; intro.t = 0; }
      } else if (intro.phase === 1) {
        const step = Math.floor(intro.t * 8);
        if (step !== intro.step) { intro.step = step; intro.onStep && intro.onStep(); }
        if (intro.t >= intro.walk) { intro.phase = 2; intro.t = 0; pd = 0; }
      } else if (intro.t > 0.25) {
        gateTarget = 0;
        const done = intro.resolve; intro = null; done();
      }
    }
    gateOpen += (gateTarget - gateOpen) * Math.min(1, dt * 3.2);

    if (anim && !anim.settling) {
      anim.t += dt;
      const k = Math.min(1, anim.t / anim.dur);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      const prev = pd;
      pd = anim.d0 + (anim.d1 - anim.d0) * e;
      if (Math.floor(pd) !== Math.floor(prev)) {
        anim.onStep && anim.onStep(Math.floor(pd));
        if (!rm && Math.random() < 0.3) { const p = posAt(pd); puff(p.x, p.y); }
      }
      anim.onProgress && anim.onProgress(pd);
      if (k >= 1) { pd = anim.d1; anim.settling = true; }
    }

    const p = playerPos();
    facing = p.dir;

    const target = camTarget(p);
    camY += (target - camY) * (1 - Math.exp(-dt * (rm ? 8 : 5)));
    if (anim && anim.settling && Math.abs(target - camY) < 0.5) {
      camY = target;
      const done = anim.resolve;
      anim = null;
      done();
    }

    if (shake > 0 && !rm) {
      shake = Math.max(0, shake - dt * 2.2);
      const m = shake * 4;
      shakeX = Math.round((Math.random() * 2 - 1) * m);
      shakeY = Math.round((Math.random() * 2 - 1) * m);
    } else { shake = 0; shakeX = shakeY = 0; }

    if (torchDim > 0) torchDim = Math.max(0, torchDim - dt);
    if (pd >= MAX - 10 && mode === 'play') dragonAwake = Math.min(1, dragonAwake + dt);
    else dragonAwake = Math.max(0, dragonAwake - dt);

    if (floorY() - 60 < camY + H) {
      smokeT -= dt;
      if (smokeT < 0) {
        smokeT = 1.6 + Math.random();
        const nx = cx + 8 - 28, ny = floorY() - 10 - 6;
        for (let i = 0; i < 3; i++) addPart({ x: nx, y: ny, vx: -3 - Math.random() * 4, vy: -4 - Math.random() * 3, life: 0, max: 1.6, c: 'rgba(200,190,210,0.35)', em: 1, s: 2 });
      }
    }

    spawnAmbient(dt, p);
    updateParts(dt);
  }

  // ---------- drawing primitives ----------
  function rect(x, y, w, h, c) { ctx.fillStyle = c; ctx.fillRect(x, y, w, h); }
  function ellipse(ex, ey, rx, ry, c) {
    ctx.fillStyle = c;
    for (let yy = -ry; yy <= ry; yy++) {
      const half = rx * Math.sqrt(Math.max(0, 1 - (yy * yy) / (ry * ry)));
      const x0 = Math.round(ex - half);
      ctx.fillRect(x0, Math.round(ey + yy), Math.max(1, Math.round(ex + half) - x0), 1);
    }
  }
  function tri(ax, ay, bx, by, qx, qy, c) {
    ctx.fillStyle = c;
    const minY = Math.round(Math.min(ay, by, qy)), maxY = Math.round(Math.max(ay, by, qy));
    const E = [[ax, ay, bx, by], [bx, by, qx, qy], [qx, qy, ax, ay]];
    for (let y = minY; y <= maxY; y++) {
      const xs = [];
      for (const [x1, y1, x2, y2] of E) {
        if ((y >= Math.min(y1, y2)) && (y <= Math.max(y1, y2)) && y1 !== y2) xs.push(x1 + (y - y1) * (x2 - x1) / (y2 - y1));
      }
      if (xs.length >= 2) {
        const a = Math.round(Math.min(...xs)), b = Math.round(Math.max(...xs));
        ctx.fillRect(a, y, Math.max(1, b - a), 1);
      }
    }
  }
  function line(x0, y0, x1, y1, c) {
    ctx.fillStyle = c;
    x0 = Math.round(x0); y0 = Math.round(y0); x1 = Math.round(x1); y1 = Math.round(y1);
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      ctx.fillRect(x0, y0, 1, 1);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }
  function shelf(sx, sy, w, S) {
    rect(sx - 1, sy, w + 2, 1, S.ledge);
    rect(sx - 1, sy + 1, w + 2, 1, S.ledgeMid);
    rect(sx, sy + 2, w, 1, S.ledgeDark);
  }

  // ---------- world drawing ----------
  function drawSky(cY, cX) {
    const yEnd = Math.min(H, -cY);
    rect(0, 0, W, yEnd, '#1c1934');
    rect(0, -46 - cY, W, 22, '#211d3b');
    rect(0, -24 - cY, W, 24, '#28234a');
    const farDrift = Math.round(Math.sin(t * 0.12) * 1);
    const nearDrift = Math.round(Math.sin(t * 0.2) * 2);
    for (let x = 0; x < W; x++) {
      const farX = x - cX + farDrift;
      const nearX = x - cX + nearDrift;
      const h1 = Math.round(16 + 6 * Math.sin(farX * 0.055 + 1) + 3 * Math.sin(farX * 0.17));
      rect(x, -h1 - cY, 1, h1, '#211b35');
      const h2 = Math.round(8 + 3 * Math.sin(nearX * 0.09 + 4) + 2 * Math.sin(nearX * 0.23));
      rect(x, -h2 - cY, 1, h2, '#191427');
    }
  }

  // Over the stairs of a dungeon below the first: the rock under the vault above, with the
  // shaft the delver came down.
  function drawCeiling(cY, cX) {
    const yEnd = Math.min(H, -cY);
    const o0 = xl - 2, o1 = xl + TW * 3 + 2;
    for (let y = -4; y - cY > -4; y -= 4) {
      for (let x = -((cX % 8) + 8); x < W; x += 8) {
        const v = hash(x - cX, y);
        rect(x + ((y >> 2) & 1) * 4, y - cY, 7, 3, v > 0.7 ? '#30284e' : v > 0.3 ? '#262044' : '#1e1936');
      }
    }
    rect(0, -cY - 2, W, 2, '#3a3060');
    rect(o0 + cX, 0, o1 - o0, yEnd, '#07050a');
    rect(o0 - 1 + cX, 0, 1, yEnd, '#14101f');
    rect(o1 + cX, 0, 1, yEnd, '#14101f');
  }

  function drawWalls(cY, cX) {
    const y0 = Math.max(0, cY), y1 = Math.min(cY + H, floorY() + 4);
    if (y1 <= y0) return;
    for (let row = Math.floor(y0 / 4); row * 4 < y1; row++) {
      const wy = row * 4, sy = wy - cY, li = layerAtY(wy), S = SH[li];
      rect(0, sy, W, 4, S.mortar);
      const off = (row & 1) * 4;
      for (let c = 0; c * 8 - off < W + 8; c++) {
        const bx = c * 8 - off, mid = bx + 4;
        const h = hash(c * 2 + (row & 1), row);
        const inside = mid > left && mid < right;
        ctx.fillStyle = (inside ? S.back : S.side)[(h * 6) | 0];
        ctx.fillRect(bx + cX, sy, 7, 3);
        if (h > 0.93) {
          ctx.fillStyle = li === 2 ? '#3f6a4a' : li === 3 ? '#2a0c08' : S.mortar;
          ctx.fillRect(bx + cX + 2 + (((h * 1000) | 0) % 3), sy + 1, li === 2 ? 3 : 2, 1);
        }
      }
      rect(left + cX, sy, 3, 4, 'rgba(0,0,0,0.28)');
      rect(right - 3 + cX, sy, 3, 4, 'rgba(0,0,0,0.18)');
      rect(left - 2 + cX, sy, 1, 4, S.edge);
      rect(left - 1 + cX, sy, 1, 4, S.edgeDark);
      rect(right + cX, sy, 1, 4, S.edgeDark);
      rect(right + 1 + cX, sy, 1, 4, S.edge);
    }
  }

  function drawLedges(cY, cX) {
    for (let i = 1; i < LAYERS.length; i++) {
      const sy = LAYERS[i].from * PX - cY;
      if (sy < -10 || sy > H + 4) continue;
      const S = SH[i - 1];
      rect(0, sy - 3, W, 1, S.ledge);
      for (let x = -((cX % 7) + 7); x < W; x += 7) {
        rect(x, sy - 2, 6, 4, hash(x - cX, i) > 0.5 ? S.ledgeMid : S.side[4]);
      }
      rect(0, sy + 2, W, 2, S.ledgeDark);
      rect(0, sy + 4, W, 1, 'rgba(0,0,0,0.35)');
    }
  }

  const DECO = [
    ['barrel', 'barrel', 'crate', 'beam', 'web', 'crate'],
    ['niche', 'niche', 'bones', 'candles', 'web', 'banner'],
    ['coffin', 'coffin', 'urn', 'chain', 'candlesG', 'banner'],
    ['crack', 'crack', 'anvil', 'chain', 'crack', 'crack'],
    ['crystal', 'crystal', 'gold', 'chest', 'crystal', 'gold'],
  ];
  function decoAt(s) {
    const y = s * 20 + 6;
    if (y < 18 || y > MAX * PX - 8) return null;
    for (let i = 1; i < LAYERS.length; i++) if (Math.abs(y - LAYERS[i].from * PX) < 14) return null;
    const h1 = hash(s, 11), h2 = hash(s, 29), h3 = hash(s, 47);
    if (h1 < 0.25) return null;
    const li = layerAtY(y), kinds = DECO[li];
    return { kind: kinds[(h2 * kinds.length) | 0], x: left + 4 + Math.floor(h3 * (right - left - 22)), y, li, h: h1, s };
  }
  function crackPoints(d) {
    const pts = [[d.x + 6, d.y - 8]];
    for (let i = 1; i <= 5; i++) pts.push([d.x + 6 + Math.round((hash(d.s, i + 70) - 0.5) * 8), d.y - 8 + i * 4]);
    return pts;
  }

  function drawDecor(cY, cX, lights, em) {
    const s0 = Math.floor((cY - 30) / 20), s1 = Math.ceil((cY + H + 20) / 20);
    for (let s = Math.max(1, s0); s <= s1; s++) {
      const d = decoAt(s);
      if (!d) continue;
      const S = SH[d.li], sx = d.x + cX, sy = d.y - cY;
      switch (d.kind) {
        case 'barrel': ctx.drawImage(SPR.barrel, sx, sy); if (d.h > 0.6) ctx.drawImage(SPR.barrel, sx + 8, sy); shelf(sx, sy + 8, d.h > 0.6 ? 15 : 7, S); break;
        case 'crate': ctx.drawImage(SPR.crate, sx, sy + 1); shelf(sx, sy + 8, 8, S); break;
        case 'beam': {
          rect(left + cX, sy, right - left, 4, '#5a3a20');
          rect(left + cX, sy, right - left, 1, '#7a5232');
          rect(left + cX, sy + 3, right - left, 1, '#3a2412');
          for (let x = left + 4; x < right - 2; x += 12) rect(x + cX, sy + 1, 1, 1, '#9a9aa0');
          for (let x = left + 2; x < right - 4; x += 5) if (hash(x, s) > 0.6) rect(x + cX, sy + 2, 3, 1, '#4a2e18');
          break;
        }
        case 'web': {
          const L = d.h > 0.6, ox = L ? left + cX : right - 1 + cX, dir = L ? 1 : -1, c = 'rgba(205,205,215,0.4)';
          for (let i = 0; i < 8; i++) { rect(ox + i * dir, sy, 1, 1, c); rect(ox, sy + i, 1, 1, c); }
          for (let i = 0; i < 6; i++) rect(ox + i * dir, sy + i, 1, 1, c);
          [[3, 1], [2, 2], [1, 3], [5, 2], [4, 4], [2, 5]].forEach(([a, b]) => rect(ox + a * dir, sy + b, 1, 1, c));
          break;
        }
        case 'niche':
          rect(sx + 2, sy, 5, 1, S.edgeDark); rect(sx + 1, sy + 1, 7, 1, S.edgeDark);
          rect(sx, sy + 2, 9, 8, '#0e0c12'); rect(sx + 1, sy + 1, 7, 1, '#0e0c12');
          ctx.drawImage(SPR.skull, sx + 2, sy + 5);
          shelf(sx, sy + 10, 9, S);
          break;
        case 'bones':
          shelf(sx, sy + 8, 11, S);
          rect(sx, sy + 6, 6, 1, '#d8d2c0'); rect(sx - 1, sy + 5, 1, 3, '#d8d2c0'); rect(sx + 6, sy + 5, 1, 3, '#d8d2c0');
          rect(sx + 4, sy + 7, 5, 1, '#b8b2a0');
          ctx.drawImage(SPR.skull, sx + 6, sy + 3);
          break;
        case 'candles':
        case 'candlesG': {
          const green = d.kind === 'candlesG';
          shelf(sx, sy + 8, 10, S);
          [[1, 4], [4, 3], [7, 5]].forEach(([o, hh]) => {
            rect(sx + o, sy + 8 - hh, 2, hh, '#e8dcc0');
            rect(sx + o + 1, sy + 8 - hh, 1, hh, '#c8b898');
            em.push({ type: 'cflame', x: sx + o, y: sy + 7 - hh, green });
          });
          lights.push({ x: sx + 5, y: sy + 3, r: 15, i: 0.72, k: green ? 4 : 1 });
          break;
        }
        case 'banner': {
          rect(sx - 1, sy, 8, 1, '#4a3a2a');
          const sway = Math.round(Math.sin(t * 1.3 + s) * 0.7);
          rect(sx, sy + 1, 6, 6, '#6a1e2a');
          rect(sx + sway, sy + 7, 6, 4, '#6a1e2a');
          rect(sx, sy + 1, 1, 6, '#4a121c');
          rect(sx + 2, sy + 4, 2, 2, '#c8a050');
          [0, 2, 4].forEach(o => rect(sx + sway + o, sy + 11, 1, 1, '#6a1e2a'));
          break;
        }
        case 'coffin': ctx.drawImage(SPR.coffin, sx, sy - 4); shelf(sx, sy + 10, 8, S); break;
        case 'urn': ctx.drawImage(SPR.urn, sx, sy + 1); if (d.h > 0.55) ctx.drawImage(SPR.urn, sx + 6, sy + 1); shelf(sx, sy + 8, d.h > 0.55 ? 11 : 5, S); break;
        case 'chain':
          for (let yy = -16; yy < 6; yy += 2) { rect(sx, sy + yy, 1, 1, '#5a5a66'); rect(sx, sy + yy + 1, 1, 1, '#34343e'); }
          rect(sx - 1, sy + 6, 3, 1, '#7a7a86'); rect(sx + 1, sy + 5, 1, 1, '#7a7a86');
          break;
        case 'crack': {
          const pts = crackPoints(d);
          for (let i = 1; i < pts.length; i++) line(pts[i - 1][0] + cX, pts[i - 1][1] - cY, pts[i][0] + cX, pts[i][1] - cY, '#140505');
          em.push({ type: 'crack', pts, s });
          lights.push({ x: d.x + 6 + cX, y: d.y + 2 - cY, r: 18, i: 0.65 + Math.sin(t * 2 + s) * 0.12, k: 2 });
          break;
        }
        case 'anvil': ctx.drawImage(SPR.anvil, sx, sy + 2); shelf(sx, sy + 8, 9, S); break;
        case 'crystal': {
          rect(sx, sy + 7, 10, 2, '#3a3060'); rect(sx + 1, sy + 6, 8, 1, '#4a3f70');
          em.push({ type: 'crystal', x: sx, y: sy + 6, violet: d.h > 0.6, s });
          lights.push({ x: sx + 5, y: sy + 2, r: 20, i: 0.7 + Math.sin(t * 1.5 + s) * 0.1, k: 3 });
          break;
        }
        case 'gold': {
          shelf(sx, sy + 8, 9, S);
          const hs = [1, 2, 3, 4, 4, 4, 3, 2, 1];
          hs.forEach((hh, i) => { for (let y = 0; y < hh; y++) { const v = hash(i + s * 13, y); rect(sx + i, sy + 7 - y, 1, 1, v > 0.7 ? '#ffe27a' : v > 0.35 ? '#e0a92a' : '#a8781a'); } });
          if (Math.sin(t * 3 + s * 7) > 0.92) em.push({ type: 'glint', x: sx + 4, y: sy + 3 });
          lights.push({ x: sx + 4, y: sy + 5, r: 10, i: 0.4, k: 5 });
          break;
        }
        case 'chest': ctx.drawImage(SPR.chest, sx, sy + 1); shelf(sx, sy + 8, 9, S); break;
      }
    }
  }

  function drawSconces(cY, cX, lights, em) {
    const sp = 46;
    const q0 = Math.floor((cY - 30) / sp), q1 = Math.ceil((cY + H + 30) / sp);
    for (let q = Math.max(0, q0); q <= q1; q++) {
      const y = 26 + q * sp;
      if (y > MAX * PX) continue;
      const li = layerAtY(y);
      if (li === 4) continue;
      let near = false;
      for (let i = 1; i < LAYERS.length; i++) if (Math.abs(y - LAYERS[i].from * PX) < 9) near = true;
      if (near) continue;
      const side = q & 1, x = side ? right - 3 : left + 1;
      const sx = x + cX, sy = y - cY;
      rect(sx, sy + 4, 3, 1, '#2e2a33');
      rect(sx + 1, sy, 1, 4, '#6a4424');
      em.push({ type: 'flame', x: sx + 1, y: sy - 1, big: 1, green: li === 2 });
      lights.push({ x: sx + 1, y: sy - 2, r: 24, i: 0.82 + 0.08 * Math.sin(t * 9 + q * 3), k: li === 2 ? 4 : 1 });
    }
  }

  function drawSurface(cY, cX, lights, em) {
    const o0 = xl - 2, o1 = xl + TW * 3 + 2;
    for (let x = 0; x < W; x++) {
      if (x >= o0 && x < o1) continue;
      const sx = x + cX;
      rect(sx, -cY, 1, 9, '#3e2c22');
      if (hash(x, 9) > 0.8) rect(sx, 3 - cY + ((hash(x, 10) * 4) | 0), 1, 1, '#5a463a');
      rect(sx, -cY, 1, 1, '#5a9a46');
      rect(sx, 1 - cY, 1, 1, '#3b6b30');
      if (hash(x, 5) > 0.62) rect(sx, -1 - cY, 1, 1, '#4f8a3e');
    }
    const g0 = xl - 5, g1 = xl + TW * 3 + 1;
    rect(g0 + 3 + cX, -20 - cY, g1 - g0 - 3, 20, '#0b0910');
    const raise = Math.round(gateOpen * 18);
    for (let x = g0 + 4; x < g1; x += 3) {
      const top = Math.max(-20, -20 - raise), bot = -raise;
      if (bot > top) { rect(x + cX, top - cY, 1, bot - top, '#4a4856'); rect(x + 1 + cX, top - cY, 1, bot - top, '#2c2a34'); }
    }
    for (let y = -18; y < 0; y += 5) {
      const yy = y - raise;
      if (yy >= -20) rect(g0 + 3 + cX, yy - cY, g1 - g0 - 3, 1, '#3a3842');
    }
    if (raise < 18) for (let x = g0 + 4; x < g1; x += 3) rect(x + cX, -raise - cY, 1, 1, '#6a6876');
    const stone = (x, y, w, h) => {
      for (let yy = 0; yy < h; yy += 3) for (let xx = 0; xx < w; xx += 4) {
        const v = hash(x + xx, y + yy);
        rect(x + xx + cX, y + yy - cY, Math.min(3, w - xx), Math.min(2, h - yy), v > 0.6 ? '#6d6878' : v > 0.25 ? '#5a5566' : '#48444f');
      }
    };
    rect(g0 + cX, -22 - cY, 3, 22, '#2c2932'); stone(g0, -22, 3, 22);
    rect(g1 + cX, -22 - cY, 3, 22, '#2c2932'); stone(g1, -22, 3, 22);
    rect(g0 - 1 + cX, -26 - cY, g1 - g0 + 5, 4, '#2c2932'); stone(g0 - 1, -26, g1 - g0 + 5, 4);
    rect(((g0 + g1) >> 1) + cX, -28 - cY, 4, 3, '#7a7488');
    rect(((g0 + g1) >> 1) + 1 + cX, -27 - cY, 2, 1, '#55506a');
    [g0 + 1, g1 + 1].forEach(x => {
      rect(x + cX, -14 - cY, 1, 3, '#6a4424');
      em.push({ type: 'flame', x: x + cX, y: -15 - cY, big: 1 });
      lights.push({ x: x + cX, y: -16 - cY, r: 28, i: 0.85 + 0.06 * Math.sin(t * 8 + x), k: 1 });
    });
  }

  function drawStairs(cY, cX) {
    const k0 = Math.max(0, Math.floor((cY - 8) / PX)), k1 = Math.min(MAX, Math.ceil((cY + H + 8) / PX));
    for (let k = k0; k <= k1; k++) {
      const a = tread(k), S = SH[layerAtY(a.y)];
      const sx = a.x + cX, sy = a.y - cY;
      rect(sx, sy + 3, TW, 4, S.stairUnder);
      rect(sx, sy, TW, 3, S.stair);
      rect(sx, sy, TW, 1, S.stairTop);
      rect(sx + TW - 1, sy + 1, 1, 2, S.stairDark);
    }
  }

  function drawDragon(bx, by) {
    const br = Math.round(Math.sin(t * 1.2) * 1.1);
    const B = '#7a2f45', Bd = '#57203a', Bl = '#a24a5e', belly = '#d39a63', horn = '#e6dcc4', wing = '#4a1a30';
    for (let i = 0; i < 18; i++) {
      const a = i / 17;
      const tx = bx + 18 + Math.round(9 * Math.sin(a * Math.PI)) - Math.round(a * 40);
      const ty = by + 3 + Math.round(5 * a);
      ellipse(tx, ty, Math.max(1, Math.round(3.4 - a * 2.4)), Math.max(1, Math.round(2.6 - a * 1.6)), i % 3 === 0 ? Bd : B);
    }
    tri(bx - 24, by + 8, bx - 19, by + 5, bx - 19, by + 10, Bl);
    tri(bx - 2, by - 8 + br, bx + 14, by - 20 + br, bx + 18, by - 6 + br, wing);
    line(bx + 2, by - 9 + br, bx + 13, by - 18 + br, Bd);
    line(bx + 8, by - 8 + br, bx + 15, by - 17 + br, Bd);
    ellipse(bx + 4, by - 4 + br, 17, 8 + (br > 0 ? 1 : 0), B);
    for (let yy = -10; yy < 4; yy += 2) for (let xx = -14; xx < 18; xx += 3) {
      if (hash(xx + 40, yy + 40) > 0.62) rect(bx + 4 + xx + ((yy / 2) & 1), by - 4 + br + yy, 1, 1, Bd);
    }
    ellipse(bx + 4, by + 1 + br, 13, 3, belly);
    for (let i = -3; i <= 3; i++) tri(bx + 4 + i * 4 - 1, by - 11 + br + Math.round(Math.abs(i) * 0.8), bx + 4 + i * 4 + 2, by - 11 + br + Math.round(Math.abs(i) * 0.8), bx + 4 + i * 4, by - 14 + br + Math.round(Math.abs(i) * 0.8), Bl);
    ellipse(bx - 12, by - 4 + br, 6, 4, B);
    rect(bx - 29, by - 8 + br, 15, 6, B);
    rect(bx - 29, by - 8 + br, 15, 1, Bl);
    rect(bx - 29, by - 2 + br, 13, 2, Bd);
    rect(bx - 28, by - 7 + br, 1, 1, '#2a0e18');
    line(bx - 16, by - 9 + br, bx - 12, by - 13 + br, horn);
    line(bx - 19, by - 9 + br, bx - 16, by - 12 + br, horn);
    ellipse(bx - 8, by + 4, 3, 2, B);
    rect(bx - 11, by + 5, 1, 1, horn); rect(bx - 9, by + 6, 1, 1, horn); rect(bx - 7, by + 6, 1, 1, horn);
    if (dragonAwake < 0.5) rect(bx - 22, by - 5 + br, 3, 1, '#2a0e18');
    return { eyeX: bx - 22, eyeY: by - 6 + br };
  }

  let dragonEye = null;
  function drawBottom(cY, cX, lights) {
    dragonEye = null;
    const fy = floorY(), sy = fy - cY;
    if (sy - 50 > H) return;
    rect(0, sy, W, H, '#221c3c');
    for (let x = -((cX % 8) + 8); x < W; x += 8) rect(x, sy, 7, 2, hash(x - cX, 3) > 0.5 ? '#3a3060' : '#30284e');
    for (let x = left; x < right; x++) {
      const u = (x - (cx + 6)) / (IH * 0.95);
      const hh = Math.max(0, Math.round((1 - u * u) * 12 + hash(x, 3) * 3));
      for (let y = 0; y < hh; y++) {
        const v = hash(x, y + 50);
        rect(x + cX, sy - y - 1, 1, 1, v > 0.86 ? '#ffe27a' : v > 0.5 ? '#e0a92a' : v > 0.2 ? '#b8841e' : '#7a5414');
      }
    }
    dragonEye = drawDragon(cx + 8 + cX, sy - 10);
    lights.push({ x: cx + 8 + cX, y: sy - 6, r: 44, i: 0.6, k: 5 });
  }

  function drawMarkers(cY, cX) {
    const wave = Math.floor(t * 4) & 1;
    for (const m of markers) {
      const a = tread(Math.floor(m.d));
      const sx = a.x + 1 + cX, sy = a.y - cY;
      if (sy < -12 || sy > H + 2) continue;
      rect(sx, sy - 9, 1, 9, '#8a6a4a');
      rect(sx + 1, sy - 9, 4, 3, TIER_COL[m.tier]);
      if (wave) rect(sx + 4, sy - 7, 1, 1, 'rgba(0,0,0,0.35)');
    }
  }

  // The torch's flame, four pixels wide: outer, middle and core.
  const FLAME = [
    ['.o..', '.oo.', '.oyo', 'oyyo', 'oywo', 'oywo', '.yw.'],
    ['..o.', '.oo.', 'oyo.', 'oyyo', 'owyo', 'oywo', '.wy.'],
    ['....', '.o..', '.oo.', 'oyyo', 'oywo', 'oywo', '.yw.'],
    ['..o.', '..o.', '.oyo', 'oyyo', 'owyo', 'owyo', '.wy.'],
  ];
  const FLAME_COL = { o: '#ff8a2a', y: '#ffd35a', w: '#fff2b0' };
  function drawPlayer(p, cY, cX) {
    // Seen from the side, torch out in front: turned toward the gate at the surface, and in the
    // dungeon the way the stairs ahead lead.
    const moving = !!((anim && !anim.settling) || (intro && intro.phase === 1));
    // Walking: mid step, then legs together, the body lowest mid step. Standing: it breathes
    // and blinks.
    const stride = moving && !rm && !(Math.floor(t * 10) & 1);
    const sp = Heroes.sprite(HERO, stride ? 'stride' : 'side'), CW = Heroes.CW, CH = Heroes.CH, w = sp.waist;
    // where it stands on screen, to the nearest of its own pixels
    const k = scale / hp;
    const at = `translate(${Math.round(offX + (Math.round((p.x + cX) * k) - HW / 2) * hp)}px,${Math.round((Math.round((p.y - cY) * k) - HH) * hp)}px)`;
    if (at !== heroAt) { heroAt = at; hv.style.transform = at; }

    const dip = rm ? 0 : moving ? +stride : Math.floor((t * 1.5) % 2);
    const img = !rm && !moving && (t % 4.3) < 0.13 ? sp.blink : sp.img;
    const g = hctx;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, HW, HH);
    if (facing < 0) g.setTransform(-1, 0, 0, 1, HW, 0);
    const put = (im, alpha) => {
      g.globalAlpha = alpha;
      g.drawImage(im, 0, w, CW, CH - w, HPAD, HTOP + w, CW, CH - w);
      g.drawImage(im, 0, 0, CW, w, HPAD, HTOP + dip, CW, w);
      g.globalAlpha = 1;
    };
    put(img, 1);
    // a wrong answer makes the torch gutter
    if (torchDim > 0 && Math.random() < 0.35) return;
    put(sp.warm, 0.1);
    put(sp.rimR, rm ? 0.6 : 0.6 + 0.12 * Math.sin(t * 11));
    const f = Heroes.flame(HERO), rows = FLAME[rm ? 0 : Math.floor(t * 9) & 3];
    rows.forEach((row, j) => {
      for (let i = 0; i < row.length; i++) {
        if (row[i] === '.') continue;
        g.fillStyle = FLAME_COL[row[i]];
        g.fillRect(HPAD + f.x - 1 + i, HTOP + f.y + dip - rows.length + j, 1, 1);
      }
    });
  }

  function drawParts(cY, cX, emissive) {
    for (const q of parts) {
      if (!!q.em !== emissive) continue;
      const sx = Math.round(q.x) + cX, sy = Math.round(q.y) - cY;
      if (sx < -4 || sy < -4 || sx > W + 4 || sy > H + 4) continue;
      const k = 1 - q.life / q.max;
      if (q.star) {
        const on = k > 0.3 && k < 0.8;
        rect(sx, sy, 1, 1, q.c);
        if (on) { rect(sx - 1, sy, 1, 1, '#7aa8d8'); rect(sx + 1, sy, 1, 1, '#7aa8d8'); rect(sx, sy - 1, 1, 1, '#7aa8d8'); rect(sx, sy + 1, 1, 1, '#7aa8d8'); }
        continue;
      }
      if (q.flick && Math.random() < 0.15) continue;
      ctx.globalAlpha = q.em ? Math.min(1, k * 1.6) : Math.min(1, k * 2);
      rect(sx, sy, q.s, q.s, q.c);
      ctx.globalAlpha = 1;
    }
  }

  function ghostList(cY) {
    const out = [];
    const y0 = LAYERS[2].from * PX + 24, y1 = LAYERS[2].to * PX - 24;
    for (let i = 0; i < 5; i++) {
      const y = y0 + (i * (y1 - y0)) / 5 + Math.sin(t * 0.9 + i * 2) * 5;
      if (y < cY - 12 || y > cY + H + 4) continue;
      const span = right - left - 24;
      const vx = Math.cos(t * 0.45 + i);
      const x = left + 8 + hash(i, 9) * span + Math.sin(t * 0.45 + i) * 14;
      out.push({ x: Math.round(x), y: Math.round(y), i, dir: vx >= 0 ? 1 : -1 });
    }
    return out;
  }

  function flame(x, y, big, green) {
    const f = Math.floor(t * 10 + x * 7) & 3;
    const c1 = green ? '#7dffb0' : '#ffd35a', c2 = green ? '#2fbf7a' : '#ff8a2a', c3 = green ? '#e0fff0' : '#fff2b0';
    rect(x - 1, y, 3, 2, c2);
    rect(x, y - 1, 1, 2, c1);
    rect(x, y, 1, 1, c3);
    if (big) {
      rect(x + (f === 1 ? -1 : f === 2 ? 1 : 0), y - 2 - (f & 1), 1, 1, c2);
      rect(x, y - 2, 1, 1, c1);
    } else if (f & 1) rect(x, y - 2, 1, 1, c1);
  }

  function drawEmissive(cY, cX, ghosts, em) {
    if (cY < 0 && !below) {
      for (let i = 0; i < 46; i++) {
        const x = (hash(i, 1) * W) | 0, sy = -34 - ((hash(i, 2) * 220) | 0) - cY;
        if (sy < 0 || sy >= H) continue;
        const tw = Math.sin(t * 2 + i * 1.7) * 0.5 + 0.5;
        rect(x, sy, 1, 1, tw > 0.7 ? '#fff8e0' : tw > 0.3 ? '#b8b4d8' : '#6a6690');
        if (hash(i, 3) > 0.9 && tw > 0.65) { rect(x - 1, sy, 1, 1, '#8a86b0'); rect(x + 1, sy, 1, 1, '#8a86b0'); rect(x, sy - 1, 1, 1, '#8a86b0'); rect(x, sy + 1, 1, 1, '#8a86b0'); }
      }
      const mx = right - 16 + cX, my = -78 - cY;
      if (my > -10) {
        const glow = 0.035 + (Math.sin(t * 0.7) + 1) * 0.015;
        ellipse(mx, my, 9, 9, `rgba(185,178,225,${glow})`);
        ellipse(mx, my, 6, 6, '#f2ecd2');
        rect(mx - 2, my - 2, 2, 2, '#d8cfb0'); rect(mx + 2, my + 1, 2, 1, '#d8cfb0'); rect(mx - 1, my + 3, 1, 1, '#d8cfb0');
      }
    }
    for (const e of em) {
      if (e.type === 'flame') flame(e.x, e.y, e.big, e.green);
      else if (e.type === 'cflame') {
        const f = Math.floor(t * 9 + e.x * 3) & 1;
        rect(e.x, e.y, 2, 1, e.green ? '#2fbf7a' : '#ff8a2a');
        rect(e.x + (f ? 1 : 0), e.y - 1, 1, 1, e.green ? '#b8ffd8' : '#ffe38a');
      } else if (e.type === 'crack') {
        const pulse = Math.sin(t * 2.2 + e.s) > 0;
        for (let i = 1; i < e.pts.length; i++) {
          line(e.pts[i - 1][0] + cX, e.pts[i - 1][1] - cY, e.pts[i][0] + cX, e.pts[i][1] - cY, pulse ? '#ffb347' : '#ff7a2a');
        }
        const m = e.pts[2];
        rect(m[0] + cX, m[1] - cY, 1, 1, '#fff2b0');
      } else if (e.type === 'crystal') {
        const v = e.violet;
        const body = v ? '#c79bff' : '#7ef0ff', dark = v ? '#7a4ad0' : '#2aa8c8', tip = v ? '#f4e8ff' : '#e8ffff';
        [[1, 6, 2], [3, 9, 2], [5, 5, 2], [7, 3, 1]].forEach(([dx, h, w]) => {
          rect(e.x + dx, e.y - h, w, h, body);
          rect(e.x + dx + w - 1, e.y - h + 1, 1, h - 1, dark);
          rect(e.x + dx, e.y - h, 1, 1, tip);
        });
        if (Math.sin(t * 3 + e.s) > 0.85) rect(e.x + 3, e.y - 11, 1, 1, '#ffffff');
      } else if (e.type === 'glint') {
        rect(e.x, e.y - 1, 1, 3, '#fff6c8'); rect(e.x - 1, e.y, 3, 1, '#fff6c8');
      }
    }
    for (const g of ghosts) {
      ctx.globalAlpha = 0.42 + Math.sin(t * 3 + g.i) * 0.12;
      const frame = Math.floor(t * 3 + g.i) & 1;
      const img = g.dir > 0 ? (frame ? SPR.ghB : SPR.ghA) : (frame ? SPR.ghBf : SPR.ghAf);
      ctx.drawImage(img, g.x + cX, g.y - cY);
      ctx.globalAlpha = 1;
    }
    if (dragonEye && dragonAwake >= 0.5) {
      rect(dragonEye.eyeX, dragonEye.eyeY, 3, 2, '#ffd84a');
      rect(dragonEye.eyeX + 1, dragonEye.eyeY, 1, 2, '#1a0808');
    }
    for (const m of markers) {
      if (m.tier !== 3) continue;
      const a = tread(Math.floor(m.d));
      if (Math.sin(t * 4 + m.d) > 0.6) rect(a.x + 3 + cX, a.y - 9 - cY, 1, 1, '#e8fffb');
    }
  }

  function drawCoins() {
    for (const c of coins) {
      const w = [4, 3, 1, 3][Math.floor(c.spin) & 3];
      const x = Math.round(c.x - w / 2), y = Math.round(c.y);
      rect(x, y, w, 4, '#8a5a10');
      rect(x, y, Math.max(1, w - 1), 3, '#ffd34a');
      if (w > 2) rect(x, y, 1, 1, '#fff3b0');
    }
  }

  // ---------- lighting ----------
  function applyLight(cY, lights) {
    const id = ctx.getImageData(0, 0, W, H), d = id.data;
    lightBuf.fill(0);
    for (const L of lights) {
      const r = L.r, r2 = r * r;
      const x0 = Math.max(0, Math.floor(L.x - r)), x1 = Math.min(W - 1, Math.ceil(L.x + r));
      const y0 = Math.max(0, Math.floor(L.y - r)), y1 = Math.min(H - 1, Math.ceil(L.y + r));
      for (let y = y0; y <= y1; y++) {
        const dy = y - L.y, dy2 = dy * dy;
        let j = y * W + x0;
        for (let x = x0; x <= x1; x++, j++) {
          const dx = x - L.x, q = dx * dx + dy2;
          if (q >= r2) continue;
          const f = (1 - Math.sqrt(q) / r) * L.i;
          if (f > lightBuf[j]) { lightBuf[j] = f; tixBuf[j] = L.k; }
        }
      }
    }
    for (let y = 0; y < H; y++) {
      const wy = y + cY;
      let amb, tint;
      if (wy < 0 && !below) { amb = SURFACE.amb; tint = SURFACE.tint; }
      else { const L = LAYERS[layerAtY(Math.max(0, wy))]; amb = L.amb; tint = L.tint; }
      const by = (y & 3) * 4;
      let j = y * W, i = j * 4;
      for (let x = 0; x < W; x++, j++, i += 4) {
        const f = lightBuf[j];
        let lv = (amb + f * (1.2 - amb)) * vig[j];
        lv = Math.floor(lv * 6 + BAYER[by + (x & 3)]) / 6;
        let tr = tint[0], tg = tint[1], tb = tint[2];
        if (f > 0) {
          const w = f / (f + amb * 0.8), T = TINTS[tixBuf[j]];
          tr += (T[0] - tr) * w; tg += (T[1] - tg) * w; tb += (T[2] - tb) * w;
        }
        d[i] = d[i] * lv * tr; d[i + 1] = d[i + 1] * lv * tg; d[i + 2] = d[i + 2] * lv * tb;
      }
    }
    ctx.putImageData(id, 0, 0);
  }

  // ---------- frame ----------
  function render() {
    const cY = Math.round(camY) + shakeY, cX = shakeX;
    const lights = [], em = [];
    rect(0, 0, W, H, '#07050a');
    if (cY < 0) (below ? drawCeiling : drawSky)(cY, cX);
    drawWalls(cY, cX);
    drawLedges(cY, cX);
    drawDecor(cY, cX, lights, em);
    drawSconces(cY, cX, lights, em);
    if (cY < 14 && !below) drawSurface(cY, cX, lights, em);
    drawStairs(cY, cX);
    drawBottom(cY, cX, lights);
    drawMarkers(cY, cX);
    const p = playerPos();
    drawPlayer(p, cY, cX);
    drawParts(cY, cX, false);

    const f = flamePos(p);
    let r = 48 - Math.min(pd, MAX) * 0.03;
    r *= 1 + Math.sin(t * 11) * 0.04 + Math.sin(t * 23.7) * 0.03;
    if (torchDim > 0) r *= (0.45 + 0.55 * (1 - torchDim)) * (Math.random() < 0.3 ? 0.7 : 1);
    lights.push({ x: f.x + cX, y: f.y - cY, r, i: 1, k: 0 });
    const ghosts = ghostList(cY);
    ghosts.forEach(g => lights.push({ x: g.x + cX + 3, y: g.y - cY + 4, r: 13, i: 0.5, k: 4 }));

    applyLight(cY, lights);
    drawEmissive(cY, cX, ghosts, em);
    drawParts(cY, cX, true);
    drawCoins();
  }

  function clearMotion() {
    const pending = [intro, anim];
    intro = anim = null;
    pending.forEach(motion => motion?.resolve());
  }

  let raf = 0, paused = false;
  function loop(now) {
    raf = 0;
    if (document.hidden || paused) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    update(dt);
    render();
    raf = requestAnimationFrame(loop);
  }

  // ---------- public ----------
  function init(canvas) {
    cv = canvas;
    ctx = cv.getContext('2d', { willReadFrequently: true });
    hv = document.createElement('canvas');
    hv.id = 'delver'; hv.width = HW; hv.height = HH;
    hv.setAttribute('aria-hidden', 'true');
    hctx = hv.getContext('2d');
    cv.after(hv);
    makeSprites();
    resize();
    new ResizeObserver(resize).observe(cv.parentElement);
    camY = -homeGround();
    last = performance.now();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !raf) {
        last = performance.now();
        raf = requestAnimationFrame(loop);
      }
    });
    raf = requestAnimationFrame(loop);
  }

  function home() {
    clearMotion();
    mode = 'home'; pd = 0; facing = 1; gateTarget = 0; below = false;
  }

  function enter(onStep) {
    return new Promise(resolve => {
      clearMotion();
      mode = 'play'; pd = 0; facing = 1; below = false;
      if (rm) { gateOpen = 0; resolve(); return; }
      intro = { phase: 0, t: 0, walk: 0.72, step: -1, onStep, resolve };
    });
  }

  function descend(d0, d1, opts = {}) {
    return new Promise(resolve => {
      clearMotion();
      mode = 'play';
      const dur = rm ? 0.25 : Math.max(0.8, Math.min(2.8, 0.6 + (d1 - d0) * 0.016));
      anim = { d0, d1, t: 0, dur, onStep: opts.onStep, onProgress: opts.onProgress, resolve, settling: false };
    });
  }

  // Puts the delver at a depth, with the finds marked on the stairs. opts.below: this is a
  // dungeon under the first one (an endless delve). opts.snap: the view jumps there instead of
  // gliding, for a change of dungeon.
  function showDepth(d, list, opts = {}) {
    clearMotion();
    mode = 'play'; pd = d;
    markers = (list || []).slice();
    below = !!opts.below;
    if (opts.snap) camY = camTarget(playerPos());
  }

  function wrong() {
    shake = Math.max(shake, 0.5);
    torchDim = 0.9;
    if (rm) return;
    const p = playerPos();
    for (let i = 0; i < 26; i++) addPart({ x: p.x + (Math.random() * 40 - 20), y: camY - 2 - Math.random() * 20, vx: (Math.random() - 0.5) * 4, vy: 10 + Math.random() * 25, g: 70, life: 0, max: 2, c: Math.random() < 0.5 ? '#9c8a72' : '#7a6a56', em: 0, s: 1 });
  }

  function celebrate(tier) {
    const p = playerPos();
    const n = [8, 12, 18, 30][tier] || 8;
    const cols = [['#d07a3e', '#f0a060'], ['#c9d0da', '#ffffff'], ['#f2c230', '#fff0a0'], ['#33d6c4', '#e8fffb']][tier];
    if (!rm) {
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2, sp = 18 + Math.random() * 22;
        addPart({ x: p.x, y: p.y - (Heroes.CH / 2) * hp / scale, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 8, g: 30, life: 0, max: 0.8 + Math.random() * 0.4, c: cols[i & 1], em: 1, s: 1 });
      }
    }
    if (tier >= 3) {
      shake = Math.max(shake, 0.35);
      if (!rm) for (let i = 0; i < 46; i++) coins.push({ x: Math.random() * W, y: -Math.random() * 60 - 4, vx: (Math.random() - 0.5) * 10, vy: 10 + Math.random() * 30, spin: Math.random() * 4 });
    }
  }

  function addMarker(d, tier) { markers.push({ d, tier }); }
  function clearMarkers() { markers = []; }
  function bump(v) { shake = Math.max(shake, v); }

  function playerScreen() {
    const p = playerPos();
    return { x: offX + (p.x + shakeX) * scale, y: (p.y - camY) * scale - (Heroes.CH + 4) * hp };
  }

  return {
    init, home, enter, descend, showDepth, wrong, celebrate, addMarker, clearMarkers, bump, playerScreen, layerIndex,
    LAYERS, MAX,
    setReducedMotion(v) { rm = !!v; },
    // Where the home page's menu lies over the dungeon (see homeGround), or null.
    setHomeMenu(m) {
      const was = homeGround();
      homeMenu = m;
      // already resting at the surface: no slow glide to the new height
      if (mode === 'home' && Math.abs(camY + was) < 1.5) camY = -homeGround();
    },
    // Stops drawing while another view (the Raid's campfire) covers the dungeon.
    setPaused(v) {
      paused = !!v;
      if (!paused && !raf && !document.hidden) { last = performance.now(); raf = requestAnimationFrame(loop); }
    },
  };
})();
