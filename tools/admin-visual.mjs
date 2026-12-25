#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys --allow-write --allow-run
// The admin dashboard, seen on real screens: opens every section in headless Chrome on a phone,
// a small phone, a tablet and a desktop against the local dashboard (tools/admin-dev.mjs, started
// here with the question checker run on stand-ins for the AI and Wikipedia), and saves a screenshot of each to
// test-results/admin-visual/, with report.md listing them and any errors the pages hit.
//
//   deno task admin-visual            needs Google Chrome or Chromium; CHROME=/path/to/chrome to choose
//
// It checks as it goes (nothing wider than the screen, the bottom bar and More on phones, buttons
// and fields big enough for a thumb, the sidebar on a desktop, ticking several items and acting on
// them, applying the checker's suggestions, Run now, the Checker page looking for news without
// losing unsaved settings, signing in with the password or the emailed code, being refused and locked
// out, changing the password, logging out and running out of time) and stops with an error if a
// check fails.

import puppeteer from 'npm:puppeteer-core@23.11.1';
import { startAdmin, addGameActivity, SIGNIN_CODE, SIGNIN_PASSWORD, DEMO_QUESTION } from './admin-dev.mjs';
import { createQuestion, setStatus, approveQuestion } from '../engine/question-bank.js';
import { raidConfig } from '../engine/raid.js';
import { processCheckerRuns } from '../engine/checker.js';
import { currentDay, addDays } from '../engine/scheduler.js';

const OUT = new URL('../test-results/admin-visual/', import.meta.url);
const PORT = 8791;
const VIEWS = {
  phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  small: { width: 360, height: 740, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  tablet: { width: 820, height: 1180, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1 },
};
const SECTIONS = ['overview', 'questions', 'review', 'review/unrecognised_answer', 'checker', 'schedule', 'players', 'insights', 'ai', 'data', 'activity', 'settings', 'new'];
const NAV_SECTIONS = 11;
const PHONE = new Set(['phone', 'small']);

const chrome = Deno.env.get('CHROME') || ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(p => { try { return Deno.statSync(p).isFile; } catch { return false; } });
if (!chrome) { console.error('No Chrome found. Set CHROME=/path/to/chrome.'); Deno.exit(1); }

await Deno.remove(OUT, { recursive: true }).catch(() => {});
await Deno.mkdir(OUT, { recursive: true });
const admin = await startAdmin({ port: PORT, checker: true, quiet: true });
const { db } = admin;
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--force-color-profile=srgb'] });
const shots = [];
const problems = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const check = (ok, what) => { if (!ok) throw new Error(`Check failed: ${what}`); console.log(`  ok  ${what}`); };

async function open(view, url = admin.url) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEWS[view]);
  page.on('pageerror', e => problems.push(`${view}: page error: ${e.message}`));
  // Errors, and warnings about anything deprecated (a page meta tag, say).
  page.on('console', m => {
    if ((m.type() === 'error' && !/Failed to load resource/.test(m.text())) || /deprecated/i.test(m.text())) problems.push(`${view}: console: ${m.text()}`);
  });
  // Bulk actions ask first; say yes.
  page.on('dialog', d => d.accept());
  await page.goto(url, { waitUntil: 'networkidle0' });
  return { page, ctx, view };
}

// Goes to a section and waits until it has loaded.
async function go(p, hash) {
  await p.page.evaluate(h => { location.hash = h; }, hash);
  await p.page.waitForFunction(() => !document.querySelector('#main')?.textContent.startsWith('Loading'), { timeout: 10000 });
  await sleep(150);
}

async function shot(p, name) {
  const file = `${String(shots.length + 1).padStart(2, '0')}-${name.replace(/\W+/g, '-')}-${p.view}.png`;
  await p.page.screenshot({ path: new URL(file, OUT).pathname, fullPage: true });
  shots.push({ name, view: p.view, file });
}

// What the page looks like right now, for the checks.
const measure = p => p.page.evaluate(() => {
  const vw = document.documentElement.clientWidth;
  const nav = document.querySelector('#nav').getBoundingClientRect();
  // A table may scroll sideways inside its own box on wider screens; nothing else may stick out.
  const tooWide = [...document.querySelectorAll('#main *, .top *')]
    .filter(e => !e.parentElement.closest('.table-wrap') || getComputedStyle(e.closest('.table-wrap')).overflowX === 'visible')
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > vw + 1; })
    .map(e => `${e.tagName.toLowerCase()}.${e.className || ''}`.slice(0, 60));
  const scrollingTables = [...document.querySelectorAll('.table-wrap')].filter(w => w.scrollWidth > w.clientWidth + 1).length;
  const smallButtons = [...document.querySelectorAll('#main .btn, .bulk .btn, #main input:not([type=checkbox]):not([type=radio]), #main select, #main textarea')]
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height < 40; })
    .map(e => (e.textContent.trim() || e.getAttribute('aria-label') || e.id || e.tagName).slice(0, 30));
  return {
    scrollWidth: document.documentElement.scrollWidth, vw, tooWide: tooWide.slice(0, 5), smallButtons, scrollingTables,
    nav: { top: nav.top, bottom: nav.bottom, height: nav.height, position: getComputedStyle(document.querySelector('#nav')).position },
    sections: [...document.querySelectorAll('#nav [data-view]')].filter(b => b.offsetParent).length,
    more: !!document.querySelector('#navMoreBtn').offsetParent,
    // A toast that isn't showing must be wholly off the screen.
    toastPeeks: !document.querySelector('#toast').classList.contains('show') && document.querySelector('#toast').getBoundingClientRect().top < innerHeight,
    innerHeight,
  };
});

// Opens a section and checks it fits the screen, then saves a screenshot.
async function checkSection(p, s, name = s) {
  const { view } = p;
  await go(p, s);
  const m = await measure(p);
  check(m.scrollWidth <= m.vw && !m.tooWide.length, `${view} · ${name}: nothing wider than the screen${m.tooWide.length ? ` (${m.tooWide.join(', ')})` : ''}`);
  check(!m.toastPeeks, `${view} · ${name}: no hidden toast peeking in`);
  if (PHONE.has(view)) {
    check(!m.scrollingTables, `${view} · ${name}: tables show as cards, with no sideways scrolling`);
    check(m.nav.position === 'fixed' && Math.abs(m.nav.bottom - m.innerHeight) < 2 && m.nav.height < 80, `${view} · ${name}: the section bar sits along the bottom (${Math.round(m.nav.height)}px tall)`);
    check(!m.smallButtons.length, `${view} · ${name}: buttons and fields are big enough for a thumb${m.smallButtons.length ? ` (${m.smallButtons.join(', ')})` : ''}`);
  } else if (view === 'desktop') {
    check(m.nav.position !== 'fixed' && m.nav.height > 300 && m.sections === NAV_SECTIONS && !m.more, `${view} · ${name}: the sidebar shows all ${NAV_SECTIONS} sections and no More`);
  }
  await shot(p, name);
}

