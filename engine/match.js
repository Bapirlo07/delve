// Answer matching shared by the server and the game in the browser.
//
// A typed answer counts if, after normalisation, it is:
//   1. exactly one of the stored written forms of an answer; or
//   2. the plural of one ("Beagles" for "Beagle"), still as an exact lookup; or
//   3. one with its numbers written another way ("World War 2", "World War Two" for "World War
//      II"; "Oceans 11" for "Ocean's Eleven"), still as an exact lookup: see numberVariants(); or
//   4. a close spelling of exactly one answer ("Neptun", "Jupitor"): see closeSpelling().
// exactCandidates() lists the texts of steps 1 to 3 in order, so the server (engine/validate.js)
// and the game look up the same ones.
// nearMisses() reports what a typed text is close to, for an admin reviewing it.
// Plain ES module with no dependencies besides normalize.js, so the browser can load it directly.

import { normalizeAnswer, displayName } from './normalize.js';

export { normalizeAnswer, displayName };

const MIN_PLURAL_WORD = 4;

// The singular of a typed plural ("beagles" -> "beagle"), for exact lookup only.
// One direction only: a typed singular is never stretched into a stored plural here, so this
// step stays an exact lookup and says nothing about typos. A missing last letter is a spelling
// slip, judged by closeSpelling() and its limits ("Uranu" counts as Uranus, "Wale" is too short
// to be Wales). Where a plural is the usual answer ("lungs"), store it as a form. Short words
// and Latin-looking endings are left alone.
export function singularCandidates(norm) {
  const words = norm.split(' ');
  const last = words[words.length - 1];
  if (!last || last.length < MIN_PLURAL_WORD || !/^[a-z]+$/.test(last)) return [];
  const swap = w => [...words.slice(0, -1), w].join(' ');
  if (last.endsWith('ies') && last.length > 4) return [swap(last.slice(0, -3) + 'y')];
  if (/(ches|shes|xes|zes|sses)$/.test(last)) return [swap(last.slice(0, -2))];
  // "-oes" and "-ses" are ambiguous ("tomatoes"/"shoes", "buses"/"horses"): try both.
  if (/(oes|ses)$/.test(last)) return [swap(last.slice(0, -2)), swap(last.slice(0, -1))];
  if (last.endsWith('s') && !/(ss|us|is|os)$/.test(last)) return [swap(last.slice(0, -1))];
  return [];
}

// ---------- numbers written another way ----------
const UNIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TEN_WORDS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const ROMAN_VALUES = [[90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
const MAX_NUMBER_VARIANTS = 16;

const numberWords = n => n < 20 ? UNIT_WORDS[n] : TEN_WORDS[Math.floor(n / 10)] + (n % 10 ? ` ${UNIT_WORDS[n % 10]}` : '');
function toRoman(n) {
  let out = '';
  for (const [v, r] of ROMAN_VALUES) while (n >= v) { out += r; n -= v; }
  return out;
}
function fromRoman(w) {
  if (!ROMAN.test(w)) return null;
  const val = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  let n = 0;
  for (let i = 0; i < w.length; i++) n += val[w[i]] < (val[w[i + 1]] || 0) ? -val[w[i]] : val[w[i]];
  return n;
}

// The numbers in a normalised text, as [{ at, len, value, roman }]: whole numbers up to 99 in
// digits ("2") or words ("two", "twenty one"), and Roman numerals up to 99 after the first word
// ("World War II", "Super Bowl L"; a first word like "Xi" or "Li" is a name). Roman numerals
// of 100 or more are left alone: "c" is a letter ("Vitamin C"), and "di", "mi" and "mix" are words.
function numbersIn(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^(0|[1-9]\d?)$/.test(w)) { out.push({ at: i, len: 1, value: Number(w) }); continue; }
    const unit = UNIT_WORDS.indexOf(w);
    if (unit >= 0) { out.push({ at: i, len: 1, value: unit }); continue; }
    const tens = TEN_WORDS.indexOf(w);
    if (tens >= 2) {
      const next = UNIT_WORDS.indexOf(words[i + 1]);
      if (next >= 1 && next <= 9) { out.push({ at: i, len: 2, value: tens * 10 + next }); i++; } else out.push({ at: i, len: 1, value: tens * 10 });
      continue;
    }
    if (i > 0) {
      const r = fromRoman(w);
      if (r && r < 100) out.push({ at: i, len: 1, value: r, roman: true });
    }
  }
  return out;
}

