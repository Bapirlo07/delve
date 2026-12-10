#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys --allow-write --allow-run
// The endless delve, played in headless Chrome against the local game server
// (tools/game-dev.mjs) with enough made-up questions for the server's bank to be used:
//
//   - a run from the bank: prompts arrive without answers, each answer is checked on the server,
//     more questions arrive before the run needs them, no question comes twice, and the next
//     run asks none of them again
//   - no connection from the start: the device's own questions, checked in the browser
//   - the connection drops mid-run: Try again once it is back, or skip and carry on with the
//     device's own questions
//   - a server without endless delves (the game published before the function), and a bank
//     smaller than the game's own questions: the device's own questions, with no error
//
//   deno task endless-visual         needs Google Chrome or Chromium; CHROME=/path/to/chrome to choose
//
// It checks as it goes and stops with an error if a check fails. Screenshots go to
// test-results/endless-visual/, with report.md listing them and any errors the pages hit.

import puppeteer from 'npm:puppeteer-core@23.11.1';
import { startGame } from './game-dev.mjs';

const OUT = new URL('../test-results/endless-visual/', import.meta.url);
const PORT = 8793;
const VIEWS = {
  phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1 },
};

const chrome = Deno.env.get('CHROME') || ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => { try { return Deno.statSync(p).isFile; } catch { return false; } });
if (!chrome) { console.error('No Chrome found. Set CHROME=/path/to/chrome.'); Deno.exit(1); }

await Deno.remove(OUT, { recursive: true }).catch(() => {});
await Deno.mkdir(OUT, { recursive: true });
// 60 made-up questions beside the starting ones: more than the game's own 51.
const game = await startGame({ port: PORT, quiet: true, bank: 60 });
// The same game with only the starting questions: a bank smaller than the game's own.
const small = await startGame({ port: PORT + 1, quiet: true });
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--mute-audio', '--force-color-profile=srgb'] });
const shots = [];
const problems = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const check = (ok, what) => { if (!ok) throw new Error(`Check failed: ${what}`); console.log(`  ok  ${what}`); };

// Opens the game. Every request to the daily function is noted with its action and what came
// back; `refuse` names actions the server refuses as one from before endless delves would, and
// `slow` holds back the first request of each action named, by that many milliseconds.
async function open(view, { server = game, refuse = [], slow = {} } = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEWS[view]);
  // How to play already seen, and reduced motion, so the delver doesn't take seconds to walk.
  await page.evaluateOnNewDocument(() => {
    localStorage.setItem('delve.seenHow', 'true');
    localStorage.setItem('delve.motionOverride', 'true');
  });
  const calls = [];
  page.on('pageerror', e => problems.push(`${view}: page error: ${e.message}`));
  // Offline tries make requests fail on purpose, and a refused action answers 400.
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_INTERNET_DISCONNECTED/.test(m.text())) problems.push(`${view}: console: ${m.text()}`); });
  await page.setRequestInterception(true);
  page.on('request', req => {
    let action = null;
    if (req.method() === 'POST' && req.url().endsWith('/functions/v1/daily')) {
      try { action = JSON.parse(req.postData() || '{}').action; } catch { /* not JSON */ }
    }
    if (action && refuse.includes(action)) {
      return req.respond({
        status: 400, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ error: { code: 'unknown_action', message: 'Unknown action' } }),
      });
    }
    if (action && slow[action]) {
      const ms = slow[action];
      delete slow[action];
      return void setTimeout(() => req.continue(), ms);
    }
    return req.continue();
  });
  page.on('response', async res => {
    const req = res.request();
    if (req.method() !== 'POST' || !req.url().endsWith('/functions/v1/daily')) return;
    try { calls.push({ action: JSON.parse(req.postData() || '{}').action, status: res.status(), body: await res.json() }); } catch { /* gone */ }
  });
  await page.goto(server.url, { waitUntil: 'networkidle0' });
  return { page, ctx, view, calls, server };
}

async function shot(p, scenario, moment) {
  await sleep(300);
  const file = `${scenario}-${String(shots.length + 1).padStart(2, '0')}-${moment}-${p.view}.png`;
  await p.page.screenshot({ path: new URL(file, OUT).pathname });
  shots.push({ scenario, moment, view: p.view, file });
}