async function sections(view) {
  const p = await open(view);
  // A question's own page too, with its answers table and forms.
  const { rows: [q] } = await db.query(`select id from questions where status = 'approved' order by answer_diversity desc limit 1`);
  for (const s of SECTIONS) await checkSection(p, s);
  await checkSection(p, `question/${q.id}`, 'question');
  await p.ctx.close();
}

async function phoneNav() {
  const p = await open('phone');
  const { page } = p;
  await go(p, 'overview');
  const visible = await page.$$eval('#nav > button, #nav .nav-more button', bs => bs.filter(b => b.offsetParent).map(b => b.textContent.trim().split(/\s+/)[0]));
  check(visible.join(',') === 'Overview,Questions,Review,Checker,More', `phone: the bottom bar shows ${visible.join(', ')}`);
  await page.click('#navMoreBtn');
  const more = await page.$$eval('#navMore button', bs => bs.filter(b => b.offsetParent).map(b => b.textContent.trim()));
  check(more.length === NAV_SECTIONS - 4 && await page.$eval('#navMoreBtn', b => b.getAttribute('aria-expanded')) === 'true', `phone: More opens with ${more.join(', ')}`);
  await shot(p, 'more-open');
  await page.click('#navMore [data-view="activity"]');
  // The address changes at once; the section follows when the browser gets to the change.
  await page.waitForFunction(() => location.hash === '#activity' && !document.querySelector('#nav').classList.contains('open')
    && document.querySelector('#navMore [data-view="activity"]').getAttribute('aria-current') === 'page');
  check(await page.$eval('#navMoreBtn', b => b.classList.contains('here')), 'phone: choosing Activity goes there, closes More and marks More as where you are');
  await page.click('#navMoreBtn');
  await page.keyboard.press('Escape');
  check(!await page.$eval('#nav', n => n.classList.contains('open')) && await page.evaluate(() => document.activeElement?.id) === 'navMoreBtn', 'phone: Escape closes More and puts focus back on it');
  await page.click('#navMoreBtn');
  await page.mouse.click(200, 200);
  check(!await page.$eval('#nav', n => n.classList.contains('open')), 'phone: a tap outside closes More');
  await p.ctx.close();
}

// The checker's suggestions for a waiting question, as boxes to tick: what the form under a
// question shows, or null when there is none.
const fixForm = (page, text) => page.evaluate(t => {
  const within = [...document.querySelectorAll('#main .item')].find(i => i.textContent.includes(t) && i.querySelector('.fixes'))
    || (document.querySelector('#main').textContent.includes(t) ? document.querySelector('#main') : null);
  const f = within?.querySelector('.fixes');
  if (!f) return null;
  const said = b => b.closest('label').querySelector('span');
  return {
    groups: [...f.querySelectorAll('legend')].map(l => l.firstChild.textContent),
    boxes: Object.fromEntries([...f.querySelectorAll('input[type=checkbox]')].map(b => [`${b.name}: ${said(b).firstChild.textContent}`, b.checked])),
    notes: [...f.querySelectorAll('input[type=checkbox]')].map(b => said(b).querySelector('.muted')?.textContent || ''),
    tiers: Object.fromEntries([...f.querySelectorAll('.fix-add select')].map(s => [s.getAttribute('aria-label'), s.selectedOptions[0].textContent])),
    bot: f.closest('.bot').textContent,
    tone: f.closest('.bot').className,
  };
}, text);

