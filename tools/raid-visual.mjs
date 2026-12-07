#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys --allow-write --allow-run
// Raid mode, seen on real screens: plays whole Raids in headless Chrome with 2, 4 and 8 players
// (each in its own private browser, so each is its own player) against the local game server
// (tools/game-dev.mjs, started here with short rounds), and saves a screenshot of every screen on
// a phone, a tablet, a phone on its side and a desktop to test-results/raid-mode-visual/, with
// report.md listing them and any errors the pages hit.
//
//   deno task raid-visual            needs Google Chrome or Chromium; CHROME=/path/to/chrome to choose
//
// It checks the flows as it goes (turns pass around the fire, a wrong answer costs a heart, a
// player out of hearts can't answer, a reload rejoins the Raid) and stops with an error if one fails.

import puppeteer from 'npm:puppeteer-core@23.11.1';
import { startGame } from './game-dev.mjs';

const OUT = new URL('../test-results/raid-mode-visual/', import.meta.url);
const PORT = 8790;
const VIEWS = {
  phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  small: { width: 360, height: 740, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  short: { width: 390, height: 664, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, // a phone with the browser's bars showing
  side: { width: 844, height: 390, deviceScaleFactor: 2, isMobile: true, hasTouch: true, isLandscape: true },
  tablet: { width: 820, height: 1180, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1 },
};
const HEROES = ['knight', 'ranger', 'mage', 'rogue', 'dwarf'];
const NAMES = ['Baraa', 'Sam', 'Alex', 'Adam', 'Noor', 'Kai', 'Lena', 'Omar'];

const chrome = Deno.env.get('CHROME') || ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => { try { return Deno.statSync(p).isFile; } catch { return false; } });
if (!chrome) { console.error('No Chrome found. Set CHROME=/path/to/chrome.'); Deno.exit(1); }

await Deno.remove(OUT, { recursive: true }).catch(() => {});
await Deno.mkdir(OUT, { recursive: true });
const game = await startGame({ port: PORT, quiet: true, raid: { seconds: 16, turn_seconds: 5, reveal_seconds: 4, rounds: 2, countdown_seconds: 1 } });
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--mute-audio', '--force-color-profile=srgb'] });
const shots = [];
const problems = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const check = (ok, what) => { if (!ok) throw new Error(`Check failed: ${what}`); console.log(`  ok  ${what}`); };

// ---------------------------------------------------------------- players
async function player(i, view) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEWS[view]);
  await page.evaluateOnNewDocument(() => localStorage.setItem('delve.seenHow', 'true'));
  const p = { i, name: NAMES[i], hero: HEROES[i % HEROES.length], view, page, ctx };
  page.on('pageerror', e => problems.push(`${p.name} (${view}): page error: ${e.message}`));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${p.name} (${view}): console: ${m.text()}`); });
  return p;
}

async function shot(scenario, moment, list) {
  for (const p of list) {
    await p.page.bringToFront();
    await sleep(260);
    const file = `${scenario}-${String(shots.length + 1).padStart(2, '0')}-${moment}-${p.view}-${p.name}.png`;
    await p.page.screenshot({ path: new URL(file, OUT).pathname });
    shots.push({ scenario, moment, view: p.view, name: p.name, file });
    // Every nameplate and the turn badge must be whole, clear of the others, and off its own
    // hero's head and the fire.
    for (const bad of await plateTrouble(p)) problems.push(`${p.name} (${p.view}) at ${scenario} ${moment}: ${bad}`);
  }
}

// What is wrong with the nameplates over the campfire: cut off by the edge of the scene, one
// over another, over the head of the hero it names, or over the fire.
const plateTrouble = p => p.page.evaluate(() => {
  const stage = document.getElementById('stage').getBoundingClientRect();
  const boxes = [...document.querySelectorAll('#campOver .plate, #campOver .turnbadge')].map(el => {
    const r = el.getBoundingClientRect();
    return { name: el.querySelector('b')?.textContent || el.textContent, plate: el.classList.contains('plate'), x0: r.left, x1: r.right, y0: r.top, y1: r.bottom };
  }).filter(b => b.x1 > b.x0 && b.y1 > b.y0);
  // where the heroes and the fire are, moved from the stage's corner to the page's
  const move = b => b && { ...b, x0: b.x0 + stage.left, x1: b.x1 + stage.left, y0: b.y0 + stage.top, y1: b.y1 + stage.top };
  const scene = Campfire.boxes(), heroes = scene.heroes.map(move), fire = move(scene.fire);
  const over = (a, b, by = 2) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > by && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > by;
  const out = [];
  boxes.forEach((a, i) => {
    if (a.x0 < stage.left - 0.5 || a.x1 > stage.right + 0.5 || a.y0 < stage.top - 0.5 || a.y1 > stage.bottom + 0.5) out.push(`nameplate "${a.name}" is cut off`);
    for (const b of boxes.slice(i + 1)) if (over(a, b, 1)) out.push(`nameplates "${a.name}" and "${b.name}" overlap`);
    if (fire && over(a, fire)) out.push(`nameplate "${a.name}" is over the fire`);
    // its own hero's head: the top two fifths of the hero
    const own = a.plate && heroes.find(h => h && h.name === a.name);
    if (own && over(a, { ...own, y1: own.y0 + (own.y1 - own.y0) * 0.4 })) out.push(`nameplate "${a.name}" covers its own hero`);
  });
  return out;
});

async function enterRaid(p, code) {
  await p.page.goto(code ? `${game.url}?raid=${code}` : game.url, { waitUntil: 'networkidle0' });
  if (!code) await p.page.click('#btnRaid');
  await p.page.waitForSelector('#raidName', { visible: true });
  await p.page.$eval('#raidName', el => { el.value = ''; });
  await p.page.type('#raidName', p.name);
  await p.page.click(`.hero-pick[data-hero="${p.hero}"]`);
}
async function host(p) {
  await enterRaid(p);
  await p.page.click('#screenRaid .btn-main');
  await p.page.waitForSelector('#screenRaidLobby .code-tiles', { visible: true });
  return p.page.$$eval('#screenRaidLobby .code-tiles span', s => s.map(x => x.textContent).join(''));
}
async function join(p, code) {
  await enterRaid(p, code);
  await p.page.click('.btn-join');
  await p.page.waitForSelector('#screenRaidLobby .code-tiles', { visible: true });
}
async function party(n, views, scenario) {
  const list = [];
  for (let i = 0; i < n; i++) list.push(await player(i, views[i % views.length]));
  await enterRaid(list[0]);
  await shot(scenario, 'entrance', [list[0]]);
  await list[0].page.click('#screenRaid .btn-main');
  await list[0].page.waitForSelector('#screenRaidLobby .code-tiles', { visible: true });
  const code = await list[0].page.$$eval('#screenRaidLobby .code-tiles span', s => s.map(x => x.textContent).join(''));
  for (const p of list.slice(1)) await join(p, code);
  await sleep(1400); // every lobby has seen everyone
  return { list, code };
}

// ---------------------------------------------------------------- the round
const visible = (p, sel) => p.page.$eval(sel, el => !el.closest('[hidden]') && el.getClientRects().length > 0).catch(() => false);
async function turnOf(list) {
  for (const p of list) if (await p.page.$eval('#raidAnswer', el => !el.disabled && !el.closest('[hidden]')).catch(() => false)) return p;
  return null;
}
async function waitFor(fn, what, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(120); }
  throw new Error(`Timed out waiting for ${what}`);
}
const waitTurn = list => waitFor(() => turnOf(list), 'a turn');
const waitScreen = (list, id) => Promise.all(list.map(p => waitFor(() => visible(p, `#${id}`), `${p.name} on ${id}`, 40000)));
async function answersFor(code) {
  const { rows: [r] } = await game.db.query(
    `select r.question_id from raid_rounds r join raid_rooms m on m.id = r.room_id where m.code = $1 order by r.position desc limit 1`, [code]);
  const { rows } = await game.db.query('select canonical from accepted_answers where question_id = $1 order by id', [r.question_id]);
  return rows.map(x => x.canonical);
}
async function answer(p, text) {
  await p.page.type('#raidAnswer', text);
  await p.page.keyboard.press('Enter');
  await waitFor(() => p.page.$eval('#screenRaidRound .feedback', el => el.textContent.trim().length > 0).catch(() => false), `${p.name}'s verdict`, 8000);
}
const heartsOf = async (p, name) => p.page.$$eval('.camp-over .plate', (ps, n) => {
  const pl = ps.find(x => x.querySelector('b').textContent === n);
  return pl ? pl.querySelector('.hearts')?.getAttribute('aria-label') : null;
}, name);

