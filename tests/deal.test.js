// The endless delve's pool, order and depths (js/deal.js, a plain browser script).
import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { indexFromTiers, lookup } from '../engine/match.js';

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

Deno.test('the list that takes a question\'s place keeps the answers of the one it replaces', () => {
  const short = { id: 'dogs', q: 'Name a dog breed', t: ['beagle,poodle', 'pomeranian|pom', 'newfoundland', 'pug'] };
  const long = { id: 'wd-dogs', q: 'Name a dog breed', t: ['Beagle,Poodle,Pug|Mops', 'Husky,Collie', 'Newfoundland dog,Boxer', 'Saluki,Borzoi'] };
  const before = JSON.stringify([short, long]);
  const [kept] = Deal.distinct([short, long]);
  assertEquals(kept.id, 'wd-dogs');
  // Each answer the long list lacks is added in the tier it had; "pug" is there already.
  assertEquals(kept.t, ['Beagle,Poodle,Pug|Mops', 'Husky,Collie,pomeranian|pom', 'Newfoundland dog,Boxer,newfoundland', 'Saluki,Borzoi']);
  assertEquals(kept.also, ['dogs']);
  // The questions given are not changed.
  assertEquals(JSON.stringify([short, long]), before);
  // An answer the long list has only as another spelling is not added twice.
  const spelt = { id: 'wd', q: 'Name a dog breed', t: ['Beagle,Poodle,Pug,Husky,Collie,Boxer', 'Pomeranian dog|Pomeranian', '', ''] };
  assertEquals(Deal.distinct([short, spelt])[0].t[1], 'Pomeranian dog|Pomeranian');
});

Deno.test('the question kept stands for the one dropped: shown as either is shown', () => {
  const ten = Array.from({ length: 10 }, (_, i) => `name${i}`);
  const bank = q('bank', 'Name a thing', ten), wd = q('wd', 'Name a thing', ten);
  const [kept] = Deal.distinct([bank, wd]);
  assertEquals([kept.id, kept.also, kept.t], ['bank', ['wd'], bank.t]);
  assertEquals(bank.also, undefined);
  // Shown under the other id only: it is not among the never shown, and its time is that one.
  const pool = [kept, { id: 'cats' }, { id: 'birds' }];
  assertEquals(ids(Deal.order(pool, { wd: 50, cats: 10 }, seeded(6))), ['birds', 'cats', 'bank']);
  assertEquals(ids(Deal.order(pool, { wd: 5, bank: 1, cats: 10 }, seeded(6))), ['birds', 'bank', 'cats']);
});

// ----- depths below the first dungeon -----

Deno.test('an endless delve goes on below the floor; any other delve stops on it', () => {
  const at = (endless, d) => { const p = Deal.place(endless, d, 700); return [p.dungeon, p.at]; };
  for (const [d, want] of [[0, [0, 0]], [699, [0, 699]], [700, [1, 0]], [701, [1, 1]], [1399, [1, 699]], [1400, [2, 0]]]) {
    assertEquals(at(true, d), want, `endless, ${d} steps`);
  }
  for (const d of [0, 699, 700]) assertEquals(at(false, d), [0, d], `daily, ${d} steps`);
});

Deno.test('the finds marked are those of the dungeon the run ended in', () => {
  const r = (pts, tier = pts ? 3 : -1) => ({ pts, tier });
  const depths = (results, endless) => Deal.marks(results, endless, 700).map(m => m.d);
  // Seven Relics in a daily delve: every find, the last one on the floor.
  assertEquals(depths(Array(7).fill(r(100)), false), [100, 200, 300, 400, 500, 600, 700]);
  // The same in an endless delve ends at the top of the second dungeon, with the last find.
  assertEquals(Deal.marks(Array(7).fill(r(100)), true, 700), [{ d: 0, tier: 3, i: 6 }]);
  // Through the floor in the middle of a walk: 660, then 100 more.
  assertEquals(Deal.marks([...Array(6).fill(r(100)), r(60, 2), r(100)], true, 700), [{ d: 60, tier: 3, i: 7 }]);
  // A miss leaves no mark and keeps its place in the count.
  assertEquals(Deal.marks([r(100), r(0), r(60, 2)], true, 700), [{ d: 100, tier: 3, i: 0 }, { d: 160, tier: 2, i: 2 }]);
  assertEquals(Deal.marks([], true, 700), []);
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
  // The long Wikidata list of dog breeds replaces the short built-in one, and still accepts
  // every breed the built-in one did ("Pomeranian" is not in the Wikidata list).
  if (has('wd-dog-breeds')) {
    assert(keptIds.includes('wd-dog-breeds') && !keptIds.includes('dogs'));
    const dogs = kept.find(p => p.id === 'wd-dog-breeds'), index = indexFromTiers(dogs.t);
    assertEquals(dogs.also, ['dogs']);
    for (const group of bank.find(p => p.id === 'dogs').t) {
      for (const entry of group.split(',')) for (const name of entry.split('|')) assert(lookup(index, name).entry, name);
    }
    assertEquals(lookup(index, 'Pomeranian').entry.tier, 1);
    assert(lookup(index, 'Catahoula Leopard Dog').entry);
  }
  // Lists of about the same length stay with the hand-ranked built-in question, also where the
  // two are worded differently ("Name a chemical element").
  for (const [mine, theirs] of [['elements', 'wd-elements'], ['us-states', 'wd-us-states'], ['africa', 'wd-countries-africa'], ['europe-capitals', 'wd-capitals-europe']]) {
    if (has(theirs)) assert(keptIds.includes(mine) && !keptIds.includes(theirs), theirs);
  }
});