const count = (p, action, status = 200) => p.calls.filter(c => c.action === action && c.status === status).length;
const promptOf = page => page.$eval('#promptText', e => e.textContent);
const ready = page => page.waitForFunction(() => !document.querySelector('#answerInput').disabled && document.querySelector('#promptText').textContent, { timeout: 20000 });
async function begin(p) {
  await p.page.click('#btnEndless');
  await ready(p.page);
  return promptOf(p.page);
}
// Types an answer (or waits for the candle with none) and returns the badge that comes up:
// a tier, "Not on the list", "Candle burned out", "No connection" or "Not checked".
async function answer(p, text) {
  if (text) { await p.page.type('#answerInput', text); await p.page.keyboard.press('Enter'); }
  await p.page.waitForSelector('#reveal .btn-continue', { timeout: 40000 });
  return p.page.$eval('#reveal .verdict .badge', e => e.textContent.trim());
}
const press = (p, label) => p.page.evaluate(l => [...document.querySelectorAll('#reveal .btn-continue')].find(b => b.textContent.includes(l)).click(), label);
async function next(p) {
  await press(p, 'Next prompt');
  await ready(p.page);
  return promptOf(p.page);
}
// A right answer to a question of the server's bank, the rarest there is.
const rightAnswer = async (p, text) => (await p.server.db.query(
  `select a.canonical, a.provisional_tier as tier from accepted_answers a join questions q on q.id = a.question_id
    where q.text = $1 and a.active order by a.provisional_tier desc, a.id limit 1`, [text])).rows[0];
// The device's own questions and a right answer to each, from the page itself. Where the
// built-in bank and data/pool.json ask the same thing, the built-in question's answer: the game
// accepts it either way (the question kept also takes the other's answers, js/deal.js), and with
// no connection and no cached copy of data/pool.json the game has only the built-in bank.
const ownAnswers = page => page.evaluate(async () => {
  const pool = await fetch('data/pool.json').then(r => r.json()).then(d => d.prompts).catch(() => []);
  // deno-lint-ignore no-undef
  return Object.fromEntries([...pool, ...PROMPTS].map(q => [q.q, q.t.find(Boolean).split(',')[0].split('|')[0]]));
});
const idOf = page => page.evaluate(() => JSON.parse(localStorage.getItem('delve.session') || 'null')?.access_token ?? null);
const storedFor = async (p, id) => (await p.server.db.query(
  `select q.text, s.outcome::text, s.points from player_submissions s join questions q on q.id = s.question_id
    where s.player_id = $1 and s.context = 'practice' order by s.id`, [id])).rows;
const TIER = ['Copper', 'Silver', 'Gold', 'Relic'];

