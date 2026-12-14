#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys --allow-write --allow-run
// The daily and endless delves on every screen size the beta is tested on, played in headless
// Chrome against the local game server (tools/game-dev.mjs). For each size it opens the game as a
// first-time player, reads How to play, plays today's delve (one right answer, one wrong, one
// empty) to its results, opens the settings and starts an endless delve, saving a screenshot of
// each screen to test-results/beta-polish/<stage>/ with report.md listing them and what it found:
//
//   - the page wider than the screen (it can be scrolled sideways)
//   - the top of a screen cut off above its panel, where it can't be scrolled to
//   - the prompt, the answer box or its button out of sight or cut off, also with the on-screen
//     keyboard up (the keyboard is played by making the page shorter, as Chrome on Android does
//     with interactive-widget=resizes-content: about 290px upright, 190px on its side), and the
//     layout changing when the keyboard opens
//   - buttons and links smaller than a finger (under 44 by 44 pixels, and under 24 by 24)
//   - errors on the page, and requests that failed
//
//   deno task beta-visual [stage]     stage names the folder, "after" if left out
//
// Needs Google Chrome or Chromium; CHROME=/path/to/chrome to choose.

import puppeteer from 'puppeteer-core';
import { startGame } from './game-dev.mjs';

const STAGE = (Deno.args[0] || 'after').replace(/[^\w-]/g, '');
const OUT = new URL(`../test-results/beta-polish/${STAGE}/`, import.meta.url);
const PORT = Number(Deno.env.get('PORT')) || 8791;
const phone = (width, height) => ({ width, height, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const SIZES = [
  ...[[320, 568], [360, 800], [375, 812], [390, 844], [412, 915], [430, 932]].map(([w, h]) => ({ name: `phone-${w}x${h}`, view: phone(w, h), touch: true })),
  ...[[568, 320], [812, 375], [915, 412]].map(([w, h]) => ({ name: `side-${w}x${h}`, view: { ...phone(w, h), isLandscape: true }, touch: true, short: true })),
  ...[[1280, 720], [1366, 768], [1440, 900], [1920, 1080]].map(([w, h]) => ({ name: `desktop-${w}x${h}`, view: { width: w, height: h, deviceScaleFactor: 1 } })),
];

const chrome = Deno.env.get('CHROME') || ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => { try { return Deno.statSync(p).isFile; } catch { return false; } });
if (!chrome) { console.error('No Chrome found. Set CHROME=/path/to/chrome.'); Deno.exit(1); }

await Deno.remove(OUT, { recursive: true }).catch(() => {});
await Deno.mkdir(OUT, { recursive: true });
const game = await startGame({ port: PORT, quiet: true });
// Today's prompts and an answer to each, to type a right one.
const { rows: today } = await game.db.query(
  `select q.text, (select a.canonical from accepted_answers a where a.question_id = q.id and a.active order by a.provisional_tier desc, a.id limit 1) as answer
     from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id join questions q on q.id = dq.question_id
    order by d.day desc, dq.position limit 7`);
const answerFor = text => today.find(t => t.text === text)?.answer;
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--mute-audio', '--force-color-profile=srgb'] });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const findings = [];
const shots = [];
const note = (size, what) => { findings.push(`${size}: ${what}`); console.log(`  !  ${size}: ${what}`); };

// What a screen shows that a player can't use: sideways scrolling, and controls too small to tap.
async function inspect(page, size, where) {
  const r = await page.evaluate(() => {
    const doc = document.scrollingElement;
    const wide = Math.max(doc.scrollWidth, document.body.scrollWidth) - innerWidth;
    const open = document.querySelector('dialog[open]');
    const scope = open || document;
    const small = [...scope.querySelectorAll('button, a[href], input, select, summary, [role="button"]')]
      .filter(el => { const b = el.getBoundingClientRect(); const s = getComputedStyle(el); return b.width && b.height && s.visibility !== 'hidden' && !el.closest('[hidden]') && b.bottom > 0 && b.top < innerHeight; })
      .map(el => { const b = el.getBoundingClientRect(); return { what: (el.getAttribute('aria-label') || el.textContent || el.id || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 28), w: Math.round(b.width), h: Math.round(b.height) }; })
      .filter(x => x.w < 44 || x.h < 44);
    // The screen on show starts below the top of its panel when the panel is scrolled to the top.
    const panel = document.querySelector('#panel');
    const screen = document.querySelector('#panel > .screen:not([hidden])');
    const first = screen && [...screen.children].find(el => el.getBoundingClientRect().height > 0);
    const cut = panel && first && panel.scrollTop === 0 && !open ? Math.round(panel.getBoundingClientRect().top - first.getBoundingClientRect().top) : 0;
    return { wide, small, cut };
  });
  if (r.wide > 1) note(size, `${where}: page is ${r.wide}px wider than the screen`);
  if (r.cut > 1) note(size, `${where}: the top ${r.cut}px of the screen is cut off above the panel`);
  for (const s of r.small) if (s.w < 24 || s.h < 24) note(size, `${where}: "${s.what}" is ${s.w}x${s.h} (under 24px)`);
  return r.small;
}
async function shot(page, size, name) {
  const file = `${size}-${name}.png`;
  await page.screenshot({ path: new URL(file, OUT).pathname });
  shots.push(file);
}
// Whether an element is all on screen: inside the visual viewport (so above a keyboard) and not
// cut off by a box around it that scrolls or hides what overflows it.
const onScreen = (page, sel) => page.evaluate(s => {
  const el = document.querySelector(s);
  if (!el) return false;
  const b = el.getBoundingClientRect();
  if (!b.width || !b.height) return false;
  const vv = globalThis.visualViewport || { height: innerHeight, width: innerWidth, offsetTop: 0, offsetLeft: 0 };
  let top = vv.offsetTop, bottom = vv.offsetTop + vv.height, left = vv.offsetLeft, right = vv.offsetLeft + vv.width;
  for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
    const st = getComputedStyle(a);
    if (st.overflowX === 'visible' && st.overflowY === 'visible') continue;
    const r = a.getBoundingClientRect();
    top = Math.max(top, r.top); bottom = Math.min(bottom, r.bottom); left = Math.max(left, r.left); right = Math.min(right, r.right);
  }
  return b.top >= top - 1 && b.bottom <= bottom + 1 && b.left >= left - 1 && b.right <= right + 1;
}, sel);
// Whether two elements that are both shown overlap, such as the step counter and the logo.
const overlap = (page, a, b) => page.evaluate((a, b) => {
  const [x, y] = [a, b].map(s => document.querySelector(s)?.getBoundingClientRect());
  if (!x?.width || !y?.width) return false;
  return x.left < y.right - 1 && y.left < x.right - 1 && x.top < y.bottom - 1 && y.top < x.bottom - 1;
}, a, b);
const stageWidth = page => page.$eval('#stage', el => Math.round(el.getBoundingClientRect().width));