// The same text with its numbers written the other ways: digits, words, and Roman numerals
// after the first word. "world war 2" -> ["world war two", "world war ii"]; "rocky ii" ->
// ["rocky 2", "rocky two"]. At most MAX_NUMBER_VARIANTS, and none for a text without numbers.
// Used for exact lookups only (and for spellings through closeSpellingAny), so a variant can
// only ever find a stored form.
export function numberVariants(norm) {
  if (!norm) return [];
  const words = norm.split(' ');
  const nums = numbersIn(words).slice(0, 3);
  if (!nums.length) return [];
  const ways = nums.map(n => {
    const options = [String(n.value), numberWords(n.value)];
    if (n.at > 0 && n.value >= 1) options.push(toRoman(n.value));
    return [...new Set(options)];
  });
  const out = new Set();
  const build = (k, parts) => {
    if (out.size >= MAX_NUMBER_VARIANTS) return;
    if (k === nums.length) {
      const text = []; let i = 0;
      nums.forEach((n, j) => { text.push(...words.slice(i, n.at), parts[j]); i = n.at + n.len; });
      text.push(...words.slice(i));
      const v = text.join(' ');
      if (v !== norm) out.add(v);
      return;
    }
    for (const o of ways[k]) build(k + 1, [...parts, o]);
  };
  build(0, []);
  return [...out];
}

// The texts to look up exactly for a typed answer, in order, each with how it was reached:
// [{ form, by }] where by is 'exact' (the text itself), 'plural' (its singular) or 'number'
// (its numbers written another way, or that one's singular).
export function exactCandidates(norm, { plurals = true } = {}) {
  if (!norm) return [];
  const out = [{ form: norm, by: 'exact' }];
  const add = (form, by) => { if (form && !out.some(c => c.form === form)) out.push({ form, by }); };
  if (plurals) for (const c of singularCandidates(norm)) add(c, 'plural');
  for (const v of numberVariants(norm)) {
    add(v, 'number');
    if (plurals) for (const c of singularCandidates(v)) add(c, 'number');
  }
  return out;
}

// entries: [{ id, display, tier, active = true, forms: [written forms] }]
// Every normalised form points at exactly one entry; a form claimed twice stays with the first
// entry and is listed in conflicts.
export function createIndex(entries) {
  const forms = new Map();
  const conflicts = [];
  for (const e of entries) {
    for (const f of [e.display, ...(e.forms || [])]) {
      const n = normalizeAnswer(f);
      if (!n) continue;
      const owner = forms.get(n);
      if (owner && owner !== e) { conflicts.push({ form: f, kept: owner.id, dropped: e.id }); continue; }
      forms.set(n, e);
    }
  }
  return { forms, conflicts, plurals: true };
}

// Builds an index from the daily-file format: four tier strings of "name|alias,name|alias".
export function indexFromTiers(t, { plurals = true } = {}) {
  const entries = [];
  t.slice(0, 4).forEach((group, tier) => {
    for (const entry of (group || '').split(',')) {
      const names = entry.split('|').map(s => s.trim()).filter(Boolean);
      if (!names.length) continue;
      entries.push({ id: `${tier}:${entries.length}`, display: displayName(names[0]), tier, forms: names.slice(1) });
    }
  });
  const index = createIndex(entries);
  index.plurals = plurals;
  return index;
}

