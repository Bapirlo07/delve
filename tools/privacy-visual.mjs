#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys --allow-write --allow-run
// Privacy, seen on real screens: in headless Chrome against the local game server
// (tools/game-dev.mjs), opens Settings, backs out of "Delete my data" once, then deletes, on a
// phone and a desktop; tries it with no connection; and opens the privacy notice. Screenshots go
// to test-results/privacy-visual/, with report.md listing them and any errors the pages hit.
//
//   deno task privacy-visual         needs Google Chrome or Chromium; CHROME=/path/to/chrome to choose
//
// It checks as it goes (backing out deletes nothing; a delete empties the server and this
// device's Delve data but keeps the settings; with no connection nothing is deleted; the notice
// loads nothing from other sites) and stops with an error if a check fails.

import puppeteer from 'npm:puppeteer-core@23.11.1';
import { startGame } from './game-dev.mjs';

const OUT = new URL('../test-results/privacy-visual/', import.meta.url);
const PORT = 8791;
const VIEWS = {
  phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1 },
};

const chrome = Deno.env.get('CHROME') || ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => { try { return Deno.statSync(p).isFile; } catch { return false; } });
if (!chrome) { console.error('No Chrome found. Set CHROME=/path/to/chrome.'); Deno.exit(1); }

await Deno.remove(OUT, { recursive: true }).catch(() => {});
await Deno.mkdir(OUT, { recursive: true });
const game = await startGame({ port: PORT, quiet: true });
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--mute-audio', '--force-color-profile=srgb'] });
const shots = [];
const problems = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const check = (ok, what) => { if (!ok) throw new Error(`Check failed: ${what}`); console.log(`  ok  ${what}`); };

async function open(view, path = '') {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEWS[view]);
  // How to play is marked as seen once, on the first load only, so a check after a reload sees
  // what the game itself kept.
  await page.evaluateOnNewDocument(() => {
    if (!sessionStorage.getItem('seeded')) { localStorage.setItem('delve.seenHow', 'true'); sessionStorage.setItem('seeded', '1'); }
  });
  page.on('pageerror', e => problems.push(`${view}: page error: ${e.message}`));
  // The offline try makes requests fail on purpose; anything else is a problem.
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(m.text())) problems.push(`${view}: console: ${m.text()}`); });
  await page.goto(game.url + path, { waitUntil: 'networkidle0' });
  return { page, ctx, view };
}

async function shot(p, scenario, moment, { fullPage = false } = {}) {
  await sleep(300);
  const file = `${scenario}-${String(shots.length + 1).padStart(2, '0')}-${moment}-${p.view}.png`;
  await p.page.screenshot({ path: new URL(file, OUT).pathname, fullPage });
  shots.push({ scenario, moment, view: p.view, file });
}

const keys = page => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('delve.')).sort());
const idOf = page => page.evaluate(() => JSON.parse(localStorage.getItem('delve.session') || 'null')?.access_token ?? null);
const rowsOf = async id => Number((await game.db.query(
  `select (select count(*) from player_submissions where player_id = $1) + (select count(*) from rate_limits where key like '%' || $1) as n`, [id])).rows[0].n);

// Plays one prompt of today's daily through the game's own online client, and leaves some
// results on the device, as a few days of play would.
async function played(page) {
  await page.evaluate(async () => {
    const t = await window.DelveOnline.today();
    await window.DelveOnline.submit({ challengeId: t.challengeId, questionId: t.prompts[0].questionId, answer: 'something' });
    localStorage.setItem('delve.stats', JSON.stringify({ best: 300, streak: 2, played: 4 }));
    localStorage.setItem('delve.daily.2026-12-05', JSON.stringify({ depth: 300 }));
  });
}

async function settings(page) {
  await page.click('#btnSettings');
  await page.waitForSelector('#dlgSettings[open]');
}