async function answer(page, text) {
  await page.focus('#answerInput');
  await page.$eval('#answerInput', el => { el.value = ''; });
  if (text) await page.type('#answerInput', text);
  await page.keyboard.press('Enter');
}
const verdict = page => page.waitForFunction(() => document.querySelector('#reveal .btn-continue'), { timeout: 20000 });

const smallSeen = new Map();
for (const { name, view, touch, short } of SIZES) {
  console.log(name);
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(view);
  // Reduced motion, so the delver doesn't take seconds to walk; the first visit is a real one.
  await page.evaluateOnNewDocument(() => localStorage.setItem('delve.motionOverride', 'true'));
  page.on('pageerror', e => note(name, `page error: ${e.message}`));
  page.on('console', m => { if (m.type() === 'error') note(name, `console: ${m.text()}`); });
  page.on('requestfailed', q => { if (!/fonts\.(googleapis|gstatic)/.test(q.url())) note(name, `request failed: ${q.url()} (${q.failure()?.errorText})`); });
  page.on('response', r => { if (r.status() >= 400) note(name, `${r.status()} for ${r.url()}`); });
  try {
    await page.goto(game.url, { waitUntil: 'networkidle0' });
    // A first visit opens How to play.
    const how = await page.waitForSelector('#dlgHow[open]', { timeout: 4000 }).catch(() => null);
    if (!how) note(name, 'How to play did not open on the first visit');
    else {
      await sleep(400);
      await shot(page, name, '01-how-to-play');
      smallSeen.set(`${name} how`, await inspect(page, name, 'How to play'));
      await page.keyboard.press('Escape');
      await sleep(300);
    }
    await shot(page, name, '02-home');
    smallSeen.set(`${name} home`, await inspect(page, name, 'home'));
    if (await overlap(page, '#hudOdo', '#screenHome .logo')) note(name, 'home: the step counter covers the logo');

    await page.click('#btnDaily');
    await page.waitForFunction(() => !document.querySelector('#answerInput').disabled && document.querySelector('#promptText').textContent, { timeout: 20000 });
    await sleep(300);
    await shot(page, name, '03-prompt');
    smallSeen.set(`${name} play`, await inspect(page, name, 'prompt'));
    if (!(await onScreen(page, '#promptText'))) note(name, 'prompt: the prompt is hidden or cut off');
    if (!(await onScreen(page, '#answerInput'))) note(name, 'prompt: the answer box is off screen');
    if (!(await onScreen(page, '#btnDescend'))) note(name, 'prompt: the Descend button is off screen');
    if (touch) {
      // The keyboard up: about 290px of a phone held upright, 190px of one on its side.
      const wide = await stageWidth(page);
      await page.setViewport({ ...view, height: view.height - (short ? 190 : 290) });
      await page.focus('#answerInput');
      await sleep(400);
      await shot(page, name, '04-keyboard');
      if (!(await onScreen(page, '#answerInput'))) note(name, 'keyboard up: the answer box is hidden');
      if (!(await onScreen(page, '#btnDescend'))) note(name, 'keyboard up: the Descend button is hidden');
      if (!(await onScreen(page, '#promptText'))) note(name, 'keyboard up: the prompt is hidden or cut off');
      const now = await stageWidth(page);
      if (Math.abs(now - wide) > wide * 0.2) note(name, `keyboard up: the layout changes (the dungeon goes from ${wide}px wide to ${now}px)`);
      await inspect(page, name, 'keyboard up');
      await page.setViewport(view);
      await sleep(300);
    }
    const fontSize = await page.$eval('#promptText', el => parseFloat(getComputedStyle(el).fontSize));
    if (fontSize < 16) note(name, `prompt text is ${fontSize}px`);

    // A right answer.
    const first = await page.$eval('#promptText', el => el.textContent);
    await answer(page, answerFor(first) || 'x');
    await verdict(page);
    await sleep(500);
    await shot(page, name, '05-right');
    await inspect(page, name, 'right answer');
    if (!(await onScreen(page, '#reveal .btn-continue'))) note(name, 'right answer: Next prompt is off screen');
    await page.keyboard.press('Enter');
    // A wrong one.
    await page.waitForFunction(() => !document.querySelector('#answerInput').disabled, { timeout: 20000 });
    await answer(page, 'Zzyzx Qwerty');
    await verdict(page);
    await sleep(400);
    await shot(page, name, '06-wrong');
    await inspect(page, name, 'wrong answer');
    // Submitting nothing asks for an answer first.
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('#answerInput').disabled, { timeout: 20000 });
    await answer(page, '');
    await sleep(250);
    await shot(page, name, '07-empty');
    // The rest, right, to the results.
    for (let i = 2; i < 7; i++) {
      const text = await page.$eval('#promptText', el => el.textContent);
      await answer(page, answerFor(text) || 'x');
      await verdict(page);
      await page.keyboard.press('Enter');
      if (i < 6) await page.waitForFunction(() => !document.querySelector('#answerInput').disabled, { timeout: 20000 });
    }
    await page.waitForFunction(() => !document.querySelector('#screenResults').hidden, { timeout: 20000 });
    await sleep(1600);
    await shot(page, name, '08-results');
    smallSeen.set(`${name} results`, await inspect(page, name, 'results'));
    // The bottom of the results, where its buttons are.
    await page.$eval('#btnHome', el => el.scrollIntoView({ block: 'end' }));
    await sleep(300);
    await shot(page, name, '09-results-end');

    await page.click('#btnHome');
    await sleep(500);
    await page.click('#btnSettings');
    await sleep(300);
    await shot(page, name, '10-settings');
    smallSeen.set(`${name} settings`, await inspect(page, name, 'settings'));
    await page.keyboard.press('Escape');
    await sleep(200);

    await page.click('#btnEndless');
    await page.waitForFunction(() => !document.querySelector('#answerInput').disabled && document.querySelector('#promptText').textContent, { timeout: 20000 });
    await answer(page, 'Zzyzx Qwerty');
    await verdict(page);
    await sleep(400);
    await shot(page, name, '11-endless');
    await inspect(page, name, 'endless');
  } catch (e) {
    note(name, `stopped: ${e.message}`);
    await shot(page, name, 'zz-stopped').catch(() => {});
  }
  await ctx.close();
}

await browser.close();
await game.stop();

// Controls under 44px, once each, with the sizes they were seen at.
const small = new Map();
for (const [where, list] of smallSeen) for (const s of list) {
  const key = `${where.split(' ')[1]}: "${s.what}"`;
  if (!small.has(key)) small.set(key, new Set());
  small.get(key).add(`${s.w}x${s.h}`);
}
const report = [
  `# Beta polish: ${STAGE}`, '',
  `Today's delve and an endless delve at ${SIZES.length} sizes, against the local game server.`, '',
  '## Found', '', ...(findings.length ? findings.map(f => `- ${f}`) : ['- Nothing.']), '',
  '## Controls under 44 by 44 pixels', '', ...(small.size ? [...small].map(([k, v]) => `- ${k}: ${[...v].join(', ')}`) : ['- None.']), '',
  '## Screenshots', '', ...shots.map(s => `- ${s}`), '',
].join('\n');
await Deno.writeTextFile(new URL('report.md', OUT), report);
console.log(`\n${findings.length} findings, ${shots.length} screenshots: test-results/beta-polish/${STAGE}/report.md`);
