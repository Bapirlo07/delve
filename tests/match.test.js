// The matcher shared by the server and the game.
import { assertEquals } from '@std/assert';
import { indexFromTiers, createIndex, lookup, nearMisses, singularCandidates, editDistance, closeSpelling, answersElsewhere } from '../engine/match.js';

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

Deno.test('a close spelling of one answer counts as that answer', () => {
  assertEquals(hit(PLANETS, 'Neptun'), 'Neptune');
  assertEquals(hit(PLANETS, 'Jupitor'), 'Jupiter');
  assertEquals(hit(PLANETS, 'Mercurry'), 'Mercury');
  assertEquals(hit(COUNTRIES, 'Untied Kingdom'), 'United Kingdom', 'two neighbours swapped is one slip');
  assertEquals(hit(COUNTRIES, 'Frnace'), 'France');
  assertEquals(hit(COUNTRIES, 'Unted Kingdm'), 'United Kingdom', 'two slips in a long name');
  assertEquals(hit(COUNTRIES, 'Sao Tome and Principy'), 'São Tomé and Príncipe');
  const r = lookup(PLANETS, 'Neptun');
  assertEquals([r.matchedBy, r.form], ['spelling', 'neptune']);
  assertEquals(nearMisses(PLANETS, r.norm).map(m => m.display), ['Neptune']);
});

Deno.test('doubled letters got wrong are one slip, however often', () => {
  const index = indexFromTiers(['Mississippi,Cincinnati,Apollo,Philippines,Caribbean', '', '', '']);
  for (const [typed, want] of [['Missisipi', 'Mississippi'], ['Cincinatti', 'Cincinnati'], ['Appolo', 'Apollo'], ['Phillipines', 'Philippines'], ['Carribean', 'Caribbean']]) {
    assertEquals(hit(index, typed), want);
  }
});

Deno.test('what is not a misspelling: short words, a wrong first letter, different numbers', () => {
  const index = indexFromTiers(['Iran,Mars,Earth,Gambia,Macedonia,Henry VIII,Apollo 11,Australia,Austria,Tanzania', '', '', '']);
  assertEquals(hit(index, 'Iraq'), null, 'four letters: exact only');
  assertEquals(hit(index, 'Marz'), null);
  assertEquals(hit(index, 'Marsh'), null, 'the stored name is the short one');
  assertEquals(hit(index, 'Zambia'), null, 'another first letter');
  assertEquals(hit(index, 'Darth'), null);
  assertEquals(hit(index, 'Caledonia'), null);
  assertEquals(hit(index, 'Henry VII'), null, 'another king');
  assertEquals(hit(index, 'Apollo 12'), null);
  assertEquals(hit(index, 'Appolo 11'), 'Apollo 11', 'a slip in the letters, the number as stored');
  assertEquals(hit(index, 'Tasmania'), null, 'two slips in eight letters');
  // The shorter of the two decides how many slips: nine-letter Australia is not seven-letter Austria.
  assertEquals(hit(indexFromTiers(['Austria', '', '', '']), 'Australia'), null);
  assertEquals(hit(index, 'Australa'), 'Australia');
});

Deno.test('a first letter may differ only where the start sounds alike, and that is the one slip', () => {
  const index = indexFromTiers(['Colombia,Pharaoh,Xenon,Chopin,Djokovic,Tchaikovsky,Yugoslavia,Georgia,Qatar,Cyprus,Psychology,Wrestling,Gambia', '', '', '']);
  for (const [typed, want] of [
    ['Kolombia', 'Colombia'], ['Faraoh', 'Pharaoh'], ['Zenon', 'Xenon'], ['Shopin', 'Chopin'], ['Jokovic', 'Djokovic'], ['Chaikovsky', 'Tchaikovsky'],
    ['Jugoslavia', 'Yugoslavia'], ['Jeorgia', 'Georgia'], ['Katar', 'Qatar'], ['Syprus', 'Cyprus'], ['Sychology', 'Psychology'], ['Restling', 'Wrestling'],
  ]) assertEquals(hit(index, typed), want, typed);
  assertEquals(hit(index, 'Kolumbia'), null, 'the start already is the one slip eight letters allow');
  assertEquals(hit(index, 'Chaikovski'), 'Tchaikovsky', 'a long name allows one more');
  assertEquals(hit(index, 'Solombia'), null, 'a hard C is not an S');
  assertEquals(hit(index, 'Jambia'), null, 'a hard G is not a J');
  assertEquals(hit(index, 'Zambia'), null, 'and any other first letter is another word');
  // The question checker drops the first-letter rule: it never acts on the rule alone.
  assertEquals(closeSpelling(index, 'holombia'), null);
  assertEquals(closeSpelling(index, 'holombia', { anyStart: true }).entry.display, 'Colombia');
  assertEquals(closeSpelling(index, 'jokovic', { anyStart: true }).entry.display, 'Djokovic');
});

