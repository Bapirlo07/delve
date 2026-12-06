#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys --allow-write --allow-run
// The admin dashboard, seen on real screens: opens every section in headless Chrome on a phone,
// a small phone, a tablet and a desktop against the local dashboard (tools/admin-dev.mjs, started
// here with the question checker's rule checks), and saves a screenshot of each to
// test-results/admin-visual/, with report.md listing them and any errors the pages hit.
//
//   deno task admin-visual            needs Google Chrome or Chromium; CHROME=/path/to/chrome to choose
//
// It checks as it goes (nothing wider than the screen, the bottom bar and More on phones, buttons
// big enough for a thumb, the sidebar on a desktop, ticking several items and acting on them) and
// stops with an error if a check fails.

import puppeteer from 'npm:puppeteer-core@23.11.1';
import { startAdmin } from './admin-dev.mjs';

const OUT = new URL('../test-results/admin-visual/', import.meta.url);
const PORT = 8791;
const VIEWS = {
  phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  small: { width: 360, height: 740, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  tablet: { width: 820, height: 1180, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1 },
};
const SECTIONS = ['overview', 'questions', 'review', 'review/unrecognised_answer', 'checker', 'insights', 'ai', 'data', 'activity', 'new'];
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

async function open(view) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEWS[view]);
  page.on('pageerror', e => problems.push(`${view}: page error: ${e.message}`));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`${view}: console: ${m.text()}`); });
  // Bulk actions ask first; say yes.
  page.on('dialog', d => d.accept());
  await page.goto(admin.url, { waitUntil: 'networkidle0' });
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
  const smallButtons = [...document.querySelectorAll('#main .btn, .bulk .btn')]
    .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height < 40; })
    .map(e => e.textContent.trim().slice(0, 30));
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

async function sections(view) {
  const p = await open(view);
  // A question's own page too, with its answers table and forms.
  const { rows: [q] } = await db.query(`select id from questions where status = 'approved' order by answer_diversity desc limit 1`);
  for (const s of [...SECTIONS, `question/${q.id}`]) {
    await go(p, s);
    const m = await measure(p);
    check(m.scrollWidth <= m.vw && !m.tooWide.length, `${view} · ${s}: nothing wider than the screen${m.tooWide.length ? ` (${m.tooWide.join(', ')})` : ''}`);
    check(!m.toastPeeks, `${view} · ${s}: no hidden toast peeking in`);
    if (PHONE.has(view)) {
      check(!m.scrollingTables, `${view} · ${s}: tables show as cards, with no sideways scrolling`);
      check(m.nav.position === 'fixed' && Math.abs(m.nav.bottom - m.innerHeight) < 2 && m.nav.height < 80, `${view} · ${s}: the section bar sits along the bottom (${Math.round(m.nav.height)}px tall)`);
      check(!m.smallButtons.length, `${view} · ${s}: buttons are big enough for a thumb${m.smallButtons.length ? ` (${m.smallButtons.join(', ')})` : ''}`);
    } else if (view === 'desktop') {
      check(m.nav.position !== 'fixed' && m.nav.height > 300 && m.sections === 8 && !m.more, `${view} · ${s}: the sidebar shows all 8 sections and no More`);
    }
    await shot(p, s.startsWith('question/') ? 'question' : s);
  }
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
  check(more.length === 4 && await page.$eval('#navMoreBtn', b => b.getAttribute('aria-expanded')) === 'true', `phone: More opens with ${more.join(', ')}`);
  await shot(p, 'more-open');
  await page.click('#navMore [data-view="activity"]');
  await page.waitForFunction(() => location.hash === '#activity' && !document.querySelector('#nav').classList.contains('open'));
  check(await page.$eval('#navMoreBtn', b => b.classList.contains('here')), 'phone: choosing Activity goes there, closes More and marks More as where you are');
  await page.click('#navMoreBtn');
  await page.keyboard.press('Escape');
  check(!await page.$eval('#nav', n => n.classList.contains('open')) && await page.evaluate(() => document.activeElement?.id) === 'navMoreBtn', 'phone: Escape closes More and puts focus back on it');
  await page.click('#navMoreBtn');
  await page.mouse.click(200, 200);
  check(!await page.$eval('#nav', n => n.classList.contains('open')), 'phone: a tap outside closes More');
  await p.ctx.close();
}

async function bulkQuestions() {
  const p = await open('phone');
  const { page } = p;
  const { rows: waiting } = await db.query(`select id, text from questions where status = 'reviewing' order by text limit 2`);
  const { rows: [live] } = await db.query(`select id, text from questions where status = 'approved' order by text limit 1`);
  check(waiting.length === 2 && !!live, 'the seed has questions waiting and approved to tick');
  await go(p, 'questions');
  const tick = async text => {
    const boxes = await page.$$(`input[aria-label="Select ${text.replace(/"/g, '\\"')}"]`);
    if (!boxes.length) throw new Error(`no box for ${text}`);
    await boxes[0].click();
  };
  await tick(waiting[0].text);
  check(await page.evaluate(() => location.hash) === '#questions', 'questions: ticking a row doesn\'t open it');
  check(await page.$eval('.bulk', b => !b.hidden && b.textContent.includes('1 question selected')), 'questions: the action bar shows 1 selected');
  await tick(waiting[1].text);
  await tick(live.text);
  await shot(p, 'questions-ticked');
  const approve = await page.$$('.bulk button');
  for (const b of approve) if ((await b.evaluate(x => x.textContent)) === 'Approve') { await b.click(); break; }
  await page.waitForFunction(() => /Approved/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
  const msg = await page.$eval('#toast', t => t.textContent);
  check(/Approved 2 questions/.test(msg) && /1 skipped/.test(msg), `questions: Approve did the 2 it could and skipped the one already approved ("${msg}")`);
  const { rows: after } = await db.query(`select status from questions where id = any($1::uuid[])`, [waiting.map(w => w.id)]);
  check(after.every(r => r.status === 'approved'), 'questions: both are approved in the database');
  await p.ctx.close();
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
  await phoneNav();
  await bulkQuestions();
  await bulkReview();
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
