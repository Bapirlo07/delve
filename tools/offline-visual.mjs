#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys --allow-write --allow-run
// The game's offline worker (sw.js) in headless Chrome, against the local game server
// (tools/game-dev.mjs). The game only registers its worker away from localhost, so Chrome is told
// that delve.test is this computer and may run workers over plain http there. In order:
//
//   1. a first visit installs the worker, and it caches every file sw.js lists
//   2. a reload is served by the worker
//   3. with the server stopped and the browser offline, a reload still opens the game, and an
//      endless delve and today's delve play on the device's own questions
//   4. back online, a prompt left for another tab keeps its time, and the dungeon draws again
//      when the player comes back
//   5. a newer version (a different sw.js and index.html): the next visit installs it in the
//      background, the game offers a reload between runs, the reload shows the new version and
//      the old cache is gone
//
//   deno task offline-visual         needs Google Chrome or Chromium; CHROME=/path/to/chrome to choose
//
// It stops with an error if a check fails. Screenshots go to test-results/offline-visual/, with
// report.md listing the checks, the screenshots and anything the pages logged as an error.

import puppeteer from 'puppeteer-core';
import { startGame } from './game-dev.mjs';

const OUT = new URL('../test-results/offline-visual/', import.meta.url);
const ROOT = new URL('../', import.meta.url);
const PORT = Number(Deno.env.get('PORT')) || 8795;
const HOST = 'delve.test';
const ORIGIN = `http://${HOST}:${PORT}`;

const chrome = Deno.env.get('CHROME') || ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => { try { return Deno.statSync(p).isFile; } catch { return false; } });
if (!chrome) { console.error('No Chrome found. Set CHROME=/path/to/chrome.'); Deno.exit(1); }