Deno.test('numbers are exact: Roman numerals of any size, and numbers written as words', () => {
  const index = indexFromTiers(['Super Bowl LI,Apollo Eleven,Seven Samurai,Richard III', '', '', '']);
  assertEquals(hit(index, 'Super Bowl LII'), null, 'another Super Bowl');
  assertEquals(hit(index, 'Super Bowl XLI'), null);
  assertEquals(hit(index, 'Super Bol LI'), 'Super Bowl LI', 'a slip in the letters, the number as stored');
  assertEquals(hit(index, 'Richard II'), null);
  assertEquals(hit(index, 'Apollo Seven'), null, 'a number typed as a word is that number');
  assertEquals(hit(index, 'Apolo Eleven'), 'Apollo Eleven');
  assertEquals(hit(index, 'Apollo Elevn'), 'Apollo Eleven', 'a misspelt number word is a slip like any other');
  assertEquals(hit(index, 'Sevn Samurai'), 'Seven Samurai');
});

Deno.test('a text equally close to two answers is neither', () => {
  assertEquals(hit(COUNTRIES, 'Nigera'), null, 'one slip from Niger and from Nigeria');
  assertEquals(hit(COUNTRIES, 'Nigerr'), 'Niger', 'a doubled letter: one slip from Niger, two from Nigeria');
  const index = indexFromTiers(['Australia,Austria', '', '', '']);
  assertEquals(hit(index, 'Austrlia'), null);
  // An answer waiting for review is a rival too, and is never the one chosen.
  const waiting = createIndex([{ id: 1, display: 'Paraguay', tier: 0, active: false }, { id: 2, display: 'Uruguay', tier: 0 }]);
  assertEquals(hit(waiting, 'Paraguy'), null);
  assertEquals(hit(waiting, 'Uruguy'), 'Uruguay');
});

Deno.test('a text that is an answer somewhere else is not a misspelling here', () => {
  const index = indexFromTiers(['Iceland,Monet', '', '', '']);
  const known = n => ['ireland', 'manet'].includes(n);
  assertEquals(lookup(index, 'Ireland', { known }).entry, null);
  assertEquals(lookup(index, 'Manet', { known }).entry, null);
  assertEquals(lookup(index, 'Icland', { known }).entry.display, 'Iceland');
  assertEquals(closeSpelling(index, 'ireland').entry.display, 'Iceland', 'without the other questions it is one slip away');
});

Deno.test('an answer to another question is refused, unless it is this answer by another name there', () => {
  const here = indexFromTiers(['Tchaikovsky,Monet,Iceland', '', '', '']);
  const others = [
    indexFromTiers(['Pyotr Ilyich Tchaikovsky|Tchaikovsky|Tchaikovski,Manet', '', '', '']),
    indexFromTiers(['Ireland,Norway', '', '', '']),
  ];
  // What the game without a server passes: the other built-in questions.
  const known = answersElsewhere(() => others);
  assertEquals(lookup(here, 'Manet', { known }).entry, null, 'a painter of his own');
  assertEquals(lookup(here, 'Ireland', { known }).entry, null);
  assertEquals(lookup(here, 'Tchaikovski', { known }).entry.display, 'Tchaikovsky', 'the same composer, as the other question writes him');
  assertEquals(lookup(here, 'Icland', { known }).entry.display, 'Iceland');
});

Deno.test('spelling can be switched off for an index', () => {
  const strict = indexFromTiers(['neptune', '', '', '']);
  strict.spelling = false;
  assertEquals(hit(strict, 'Neptun'), null);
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
  // "Venu" + s would be "Venus": that is a typo, not a singular. Too short to count as a
  // spelling; "Uranu" is long enough, and counts as one, not as a plural.
  assertEquals(hit(PLANETS, 'Venu'), null);
  assertEquals(lookup(PLANETS, 'Uranu').matchedBy, 'spelling');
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
  assertEquals(hit(strict, 'beagles'), null, 'not as a close spelling either');
  assertEquals(hit(strict, 'beagel'), 'Beagle');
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

Deno.test('edit distance counts a swap of neighbours once and stops early once past the limit', () => {
  assertEquals(editDistance('neptune', 'neptun'), 1);
  assertEquals(editDistance('untied', 'united'), 1);
  assertEquals(editDistance('abcd', 'badc'), 2);
  assertEquals(editDistance('neptune', 'jupiter', 2), 3);
  assertEquals(editDistance('neptune', 'neptune'), 0);
});