// Records on a page which heart cracks on a player's nameplate, each time one does. The crack
// shows for under a second, so it is caught as it happens rather than looked for afterwards.
const watchCracks = (p, name) => p.page.evaluate(n => {
  globalThis.__cracks = [];
  const look = () => {
    const pl = [...document.querySelectorAll('.camp-over .plate')].find(x => x.querySelector('b')?.textContent === n);
    const i = pl ? [...pl.querySelectorAll('.hearts svg')].findIndex(svg => svg.querySelector('rect[fill="#1b1624"]')) : -1;
    if (i >= 0 && globalThis.__cracks[globalThis.__cracks.length - 1] !== i) globalThis.__cracks.push(i);
  };
  new MutationObserver(look).observe(document.getElementById('campOver'), { childList: true, subtree: true });
}, name);
const cracksSeen = p => p.page.evaluate(() => globalThis.__cracks || []);

// ---------------------------------------------------------------- scenarios
async function duo() {
  const S = 'duo';
  console.log('2 players: phone and desktop');
  const { list, code } = await party(2, ['phone', 'desktop'], S);
  await shot(S, 'lobby', list);
  await list[0].page.$eval('#screenRaidLobby .btn-main', b => { b.click(); b.click(); }); // an impatient double tap
  await waitScreen(list, 'screenRaidRound');
  check(!(await list[0].page.$eval('#toast', el => el.classList.contains('show') && el.textContent)), 'a double tap on Start shows no error');
  let p = await waitTurn(list);
  const first = p;
  await shot(S, 'turn', list);
  const answers = await answersFor(code);
  await answer(p, answers[0]);
  await shot(S, 'correct', [p]);
  const q = await waitTurn(list);
  check(q !== first, 'the turn passes to the other player after an answer');
  for (const x of list) await watchCracks(x, q.name);
  await answer(q, 'zzzz not a thing');
  check(/2 of 3/.test(await heartsOf(q, q.name) || ''), 'a wrong answer costs a heart');
  check(JSON.stringify(await cracksSeen(q)) === '[2]', 'the heart just lost is the one that cracks');
  await waitFor(async () => (await cracksSeen(first)).includes(2), 'the crack on the other screen', 5000);
  check(JSON.stringify(await cracksSeen(first)) === '[2]', 'the other player sees the same heart crack');
  await shot(S, 'wrong', list);
  p = await waitTurn(list);
  await answer(p, answers[0]);
  check(await p.page.$eval('#screenRaidRound .feedback', el => /Already found/.test(el.textContent)), 'your own repeat is "Already found", no heart lost');
  await shot(S, 'repeat', [p]);
  // the clock runs down with nobody answering: idle turns pass, no heart lost
  await sleep(6000);
  await shot(S, 'idle-turn-passed', list);
  await waitScreen(list, 'screenRaidReveal');
  await shot(S, 'reveal', list);
  await waitScreen(list, 'screenRaidRound');
  p = await waitTurn(list);
  const more = await answersFor(code);
  await answer(p, more[1]);
  p = await waitTurn(list);
  await answer(p, more[2]);
  await shot(S, 'urgent-clock', list.slice(0, 1));
  await waitScreen(list, 'screenRaidFinal');
  await sleep(600);
  await shot(S, 'vault', list);
  // the first to press Raid again lights a new fire; the other hears of it on the Deep Vault
  await list[0].page.$eval('#screenRaidFinal .btn-main', b => { b.click(); b.click(); }); // an impatient double tap
  await list[0].page.waitForSelector('#screenRaidLobby .code-tiles', { visible: true });
  const hint = await waitFor(() => list[1].page.$eval('#screenRaidFinal .new-fire', el => !el.hidden && el.textContent).catch(() => false), 'the new fire hint', 10000);
  check(hint.startsWith(`${list[0].name} has lit a new fire`), 'the others see who lit a new fire');
  await sleep(2500); // a few check-ins later, the one who lit it is still in their new lobby
  check(await visible(list[0], '#screenRaidLobby .code-tiles'), 'a double tap on Raid again keeps the player in the new lobby');
  await shot(S, 'new-fire', [list[1]]);
  for (const x of list) await x.ctx.close();
}