async function deleting(view) {
  const p = await open(view);
  const { page } = p;
  await played(page);
  await page.click('#btnSettings');
  await page.waitForSelector('#dlgSettings[open]');
  await page.click('#optSound'); // sound off: a setting the delete must keep
  const id = await idOf(page);
  check(id && await rowsOf(id) > 0, `${view}: the player has an account and answers on the server`);
  check(await page.$eval('#dlgSettings a[href="privacy.html"]', a => a.offsetParent !== null), `${view}: Settings links to the privacy notice`);
  await shot(p, 'delete', 'settings');

  await page.click('#btnForget');
  await page.waitForSelector('#dlgForget[open]');
  check(!(await page.$eval('#dlgSettings', d => d.open)), `${view}: Settings closes under the confirm`);
  await shot(p, 'delete', 'confirm');
  await page.click('#dlgForget button[value="keep"]');
  await sleep(300);
  check(await idOf(page) === id && await rowsOf(id) > 0, `${view}: backing out deletes nothing`);

  await settings(page);
  await page.click('#btnForget');
  await page.waitForSelector('#dlgForget[open]');
  await page.click('#dlgForget button[value="delete"]');
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent === 'Your data is deleted');
  await shot(p, 'delete', 'deleted');
  await page.waitForNavigation({ waitUntil: 'networkidle0' });
  check(await rowsOf(id) === 0, `${view}: nothing is left on the server under the old id`);
  const left = await keys(page);
  check(!left.includes('delve.session') && !left.includes('delve.stats') && !left.some(k => k.startsWith('delve.daily')),
    `${view}: the device's Delve data is gone (left: ${left.join(', ')})`);
  check(left.includes('delve.seenHow') && await page.evaluate(() => JSON.parse(localStorage.getItem('delve.settings')).sound === false),
    `${view}: the settings stay`);
  await sleep(900); // How to play opens 0.7 s after a load when it hasn't been seen
  check(!(await page.$eval('#dlgHow', d => d.open)), `${view}: How to play doesn't open again`);
  const old = await page.evaluate(async id => (await fetch('/functions/v1/daily', {
    method: 'POST', headers: { Authorization: `Bearer ${id}`, 'Content-Type': 'application/json' }, body: '{"action":"today"}',
  })).status, id);
  check(old === 401, `${view}: the old account no longer signs in`);
  await shot(p, 'delete', 'after-reload');
  await p.ctx.close();
}

async function offline() {
  const p = await open('phone');
  const { page } = p;
  await played(page);
  const id = await idOf(page);
  await page.setOfflineMode(true);
  await settings(page);
  await page.click('#btnForget');
  await page.waitForSelector('#dlgForget[open]');
  await page.click('#dlgForget button[value="delete"]');
  await page.waitForFunction(() => /No connection/.test(document.querySelector('#toast')?.textContent || ''), { timeout: 30000 });
  await shot(p, 'offline', 'no-connection');
  await page.setOfflineMode(false);
  check(await idOf(page) === id && await rowsOf(id) > 0 && (await keys(page)).includes('delve.stats'), 'offline: nothing is deleted, here or on the server');
  await p.ctx.close();
}

async function notice(view) {
  const p = await open(view, 'privacy.html');
  const outside = [];
  p.page.on('request', r => { if (!r.url().startsWith(game.url)) outside.push(r.url()); });
  await p.page.reload({ waitUntil: 'networkidle0' });
  check(outside.length === 0, `${view}: the notice loads nothing from other sites${outside.length ? ` (${outside.join(', ')})` : ''}`);
  check(await p.page.$eval('h1', h => h.textContent) === 'Privacy', `${view}: the notice opens`);
  const wide = await p.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  check(!wide, `${view}: the notice fits the screen's width`);
  await shot(p, 'notice', 'page', { fullPage: true });
  await p.ctx.close();
}

let failed = null;
try {
  for (const view of Object.keys(VIEWS)) await deleting(view);
  await offline();
  for (const view of Object.keys(VIEWS)) await notice(view);
} catch (e) {
  failed = e;
  console.error(e);
}
await browser.close();
await game.stop();

const byScenario = Object.groupBy(shots, s => s.scenario);
const report = [
  '# Privacy: visual run',
  '',
  `${new Date().toISOString()} · ${shots.length} screenshots · ${failed ? `stopped: ${failed.message}` : 'every check passed'}`,
  '',
  ...Object.entries(byScenario).flatMap(([s, list]) => [`## ${s}`, '', ...list.map(x => `- ${x.moment} (${x.view}): [${x.file}](${x.file})`), '']),
  '## Page errors',
  '',
  ...(problems.length ? problems.map(p => `- ${p}`) : ['None.']),
  '',
].join('\n');
await Deno.writeTextFile(new URL('report.md', OUT), report);
console.log(`\n${shots.length} screenshots in test-results/privacy-visual/ · ${problems.length} page errors${failed ? ' · FAILED' : ''}`);
if (failed || problems.length) Deno.exit(1);