// Returns { norm, entry, matchedBy } where matchedBy is 'exact', 'plural' or 'spelling', or
// entry null. An entry marked inactive (an answer still waiting for review) is reported but not
// accepted. known: see closeSpelling().
export function lookup(index, raw, { known } = {}) {
  const norm = normalizeAnswer(raw);
  if (!norm) return { norm, entry: null, matchedBy: null };
  const exact = index.forms.get(norm);
  if (exact) return { norm, entry: exact.active === false ? null : exact, matchedBy: exact.active === false ? 'inactive' : 'exact', pending: exact.active === false ? exact : null };
  for (const c of exactCandidates(norm, { plurals: index.plurals !== false }).slice(1)) {
    const e = index.forms.get(c.form);
    if (e && e.active !== false) return { norm, entry: e, matchedBy: c.by };
  }
  if (index.spelling !== false) {
    const close = closeSpellingAny(index, norm, { known });
    if (close) return { norm, entry: close.entry, matchedBy: 'spelling', form: close.form };
  }
  return { norm, entry: null, matchedBy: null };
}

// How many slips apart two normalised texts are. One slip is a wrong, missing or extra letter, or
// two neighbouring letters swapped ("Untied" for "United"). Stops early once past max.
export function editDistance(a, b, max = Infinity) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before = null;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (before && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2] + 1);
      cur[j] = d;
      if (d < best) best = d;
    }
    if (best > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return prev[b.length];
}

const lettersIn = s => s.length - (s.split(' ').length - 1);
// Doubled letters written once: "mississippi" and "missisipi" both become "misisipi".
const undoubled = s => s.replace(/(.)\1+/g, '$1');
const ROMAN = /^(?=.)m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/;
const NUMBER_NAME = /^(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(thir|four|fif|six|seven|eigh|nine)teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)$/;
// The words of a name that are numbers: digits anywhere, Roman numerals of any size after the
// first word ("Super Bowl LII"; a first word like "Li" or "Xi" is a name).
const numerals = s => s.split(' ').filter((w, i) => /\d/.test(w) || (i > 0 && ROMAN.test(w))).join(' ');
// Numbers written out ("Apollo Eleven", "The Sixth Sense").
const numberNames = s => s.split(' ').filter(w => NUMBER_NAME.test(w)).join(' ');
const pluralOf = (a, b) => a === `${b}s` || a === `${b}es`;

// Starts that sound alike or hide a silent letter, as [one way to write it, another]. Writing
// one for the other is one slip, and the only way the first letter may differ: "Kolombia",
// "Faraoh", "Zenon", "Shopin", "Jokovic" (Djokovic). C and G only where they sound that way.
const SOUND_ALIKE = [
  'f ph', 'k c(?![eiy])', 's c(?=[eiy])', 'k q', 'k qu', 'k ch', 'sh ch', 'j g(?=[eiy])', 'j y', 'z x',
  'j dj', 'ch tch', 's ts', 's ps', 'n kn', 'n gn', 'n pn', 'r wr',
].flatMap(pair => {
  const [a, b] = pair.split(' ').map(start => new RegExp(`^${start}`));
  return [[a, b], [b, a]];
});

// Slips a spelling may have: none under five letters, one up to eight, two from nine. The
// shorter of the two texts decides, so "Australia" is never two slips from "Austria".
export function slipsAllowed(a, b) {
  const n = Math.min(lettersIn(a), lettersIn(b));
  return n >= 9 ? 2 : n >= 5 ? 1 : 0;
}

// Slips between a typed text and a stored form. Getting doubled letters wrong, however many
// times in the word, is one slip in all ("Missisipi", "Cincinatti", "Appolo").
function slips(typed, form, max) {
  const d = editDistance(typed, form, max);
  if (d <= 1) return d;
  return Math.min(d, 1 + editDistance(undoubled(typed), undoubled(form), max - 1));
}

// Every stored form of one answer, normalised.
export function formsOf(index, entry) {
  const out = [];
  for (const [form, e] of index.forms) if (e === entry) out.push(form);
  return out;
}

