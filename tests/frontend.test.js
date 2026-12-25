// The game's page, stylesheet and offline worker: what has to stay in step between them, read
// from the files themselves (no browser). tools/beta-visual.mjs and tools/offline-visual.mjs play
// the same things in Chrome.
import { assert, assertEquals } from '@std/assert';

const ROOT = new URL('../', import.meta.url);
const read = path => Deno.readTextFile(new URL(path, ROOT));
const exists = path => Deno.stat(new URL(path, ROOT)).then(() => true, () => false);

const index = await read('index.html');
const sw = await read('sw.js');
const css = await read('css/style.css');
const SHELL = [...sw.match(/const SHELL = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map(m => m[1].replace(/^\.\//, ''));

Deno.test('every file the page loads is cached for offline play under the same version', async () => {
  const loaded = [...index.matchAll(/<(?:script src|link rel="stylesheet" href)="([^"]+)"/g)].map(m => m[1]).filter(u => !/^https?:/.test(u));
  assert(loaded.length > 10);
  for (const url of loaded) {
    // The server settings are fetched fresh every time, never cached.
    if (url === 'js/config.js') continue;
    assert(SHELL.includes(url), `${url} is loaded by index.html but sw.js caches ${SHELL.find(s => s.split('?')[0] === url.split('?')[0]) || 'no copy of it'}`);
  }
  for (const entry of SHELL) if (entry) assert(await exists(entry.split('?')[0]), `sw.js caches ${entry}, which doesn't exist`);
});

Deno.test('every element the game looks up by id is on the page', async () => {
  const ids = new Set([...index.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));
  for (const file of ['js/game.js']) {
    const src = await read(file);
    const used = new Set([...src.matchAll(/\$\('#([\w-]+)/g), ...src.matchAll(/getElementById\('([\w-]+)'\)/g)].map(m => m[1]));
    for (const id of used) assert(ids.has(id), `${file} uses #${id}, which index.html doesn't have`);
  }
});

Deno.test('How to play has a page for each dot, and says what the game does', async () => {
  const pages = index.match(/class="how-page[ "]/g) || [];
  const dots = (index.match(/<div class="how-dots"[^>]*>(.*?)<\/div>/) || [])[1] || '';
  assertEquals(pages.length, 3);
  assertEquals((dots.match(/<i><\/i>/g) || []).length, pages.length);
  const game = await read('js/game.js');
  const ROUND = Number(game.match(/const ROUND = (\d+);/)[1]);
  assert(index.includes(`${ROUND} prompts, the same for everyone`), 'How to play gives the daily\'s number of prompts');
  // The seconds and the tiers are filled in from the game's own numbers.
  assert(game.includes("$('#howSecs').textContent = `${SECONDS} seconds`"));
  assert(game.includes("$('#tierList').innerHTML = TIERS.map("));
});

// A phone held upright with its keyboard open can be wider than it is tall, which CSS calls
// landscape. Only a page at least 480px wide is a phone on its side; a narrower one keeps the
// upright layout, so the game doesn't change layout under the player's thumbs as they type.
Deno.test('a narrow page wider than it is tall keeps the upright layout', () => {
  const queries = [...css.matchAll(/@media ([^{]+)\{/g)].map(m => m[1].replace(/\s+/g, ' ').trim());
  for (const q of queries) {
    for (const part of q.split(',').map(p => p.trim())) {
      const max = Number((part.match(/max-width: (\d+)px/) || [])[1]);
      const min = Number((part.match(/min-width: (\d+)px/) || [])[1] || 0);
      if (part.includes('orientation: landscape') && (!max || max < 768)) {
        assert(min >= 480, `"${part}" would also match an upright phone with its keyboard open`);
      }
      if (part.includes('orientation: portrait') && max && max < 768 && min < 480) {
        assert(q.includes('(max-width: 479px)') || max < 480, `"${q}" misses an upright phone with its keyboard open`);
      }
    }
  }
});

// sw.js run with stand-ins for the browser's cache and network: whatever happens, every request
// it takes gets a Response, never undefined (which the browser reports as an error).
function worker({ cached = new Map(), online = true } = {}) {
  const handlers = {};
  const self = { addEventListener: (type, fn) => { handlers[type] = fn; }, location: { origin: 'https://delve.test' }, skipWaiting: () => {}, clients: { claim: () => {} } };
  const cache = { match: req => Promise.resolve(cached.get(new URL(req.url || req).pathname)), put: () => Promise.resolve(), addAll: () => Promise.resolve() };
  const caches = { open: () => Promise.resolve(cache), match: req => cache.match(req), keys: () => Promise.resolve([]), delete: () => Promise.resolve(true) };
  const fetch = req => online ? Promise.resolve(new Response(`fresh ${new URL(req.url).pathname}`, { status: 200 })) : Promise.reject(new TypeError('Failed to fetch'));
  new Function('self', 'caches', 'fetch', 'location', sw)(self, caches, fetch, self.location);
  return async url => {
    let answer = null;
    handlers.fetch({ request: new Request(url), respondWith: p => { answer = p; } });
    return answer && await answer;
  };
}

Deno.test('offline, the worker answers every request, with the cached copy when it has one', async () => {
  const offline = worker({ online: false, cached: new Map([['/js/game.js', new Response('cached game')], ['/data/pool.json', new Response('cached pool')]]) });
  assertEquals(await (await offline('https://delve.test/js/game.js')).text(), 'cached game');
  assertEquals(await (await offline('https://delve.test/data/pool.json')).text(), 'cached pool');
  // Nothing cached and no network: a plain network error.
  assertEquals((await offline('https://delve.test/js/missing.js')).type, 'error');
  assertEquals((await offline('https://delve.test/data/daily/2026-12-14.json')).type, 'error');
  // The server settings and the admin dashboard are never the worker's.
  assertEquals(await offline('https://delve.test/js/config.js'), null);
  for (const path of ['admin', 'admin.html', 'admin.webmanifest', 'admin/', 'admin/login/', 'js/admin.js', 'js/admin-login.js', 'js/admin-auth.js', 'js/vendor/supabase-js-2.45.4.js', 'css/admin.css', 'css/admin-login.css']) {
    assertEquals(await offline(`https://delve.test/${path}`), null, path);
  }

  const online = worker();
  assertEquals(await (await online('https://delve.test/data/pool.json')).text(), 'fresh /data/pool.json');
});

Deno.test('the reveal says the rarest answers come tomorrow, and the record never keeps any', async () => {
  const game = await read('js/game.js');
  // The server's flag goes through to the reveal, which then shows the line instead of the cards.
  assert(/later: r\.findsLater === true/.test(game), 'serverJudge passes the server\'s findsLater on');
  assert(/renderReveal\(p, hit, raw, finds, lost, pts, later\)/.test(game));
  assert(/class="rare-later">The rarest answers are revealed tomorrow/.test(game));
  assert(/\.rare-later \{/.test(css));
  // An empty list from the server (an older reply, or a newer game) shows the verdict alone: the
  // list is used as it came, never replaced by the game's own guesses.
  assert(/const finds = serverFinds \|\| rarest\(/.test(game));
  // What a run keeps, and shows again on its results, is the player's own answers only.
  const pushed = game.match(/run\.results\.push\(\{[^}]*\}\)/)[0];
  assert(!/finds|rare/.test(pushed), `a run's record keeps rarest answers: ${pushed}`);
});

Deno.test('yesterday\'s rarest answers: a dialog filled from the server when asked for', async () => {
  const game = await read('js/game.js');
  const online = await read('js/online.js');
  assert(/<dialog id="dlgRarest"[^>]*aria-labelledby="rarestTitle"/.test(index));
  assert(/<h2 id="rarestTitle">Yesterday's rarest answers<\/h2>/.test(index));
  assert(/<button class="link res-rarest" type="button" id="btnRarest" hidden>/.test(index), 'the link starts hidden');
  // Shown open only: a display rule on the closed dialog would put it on the page.
  assert(/\.rarest-dlg\[open\] \{ display: flex;/.test(css));
  assert(!/\.rarest-dlg \{[^}]*display:/.test(css));
  assert(/rarest: \(\{ day \} = \{\}\) => call\('daily', day \? \{ action: 'rarest', day \} : \{ action: 'rarest' \}/.test(online));
  // Answers from the server go in as text.
  const fn = game.slice(game.indexOf('function rarestPrompt'), game.indexOf('async function openRarest'));
  assert(/esc\(f\.answer\)/.test(fn) && /esc\(p\.text\)/.test(fn) && /esc\(y\.display\)/.test(fn));
  assert(!/\$\{f\.answer\}|\$\{p\.text\}|\$\{y\.display\}/.test(fn));
});
