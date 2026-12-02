// Answer matching shared by the server and the game in the browser.
//
// The rule: a typed answer counts only if, after normalisation, it is exactly one of the stored
// written forms of an answer. One careful extra is tried, still as an exact lookup: a typed
// plural may match a stored singular ("Beagles" for "Beagle"). Near misses ("Neptun") are never
// accepted; nearMisses() only reports them so an admin can decide whether they are valid spellings.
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

// Returns { norm, entry, matchedBy } where matchedBy is 'exact' or 'plural', or entry null.
// An entry marked inactive (an answer still waiting for review) is reported but not accepted.
export function lookup(index, raw) {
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
  return { norm, entry: null, matchedBy: null };
}

// Edit distance with an early exit once it exceeds max.
export function levenshtein(a, b, max = Infinity) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// Stored forms close to what was typed. Only ever used to help an admin review an answer:
// a near miss is never accepted as correct.
export function nearMisses(index, norm, { limit = 3 } = {}) {
  const tol = norm.length >= 9 ? 2 : norm.length >= 5 ? 1 : 0;
  if (!tol) return [];
  const out = [];
  for (const [form, e] of index.forms) {
    const d = levenshtein(norm, form, tol);
    if (d <= tol) out.push({ form, display: e.display, id: e.id, distance: d });
  }
  return out.sort((a, b) => a.distance - b.distance || a.form.localeCompare(b.form)).slice(0, limit);
}
