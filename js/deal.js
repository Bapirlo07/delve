// The rules of an endless delve that need no page: which questions are in its pool, the order
// they are asked in, and where a depth lies once the run has gone below the first dungeon.
// A plain script: the game reads Deal from the page, and tests/deal.test.js loads this file as text.
const Deal = (() => {
  'use strict';

  // Fisher-Yates: every order is equally likely. rnd returns a number from 0 up to, not
  // including, 1. Shuffles the array it is given and returns it.
  function shuffle(arr, rnd = Math.random) {
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }

  // When this device last showed a question: seen is { [question id]: when }. A question that
  // stands for others too (see distinct) was shown when any of them was. 0: never.
  function shownAt(p, seen) {
    let at = 0;
    for (const id of [p.id, ...(p.also || [])]) if (seen[id] > at) at = seen[id];
    return at;
  }

  // Every question of the pool once, in a new random order each time it is called.
  // Questions never shown come first. The others follow in two halves, each shuffled: the half
  // shown longest ago, then the half shown most recently. So nothing comes back before the
  // questions not yet shown have had their turn, a question returns only after about half of
  // the others, and dealing again when a deal runs out never repeats what was just asked.
  function order(pool, seen = {}, rnd = Math.random) {
    const fresh = pool.filter(p => !shownAt(p, seen));
    const old = pool.filter(p => shownAt(p, seen)).sort((a, b) => shownAt(a, seen) - shownAt(b, seen));
    const cut = Math.ceil(old.length / 2);
    return [...shuffle(fresh, rnd), ...shuffle(old.slice(0, cut), rnd), ...shuffle(old.slice(cut), rnd)];
  }

  // An answer's name or one of its spellings, in a plain form to compare.
  const plainName = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const entriesOf = group => String(group || '').split(',').map(e => e.trim()).filter(Boolean);
  // What a question accepts, plain: the names of its answers, or with all = true every spelling.
  function names(p, all = false) {
    const out = new Set();
    for (const group of p.t || []) {
      for (const entry of entriesOf(group)) {
        const written = entry.split('|');
        for (const w of all ? written : written.slice(0, 1)) { const n = plainName(w); if (n) out.add(n); }
      }
    }
    return out;
  }
  const plain = q => String(q).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // Whether two lists of answers are nearly the same list: three quarters of all their names
  // are in both. A list inside a much longer one is a different question ("Name a planet" and
  // a list of Roman gods share most of the planets).
  function sameAnswers(a, b) {
    let both = 0;
    for (const x of a) if (b.has(x)) both++;
    return both > 0 && both >= (a.size + b.size - both) * 0.75;
  }
  // A question that takes an earlier one's place still accepts everything the earlier one did:
  // its own list, plus the earlier one's answers it has under no spelling, each in the tier it
  // had there. (The long list of dog breeds has no "Pomeranian"; the built-in one does.)
  function withAnswersOf(later, earlier) {
    const mine = names(later, true);
    const t = later.t.map((group, tier) => {
      const more = entriesOf(earlier.t[tier]).filter(entry => !entry.split('|').some(w => mine.has(plainName(w))));
      return [...entriesOf(group), ...more].join(',');
    });
    return { ...later, t };
  }

  // The pool with each question in it once. The built-in bank and the lists made for the daily
  // delve can ask the same thing: "Name a dog breed" in both, or "Name a chemical element" and
  // "Name an element on the periodic table". Two questions are the same when they read the same
  // or accept nearly the same answers. The earlier one in the pool is kept, unless the later
  // one accepts clearly more answers (over a tenth more): then the later one is kept, with the
  // earlier one's answers added (withAnswersOf). The one kept lists the ids it stands for in
  // `also`, so having been shown either counts. The questions given are left as they are.
  function distinct(pool) {
    const kept = [];
    for (const p of pool) {
      const mine = { p, text: plain(p.q), names: names(p) };
      const at = kept.findIndex(k => k.text === mine.text || sameAnswers(k.names, mine.names));
      if (at < 0) { kept.push(mine); continue; }
      const was = kept[at];
      const ids = [...(was.p.also || []), ...(p.also || [])];
      if (mine.names.size > was.names.size * 1.1) {
        const merged = { ...withAnswersOf(p, was.p), also: [was.p.id, ...ids] };
        kept[at] = { p: merged, text: mine.text, names: names(merged) };
      } else {
        was.p = { ...was.p, also: [...ids, p.id] };
      }
    }
    return kept.map(k => k.p);
  }

  // An endless delve goes on below the dragon: every `floor` steps is one dungeon, and the next
  // lies under it. dungeon: how many lie above a depth. at: how deep into its own it is, from 0
  // up to, not including, floor. Any other delve ends at the dragon at the latest, so it stays
  // in the first dungeon, where the floor itself is a depth.
  function place(endless, depth, floor) {
    const dungeon = endless ? Math.floor(depth / floor) : 0;
    return { dungeon, at: depth - dungeon * floor };
  }
  // The finds of a run as marks on the stairs of the dungeon it ended in: { d: depth within that
  // dungeon, tier, i: which prompt }. results: [{ pts, tier }] in the order answered.
  function marks(results, endless, floor) {
    const depths = [];
    let d = 0;
    for (const r of results) { d += r.pts; depths.push(d); }
    const end = place(endless, d, floor);
    const out = [];
    results.forEach((r, i) => {
      const here = place(endless, depths[i], floor);
      if (r.pts && here.dungeon === end.dungeon) out.push({ d: here.at, tier: r.tier, i });
    });
    return out;
  }

  return { shuffle, order, distinct, place, marks };
})();
