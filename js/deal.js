// The order an endless delve asks its questions in.
// A plain script: the game reads Deal from the page, and tests/deal.test.js loads this file as text.
const Deal = (() => {
  'use strict';

  // Fisher-Yates: every order is equally likely. rnd returns a number from 0 up to, not
  // including, 1. Shuffles the array it is given and returns it.
  function shuffle(arr, rnd = Math.random) {
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }

  // Every question of the pool once, in a new random order each time it is called.
  // seen: { [question id]: when this device last showed it }.
  // Questions never shown come first. The others follow in two halves, each shuffled: the half
  // shown longest ago, then the half shown most recently. So nothing comes back before the
  // questions not yet shown have had their turn, a question returns only after about half of
  // the others, and dealing again when a deal runs out never repeats what was just asked.
  function order(pool, seen = {}, rnd = Math.random) {
    const fresh = pool.filter(p => !seen[p.id]);
    const old = pool.filter(p => seen[p.id]).sort((a, b) => seen[a.id] - seen[b.id]);
    const cut = Math.ceil(old.length / 2);
    return [...shuffle(fresh, rnd), ...shuffle(old.slice(0, cut), rnd), ...shuffle(old.slice(cut), rnd)];
  }

  // The names a question accepts, without their other spellings, in a plain form to compare.
  function names(p) {
    const out = new Set();
    for (const group of p.t || []) {
      for (const entry of String(group).split(',')) {
        const n = entry.split('|')[0].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
        if (n) out.add(n);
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

  // The pool with each question in it once. The built-in bank and the lists made for the daily
  // delve can ask the same thing: "Name a dog breed" in both, or "Name a chemical element" and
  // "Name an element on the periodic table". Two questions are the same when they read the same
  // or accept nearly the same answers. The earlier one in the pool is kept, unless the later
  // one accepts clearly more answers (over a tenth more).
  function distinct(pool) {
    const kept = [];
    for (const p of pool) {
      const mine = { p, text: plain(p.q), names: names(p) };
      const at = kept.findIndex(k => k.text === mine.text || sameAnswers(k.names, mine.names));
      if (at < 0) kept.push(mine);
      else if (mine.names.size > kept[at].names.size * 1.1) kept[at] = mine;
    }
    return kept.map(k => k.p);
  }

  return { shuffle, order, distinct };
})();
