// Answer matching shared by the server and the game in the browser.
//
// A typed answer counts if, after normalisation, it is:
//   1. exactly one of the stored written forms of an answer; or
//   2. the plural of one ("Beagles" for "Beagle"), still as an exact lookup; or
//   3. a close spelling of exactly one answer ("Neptun", "Jupitor"): see closeSpelling().
// nearMisses() reports what a typed text is close to, for an admin reviewing it.
// Plain ES module with no dependencies besides normalize.js, so the browser can load it directly.

import { normalizeAnswer, displayName } from './normalize.js';

export { normalizeAnswer, displayName };

const MIN_PLURAL_WORD = 4;

// The singular of a typed plural ("beagles" -> "beagle"), for exact lookup only.
// One direction only: a typed singular is never stretched into a stored plural, because that
// would let typos through ("Venu" -> "Venus", "Wale" -> "Wales"). Where a plural is the usual
// answer ("lungs"), store it as a form. Short words and Latin-looking endings are left alone.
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
  if (index.plurals !== false) {
    for (const c of singularCandidates(norm)) {
      const e = index.forms.get(c);
      if (e && e.active !== false) return { norm, entry: e, matchedBy: 'plural' };
    }
  }
  if (index.spelling !== false) {
    const close = closeSpelling(index, norm, { known });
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
// The words of a name that are numbers: digits anywhere, Roman numerals after the first word.
const numberWords = s => s.split(' ').filter((w, i) => /\d/.test(w) || (i > 0 && /^[ivx]+$/.test(w))).join(' ');
const pluralOf = (a, b) => a === `${b}s` || a === `${b}es`;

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

// The one answer a typed text is a close spelling of: { entry, form, distance }, or null.
// It counts as that answer, so the rules are the ones that keep a different real thing from
// passing as a misspelling:
//   - few slips for the length (slipsAllowed), and the first letter right: "Zambia" is not
//     "Gambia", "Darth" is not "Earth"
//   - numbers exactly as stored: "Henry VII" is not "Henry VIII", "Apollo 12" is not "Apollo 11"
//   - closest to one answer only: "Nigera" is one slip from Niger and from Nigeria, so neither.
//     An answer still waiting for review counts here, and is never the one chosen
//   - known(norm) says the text is itself an answer somewhere else (another question): then it
//     is what the player meant, not a misspelling
// Where the question has plurals switched off, a final "s" more or less is not a slip either.
export function closeSpelling(index, norm, { known } = {}) {
  if (!norm || index.forms.has(norm) || lettersIn(norm) < 5) return null;
  const numbers = numberWords(norm);
  let best = null;
  const owners = new Set();
  for (const [form, entry] of index.forms) {
    if (form[0] !== norm[0]) continue;
    const allowed = slipsAllowed(norm, form);
    if (!allowed || numberWords(form) !== numbers) continue;
    if (index.plurals === false && (pluralOf(norm, form) || pluralOf(form, norm))) continue;
    const distance = slips(norm, form, allowed);
    if (distance > allowed || (best && distance > best.distance)) continue;
    if (!best || distance < best.distance) { best = { entry, form, distance }; owners.clear(); }
    owners.add(entry);
  }
  if (!best || owners.size !== 1 || best.entry.active === false) return null;
  if (known && known(norm)) return null;
  return best;
}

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