async function four() {
  const S = 'four';
  console.log('4 players: short phone, tablet, desktop, phone on its side; unlimited hearts');
  const { list, code } = await party(4, ['short', 'tablet', 'desktop', 'side'], S);
  await list[0].page.click('.lives-set .chip'); // unlimited
  await waitFor(() => list[1].page.$eval('.lives-set', el => /unlimited/.test(el.textContent)).catch(() => false), 'unlimited hearts in every lobby');
  await sleep(300);
  await shot(S, 'lobby-unlimited', list);
  await list[0].page.click('#screenRaidLobby .btn-main');
  await waitScreen(list, 'screenRaidRound');
  const answers = await answersFor(code);
  const seen = [];
  for (let k = 0; k < 4; k++) {
    const p = await waitTurn(list);
    seen.push(p.name);
    // two players share an answer; the others find their own (Lone Finds)
    await answer(p, k === 3 ? 'definitely wrong' : answers[k === 1 ? 0 : k]);
    if (k === 0) await shot(S, 'turn-answered', list);
  }
  check(new Set(seen).size === 4, 'four turns go to four different players');
  await shot(S, 'unlimited-wrong', list.slice(0, 2));
  // a player reloads mid-round and comes back through "Back to Raid"
  const back = list[2];
  await back.page.reload({ waitUntil: 'networkidle0' });
  await back.page.click('#btnRaid');
  await back.page.waitForSelector('#screenRaid .btn-relic', { visible: true });
  await shot(S, 'rejoin-offer', [back]);
  await back.page.click('#screenRaid .btn-relic');
  await waitFor(() => visible(back, '#screenRaidRound').then(v => v || visible(back, '#screenRaidReveal')), 'rejoining the Raid');
  check(true, 'a reload rejoins the Raid');
  // offline for a moment: the screen says it's reconnecting
  await list[1].page.setOfflineMode(true);
  await waitFor(() => visible(list[1], '#screenRaidRound .raid-offline').then(v => v || visible(list[1], '#screenRaidReveal .raid-offline')), 'the reconnecting note', 10000);
  await shot(S, 'offline', [list[1]]);
  await list[1].page.setOfflineMode(false);
  await waitScreen(list, 'screenRaidReveal');
  await shot(S, 'reveal', list);
  await waitScreen(list, 'screenRaidFinal');
  await sleep(600);
  await shot(S, 'vault', list);
  for (const x of list) await x.ctx.close();
}