async function fromTheBank() {
  const p = await open('phone');
  const { page } = p;
  const bank = new Set((await game.db.query(`select text from questions where status = 'approved'`)).rows.map(r => r.text));
  const asked = [await begin(p)];
  const first = p.calls.find(c => c.action === 'endlessQuestions');
  check(first && first.body.questions.length === 12 && first.body.bank >= 51, `the run starts with a batch of 12 from a bank of ${first?.body.bank}`);
  check(first.body.questions.every(q => Object.keys(q).sort().join() === 'questionId,slug,text'), 'a batch carries ids and prompt text, nothing else');
  check(bank.has(asked[0]) && first.body.questions[0].text === asked[0], 'the first prompt is the first of the batch');
  await shot(p, 'bank', 'prompt');

  const right = await rightAnswer(p, asked[0]);
  check(await answer(p, right.canonical) === TIER[right.tier], `a right answer is checked on the server: ${right.canonical} is ${TIER[right.tier]}`);
  const finds = await page.$$eval('#reveal .cards .card span', els => els.map(e => e.textContent));
  check(finds.length > 0 && finds.length <= 3 && !finds.includes(right.canonical), `the reveal shows the server's rarest finds, not the player's own (${finds.join(', ')})`);
  check(await page.$eval('#hudOdo', e => e.getAttribute('aria-label')) === String([10, 30, 60, 100][right.tier]), 'the delver goes down by the points the server gave');
  await shot(p, 'bank', 'right-answer');

  asked.push(await next(p));
  check(await answer(p, 'zzzz') === 'Not on the list', 'a wrong answer scores nothing');
  await shot(p, 'bank', 'wrong-answer');
  // On through the first batch and into the second.
  for (let i = 0; i < 13; i++) {
    asked.push(await next(p));
    await answer(p, 'zzzz');
  }
  check(new Set(asked).size === asked.length && asked.every(t => bank.has(t)), `${asked.length} prompts from the bank, none twice`);
  check(count(p, 'endlessQuestions') === 2, 'the second batch was fetched before the first ran out, and no more than that');
  check(count(p, 'endlessSubmit') === asked.length, 'every answer was sent to the server once');

  // A prompt nobody answers: the candle burns out, and the server still learns it was shown.
  asked.push(await next(p));
  check(await answer(p, null) === 'Candle burned out', 'a candle that burns out shows as such');
  const id = await idOf(page);
  const stored = await storedFor(p, id);
  check(stored.length === asked.length && stored.every((s, i) => s.text === asked[i]), 'the server stored each answer, in order, as endless answers');
  check(stored[0].points === [10, 30, 60, 100][right.tier] && stored.at(-1).outcome === 'timeout', 'with the score of the first and the burnt-out candle of the last');
  // The device remembers the bank's questions apart from its own, so they never push its own out.
  const lists = await page.evaluate(() => [JSON.parse(localStorage.getItem('delve.seen') || '{}'), JSON.parse(localStorage.getItem('delve.seenBank') || '{}')]);
  const slugs = (await game.db.query(`select slug from questions where text = any($1::text[])`, [`{${asked.map(t => `"${t}"`).join(',')}}`])).rows.map(r => r.slug);
  check(slugs.length === asked.length && slugs.every(s => s in lists[1] && !(s in lists[0])), 'the bank\'s questions are remembered apart from the device\'s own');

  // End delve asks first, as Leave does.
  await press(p, 'End delve');
  await page.waitForFunction(() => document.querySelector('#dlgLeave').open);
  check(await page.$eval('#dlgLeaveTitle', e => e.textContent) === 'End this delve?', 'End delve asks first');
  await page.click('#dlgLeaveGo');
  await page.waitForFunction(() => !document.querySelector('#screenResults').hidden);
  check(await page.$eval('#resKind', e => e.textContent) === `Endless delve · ${asked.length} prompts`, 'the result lists every prompt of the run');
  await shot(p, 'bank', 'result');

  // The next run asks what this one didn't.
  await page.click('#btnAgain');
  await ready(page);
  const again = [await promptOf(page)];
  for (let i = 0; i < 4; i++) { await answer(p, 'zzzz'); again.push(await next(p)); }
  check(again.every(t => bank.has(t) && !asked.includes(t)), 'a second run asks none of the first run\'s questions again');
  await p.ctx.close();
}

async function offlineFromTheStart() {
  const p = await open('phone');
  const { page } = p;
  const own = await ownAnswers(page);
  await page.setOfflineMode(true);
  const text = await begin(p);
  check(text in own, `with no connection the run asks the device's own questions ("${text}")`);
  const verdict = await answer(p, own[text]);
  check(TIER.includes(verdict), `and checks the answer in the browser ("${own[text]}": ${verdict})`);
  await shot(p, 'offline', 'own-question');
  const second = await next(p);
  check(second in own && second !== text, 'and goes on with another');
  check(count(p, 'endlessQuestions') === 0 && count(p, 'endlessSubmit') === 0, 'nothing reached the server');
  await page.setOfflineMode(false);
  await p.ctx.close();
}