// Taps Apply ticked under a question and waits for what it says it did.
async function applyTicked(page, text) {
  const btn = await page.evaluateHandle(t => {
    const within = [...document.querySelectorAll('#main .item')].find(i => i.textContent.includes(t) && i.querySelector('.fixes')) || document.querySelector('#main');
    return within.querySelector('.fixes button[type="submit"]');
  }, text);
  // Mid-screen, clear of the section bar along the bottom of a phone.
  await btn.evaluate(b => b.scrollIntoView({ block: 'center' }));
  await btn.click();
  await page.waitForFunction(() => /^Done: /.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  await sleep(300);
  return page.$eval('#toast', t => t.textContent);
}

// One-tap fixes: on a phone in Review, apply what the checker calls wrong and missing; then on a
// desktop, on the question's own page, the tier changes it proposed from page views. A question
// where the AI disputes answers Wikidata lists says the two disagree and leaves its boxes unticked.
async function checkerFixes() {
  const { rows: [q] } = await db.query('select id from questions where text = $1', [DEMO_QUESTION]);
  const answers = async () => Object.fromEntries((await db.query('select canonical, active, provisional_tier from accepted_answers where question_id = $1', [q.id])).rows
    .map(a => [a.canonical, a.active ? a.provisional_tier : 'off']));
  const tierBoxes = f => Object.entries(f.boxes).filter(([k]) => k.startsWith('tier: '));

  let p = await open('phone');
  let { page } = p;
  await go(p, 'review');
  let f = await fixForm(page, DEMO_QUESTION);
  check(!!f && f.groups.join() === 'Switch off,Add,Change tier', `fixes: a waiting question's suggestions come as boxes to tick (${f?.groups.join(', ')})`);
  check(f.boxes['off: Vulcan'] === true && f.boxes['off: Planet Nine'] === false && f.boxes['add: Haumea'] === true && f.boxes['add: Sedna'] === true,
    'fixes: what the AI calls wrong or missing starts ticked, what it only doubts doesn\'t');
  check(tierBoxes(f).length === 2 && tierBoxes(f).every(([, on]) => on) && 'tier: Earth: Relic → Copper' in f.boxes && 'tier: Makemake: Copper → Relic' in f.boxes,
    `fixes: page views propose moving Earth up and Makemake down (${tierBoxes(f).map(([k]) => k.slice(6)).join(', ')})`);
  check(f.tiers['Tier for Haumea'] === 'Relic' && f.tiers['Tier for Sedna'] === 'Gold', `fixes: an answer to add gets a tier from its page views, or Gold without any (${JSON.stringify(f.tiers)})`);
  await shot(p, 'checker-fixes');
  // The tier changes wait for the desktop: untick them here.
  await page.evaluate(() => document.querySelectorAll('.fixes input[name="tier"]').forEach(b => b.click()));
  let msg = await applyTicked(page, DEMO_QUESTION);
  let now = await answers();
  check(msg === 'Done: switched off 1, added 2' && now.Vulcan === 'off' && now.Haumea === 3 && now.Sedna === 2 && now.Earth === 3,
    `fixes: Apply ticked switches Vulcan off and adds the two missing answers, and leaves the unticked tiers alone ("${msg}")`);
  await page.waitForFunction(t => [...document.querySelectorAll('#main .item')].some(i => i.textContent.includes(t) && /Applied from this verdict/.test(i.textContent)), { timeout: 10000 }, DEMO_QUESTION);
  f = await fixForm(page, DEMO_QUESTION);
  check(f.groups.join() === 'Switch off,Change tier' && Object.keys(f.boxes).length === 3 && /Applied from this verdict: 1 switched off, 2 added\./.test(f.bot),
    'fixes: afterwards the note says what was applied, and only what is left can be ticked');
  const m = await measure(p);
  check(m.scrollWidth <= m.vw && !m.tooWide.length && !m.smallButtons.length, 'fixes: on a phone the form fits the screen, with boxes and tier pickers big enough for a thumb');
  await p.ctx.close();

  p = await open('desktop');
  ({ page } = p);
  await go(p, `question/${q.id}`);
  f = await fixForm(page, DEMO_QUESTION);
  check(!!f && f.groups.join() === 'Switch off,Change tier' && f.boxes['off: Planet Nine'] === false && tierBoxes(f).every(([, on]) => on),
    'fixes: the question\'s own page offers what is left: the doubted answer unticked, the tier changes ticked');
  msg = await applyTicked(page, DEMO_QUESTION);
  now = await answers();
  check(msg === 'Done: moved 2 to another tier' && now.Earth === 0 && now.Makemake === 3 && now['Planet Nine'] === 3, `fixes: the tier changes are applied, the doubted answer stays in play ("${msg}")`);
  await page.waitForFunction(() => /2 moved to another tier/.test(document.querySelector('#main .bot')?.textContent), { timeout: 10000 });
  f = await fixForm(page, DEMO_QUESTION);
  check(f.groups.join() === 'Switch off' && Object.keys(f.boxes).join() === 'off: Planet Nine', 'fixes: only the doubted answer is left to tick');
  await shot(p, 'checker-fixes-applied');

  // The stand-in AI calls the last two presidents wrong; Wikidata lists them.
  const { rows: [pres] } = await db.query(`select id from questions where text = 'Name a president of the United States'`);
  await go(p, `question/${pres.id}`);
  f = await fixForm(page, 'Name a president of the United States');
  check(!!f && /The AI and Wikidata disagree about 2 answers/.test(f.bot) && !/bot-bad/.test(f.tone),
    'fixes: answers Wikidata lists that the AI disputes are called a disagreement, not wrong');
  check(f.groups.join() === 'Switch off' && Object.values(f.boxes).length === 2 && Object.values(f.boxes).every(on => !on) && f.notes.every(n => /Wikidata lists it/.test(n)),
    'fixes: the disputed answers can be switched off, but neither box starts ticked');
  await shot(p, 'checker-disagreement');

  await go(p, 'activity');
  const log = await page.$eval('#main', el => el.textContent);
  check(/Applied the checker's suggestions/.test(log) && /Vulcan/.test(log) && /Haumea/.test(log), 'fixes: Activity says which suggestions were applied');
  await p.ctx.close();
}

// Run now with a way to start the checker at once (live: a GitHub token on the admin function;
// here the checker runs in this process three seconds later). The page says it was started, and
// shows the run finished without being reloaded.
async function runNow() {
  const p = await open('phone');
  const { page } = p;
  await go(p, 'checker');
  const { rows: [{ n: before }] } = await db.query('select count(*)::int as n from checker_runs');
  const button = () => page.evaluate(() => {
    const b = [...document.querySelectorAll('#main .actions > button.btn-main')][0];
    return b ? { label: b.textContent, disabled: b.disabled, note: b.parentElement.querySelector('.muted')?.textContent || '' } : null;
  });
  let b = await button();
  check(b?.label === 'Run now' && !b.disabled && /usually begins within a minute/.test(await page.$eval('#main > p', el => el.textContent)),
    'run now: the page says a run starts within a minute');
  await page.evaluate(() => { globalThis.sameLoad = true; });
  const btn = await page.$('#main .actions > button.btn-main');
  await btn.evaluate(x => x.scrollIntoView({ block: 'center' }));
  await btn.click();
  await page.waitForFunction(() => /^Started on GitHub/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  await page.waitForFunction(() => document.querySelector('#main .actions > button.btn-main')?.textContent === 'Run waiting to start', { timeout: 10000 });
  b = await button();
  check(b.disabled && /started on GitHub .*waiting for it to begin/.test(b.note) && !await page.$eval('#toast', t => t.classList.contains('error')),
    `run now: it is started at once, and can't be asked for twice ("${b.note}")`);
  await shot(p, 'checker-run-waiting');
  // The page looks again every ten seconds.
  await page.waitForFunction(() => {
    const x = document.querySelector('#main .actions > button.btn-main');
    return x?.textContent === 'Run now' && !x.disabled;
  }, { timeout: 45000 });
  const { rows: runs } = await db.query(`select status::text as status, trigger, dispatched_at, result from checker_runs order by id desc limit 1`);
  const { rows: [{ n: after }] } = await db.query('select count(*)::int as n from checker_runs');
  const card = await page.$$eval('#main .card', cs => cs.map(c => c.textContent).find(t => /Last run/.test(t)));
  check(after === before + 1 && runs[0].status === 'succeeded' && runs[0].trigger === 'dashboard' && !!runs[0].dispatched_at && /Last run · Done/.test(card)
    && await page.evaluate(() => globalThis.sameLoad === true), 'run now: the page shows the run done, without a reload');
  await shot(p, 'checker-run-done');
  await p.ctx.close();
}

// The Checker page while a run waits: it looks for news every ten seconds, in one loop however
// often the page is drawn again, and never redraws over settings that aren't saved yet.
async function checkerWatch() {
  const p = await open('desktop');
  const { page } = p;
  const { rows: [{ value: config }] } = await db.query(`select value from scoring_config where key = 'checker'`);
  // A run asked for that nothing starts yet (as without a GitHub token).
  await db.query(`insert into checker_runs (status, trigger) values ('queued', 'dashboard')`);
  let looks = 0, hold = true;
  await page.setRequestInterception(true);
  page.on('request', r => {
    if (r.method() !== 'POST' || !r.url().endsWith('/functions/v1/admin') || !/"checkerOverview"/.test(r.postData() || '')) return r.continue();
    looks++;
    if (!hold) return r.continue();
    // The page's own first look for news: its reply comes three seconds late.
    hold = false;
    setTimeout(() => r.continue(), 3000);
  });
  hold = false;
  await go(p, 'checker');
  const label = () => page.$eval('#main .actions > button.btn-main', b => b.textContent);
  const save = async () => {
    const b = await page.$('#main form.panel button[type="submit"]');
    await b.evaluate(x => x.scrollIntoView({ block: 'center' }));
    await b.click();
    await page.waitForFunction(() => /^Settings saved/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
    await page.waitForFunction(() => !document.querySelector('#main')?.textContent.startsWith('Loading') && !!document.querySelector('#main form.panel'), { timeout: 10000 });
    await sleep(300);
  };
  check(await label() === 'Start it now', 'checker page: a run that waits can be started');

  // Saving the settings draws the page again while that look is still waiting for its reply.
  hold = true;
  const start = looks;
  while (looks === start) await sleep(100);
  await save();
  await sleep(3200);          // the late reply has arrived by now
  const before = looks;
  await sleep(11500);         // the new page's first look falls in here; an old loop's would too
  check(looks - before === 1, `checker page: one loop looks for news after the page is drawn again (${looks - before} looks in the time for one)`);

  // A setting changed and not saved, with the focus somewhere else. The run finishes meanwhile.
  await page.$eval('#ckMax', el => el.scrollIntoView({ block: 'center' }));
  await page.click('#ckMax', { clickCount: 3 });
  await page.keyboard.type('77');
  await page.$eval('#ckMax', el => el.blur());
  const done = await processCheckerRuns(db, {}, { queuedOnly: true });
  const seen = looks;
  while (looks === seen) await sleep(100);
  await sleep(800);
  const kept = await page.$eval('#ckMax', el => el.value);
  check(done?.status === 'succeeded' && kept === '77' && await label() === 'Start it now',
    `checker page: news doesn't redraw the page over an unsaved setting (${JSON.stringify({ kept, run: done?.status })})`);
  await save();
  const { rows: [{ value: saved }] } = await db.query(`select value from scoring_config where key = 'checker'`);
  const card = await page.$$eval('#main .card', cs => cs.map(c => c.textContent).find(t => /Last run/.test(t)));
  check(saved.max_items === 77 && await page.$eval('#ckMax', el => el.value) === '77' && await label() === 'Run now' && /Last run · Done/.test(card),
    'checker page: saving keeps the change, and the page then shows the finished run');
  await db.query(`update scoring_config set value = $1::jsonb where key = 'checker'`, [JSON.stringify(config)]);
  await p.ctx.close();
}

// Ticks the box of the question or item called text.
async function tick(page, text) {
  const boxes = await page.$$(`input[aria-label="Select ${text.replace(/"/g, '\\"')}"]`);
  if (!boxes.length) throw new Error(`no box for ${text}`);
  // Mid-screen first: near the bottom, the bulk bar or the section bar floats over it and would
  // take the tap.
  await boxes[0].evaluate(b => b.scrollIntoView({ block: 'center' }));
  await boxes[0].click();
}

// Taps a button in the bulk bar by its label.
async function bulkButton(page, label) {
  for (const b of await page.$$('.bulk button')) if ((await b.evaluate(x => x.textContent)) === label) return b.click();
  throw new Error(`no ${label} button in the bulk bar`);
}

async function bulkQuestions() {
  const p = await open('phone');
  const { page } = p;
  const { rows: waiting } = await db.query(`select id, text from questions where status = 'reviewing' order by text limit 3`);
  const { rows: [live] } = await db.query(`select id, text from questions where status = 'approved' order by text limit 1`);
  check(waiting.length === 3 && !!live, 'the seed has questions waiting and approved to tick');
  // One waiting question goes back to pending, so Start review has one it's meant for.
  const [pending, ...reviewing] = waiting;
  await setStatus(db, pending.id, 'pending', { actor: admin.user });
  await go(p, 'questions');
  // Ticking the first one brings up the bar; the hidden message box must not rise into view as
  // the page makes room for it.
  const flash = await page.evaluate(async label => {
    const t = document.querySelector('#toast');
    [...document.querySelectorAll('td .pick input')].find(b => b.getAttribute('aria-label') === label).click();
    const tops = [];
    const t0 = performance.now();
    await new Promise(done => {
      const f = () => { tops.push(t.getBoundingClientRect().top); if (performance.now() - t0 < 500) requestAnimationFrame(f); else done(); };
      requestAnimationFrame(f);
    });
    return { frames: tops.length, onScreen: tops.filter(y => y < innerHeight).length, highest: Math.round(Math.min(...tops)) };
  }, `Select ${reviewing[0].text}`);
  check(!flash.onScreen, `questions: the hidden message stays off the screen as the bar comes up (${JSON.stringify(flash)})`);
  check(await page.evaluate(() => location.hash) === '#questions', 'questions: ticking a row doesn\'t open it');
  check(await page.$eval('.bulk', b => !b.hidden && b.textContent.includes('1 question selected')), 'questions: the action bar shows 1 selected');

  // The bar floats over the page; the end of the list must still scroll clear of it. (The page
  // makes room once the bar has been laid out, a frame after the tick.)
  await sleep(200);
  await page.evaluate(() => document.scrollingElement.scrollTo(0, document.scrollingElement.scrollHeight));
  await sleep(200);
  const clear = await page.evaluate(() => {
    const bar = document.querySelector('.bulk').getBoundingClientRect();
    const pager = document.querySelector('.pager').getBoundingClientRect();
    const last = [...document.querySelectorAll('.table-wrap tr')].at(-1).getBoundingClientRect();
    return { barTop: Math.round(bar.top), pagerBottom: Math.round(pager.bottom), lastBottom: Math.round(last.bottom) };
  });
  check(clear.pagerBottom <= clear.barTop && clear.lastBottom <= clear.barTop, `questions: scrolled to the end, the pager and the last question are above the bulk bar (${JSON.stringify(clear)})`);

  await tick(page, reviewing[1].text);
  await tick(page, live.text);
  await tick(page, pending.text);
  await shot(p, 'questions-ticked');
  // Start review is only for pending questions: the live one and the ones in review stay put.
  await bulkButton(page, 'Start review');
  await page.waitForFunction(() => /Moved to review/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  let msg = await page.$eval('#toast', t => t.textContent);
  check(/Moved to review 1 question/.test(msg) && /3 skipped \(only pending questions start review\)/.test(msg), `questions: Start review moved only the pending one ("${msg}")`);
  const status = async id => (await db.query('select status from questions where id = $1', [id])).rows[0].status;
  check(await status(live.id) === 'approved' && await status(pending.id) === 'reviewing', 'questions: the live question is still approved, the pending one is in review');
  check(await page.evaluate(() => !document.querySelector('[inert]') && !document.body.classList.contains('bulk-busy')), 'questions: the dashboard is usable again after the run');

  await go(p, 'questions');
  await tick(page, reviewing[0].text);
  await tick(page, reviewing[1].text);
  await tick(page, live.text);
  await sleep(200);
  const overlap = await page.evaluate(() => {
    const t = document.querySelector('#toast').getBoundingClientRect();
    const b = document.querySelector('.bulk').getBoundingClientRect();
    return { showing: document.querySelector('#toast').classList.contains('show'), toastBottom: Math.round(t.bottom), barTop: Math.round(b.top) };
  });
  check(overlap.showing && overlap.toastBottom <= overlap.barTop, `questions: the last run's message sits above the bulk bar, not over its buttons (${JSON.stringify(overlap)})`);
  await bulkButton(page, 'Approve');
  await page.waitForFunction(() => /Approved/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  msg = await page.$eval('#toast', t => t.textContent);
  check(/Approved 2 questions/.test(msg) && /1 skipped/.test(msg), `questions: Approve did the 2 it could and skipped the one already approved ("${msg}")`);
  const { rows: after } = await db.query(`select status from questions where id = any($1::uuid[])`, [reviewing.map(w => w.id)]);
  check(after.every(r => r.status === 'approved'), 'questions: both are approved in the database');
  await p.ctx.close();
}

// A run where things go wrong: one question was moved by someone else after the list loaded, and
// the sign-in runs out partway. Every ticked question is accounted for in the message, and while
// it runs the rest of the dashboard waits but the bar's progress stays readable.
async function bulkFailures() {
  const live = await startAdmin({ port: PORT + 3, signin: true, quiet: true });
  const { db } = live;
  const p = await open('phone', live.url);
  const { page } = p;
  await onLogin(page);
  await typePassword(page, SIGNIN_PASSWORD);
  await onDashboard(page);
  await go(p, 'questions');
  const shown = await page.$$eval('#main tbody tr', trs => trs.filter(tr => tr.querySelector('.s-approved'))
    .map(tr => tr.querySelector('td .pick input').getAttribute('aria-label').replace(/^Select /, '')).slice(0, 4));
  check(shown.length === 4, `failures: 4 approved questions on the page to tick (${shown.length})`);
  const { rows } = await db.query('select id, text from questions where text = any($1::text[])', [shown]);
  const ids = shown.map(t => rows.find(r => r.text === t).id);
  for (const t of shown) await tick(page, t);
  check(await page.$eval('.bulk', b => b.textContent.includes('4 questions selected')), 'failures: all 4 ticked');
  // Someone else publishes the first one meanwhile; this page still says approved.
  await setStatus(db, ids[0], 'published', { actor: live.user });
  // The second move is slow, to look at the page mid-run; the third finds the sign-in gone.
  let n = 0;
  await page.setRequestInterception(true);
  page.on('request', r => {
    if (r.method() !== 'POST' || !r.url().endsWith('/functions/v1/admin') || !/"setStatus"/.test(r.postData() || '')) return r.continue();
    n++;
    if (n === 2) return setTimeout(() => r.continue(), 2000);
    if (n === 3) return r.respond({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: { code: 'signed_out', message: 'Sign in first' } }) });
    return r.continue();
  });
  await bulkButton(page, 'Publish');
  await page.waitForFunction(() => /Publishing 2 of 4/.test(document.querySelector('.bulk b')?.textContent), { timeout: 5000 });
  const mid = await page.evaluate(() => ({
    navWaits: document.querySelector('#nav').inert,
    listWaits: !!document.querySelector('.table-wrap').closest('[inert]'),
    barReadable: !document.querySelector('.bulk').closest('[inert]'),
    progressRole: document.querySelector('.bulk b').getAttribute('role'),
  }));
  check(mid.navWaits && mid.listWaits && mid.barReadable && mid.progressRole === 'status', `failures: mid-run the rest waits while the bar's progress stays readable (${JSON.stringify(mid)})`);
  // Back (or any change of address) mid-run doesn't swap in a section whose buttons work.
  await page.evaluate(() => { location.hash = 'review'; });
  await sleep(200);
  check(await page.evaluate(() => !!document.querySelector('#main .table-wrap')?.closest('[inert]') && document.querySelector('#main h1').textContent === 'Questions'),
    'failures: going to another section mid-run waits for the run');
  await shot(p, 'bulk-running');
  // The run ends on the sign-in page, which says how far it got.
  await onLogin(page);
  const msg = await text(page, '#runNote');
  await shot(p, 'bulk-stopped');
  check(/^Published 1 question/.test(msg) && /1 couldn't be done: It's published now, not approved/.test(msg) && /stopped: Sign in first \(2 left undone\)/.test(msg),
    `failures: the message accounts for all 4 ("${msg}")`);
  const { rows: st } = await db.query('select id, status from questions where id = any($1::uuid[])', [ids]);
  const statuses = ids.map(id => st.find(r => r.id === id).status);
  check(statuses.join() === 'published,published,approved,approved', `failures: only the one this page could move was published by it (${statuses.join(', ')})`);
  await p.ctx.close();
  await live.stop();
}

// On a question's own page: someone else publishes it meanwhile, so Publish is refused, and the
// page then shows it as it is now.
async function staleQuestionPage() {
  const p = await open('desktop');
  const { page } = p;
  const { rows: [q] } = await db.query(`select id from questions where status = 'approved' order by text limit 1`);
  await go(p, `question/${q.id}`);
  await setStatus(db, q.id, 'published', { actor: admin.user });
  for (const b of await page.$$('#main .btn')) if ((await b.evaluate(x => x.textContent)) === 'Publish') { await b.click(); break; }
  await page.waitForFunction(() => /someone else changed it/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  await page.waitForFunction(() => !!document.querySelector('#main .item-head .s-published'), { timeout: 10000 });
  const btns = await page.$$eval('#main .btn', bs => bs.map(b => b.textContent));
  check(!btns.includes('Publish') && btns.includes('Send back for review'), `question page: a refused move shows the question as it is now (${btns.filter(b => !/Save|Add|Switch/.test(b)).join(', ')})`);
  await p.ctx.close();
}

// The last page of a filtered list, emptied by a bulk move: the list comes back on the last page
// that still has questions, not on an empty page past the end.
async function lastPageEmptied() {
  for (let i = 1; i <= 55; i++) {
    await createQuestion(db, { text: `Name a paging test thing number ${i}`, category: 'general-knowledge', answers: [`Paging thing ${i}`] }, { actor: admin.user });
  }
  const pending = Number((await db.query(`select count(*) as n from questions where status = 'pending'`)).rows[0].n);
  check(pending > 50 && pending <= 100, `paging: two pages of pending questions (${pending})`);
  const p = await open('desktop');
  const { page } = p;
  await go(p, 'questions');
  await page.select('#qStatus', 'pending');
  await page.click('#main form button[type="submit"]');
  await page.waitForFunction(() => /^Page 1 of 2/.test(document.querySelector('.pager span')?.textContent), { timeout: 10000 });
  for (const b of await page.$$('.pager button')) if ((await b.evaluate(x => x.textContent)) === 'Next') { await b.click(); break; }
  await page.waitForFunction(() => /^Page 2 of 2/.test(document.querySelector('.pager span')?.textContent), { timeout: 10000 });
  const onPage2 = await page.$$eval('#main tbody tr', trs => trs.length);
  check(onPage2 === pending - 50, `paging: page 2 has the other ${pending - 50}`);
  await page.click('.bulk-head .pick input');
  await bulkButton(page, 'Start review');
  await page.waitForFunction(() => /Moved to review/.test(document.querySelector('#toast').textContent), { timeout: 20000 });
  await page.waitForFunction(() => /^Page 1 of 1/.test(document.querySelector('.pager span')?.textContent), { timeout: 10000 });
  const after = await page.evaluate(() => ({ rows: document.querySelectorAll('#main tbody tr .pick').length, pager: document.querySelector('.pager span').textContent }));
  check(after.rows === 50 && after.pager === 'Page 1 of 1 · 50 questions', `paging: after page 2 is moved out, the list shows the page that's left (${JSON.stringify(after)})`);
  await p.ctx.close();
}

// A slow section, left before it loads: when it does load, it doesn't draw over the section you
// moved to.
async function slowSection() {
  const p = await open('phone');
  const { page } = p;
  await go(p, 'overview');
  let held = 0;
  await page.setRequestInterception(true);
  page.on('request', r => {
    if (r.method() !== 'POST' || !r.url().endsWith('/functions/v1/admin') || !/"listQuestions"/.test(r.postData() || '')) return r.continue();
    held++;
    setTimeout(() => r.continue(), 1500);
  });
  await page.evaluate(() => { location.hash = 'questions'; });
  await sleep(200);
  await page.evaluate(() => { location.hash = 'overview'; });
  await sleep(2500);
  const now = await page.evaluate(() => ({
    h1: document.querySelector('#main h1')?.textContent,
    current: document.querySelector('.nav [aria-current]')?.dataset.view,
  }));
  check(held === 1 && now.h1 === 'Overview' && now.current === 'overview', `a slow section left before it loads doesn't draw over the one you moved to (${JSON.stringify({ held, ...now })})`);
  await p.ctx.close();
}

// The game pages with the game going on: scheduled days, some daily plays, a Raid lobby, and a few
// approved questions spare, so a day's question can be swapped for one meeting every rule.
async function gamePages() {
  await addGameActivity(db);
  for (let i = 1; i <= 7; i++) {
    const answers = Array.from({ length: 8 }, (_, k) => ({ canonical: `Spare answer ${i}-${k}`, provisionalTier: k % 4 }));
    const q = await createQuestion(db, { text: `Name a spare thing, kind ${i}`, category: ['science', 'history', 'sport', 'nature', 'computing', 'geography', 'entertainment'][i - 1], difficulty: (i % 3) + 1, answers }, { actor: admin.user });
    await setStatus(db, q.id, 'reviewing', { actor: admin.user });
    await approveQuestion(db, q.id, { actor: admin.user });
  }
  const today = await currentDay(db);
  const open1 = addDays(today, 2);
  const onDay = async (day, position) => (await db.query(
    `select dq.question_id from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id where d.day = $1 and dq.position = $2`, [day, position])).rows[0].question_id;

  for (const view of Object.keys(VIEWS)) {
    const p = await open(view);
    for (const [s, name] of [['schedule', 'schedule-days'], [`day/${open1}`, 'day-preview'], ['players', 'players-plays'], [`answers/${today}`, 'day-answers'], ['settings', 'settings-filled']]) {
      await checkSection(p, s, name);
    }
    await p.ctx.close();
  }

  const p = await open('phone');
  const { page } = p;
  // Today is locked: a preview with no Swap.
  await go(p, `day/${today}`);
  check(await page.$$eval('#main button', bs => !bs.some(b => b.textContent === 'Swap')) && /Locked/.test(await page.$eval('#main', m => m.textContent)), 'schedule: today\'s preview has no Swap');
  // A day that can change: swap the first question for a chosen one.
  await go(p, `day/${open1}`);
  const firstOut = await onDay(open1, 1);
  const swaps = await page.$$('#main .item .actions button[aria-expanded]');
  check(swaps.length === 7, `schedule: each of the day's 7 questions can be swapped (${swaps.length})`);
  await swaps[0].click();
  await page.waitForSelector('#main .item tbody tr', { timeout: 10000 });
  await shot(p, 'swap-choices');
  const chosen = await page.$eval('#main .item tbody tr a', a => a.getAttribute('href').replace('#question/', ''));
  const use = await page.$('#main .item tbody tr button');
  await use.evaluate(b => b.scrollIntoView({ block: 'center' }));
  await use.click();
  await page.waitForFunction(() => /^Swapped/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  check(await onDay(open1, 1) === chosen, 'schedule: the chosen question takes the first place');
  // The second: the scheduler picks.
  const before = await onDay(open1, 2);
  await page.waitForFunction(() => document.querySelectorAll('#main .item .actions button[aria-expanded]').length === 7, { timeout: 10000 });
  await (await page.$$('#main .item .actions button[aria-expanded]'))[1].click();
  await page.waitForFunction(() => [...document.querySelectorAll('#main .item button')].some(b => b.textContent === 'Let the scheduler pick'), { timeout: 10000 });
  for (const b of await page.$$('#main .item button')) if ((await b.evaluate(x => x.textContent)) === 'Let the scheduler pick') { await b.click(); break; }
  await page.waitForFunction(() => /^Swapped/.test(document.querySelector('#toast').textContent) && document.querySelector('#main h1'), { timeout: 10000 });
  await sleep(300);
  check(await onDay(open1, 2) !== before, 'schedule: the scheduler picks a new second question');
  check(await onDay(open1, 2) !== firstOut, 'schedule: it doesn\'t bring back the question just taken off the day');

  // The players page shows totals, not the names typed in the Raid lobby.
  await go(p, 'players');
  const text = await page.$eval('#main', m => m.textContent);
  check(/In the lobby/.test(text) && !/\bHost\b|\bGuest\b/.test(text), 'players: the Raid lobby is counted, without its players\' names');

  // Settings: a mix that doesn't add up is refused; a change is saved, even with another value
  // already out of its range (set by hand in the database), which is left as it is.
  await db.query(`update scoring_config set value = value || '{"cooldown_days": 400}' where key = 'daily'`);
  await go(p, 'settings');
  const setValue = (sel, v) => page.$eval(sel, (el, val) => { el.value = val; }, String(v));
  await setValue('#set-mix-0', 5);
  await page.click('#main form button[type="submit"]');
  await page.waitForFunction(() => /add up to 7/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  check(await page.$eval('#toast', t => t.classList.contains('error')), 'settings: a difficulty mix that doesn\'t add up to 7 is refused');
  await setValue('#set-mix-0', 2);
  await setValue('#set-raid-lives', 4);
  await page.click('#main form button[type="submit"]');
  await page.waitForFunction(() => /Settings saved/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  check((await raidConfig(db)).lives === 4, 'settings: Hearts saved as 4, with the repeat gap out of range');
  const { rows: [daily] } = await db.query(`select value->>'cooldown_days' as gap from scoring_config where key = 'daily'`);
  check(daily.gap === '400', 'settings: a value nobody changed is left as it is');
  await db.query(`update scoring_config set value = value || '{"cooldown_days": 30}' where key = 'daily'`);

  // Activity says what was swapped and changed.
  await go(p, 'activity');
  const log = await page.$eval('#main', m => m.textContent);
  check(/Swapped a daily question/.test(log) && /question 1: .+ → /.test(log) && /Changed game settings/.test(log) && /Hearts: 4/.test(log),
    'activity: swaps and settings changes are named, with what changed');
  await shot(p, 'activity-game');
  await p.ctx.close();
}

// Signing in as on the live site, with the code from the email, which is how a dashboard on a
// home screen signs in (there the email's link opens the browser instead).
// The sign-in page on every screen, then signing in, being refused, logging out and running out of
// time, the way the live page does it (tools/local-auth.js plays Supabase Auth).
const text = (page, sel) => page.$eval(sel, e => e.textContent.trim());
const onLogin = page => page.waitForFunction(() => location.pathname === '/admin/login/' && document.querySelector('#login') && !document.querySelector('#login').hidden, { timeout: 10000 });
const onDashboard = page => page.waitForFunction(() => location.pathname === '/admin.html' && document.querySelector('#shell') && !document.querySelector('#shell').hidden && !document.querySelector('#main').textContent.startsWith('Loading'), { timeout: 10000 });
async function typePassword(page, value) {
  await page.$eval('#password', i => { i.value = ''; });
  if (value) await page.type('#password', value);
  await page.keyboard.press('Enter');
}
const refused = (page, words) => page.waitForFunction(w => new RegExp(w).test(document.querySelector('#signinNote').textContent) && !document.querySelector('#btnSignIn').disabled, { timeout: 10000 }, words);

async function signinPage() {
  const live = await startAdmin({ port: PORT + 2, signin: true, quiet: true });
  try {
    for (const view of Object.keys(VIEWS)) {
      const p = await open(view, live.url);
      const { page } = p;
      await onLogin(page);
      check(await page.$eval('body', b => !b.querySelector('#shell')) && await text(page, 'h1') === 'Admin Portal', `sign-in · ${view}: the dashboard's address, not signed in, leads to the Admin Portal`);
      const m = await page.evaluate(() => ({
        wide: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        small: [...document.querySelectorAll('#signinForm input, #signinForm button, summary')].filter(e => e.getBoundingClientRect().height < 44).length,
        bottom: document.querySelector('#btnSignIn').getBoundingClientRect().bottom, height: innerHeight, focus: document.activeElement.id,
      }));
      check(!m.wide && !m.small && m.bottom < m.height, `sign-in · ${view}: fits the screen, with fields and buttons big enough to tap`);
      check(m.focus === 'password', `sign-in · ${view}: ready to type the password`);
      await shot(p, 'sign-in');
      await typePassword(page, 'not the password');
      await refused(page, 'isn\'t right');
      await shot(p, 'sign-in-wrong');
      await p.ctx.close();
      await live.db.query('delete from rate_limits');
    }

    const p = await open('desktop', live.url);
    const { page } = p;
    await onLogin(page);
    await typePassword(page, '');
    await refused(page, 'Enter your password');
    check(live.auth.state.passwordTries === Object.keys(VIEWS).length, 'sign-in: an empty password is never sent');
    await page.type('#password', 'peek');
    await page.click('#btnReveal');
    check(await page.$eval('#password', i => i.type) === 'text' && await text(page, '#btnReveal') === 'Hide', 'sign-in: Show shows the password');
    await page.click('#btnReveal');
    check(await page.$eval('#password', i => i.type) === 'password', 'sign-in: Hide hides it again');

    // The answer held back for a moment, to see the button while it waits.
    let release;
    const hold = r => (r.method() === 'POST' && (r.postData() || '').includes('"signIn"') ? new Promise(go => { release = go; }).then(() => r.continue()) : r.continue());
    await page.setRequestInterception(true);
    page.on('request', hold);
    await typePassword(page, SIGNIN_PASSWORD);
    await page.waitForSelector('#btnSignIn.busy:disabled');
    check(await text(page, '#btnSignIn') === 'Signing in…' && await page.$eval('.spinner', e => e.getBoundingClientRect().width > 0), 'sign-in: the button shows it\'s working');
    await shot(p, 'sign-in-busy');
    release();
    await onDashboard(page);
    page.off('request', hold);
    await page.setRequestInterception(false);
    check(await text(page, '#whoRole') === 'Admin', 'sign-in: the right password and Enter open the dashboard');
    check(!await page.evaluate(pw => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, location.href]).includes(pw), SIGNIN_PASSWORD), 'sign-in: the password is kept nowhere in the browser');
    await page.reload({ waitUntil: 'networkidle0' });
    await onDashboard(page);
    await page.goto(new URL('/admin/login/', live.url).href);
    await onDashboard(page);
    check(true, 'sign-in: it stays signed in after a reload, and the sign-in page then leads straight in');

    // A slow connection while the sign-in renews, then an error from Supabase Auth: both pages say
    // they're still trying, then open once a renewal works.
    for (const path of ['/admin.html', '/admin/login/']) {
      let letGo;
      const slow = r => {
        if (letGo || !r.url().includes('/auth/v1/token')) return r.continue();
        return new Promise(go => { letGo = go; }).then(() => r.respond({ status: 500, contentType: 'application/json', body: '{"msg":"trouble"}' }));
      };
      await page.evaluate(() => {
        const key = Object.keys(localStorage).find(k => k.endsWith('-auth-token'));
        localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), expires_at: 1 }));
      });
      await page.setRequestInterception(true);
      page.on('request', slow);
      await page.goto(new URL(path, live.url).href, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !document.querySelector('#waiting').hidden, { timeout: 10000 });
      check(/Still connecting/.test(await text(page, '#waiting')), `sign-in: ${path} says it's still connecting when that is slow`);
      await shot(p, `still-connecting${path === '/admin.html' ? '' : '-login'}`);
      letGo();
      await onDashboard(page);
      page.off('request', slow);
      await page.setRequestInterception(false);
      check(await page.$eval('#waiting', e => e.hidden), `sign-in: ${path} then opens the dashboard, and the message goes`);
    }

    // Supabase Auth in trouble for a moment: the page says so, and nobody is signed out.
    const trouble = r => (r.url().endsWith('/functions/v1/admin') ? r.respond({ status: 503, contentType: 'application/json', body: '{"error":{"code":"auth_unavailable","message":"Try again in a moment."}}' }) : r.continue());
    await page.setRequestInterception(true);
    page.on('request', trouble);
    await page.evaluate(() => { location.hash = 'activity'; });
    await page.waitForFunction(() => /Try again in a moment/.test(document.querySelector('#main').textContent), { timeout: 10000 });
    page.off('request', trouble);
    await page.setRequestInterception(false);
    check(await page.evaluate(() => location.pathname === '/admin.html' && Object.keys(localStorage).some(k => k.endsWith('-auth-token'))), 'sign-in: when the sign-in can\'t be checked for a moment, the page says so and stays signed in');
    await page.evaluate(() => { location.hash = 'overview'; });
    await onDashboard(page);

    // The time runs out: at the next click the page goes to sign in, and comes back to that section.
    for (const s of live.auth.sessions.values()) s.at -= 13 * 3600e3;
    const refresh = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.endsWith('-auth-token')))).refresh_token);
    const renewed = await live.auth.handle(new Request('http://a.test/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: JSON.stringify({ refresh_token: refresh }) }));
    await page.evaluate(t => localStorage.setItem(Object.keys(localStorage).find(k => k.endsWith('-auth-token')), t), await renewed.text());
    await page.evaluate(() => { location.hash = 'activity'; });
    await onLogin(page);
    check(/session has ended/.test(await text(page, '#signinNote')) && live.auth.sessions.size === 0, 'sign-in: after its hours the session ends, on the server too, and the page asks again');
    await shot(p, 'sign-in-expired');
    await typePassword(page, SIGNIN_PASSWORD);
    await onDashboard(page);
    check(await page.evaluate(() => location.hash) === '#activity', 'sign-in: signing in again returns to the same section');

    // A new password, then log out.
    await go(p, 'password');
    const save = async (one, two) => {
      for (const [sel, v] of [['#pwNew', one], ['#pwAgain', two]]) { await page.$eval(sel, i => { i.value = ''; }); await page.type(sel, v); }
      await page.click('.password-form .btn-main');
    };
    const says = words => page.waitForFunction(w => new RegExp(w).test(document.querySelector('#pwNote').textContent), { timeout: 10000 }, words);
    await save('too short', 'too short');
    await says('at least 14');
    await save('a brand new password', 'a brand new passwort');
    await says('don\'t match');
    await shot(p, 'password');
    const other = live.auth.start('password').access_token;
    await save('a brand new password', 'a brand new password');
    await says('Password saved. Every other');
    check(live.auth.userOf(other) === null, 'password: a new one is saved, and other devices are signed out');
    const token = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.endsWith('-auth-token')))).access_token);
    await page.click('#btnSignOut');
    await onLogin(page);
    check(live.auth.userOf(token) === null && await page.evaluate(() => !Object.keys(localStorage).some(k => k.endsWith('-auth-token'))), 'log out: the session is ended on the server and gone from the browser');
    await page.goto(live.url);
    await onLogin(page);
    check(true, 'log out: the dashboard asks for a sign-in again');
    await typePassword(page, SIGNIN_PASSWORD);
    await refused(page, 'isn\'t right');
    check(true, 'password: the old one no longer works');
    for (let i = 0; i < 5; i++) { await typePassword(page, `guess ${i}`); await refused(page, i < 4 ? 'isn\'t right' : 'Too many attempts'); }
    await shot(p, 'sign-in-locked');
    const tries = live.auth.state.passwordTries;
    await typePassword(page, 'a brand new password');
    await refused(page, 'Too many attempts');
    check(live.auth.state.passwordTries === tries, 'sign-in: after five wrong tries even the right password waits');
    await p.ctx.close();
  } finally {
    await live.stop();
  }
}