async function eight() {
  const S = 'eight';
  console.log('8 players, 1 heart each: eliminations and the last adventurer standing');
  const { list, code } = await party(8, ['phone', 'desktop', 'small', 'tablet', 'short', 'phone', 'phone', 'phone'], S);
  // two quick taps on "Fewer hearts": 3 becomes 1
  await list[0].page.$eval('.lv-step[aria-label="Fewer hearts"]', b => { b.click(); b.click(); });
  await waitFor(() => list[1].page.$eval('.lives-set', el => /1 heart each/.test(el.textContent)).catch(() => false), 'one heart in every lobby');
  check(true, 'two quick taps on the hearts both count');
  await shot(S, 'lobby', list.slice(0, 4));
  await list[0].page.click('#screenRaidLobby .btn-main');
  await waitScreen(list, 'screenRaidRound');
  await shot(S, 'turn', list.slice(0, 4));
  const answers = await answersFor(code);
  const out = [];
  for (let k = 0; k < 4; k++) {
    const p = await waitTurn(list);
    if (k % 2) { await answer(p, answers[k]); } else { await answer(p, `nope ${k}`); out.push(p); }
  }
  await sleep(1200);
  await shot(S, 'eliminated', list.slice(0, 4));
  const gone = out[0];
  check(await gone.page.$eval('#raidAnswer', el => el.disabled), 'a player out of hearts can\'t answer');
  check(await gone.page.$eval('#screenRaidRound .feedback', el => /watching from the fire/.test(el.textContent)), 'they watch from the fire');
  await shot(S, 'spectator', [gone]);
  // everyone but one answers wrong: the last adventurer standing wins at once
  for (;;) {
    const alive = [];
    for (const p of list) if (!(await p.page.$eval('#raidAnswer', el => el.placeholder).catch(() => '')).includes('watching')) alive.push(p);
    if (alive.length <= 1) break;
    const p = await waitTurn(list).catch(() => null);
    if (!p) break;
    await answer(p, `wrong ${Date.now()}`);
    await sleep(150);
  }
  await waitScreen(list.slice(0, 2), 'screenRaidReveal').catch(() => {});
  await shot(S, 'reveal', list.slice(0, 2));
  const label = await list[0].page.$eval('#screenRaidReveal .next-label', el => el.textContent).catch(() => null);
  check(label === 'Deep Vault in', 'an early end counts down to the Deep Vault, not a next round');
  await waitScreen(list, 'screenRaidFinal');
  await sleep(600);
  check(await list[0].page.$eval('.final-title', el => /last adventurer standing/.test(el.textContent)), 'the last adventurer standing ends the Raid');
  await shot(S, 'vault', list.slice(0, 4));
  for (const x of list) await x.ctx.close();
}

let failed = null;
try {
  await duo();
  await four();
  await eight();
} catch (e) {
  failed = e;
  console.error(e);
}
await browser.close();
await game.stop();

const byScenario = Object.groupBy(shots, s => s.scenario);
const report = [
  '# Raid mode: visual run',
  '',
  `${new Date().toISOString()} · ${shots.length} screenshots · ${failed ? `stopped: ${failed.message}` : 'every check passed'}`,
  '',
  ...Object.entries(byScenario).flatMap(([s, list]) => [`## ${s}`, '', ...list.map(x => `- ${x.moment} (${x.view}, ${x.name}): [${x.file}](${x.file})`), '']),
  '## Page errors',
  '',
  ...(problems.length ? problems.map(p => `- ${p}`) : ['None.']),
  '',
].join('\n');
await Deno.writeTextFile(new URL('report.md', OUT), report);
console.log(`\n${shots.length} screenshots in test-results/raid-mode-visual/ · ${problems.length} page errors${failed ? ' · FAILED' : ''}`);
if (failed || problems.length) Deno.exit(1);