await Deno.remove(OUT, { recursive: true }).catch(() => {});
await Deno.mkdir(OUT, { recursive: true });
const swText = await Deno.readTextFile(new URL('sw.js', ROOT));
// The files sw.js caches, as paths on the server ('./' is the start page).
const SHELL = [...swText.match(/const SHELL = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map(m => m[1].replace(/^\.\//, '/'));
const CACHE = swText.match(/const CACHE = '([^']+)'/)[1];

let game = await startGame({ port: PORT, quiet: true, hosts: [HOST] });
const browser = await puppeteer.launch({
  executablePath: chrome, headless: true,
  args: ['--no-sandbox', '--mute-audio', '--force-color-profile=srgb', `--host-resolver-rules=MAP ${HOST} 127.0.0.1`, `--unsafely-treat-insecure-origin-as-secure=${ORIGIN}`],
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const checks = [];
const logged = [];
const shots = [];
const check = (ok, what) => { if (!ok) throw new Error(`Check failed: ${what}`); checks.push(what); console.log(`  ok  ${what}`); };
let stage = 'online';

const ctx = await browser.createBrowserContext();
const page = await ctx.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
await page.evaluateOnNewDocument(() => {
  localStorage.setItem('delve.seenHow', 'true');
  localStorage.setItem('delve.motionOverride', 'true');
});
page.on('pageerror', e => logged.push(`${stage}: page error: ${e.message}`));
page.on('console', m => { if (m.type() === 'error') logged.push(`${stage}: console: ${m.text()}`); });
page.on('requestfailed', q => logged.push(`${stage}: request failed: ${q.url()} (${q.failure()?.errorText})`));
const shot = async name => { const file = `${name}.png`; await page.screenshot({ path: new URL(file, OUT).pathname }); shots.push(file); };
const homeShown = () => page.evaluate(() => !document.querySelector('#screenHome').hidden && document.querySelectorAll('#logo span').length === 5);
// An answer to the prompt on screen from the game's own questions (js/questions.js), if it has it.
const ownAnswer = () => page.evaluate(() => {
  const text = document.querySelector('#promptText').textContent;
  const p = PROMPTS.find(x => x.q === text);
  return p ? p.t[0].split(',')[0].split('|')[0].trim() : null;
});
async function answer(text) {
  await page.focus('#answerInput');
  await page.type('#answerInput', text);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#reveal .btn-continue'), { timeout: 20000 });
  await sleep(400);
}
const waitPrompt = () => page.waitForFunction(() => !document.querySelector('#answerInput').disabled && document.querySelector('#promptText').textContent, { timeout: 20000 });

try {
  // 1. A first visit installs the worker, which caches the game.
  console.log('first visit');
  await page.goto(`${ORIGIN}/`, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, { timeout: 15000 });
  const cached = await page.evaluate(async name => {
    const c = await caches.open(name);
    return (await c.keys()).map(r => { const u = new URL(r.url); return u.pathname + u.search; });
  }, CACHE);
  const missing = SHELL.filter(p => !cached.includes(p));
  check(!missing.length, `a first visit installs the worker, and its cache ${CACHE} holds all ${SHELL.length} files sw.js lists${missing.length ? ` (missing ${missing.join(', ')})` : ''}`);
  await shot('01-first-visit');

  // 2. A reload comes from the worker.
  console.log('reload');
  const fromWorker = [];
  const onResponse = r => { const u = new URL(r.url()); if (u.origin === ORIGIN && !u.pathname.includes('/functions/') && !u.pathname.includes('/auth/')) fromWorker.push([u.pathname, r.fromServiceWorker()]); };
  page.on('response', onResponse);
  const again = await page.reload({ waitUntil: 'networkidle0' });
  page.off('response', onResponse);
  check(again.fromServiceWorker(), 'a reload of the installed game is served by the worker');
  const notWorker = fromWorker.filter(([p, w]) => !w && p !== '/js/config.js').map(([p]) => p);
  check(!notWorker.length, `every file of the game comes from the worker on a reload${notWorker.length ? ` (not: ${notWorker.join(', ')})` : ''}`);
  check(await homeShown(), 'the reloaded game shows its entrance');

  // 3. Offline: no server and no network.
  console.log('offline');
  stage = 'offline';
  await game.stop();
  await page.setOfflineMode(true);
  const off = await page.reload({ waitUntil: 'load' });
  await sleep(800);
  check(off.ok() && off.fromServiceWorker(), 'offline, a reload still opens the game, from the worker');
  check(await homeShown(), 'offline, the entrance shows');
  await shot('02-offline-home');
  await page.click('#btnEndless');
  await waitPrompt();
  const a1 = await ownAnswer();
  check(!!a1, 'offline, an endless delve asks one of the game\'s own questions');
  await answer(a1);
  check(await page.$eval('#reveal .badge', el => !el.classList.contains('t-miss')), `offline, a right answer counts in an endless delve ("${a1}")`);
  await shot('03-offline-endless');
  await page.click('#btnLeave');
  await page.waitForSelector('#dlgLeave[open]');
  await page.click('#dlgLeaveGo');
  await page.waitForFunction(() => !document.querySelector('#screenResults').hidden, { timeout: 10000 });
  await page.click('#btnHome');
  await sleep(400);
  await page.click('#btnDaily');
  await waitPrompt();
  const a2 = await ownAnswer();
  check(!!a2, 'offline, today\'s delve asks the device\'s own questions');
  await answer(a2);
  check(await page.$eval('#reveal .badge', el => !el.classList.contains('t-miss')), `offline, a right answer counts in today's delve ("${a2}")`);
  await shot('04-offline-daily');

  // 4. Online again; a prompt left for another tab.
  console.log('another tab');
  stage = 'tabs';
  await page.setOfflineMode(false);
  game = await startGame({ port: PORT, quiet: true, hosts: [HOST] });
  await page.goto(`${ORIGIN}/`, { waitUntil: 'networkidle0' });
  await page.click('#btnEndless');
  await waitPrompt();
  const secs = () => page.$eval('#secs', el => Number(el.textContent));
  const before = await secs();
  const other = await ctx.newPage();
  await other.goto('about:blank');
  await other.bringToFront();
  await sleep(500);
  check(await page.evaluate(() => document.hidden), 'a page left for another tab is hidden');
  await sleep(3000);
  await page.bringToFront();
  await other.close();
  await sleep(500);
  const after = await secs();
  check(before - after >= 3, `the candle keeps burning while the player is away (${before}s, then ${after}s)`);
  check(await page.evaluate(() => new Promise(r => requestAnimationFrame(() => r(!document.hidden)))), 'back on the tab, the page draws again');
  await shot('05-back-from-another-tab');

  // 5. A newer version.
  console.log('newer version');
  stage = 'update';
  await game.stop();
  const NEW = 'delve-update-test';
  const index = await Deno.readTextFile(new URL('index.html', ROOT));
  game = await startGame({
    port: PORT, quiet: true, hosts: [HOST],
    files: { '/sw.js': swText.replace(/const CACHE = '[^']+'/, `const CACHE = '${NEW}'`), '/index.html': index.replace('<title>Delve</title>', '<title>Delve (newer)</title>') },
  });
  await page.goto(`${ORIGIN}/`, { waitUntil: 'networkidle0' });
  check(await page.title() === 'Delve', 'the first visit after an update still opens the cached version');
  await page.waitForFunction(() => !document.querySelector('#updateBar').hidden, { timeout: 20000 });
  check(true, 'the newer version installs in the background, and the entrance offers a reload');
  await shot('06-update-offered');
  // Not during a run: the bar goes while one is played, and comes back after it.
  await page.click('#btnEndless');
  await waitPrompt();
  check(await page.$eval('#updateBar', el => el.hidden), 'the reload is not offered during a run');
  await page.click('#btnLeave');
  await page.waitForSelector('#dlgLeave[open]');
  await page.click('#dlgLeaveGo');
  await sleep(500);
  check(await page.$eval('#updateBar', el => !el.hidden), 'back at the entrance, the reload is offered again');
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#btnUpdate')]);
  check(await page.title() === 'Delve (newer)', 'the reload shows the newer version');
  const keys = await page.evaluate(() => caches.keys());
  check(keys.length === 1 && keys[0] === NEW, `the old cache is gone (caches: ${keys.join(', ')})`);
  check(await page.$eval('#updateBar', el => el.hidden), 'the newer version offers no further reload');
  await shot('07-updated');
} catch (e) {
  console.error(e.message);
  logged.push(`stopped: ${e.message}`);
  await shot('zz-stopped').catch(() => {});
}

await browser.close();
await game.stop().catch(() => {});
const failed = logged.some(l => l.startsWith('stopped'));
await Deno.writeTextFile(new URL('report.md', OUT), [
  '# The offline worker', '',
  `The game at ${ORIGIN} (the local game server), on a phone-sized screen in headless Chrome.`, '',
  '## Checks', '', ...checks.map(c => `- ${c}`), '',
  '## Logged by the pages', '', '(Offline, the browser logs every request it could not make: the server settings in js/config.js, which are never cached, and fonts.)', '',
  ...(logged.length ? logged.map(l => `- ${l}`) : ['- Nothing.']), '',
  '## Screenshots', '', ...shots.map(s => `- ${s}`), '',
].join('\n'));
console.log(`\n${checks.length} checks passed${failed ? ', then a check failed' : ''}: test-results/offline-visual/report.md`);
if (failed) Deno.exit(1);
