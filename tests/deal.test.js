// The order an endless delve asks its questions in (js/deal.js, a plain browser script).
import { assert, assertEquals, assertNotEquals } from '@std/assert';

const Deal = new Function(`${await Deno.readTextFile(new URL('../js/deal.js', import.meta.url))}; return Deal;`)();

const pool = n => Array.from({ length: n }, (_, i) => ({ id: `q${i}` }));
const ids = list => list.map(p => p.id);
// A repeatable source of numbers from 0 up to 1, so a failing run can be run again.
function seeded(a) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

Deno.test('a deal has every question once and leaves the pool as it was', () => {
  const p = pool(58);
  const before = ids(p).join();
  const deal = Deal.order(p, {}, seeded(1));
  assertEquals(deal.length, 58);
  assertEquals(new Set(ids(deal)).size, 58);
  assertEquals(ids(p).join(), before);
});

Deno.test('two deals of the same pool come in different orders', () => {
  const p = pool(58);
  const rnd = seeded(2);
  const first = ids(Deal.order(p, {}, rnd)).join();
  assertNotEquals(first, ids(p).join());
  assertNotEquals(ids(Deal.order(p, {}, rnd)).join(), first);
  // The same holds once every question has been shown: it used to come back oldest first,
  // the same sequence every time.
  const seen = Object.fromEntries(p.map((q, i) => [q.id, 1000 + i]));
  assertNotEquals(ids(Deal.order(p, seen, rnd)).join(), ids(Deal.order(p, seen, rnd)).join());
});

Deno.test('each question is as likely as any other to come first', () => {
  const p = pool(8);
  const rnd = seeded(3);
  const firsts = new Map(p.map(q => [q.id, 0]));
  const runs = 8000;
  for (let i = 0; i < runs; i++) { const id = Deal.order(p, {}, rnd)[0].id; firsts.set(id, firsts.get(id) + 1); }
  // 1000 expected each; a fair shuffle stays well inside 850 to 1150.
  for (const [id, n] of firsts) assert(n > 850 && n < 1150, `${id} came first ${n} times of ${runs}`);
});

Deno.test('questions never shown come before the ones already shown', () => {
  const p = pool(20);
  const seen = { q3: 500, q7: 100, q11: 300, q15: 900 };
  const deal = ids(Deal.order(p, seen, seeded(4)));
  assertEquals(deal.slice(0, 16).filter(id => seen[id]).length, 0);
  assertEquals(new Set(deal.slice(16)), new Set(['q3', 'q7', 'q11', 'q15']));
  // Of those, the two shown longest ago come before the two shown most recently.
  assertEquals(new Set(deal.slice(16, 18)), new Set(['q7', 'q11']));
  assertEquals(new Set(deal.slice(18)), new Set(['q3', 'q15']));
});

Deno.test('in a long run a question returns only after about half of the others', () => {
  const p = pool(58);
  const rnd = seeded(5);
  const seen = {};
  let clock = 0;
  const asked = [];
  let deal = Deal.order(p, seen, rnd);
  // Six times through the pool, dealing again whenever a deal runs out, as the game does.
  for (let i = 0; asked.length < 58 * 6; i++) {
    if (i >= deal.length) deal = deal.concat(Deal.order(p, seen, rnd));
    seen[deal[i].id] = ++clock;
    asked.push(deal[i].id);
  }
  const lastAt = new Map();
  let closest = Infinity;
  asked.forEach((id, at) => {
    if (lastAt.has(id)) closest = Math.min(closest, at - lastAt.get(id));
    lastAt.set(id, at);
  });
  assert(closest >= 29, `a question came back after ${closest - 1} others`);
  // And every pass through the pool is a different order.
  const passes = Array.from({ length: 6 }, (_, k) => asked.slice(k * 58, (k + 1) * 58).join());
  assertEquals(new Set(passes).size, 6);
});

Deno.test('a pool of one or none still deals', () => {
  assertEquals(Deal.order([], {}), []);
  assertEquals(ids(Deal.order(pool(1), { q0: 5 })), ['q0']);
});

// ----- each question once -----

const q = (id, text, names) => ({ id, q: text, t: [names.join(','), '', '', ''] });