async function connectionDrops() {
  const p = await open('desktop');
  const { page } = p;
  const own = await ownAnswers(page);
  const first = await begin(p);
  check(count(p, 'endlessQuestions') === 1, 'the run starts from the bank');
  // The connection goes while the answer is typed: it can be sent again once it is back.
  await page.setOfflineMode(true);
  const right = await rightAnswer(p, first);
  check(await answer(p, right.canonical) === 'No connection', 'an answer that can\'t reach the server says so');
  await shot(p, 'drop', 'no-connection');
  await page.setOfflineMode(false);
  await press(p, 'Try again');
  await page.waitForFunction(() => /Next prompt/.test(document.querySelector('#reveal').textContent), { timeout: 20000 });
  check(await page.$eval('#reveal .verdict .badge', e => e.textContent.trim()) === TIER[right.tier], 'Try again sends it once the connection is back');
  // It goes again and stays away: the answer is skipped and the run carries on by itself.
  const second = await next(p);
  await page.setOfflineMode(true);
  await answer(p, (await rightAnswer(p, second)).canonical);
  await press(p, 'Skip this answer');
  await page.waitForFunction(() => /Next prompt/.test(document.querySelector('#reveal').textContent));
  check(await page.$eval('#reveal .verdict .badge', e => e.textContent.trim()) === 'Not checked', 'a skipped answer shows as not checked');
  const third = await next(p);
  const before = p.calls.length;
  check(third in own, `the next prompt is one of the device's own ("${third}")`);
  check(TIER.includes(await answer(p, own[third])) && p.calls.length === before, 'checked in the browser, with no request');
  await shot(p, 'drop', 'own-question');
  const fourth = await next(p);
  check(fourth in own && ![first, second, third].includes(fourth), 'and the run goes on');
  await page.setOfflineMode(false);
  await p.ctx.close();
}

// A first batch that is slow to come: the run doesn't wait for it, and it joins after the
// question on screen.
async function slowFirstBatch() {
  const p = await open('phone', { slow: { endlessQuestions: 7000 } });
  const own = await ownAnswers(p.page);
  const bank = new Set((await game.db.query(`select text from questions where status = 'approved'`)).rows.map(r => r.text));
  const started = Date.now();
  const first = await begin(p);
  const took = Date.now() - started;
  check(first in own && count(p, 'endlessQuestions') === 0, `the run starts on the device's own questions before the batch comes ("${first}")`);
  check(took < 6000, `without waiting for it (the first prompt was up in ${(took / 1000).toFixed(1)} s)`);
  check(TIER.includes(await answer(p, own[first])), 'and checks that one in the browser');
  while (count(p, 'endlessQuestions') === 0) await sleep(200);
  const second = await next(p);
  check(bank.has(second) && !(second in own), `once the batch is in, the next prompt is from the bank ("${second}")`);
  await shot(p, 'slow-batch', 'from-the-bank');
  await p.ctx.close();
}

// What a player sees when the server can't serve endless delves: the game as it was.
async function ownQuestionsOnly(scenario, why, options) {
  const p = await open('phone', options);
  const own = await ownAnswers(p.page);
  let text = await begin(p);
  for (let i = 0; i < 3; i++) {
    check(text in own, `${why}: the run asks the device's own questions ("${text}")`);
    check(TIER.includes(await answer(p, own[text])), `${why}: and checks them in the browser`);
    text = await next(p);
  }
  const tries = p.calls.filter(c => c.action === 'endlessQuestions').length;
  check(tries === 1 && count(p, 'endlessSubmit') === 0, `${why}: the server was asked once, and not again in this run (asked ${tries} times)`);
  check(!(await p.page.$eval('#toast', e => e.classList.contains('show'))), `${why}: no error is shown`);
  await shot(p, scenario, 'own-question');
  await p.ctx.close();
}

let failed = null;
try {
  await fromTheBank();
  await offlineFromTheStart();
  await connectionDrops();
  await slowFirstBatch();
  await ownQuestionsOnly('old-server', 'a server without endless delves', { refuse: ['endlessQuestions', 'endlessSubmit'] });
  await ownQuestionsOnly('small-bank', 'a bank smaller than the game\'s own questions', { server: small });
} catch (e) {
  failed = e;
  console.error(e);
}
await browser.close();
await game.stop();
await small.stop();

const byScenario = Object.groupBy(shots, s => s.scenario);
const report = [
  '# Endless delve: visual run',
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
console.log(`${shots.length} screenshots in test-results/endless-visual/ (report.md)`);
if (failed || problems.length) {
  if (problems.length) console.error(`Page errors:\n${problems.join('\n')}`);
  Deno.exit(1);
}
