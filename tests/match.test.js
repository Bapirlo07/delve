// The matcher shared by the server and the game.
import { assertEquals } from '@std/assert';
import { indexFromTiers, createIndex, lookup, nearMisses, singularCandidates, levenshtein } from '../engine/match.js';

const PLANETS = indexFromTiers(['earth|terra,mars,jupiter,saturn', 'venus', 'mercury,uranus,neptune', '']);
const COUNTRIES = indexFromTiers([
  'United Kingdom|UK|U.K.|Britain,France,Saint Lucia',
  "Côte d'Ivoire|Ivory Coast,São Tomé and Príncipe",
  'Guinea,Guinea-Bissau',
  'Niger,Nigeria',
]);
const DOGS = indexFromTiers(['beagle,poodle,pug', 'boxer', 'dachshund|sausage dog', 'puli']);
const hit = (index, raw) => lookup(index, raw).entry?.display ?? null;

Deno.test('exact answers match regardless of case and surrounding spaces', () => {
  assertEquals(hit(PLANETS, 'Mars'), 'Mars');
  assertEquals(hit(PLANETS, '  MARS '), 'Mars');
  assertEquals(hit(PLANETS, 'earth'), 'Earth');
});

Deno.test('punctuation and accents are ignored', () => {
  assertEquals(hit(COUNTRIES, 'u.k.'), 'United Kingdom');
  assertEquals(hit(COUNTRIES, 'Cote dIvoire'), "Côte d'Ivoire");
  assertEquals(hit(COUNTRIES, 'sao tome & principe'), 'São Tomé and Príncipe');
  assertEquals(hit(COUNTRIES, 'Guinea Bissau'), 'Guinea-Bissau');
  assertEquals(hit(COUNTRIES, 'St. Lucia'), 'Saint Lucia');
});

Deno.test('approved alternative names match their answer', () => {
  assertEquals(hit(PLANETS, 'Terra'), 'Earth');
  assertEquals(hit(COUNTRIES, 'Britain'), 'United Kingdom');
  assertEquals(hit(COUNTRIES, 'ivory coast'), "Côte d'Ivoire");
  assertEquals(hit(DOGS, 'Sausage Dog'), 'Dachshund');
});

Deno.test('wrong answers do not match', () => {
  assertEquals(hit(PLANETS, 'Pluto'), null);
  assertEquals(hit(PLANETS, ''), null);
  assertEquals(hit(PLANETS, '!!!'), null);
});

Deno.test('near misses are never accepted, only reported', () => {
  assertEquals(hit(PLANETS, 'Neptun'), null);
  assertEquals(hit(PLANETS, 'Jupitor'), null);
  assertEquals(hit(COUNTRIES, 'Nigerr'), null);
  const r = lookup(PLANETS, 'Neptun');
  assertEquals(nearMisses(PLANETS, r.norm).map(m => m.display), ['Neptune']);
});

Deno.test('similar but different answers stay apart', () => {
  assertEquals(hit(COUNTRIES, 'Niger'), 'Niger');
  assertEquals(hit(COUNTRIES, 'Nigeria'), 'Nigeria');
  assertEquals(hit(COUNTRIES, 'Guinea'), 'Guinea');
  assertEquals(hit(COUNTRIES, 'Guyana'), null);
});

Deno.test('a typed plural matches a stored singular', () => {
  assertEquals(hit(DOGS, 'Beagles'), 'Beagle');
  assertEquals(hit(DOGS, 'boxers'), 'Boxer');
  assertEquals(lookup(DOGS, 'poodles').matchedBy, 'plural');
});

Deno.test('a typed singular is never stretched into a stored plural', () => {
  // "Venu" + s would be "Venus": that is a typo, not a singular.
  assertEquals(hit(PLANETS, 'Venu'), null);
  assertEquals(hit(PLANETS, 'Uranu'), null);
  assertEquals(singularCandidates('venus'), []);
  // "mars" yields "mar"; harmless, since only an exact stored "Mar" could match it.
  assertEquals(singularCandidates('mars'), ['mar']);
  assertEquals(hit(PLANETS, 'Mars'), 'Mars');
  assertEquals(singularCandidates('ponies'), ['pony']);
  assertEquals(singularCandidates('boxes'), ['box']);
  assertEquals(singularCandidates('sausage dogs'), ['sausage dog']);
});

Deno.test('ambiguous -oes and -ses plurals find their singular', () => {
  const veg = indexFromTiers(['tomato,potato,shoe,bus,horse', '', '', '']);
  for (const [typed, want] of [['Tomatoes', 'Tomato'], ['potatoes', 'Potato'], ['shoes', 'Shoe'], ['buses', 'Bus'], ['horses', 'Horse']]) {
    assertEquals(hit(veg, typed), want);
  }
});

Deno.test('full names of bank painters stored by surname are accepted', async () => {
  const src = await Deno.readTextFile(new URL('../js/questions.js', import.meta.url));
  const painters = new Function(`${src}; return PROMPTS;`)().find(p => p.id === 'painters');
  const index = indexFromTiers(painters.t);
  assertEquals(hit(index, 'Jean-Auguste-Dominique Ingres'), 'Ingres');
  assertEquals(hit(index, 'Ingres'), 'Ingres');
  assertEquals(hit(index, 'Pierre-Auguste Renoir'), 'Renoir');
  assertEquals(hit(index, 'J. M. W. Turner'), 'Turner');
  // Any first name no longer works on its own: only the real full name.
  assertEquals(hit(index, 'Paul Ingres'), null);
});

Deno.test('plural matching can be switched off per question', () => {
  const strict = indexFromTiers(['beagle', '', '', ''], { plurals: false });
  assertEquals(hit(strict, 'beagles'), null);
});

Deno.test('one written form belongs to one answer only', () => {
  const index = createIndex([
    { id: 1, display: 'Real Madrid', tier: 0, forms: ['Real'] },
    { id: 2, display: 'Real Sociedad', tier: 2, forms: ['Real', 'La Real'] },
  ]);
  assertEquals(index.conflicts, [{ form: 'Real', kept: 1, dropped: 2 }]);
  assertEquals(lookup(index, 'Real').entry.id, 1);
});

Deno.test('answers still waiting for review are recognised but not accepted', () => {
  const index = createIndex([{ id: 1, display: 'Pluto', tier: 3, active: false }]);
  const r = lookup(index, 'pluto');
  assertEquals(r.entry, null);
  assertEquals(r.matchedBy, 'inactive');
});

Deno.test('edit distance stops early once past the limit', () => {
  assertEquals(levenshtein('neptune', 'neptun'), 1);
  assertEquals(levenshtein('neptune', 'jupiter', 2), 3);
});
