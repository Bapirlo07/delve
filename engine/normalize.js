// Text normalisation shared by the database tools, server functions and tests.
// Every stored form and every typed answer goes through the same function, so a lookup is an
// exact comparison of normalised strings. No fuzzy matching happens here.
//
// Stored forms keep the normalised text they were saved with. When this function changes, the
// nightly job works them out again (refreshStoredForms in engine/question-bank.js), so stored
// and typed text are always compared the same way.

const LETTERS = { 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'ł': 'l', 'þ': 'th', 'ı': 'i' };

// Words that are written both ways and mean the same thing in names.
const WORD_EQUIVALENTS = { saint: 'st', mount: 'mt' };

const LEADING_ARTICLE = /^(the|a|an) (?=\S)/;

// Characters that can't be seen, which pasted text and phone keyboards slip in: soft hyphens,
// zero-width spaces and joiners, direction marks, word joiners, byte-order marks. They are
// dropped, so "Pe<soft hyphen>ru" is "peru", not "pe ru".
const INVISIBLE = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;
// Apostrophes and marks written like them, which join letters as an apostrophe does: the
// typewriter and curly ones, the backtick and acute accent, the ʻokina ("Oʻahu", as Wikidata
// writes it) and other modifier letters, primes. And full stops: "U.K." -> "uk". The acute
// accent is made an apostrophe before NFKD, which would split it into a space and an accent.
const JOINERS = /['’‘‛`´ʻʼʽʹ′.]/g;

// Initials written apart ("J. R. R. Tolkien", "J M W Turner", "U S A") join up as they are when
// written together ("JRR Tolkien", "USA"): a run of two or more one-letter words becomes one
// word. A single one ("World War I", "Malcolm X") stays as it is.
const joinInitials = s => s.replace(/(?<![a-z0-9])[a-z](?: [a-z](?![a-z0-9]))+/g, run => run.replace(/ /g, ''));

export function normalizeAnswer(input) {
  if (typeof input !== 'string') return '';
  let s = input.replace(INVISIBLE, '').replace(/´/g, "'").normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  s = s.replace(/[ßæœøđðłþı]/g, ch => LETTERS[ch]);
  s = s.replace(/&/g, ' and ');
  // Symbols that tell names apart: "C", "C++" and "C#" are different languages.
  s = s.replace(/\+/g, ' plus ').replace(/#/g, ' sharp ');
  // Thousands written with commas, as with full stops: "10,000" and "10.000" are "10000".
  s = s.replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  // Apostrophes and full stops join letters: "U.K." -> "uk", "Côte d'Ivoire" -> "cote divoire".
  s = s.replace(JOINERS, '');
  s = s.replace(/[^a-z0-9]+/g, ' ').trim();
  s = joinInitials(s);
  s = s.replace(LEADING_ARTICLE, '');
  s = s.split(' ').map(w => WORD_EQUIVALENTS[w] || w).join(' ');
  return s;
}

// Display casing for answers written in lowercase (the hand-written bank stores them that way).
// Text that already has capitals is left alone.
const SMALL_WORDS = new Set(['and', 'of', 'the', 'in', 'on', 'a', 'an', 'to', 'for', 'with', 'du', 'de', 'la', 'af', 'van', 'von', 'der', 'di', 'del']);
const UPPER_WORDS = new Set(['drc', 'dr', 'us', 'uk', 'usa']);

export function displayName(input) {
  const s = String(input).trim().replace(/\s+/g, ' ');
  if (/[A-Z]/.test(s)) return s;
  return s.split(' ').map((w, i) => {
    if (UPPER_WORDS.has(w)) return w.toUpperCase();
    if (i > 0 && /^[ivx]+$/.test(w) && w.length <= 4) return w.toUpperCase();
    if (i > 0 && SMALL_WORDS.has(w)) return w;
    // d'Ivoire, l'Amour (lowercase prefix) and O'Brien (capital prefix).
    const elided = w.match(/^([dl])['’](\p{L})(.*)$/u);
    if (elided && i > 0) return `${elided[1]}'${elided[2].toUpperCase()}${elided[3]}`;
    const irish = w.match(/^o['’](\p{L})(.*)$/u);
    if (irish) return `O'${irish[1].toUpperCase()}${irish[2]}`;
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(' ').replace(/-(\p{L})/gu, (m, c) => '-' + c.toUpperCase());
}

const QUESTION_STOPWORDS = new Set([
  'name', 'a', 'an', 'the', 'any', 'one', 'of', 'in', 'on', 'that', 'which', 'who', 'is', 'was', 'from', 'by', 'to', 'for', 'and', 'or',
]);

// Normalised question text used for duplicate checks and search.
export function normalizeQuestionText(input) {
  return normalizeAnswer(input).replace(/^name (a|an|the|any|one) /, 'name ');
}

export function questionTokens(input) {
  return new Set(normalizeQuestionText(input).split(' ').filter(w => w && !QUESTION_STOPWORDS.has(w)).map(stem));
}

// Very light stemming so "breed" and "breeds" count as the same word in question text.
function stem(w) {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

export function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