// The one answer a typed text is a close spelling of: { entry, form, distance }, or null.
// It counts as that answer, so the rules are the ones that keep a different real thing from
// passing as a misspelling:
//   - few slips for the length (slipsAllowed)
//   - the first letter right, or a start that sounds like it (SOUND_ALIKE), which is one slip:
//     "Zambia" is not "Gambia", "Darth" is not "Earth", but "Kolombia" is "Colombia"
//   - numbers exactly as stored: "Henry VII" is not "Henry VIII", "Apollo 12" is not "Apollo 11".
//     A number typed as a word is that number ("Apollo Seven" is not "Apollo Eleven"); a
//     misspelt one is a slip like any other ("Sevn Samurai")
//   - closest to one answer only: "Nigera" is one slip from Niger and from Nigeria, so neither.
//     An answer still waiting for review counts here, and is never the one chosen
//   - known(norm, names) says the text is itself an answer somewhere else (another question),
//     and not as another name of this very answer, whose forms are `names`: then it is what
//     the player meant, not a misspelling
// Where the question has plurals switched off, a final "s" more or less is not a slip either.
// anyStart drops the first-letter rule, for a caller with a second opinion of its own (the
// question checker, which only acts when the AI names the same answer).
export function closeSpelling(index, norm, { known, anyStart = false } = {}) {
  if (!norm || index.forms.has(norm) || lettersIn(norm) < 5) return null;
  const numbers = numerals(norm);
  const named = numberNames(norm);
  // The sound-alike starts this text could stand for: [letters it spends on its own start, the other start].
  const starts = SOUND_ALIKE.flatMap(([typed, stored]) => { const m = norm.match(typed); return m ? [[m[0].length, stored]] : []; });
  let best = null;
  const owners = new Set();
  for (const [form, entry] of index.forms) {
    const sameStart = form[0] === norm[0];
    if (!sameStart && !anyStart && !starts.length) continue;
    const allowed = slipsAllowed(norm, form);
    if (!allowed || numerals(form) !== numbers || (named && numberNames(form) !== named)) continue;
    if (index.plurals === false && (pluralOf(norm, form) || pluralOf(form, norm))) continue;
    let distance = sameStart || anyStart ? slips(norm, form, allowed) : allowed + 1;
    if (!sameStart) {
      for (const [cut, stored] of starts) {
        const m = form.match(stored);
        if (m) distance = Math.min(distance, 1 + slips(norm.slice(cut), form.slice(m[0].length), allowed - 1));
      }
    }
    if (distance > allowed || (best && distance > best.distance)) continue;
    if (!best || distance < best.distance) { best = { entry, form, distance }; owners.clear(); }
    owners.add(entry);
  }
  if (!best || owners.size !== 1 || best.entry.active === false) return null;
  if (known && known(norm, formsOf(index, best.entry))) return null;
  return best;
}

// closeSpelling() for the text as typed and with its numbers written the other ways ("Apolo
// eleven" is a close spelling of "Apollo 11"). The texts must all point at the same answer: if
// they are close to different answers, none counts. Returns closeSpelling's result and `text`,
// the one that was close. One reached through its numbers mustn't be an answer elsewhere as
// typed either (known), so a variant never counts what the text itself wouldn't.
export function closeSpellingAny(index, norm, opts = {}) {
  let found = null;
  for (const text of [norm, ...numberVariants(norm)]) {
    const close = closeSpelling(index, text, opts);
    if (!close) continue;
    if (found && found.entry !== close.entry) return null;
    if (!found || close.distance < found.distance) found = { ...close, text };
  }
  if (found && found.text !== norm && opts.known && opts.known(norm, formsOf(index, found.entry))) return null;
  return found;
}

// A `known` for closeSpelling where the other questions are at hand as indexes (the game
// without a server): whether a text is an answer to one of them. others() returns them. Not
// when it is filed there under the very answer it is close to here ("Tchaikovski" stored for
// Tchaikovsky in another question): that is the same thing, written another way.
export const answersElsewhere = others => (norm, names) => others().some(other => {
  const owner = other.forms.get(norm);
  return !!owner && !names.some(name => other.forms.get(name) === owner);
});

// Stored forms close to what was typed, for an admin reviewing an answer: wider than
// closeSpelling(), which decides what counts.
export function nearMisses(index, norm, { limit = 3 } = {}) {
  const tol = norm.length >= 9 ? 2 : norm.length >= 5 ? 1 : 0;
  if (!tol) return [];
  const out = [];
  for (const [form, e] of index.forms) {
    const d = editDistance(norm, form, tol);
    if (d <= tol) out.push({ form, display: e.display, id: e.id, distance: d });
  }
  return out.sort((a, b) => a.distance - b.distance || a.form.localeCompare(b.form)).slice(0, limit);
}