async function signinWithCode() {
  const live = await startAdmin({ port: PORT + 1, signin: true, quiet: true });
  try {
    const p = await open('phone', live.url);
    const { page } = p;
    await onLogin(page);
    check(await page.$eval('#codeForm', f => f.hidden), 'email sign-in: the code field waits until an email is sent');
    await page.click('#emailWay summary');
    await page.type('#email', 'editor@example.com');
    await page.click('#emailForm button');
    await page.waitForSelector('#codeForm:not([hidden])');
    check(/Check your email/.test(await text(page, '#emailNote')), 'email sign-in: sending the email shows the code field');
    await shot(p, 'sign-in-code');
    await page.type('#code', '000000');
    await page.click('#codeForm button');
    await page.waitForFunction(() => /didn't work/.test(document.querySelector('#codeNote').textContent));
    check(await page.evaluate(() => location.pathname) === '/admin/login/', 'email sign-in: a wrong code is refused');
    // A phone may reload the app while you're in your email: the code field is still there.
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('#codeForm:not([hidden])', { timeout: 10000 });
    check(await page.$eval('#email', i => i.value) === 'editor@example.com', 'email sign-in: after a reload the code field is still there, for the same address');
    // Copied out of the email with spaces around and in it.
    await page.type('#code', ` ${SIGNIN_CODE.slice(0, 3)} ${SIGNIN_CODE.slice(3)} `);
    await page.click('#codeForm button');
    await onDashboard(page);
    check(await text(page, '#whoRole') === 'Admin' && await page.evaluate(() => localStorage.getItem('delve-admin-sent')) === null,
      'email sign-in: the right code, spaces and all, opens the dashboard');
    // Later the sign-in is ended elsewhere: the page asks for a new one, not for the old code.
    live.auth.sessions.clear();
    await page.evaluate(() => { location.hash = 'activity'; });
    await onLogin(page);
    check(await page.$eval('#codeForm', f => f.hidden), 'email sign-in: when the sign-in ends later, the old code field isn\'t offered again');
    await p.ctx.close();
  } finally {
    await live.stop();
  }
}

async function bulkReview() {
  const p = await open('phone');
  const { page } = p;
  const { rows: [{ n: open0 }] } = await db.query(`select count(*)::int as n from question_review_queue where kind = 'unrecognised_answer' and status = 'open'`);
  check(open0 > 0, `review: ${open0} player answer(s) waiting`);
  await go(p, 'review/unrecognised_answer');
  await page.click('.bulk-head .pick input');
  await shot(p, 'review-ticked');
  const btns = await page.$$('.bulk button');
  for (const b of btns) if ((await b.evaluate(x => x.textContent)) === 'Not correct') { await b.click(); break; }
  await page.waitForFunction(() => /Rejected/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  const { rows: [{ n: open1 }] } = await db.query(`select count(*)::int as n from question_review_queue where kind = 'unrecognised_answer' and status = 'open'`);
  check(open1 === 0, 'review: Select all, then Not correct, handled every answer');
  await go(p, 'review/unrecognised_answer');
  check(await page.$eval('#main', m => m.textContent.includes('Nothing waiting')), 'review: the list is empty afterwards');
  await p.ctx.close();
}

async function manifest() {
  const res = await fetch(new URL('admin.webmanifest', admin.url));
  const m = await res.json();
  check(res.ok && m.start_url === 'admin.html' && m.display === 'standalone' && m.icons.length > 0, 'the dashboard has its own app manifest, so it can go on a phone\'s home screen');
}

let failed = null;
try {
  await manifest();
  for (const v of Object.keys(VIEWS)) await sections(v);
  await checkerFixes();
  await runNow();
  await checkerWatch();
  await phoneNav();
  await bulkQuestions();
  await bulkReview();
  await bulkFailures();
  await staleQuestionPage();
  await lastPageEmptied();
  await slowSection();
  await gamePages();
  await signinPage();
  await signinWithCode();
} catch (e) {
  failed = e;
  console.error(e);
}
await browser.close();
await admin.stop();

const report = [
  '# Admin dashboard: visual run',
  '',
  `${new Date().toISOString()} · ${shots.length} screenshots · ${failed ? `stopped: ${failed.message}` : 'every check passed'}`,
  '',
  ...Object.entries(Object.groupBy(shots, s => s.view)).flatMap(([v, list]) => [`## ${v}`, '', ...list.map(x => `- ${x.name}: [${x.file}](${x.file})`), '']),
  '## Page errors',
  '',
  ...(problems.length ? problems.map(p => `- ${p}`) : ['None.']),
  '',
].join('\n');
await Deno.writeTextFile(new URL('report.md', OUT), report);
console.log(`\n${shots.length} screenshots in test-results/admin-visual/ · ${problems.length} page errors${failed ? ' · FAILED' : ''}`);
if (failed || problems.length) Deno.exit(1);