Deno.test('the same question under two ids is asked once', () => {
  const a = q('dogs', 'Name a dog breed', ['beagle', 'poodle', 'pug']);
  const b = q('wd-dogs', 'Name a dog breed', ['beagle', 'poodle', 'pug']);
  const c = q('cats', 'Name a cat breed', ['siamese', 'persian']);
  assertEquals(ids(Deal.distinct([a, b, c])), ['dogs', 'cats']);
  // Reading the same apart from capitals and punctuation is the same question.
  assertEquals(ids(Deal.distinct([a, q('x', 'name a dog-breed!', ['husky'])])), ['dogs']);
});

Deno.test('of two that are the same, the one with clearly more answers is kept', () => {
  const short = q('dogs', 'Name a dog breed', ['beagle', 'poodle', 'pug']);
  const long = q('wd-dogs', 'Name a dog breed', ['beagle', 'poodle', 'pug', 'husky', 'collie', 'boxer']);
  assertEquals(ids(Deal.distinct([short, long])), ['wd-dogs']);
  assertEquals(ids(Deal.distinct([long, short])), ['wd-dogs']);
  // About the same length: the earlier one stays, in its place.
  const ten = Array.from({ length: 10 }, (_, i) => `name${i}`);
  const first = q('bank', 'Name a thing', ten);
  const second = q('wd', 'Name a thing', [...ten, 'one more']);
  assertEquals(ids(Deal.distinct([q('other', 'Name another thing', ['x']), first, second])), ['other', 'bank']);
});

Deno.test('questions worded differently with nearly the same answers are one question', () => {
  const names = ['hydrogen', 'helium', 'lithium', 'carbon', 'oxygen', 'neon', 'iron', 'gold'];
  const a = q('elements', 'Name an element on the periodic table', names);
  const b = q('wd-elements', 'Name a chemical element', [...names.slice(0, 7), 'Silver|Ag']);
  assertEquals(ids(Deal.distinct([a, b])), ['elements']);
  // Accents and other spellings (after "|") don't make an answer a different one.
  const c = q('c', 'Name a country', ['São Tomé', 'Côte d\'Ivoire|Ivory Coast']);
  const d = q('d', 'Name a land', ['Sao Tome', 'Cote dIvoire']);
  assertEquals(ids(Deal.distinct([c, d])), ['c']);
});

Deno.test('a list inside a longer one is a different question', () => {
  const planets = q('planets', 'Name a planet', ['mercury', 'venus', 'earth', 'mars', 'jupiter', 'saturn', 'uranus', 'neptune']);
  const gods = q('roman-gods', 'Name a Roman god', ['mercury', 'venus', 'mars', 'jupiter', 'saturn', 'neptune', 'juno', 'minerva', 'vulcan', 'diana', 'apollo', 'ceres', 'vesta', 'bacchus', 'pluto', 'janus']);
  assertEquals(ids(Deal.distinct([planets, gods])), ['planets', 'roman-gods']);
  // A question with no answers at all is nobody's double.
  assertEquals(ids(Deal.distinct([q('e1', 'First', []), q('e2', 'Second', [])])), ['e1', 'e2']);
});

Deno.test('the game\'s own pool asks no question twice', async () => {
  const bank = new Function(`${await Deno.readTextFile(new URL('../js/questions.js', import.meta.url))}; return PROMPTS;`)();
  const past = JSON.parse(await Deno.readTextFile(new URL('../data/pool.json', import.meta.url))).prompts;
  const all = [...bank, ...past.filter(p => !bank.some(b => b.id === p.id))];
  const kept = Deal.distinct(all);
  assertEquals(new Set(kept.map(p => p.q.toLowerCase())).size, kept.length);
  // Every built-in question is still asked, as itself or as the list that took its place.
  for (const b of bank) assert(kept.some(k => k.id === b.id || k.q.toLowerCase() === b.q.toLowerCase()), b.id);
  // data/pool.json is written by the daily generator, so these hold for the lists it has today.
  const has = id => all.some(p => p.id === id), keptIds = ids(kept);
  // The long Wikidata list of dog breeds replaces the short built-in one.
  if (has('wd-dog-breeds')) assert(keptIds.includes('wd-dog-breeds') && !keptIds.includes('dogs'));
  // Lists of about the same length stay with the hand-ranked built-in question, also where the
  // two are worded differently ("Name a chemical element").
  for (const [mine, theirs] of [['elements', 'wd-elements'], ['us-states', 'wd-us-states'], ['africa', 'wd-countries-africa'], ['europe-capitals', 'wd-capitals-europe']]) {
    if (has(theirs)) assert(keptIds.includes(mine) && !keptIds.includes(theirs), theirs);
  }
});