// ----- questions from the server's bank -----

Deno.test('the device tells the server what it showed lately, most recent first', () => {
  const seen = { dogs: 500, 'wd-rivers': 900, 'srv-0b1e': 950, moons: 100, broken: 'x' };
  assertEquals(Deal.hints(seen), { 'wd-rivers': 900, dogs: 500, moons: 100 });
  assertEquals(Object.keys(Deal.hints(seen, 2)), ['wd-rivers', 'dogs']);
  assertEquals(Deal.hints({}), {});
  assertEquals(Deal.hints(), {});
  // Never more than the server will read, however long the device's memory is.
  const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`q${i}`, i + 1]));
  const sent = Deal.hints(many);
  assertEquals(Object.keys(sent).length, 60);
  assertEquals(Math.min(...Object.values(sent)), 241);
  // Nor longer: the server refuses a request over 4 KB, so very long ids mean fewer of them.
  const long = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`${'x'.repeat(60)}${i}`, 1765000000000 + i]));
  const fits = Deal.hints(long);
  assert(Object.keys(fits).length >= 25 && Object.keys(fits).length < 60 && JSON.stringify(fits).length <= 2400);
  assertEquals(Math.max(...Object.values(fits)), 1765000000059, 'the most recent are the ones kept');
});

const own = id => ({ id });
const srv = id => ({ id, server: { questionId: id } });

Deno.test('a question that stands for another is named to the server under both ids', () => {
  const ten = Array.from({ length: 10 }, (_, i) => `name${i}`);
  const [kept] = Deal.distinct([q('dogs', 'Name a dog breed', ten), q('wd-dogs', 'Name a dog breed', ten)]);
  assertEquals([kept.id, kept.also], ['dogs', ['wd-dogs']]);
  const pool = [kept, { id: 'cats' }];
  // Shown under either id, both are named, at the later time; the other questions are as they were.
  assertEquals(Deal.twins({ dogs: 300, cats: 100 }, pool), { dogs: 300, 'wd-dogs': 300, cats: 100 });
  assertEquals(Deal.twins({ 'wd-dogs': 500, dogs: 200 }, pool), { dogs: 500, 'wd-dogs': 500 });
  // Never shown: nothing is added. With no pool yet, seen is as it was.
  assertEquals(Deal.twins({ cats: 100 }, pool), { cats: 100 });
  assertEquals(Deal.twins({ dogs: 300 }), { dogs: 300 });
  // A batch then leaves out the server's question under the other id, shown since it was asked for.
  const seen = { dogs: 900 };
  assertEquals(ids(Deal.take([], -1, [srv('wd-dogs'), srv('owls')], Deal.twins(seen, pool), 800)), ['owls']);
});


Deno.test('a batch from the server follows what the run has asked, in the server\'s order', () => {
  // A new run: the batch is the run.
  assertEquals(ids(Deal.take([], -1, [srv('a'), srv('b'), srv('c')])), ['a', 'b', 'c']);
  // Mid-run, with two server questions still waiting: they keep their places and the batch follows.
  const deck = [srv('a'), srv('b'), srv('c'), srv('d')];
  assertEquals(ids(Deal.take(deck, 1, [srv('e'), srv('f')])), ['a', 'b', 'c', 'd', 'e', 'f']);
  assertEquals(ids(deck), ['a', 'b', 'c', 'd'], 'the deck it was given is left alone');
});

Deno.test('the device\'s own questions give way when the server answers again', () => {
  // The run fell back to its own questions (x on screen, y and z waiting), then a batch arrived.
  const deck = [srv('a'), own('x'), own('y'), own('z')];
  const next = Deal.take(deck, 1, [srv('b'), srv('c')]);
  assertEquals(ids(next), ['a', 'x', 'b', 'c']);
  // The one on screen stays whatever it is, and what was asked before it is never touched.
  assertEquals(ids(Deal.take(deck, 3, [srv('b')])), ['a', 'x', 'y', 'z', 'b']);
});

Deno.test('a batch never brings a question the run holds, or one the device has just shown', () => {
  // On screen, or waiting: not twice.
  const deck = [srv('a'), srv('b'), srv('c')];
  assertEquals(ids(Deal.take(deck, 1, [srv('b'), srv('c'), srv('d'), srv('d')])), ['a', 'b', 'c', 'd']);
  // "dogs" was asked from the device's own files after the batch was asked for (at 1000): the
  // server didn't know, so it is left out. "moons" was shown long before: the server knew when
  // it dealt, and its order stands.
  const seen = { dogs: 1500, moons: 200 };
  assertEquals(ids(Deal.take([own('dogs')], 0, [srv('dogs'), srv('moons'), srv('e')], seen, 1000)), ['dogs', 'moons', 'e']);
  // A question asked long ago in the same run may come back: the server deals every question
  // again once all have been asked.
  assertEquals(ids(Deal.take([srv('a'), srv('b'), srv('c')], 2, [srv('a')], { a: 10 }, 1000)), ['a', 'b', 'c', 'a']);
});
