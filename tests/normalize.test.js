import { assertEquals, assertNotEquals } from '@std/assert';
import { normalizeAnswer, normalizeQuestionText, questionTokens, jaccard, displayName } from '../engine/normalize.js';

Deno.test('case and surrounding or repeated spaces are ignored', () => {
  assertEquals(normalizeAnswer('  United   KINGDOM '), 'united kingdom');
});

Deno.test('punctuation is ignored and dotted abbreviations join up', () => {
  assertEquals(normalizeAnswer('U.K.'), 'uk');
  assertEquals(normalizeAnswer('UK'), 'uk');
  assertEquals(normalizeAnswer("Côte d'Ivoire"), 'cote divoire');
  assertEquals(normalizeAnswer('Guinea-Bissau'), 'guinea bissau');
  assertEquals(normalizeAnswer('Wreck-It Ralph!'), 'wreck it ralph');
});

Deno.test('accents and special letters fold to plain letters', () => {
  assertEquals(normalizeAnswer('Réti Opening'), 'reti opening');
  assertEquals(normalizeAnswer('São Tomé'), 'sao tome');
  assertEquals(normalizeAnswer('Straße'), 'strasse');
  assertEquals(normalizeAnswer('Łódź'), 'lodz');
  assertEquals(normalizeAnswer('Ærø'), 'aero');
});

Deno.test('ampersand reads as "and"', () => {
  assertEquals(normalizeAnswer('Lilo & Stitch'), normalizeAnswer('Lilo and Stitch'));
});

Deno.test('a leading article is dropped, but a lone article is kept', () => {
  assertEquals(normalizeAnswer('The Netherlands'), 'netherlands');
  assertEquals(normalizeAnswer('the lion king'), 'lion king');
  assertEquals(normalizeAnswer('A'), 'a');
});

Deno.test('Saint/St and Mount/Mt are the same word', () => {
  assertEquals(normalizeAnswer('Saint Lucia'), normalizeAnswer('St. Lucia'));
  assertEquals(normalizeAnswer('Mount Everest'), normalizeAnswer('Mt Everest'));
});

Deno.test('plus and sharp signs keep C, C++ and C# apart', () => {
  const forms = ['C', 'C++', 'C#', 'F#'].map(normalizeAnswer);
  assertEquals(new Set(forms).size, 4);
  assertEquals(normalizeAnswer('c++'), normalizeAnswer('C plus plus'));
  assertEquals(normalizeAnswer('C#'), normalizeAnswer('C Sharp'));
});

Deno.test('different answers stay different', () => {
  assertNotEquals(normalizeAnswer('Niger'), normalizeAnswer('Nigeria'));
  assertNotEquals(normalizeAnswer('Austria'), normalizeAnswer('Australia'));
  assertNotEquals(normalizeAnswer('Guinea'), normalizeAnswer('Guyana'));
});

Deno.test('non-text input normalises to an empty string', () => {
  assertEquals(normalizeAnswer(null), '');
  assertEquals(normalizeAnswer(42), '');
  assertEquals(normalizeAnswer('  ...  '), '');
});

Deno.test('lowercase answers get display casing, written casing is kept', () => {
  assertEquals(displayName("cote d'ivoire"), "Cote d'Ivoire");
  assertEquals(displayName('the king and i'), 'The King and I');
  assertEquals(displayName('henry viii'), 'Henry VIII');
  assertEquals(displayName('guinea-bissau'), 'Guinea-Bissau');
  assertEquals(displayName('dr congo'), 'DR Congo');
  assertEquals(displayName('iPhone'), 'iPhone');
  assertEquals(displayName("sean o'casey"), "Sean O'Casey");
});

Deno.test('question wording is compared on meaningful words', () => {
  assertEquals(normalizeQuestionText('Name a Dog Breed'), 'name dog breed');
  const a = questionTokens('Name a dog breed');
  const b = questionTokens('Name any breed of dog');
  assertEquals(jaccard(a, b), 1);
  const c = questionTokens('Name a cat breed');
  assertEquals(jaccard(a, c) < 0.8, true);
});
