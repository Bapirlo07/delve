// The heroes: the five characters a player can be in a Raid, and the colour each player wears.
// One look everywhere: around the Raid's campfire (js/campfire.js) and in the pictures beside
// names. The rogue is also the delver of the home page and the dungeon (js/scene.js), where it
// is drawn from the side as well, carrying a torch.
const Heroes = (() => {
  'use strict';
  // ---------- colours ----------
  const hex = c => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
  const mix = (a, b, k) => [0, 1, 2].map(i => Math.round(a[i] + (b[i] - a[i]) * k));
  const css = c => `rgb(${c[0]},${c[1]},${c[2]})`;
  const INK = hex('#17101f');
  // What every hero is painted with. A, B and C are the player's own colour (light, mid, dark)
  // and are filled in per player; h, H, d, D and e are each hero's own (hair, cloth).
  const PAINT = {
    s: '#f4cda8', S: '#d09a76', x: '#2b1b24', w: '#fff6e6',
    m: '#e6ecf3', M: '#aab5c5', n: '#6a748b',
    l: '#c38c56', L: '#8f5d37', k: '#573820',
    g: '#ffd65c', G: '#cf8f28', t: '#74f4e2', T: '#1fae9f', r: '#e45a4e',
  };
  // The eight colours a Raid's players wear: [name, light, mid, dark].
  const SEATS = [
    ['Crimson', '#ff9585', '#dc4c45', '#8e2534'],
    ['Azure', '#86c4ff', '#4183d8', '#25408f'],
    ['Emerald', '#94e38d', '#42a653', '#1f603b'],
    ['Gold', '#ffe27e', '#e2ab30', '#95641b'],
    ['Violet', '#cba4ff', '#8c5ed8', '#4b308b'],
    ['Teal', '#84f2e3', '#31b7a9', '#186860'],
    ['Orange', '#ffbb78', '#ea782c', '#97431b'],
    ['Rose', '#ffabd2', '#e05d9d', '#902f67'],
  ];

  // ---------- the heroes ----------
  // Each hero is rectangles [x, y, w, h, colour] on a 24 x 30 grid, later ones over earlier ones,
  // once from the front and once from the back. The dark outline is added around the finished
  // shape. seat: the colour the hero wears when nobody has taken it; waist: the row the upper
  // body bobs above; eyes: the top pixel of each eye, for blinking. item: what the hero holds in
  // its right hand, seen from the front. side (the delver only): the hero seen from its right,
  // walking with a torch held out in front: the body, the legs standing (stand) and mid step
  // (stride), its one eye, and where the flame is drawn live (flame).
  const CW = 24, CH = 30;
  const LEGS = [[8, 22, 3, 5, 'n'], [13, 22, 3, 5, 'n'], [8, 23, 3, 1, 'M'], [13, 23, 3, 1, 'M']];
  const BOOTS = [[7, 26, 4, 3, 'L'], [13, 26, 4, 3, 'L'], [7, 26, 4, 1, 'l'], [13, 26, 4, 1, 'l'], [7, 28, 4, 1, 'k'], [13, 28, 4, 1, 'k']];
  // A torch: a stick `len` rows long under a wrapped head, whose top left corner is (x, y).
  const torch = (x, y, len) => [[x + 1, y + 3, 2, len, 'L'], [x + 2, y + 3, 1, len, 'k'], [x, y, 4, 3, 'k'], [x, y, 4, 1, 'G'], [x, y, 2, 1, 'g'], [x, y + 1, 1, 2, 'L']];
  const HEROES = {
    knight: {
      label: 'Knight', seat: 1, waist: 22, eyes: [[10, 9], [13, 9]], paint: {},
      front: [
        ...LEGS, ...BOOTS,
        [7, 14, 10, 8, 'M'], [7, 14, 1, 8, 'm'], [16, 14, 1, 8, 'n'],
        [9, 14, 6, 9, 'B'], [9, 14, 1, 9, 'A'], [14, 14, 1, 9, 'C'], [9, 22, 6, 1, 'C'],
        [11, 15, 2, 4, 'g'], [10, 16, 4, 1, 'g'], [12, 15, 1, 4, 'G'], [13, 16, 1, 1, 'G'],
        [7, 20, 10, 1, 'k'], [11, 20, 2, 1, 'g'],
        [5, 16, 2, 4, 'M'], [5, 16, 1, 4, 'm'], [17, 16, 2, 4, 'M'], [18, 16, 1, 4, 'n'],
        [4, 13, 4, 3, 'm'], [4, 15, 4, 1, 'M'], [16, 13, 4, 3, 'm'], [17, 13, 3, 2, 'M'], [16, 15, 4, 1, 'n'],
        [5, 20, 2, 2, 'l'],
        [10, 12, 4, 2, 'S'],
        [7, 3, 10, 10, 'm'], [8, 2, 8, 1, 'm'], [14, 3, 3, 10, 'M'], [16, 4, 1, 9, 'n'], [9, 3, 3, 1, 'w'],
        [8, 8, 8, 5, 's'], [15, 8, 1, 5, 'S'], [9, 12, 6, 1, 'S'],
        [7, 7, 10, 1, 'n'], [11, 6, 2, 4, 'M'], [11, 6, 1, 4, 'm'],
        [10, 9, 1, 2, 'x'], [13, 9, 1, 2, 'x'],
        [11, 0, 3, 2, 'B'], [10, 1, 2, 2, 'B'], [11, 0, 2, 1, 'A'], [13, 1, 2, 2, 'C'],
        [1, 14, 6, 8, 'B'], [2, 22, 4, 2, 'B'], [3, 24, 2, 1, 'B'], [1, 14, 6, 1, 'm'], [1, 15, 1, 7, 'm'], [6, 15, 1, 7, 'C'], [5, 22, 1, 2, 'C'],
        [2, 16, 1, 5, 'A'], [3, 17, 2, 3, 'g'], [4, 18, 1, 2, 'G'],
      ],
      item: [
        [19, 4, 2, 14, 'm'], [20, 5, 1, 13, 'M'], [19, 3, 1, 1, 'm'], [17, 18, 6, 1, 'g'], [21, 18, 2, 1, 'G'],
        [19, 19, 2, 3, 'k'], [19, 22, 2, 1, 'G'], [18, 19, 3, 2, 'l'],
      ],
      back: [
        ...LEGS, ...BOOTS,
        [7, 14, 10, 8, 'M'],
        [7, 13, 10, 12, 'B'], [8, 13, 8, 1, 'A'], [7, 14, 1, 11, 'A'], [8, 14, 1, 3, 'A'], [15, 14, 2, 11, 'C'], [10, 17, 1, 8, 'C'], [13, 16, 1, 9, 'C'],
        [7, 25, 3, 1, 'B'], [11, 25, 2, 1, 'B'], [14, 25, 3, 1, 'C'],
        [5, 16, 2, 4, 'M'], [5, 16, 1, 4, 'm'], [17, 16, 2, 4, 'M'], [18, 16, 1, 4, 'n'],
        [4, 13, 4, 3, 'm'], [4, 15, 4, 1, 'M'], [16, 13, 4, 3, 'm'], [17, 13, 3, 2, 'M'], [16, 15, 4, 1, 'n'],
        [17, 20, 2, 2, 'l'],
        [7, 3, 10, 10, 'm'], [8, 2, 8, 1, 'm'], [13, 3, 4, 10, 'M'], [16, 4, 1, 9, 'n'], [9, 3, 3, 1, 'w'],
        [7, 9, 10, 1, 'n'], [8, 12, 8, 1, 'n'], [10, 13, 4, 1, 'M'],
        [10, 0, 3, 2, 'B'], [12, 1, 2, 2, 'B'], [11, 0, 2, 1, 'A'], [9, 1, 2, 2, 'C'],
        [17, 14, 6, 8, 'L'], [18, 22, 4, 2, 'L'], [19, 24, 2, 1, 'L'], [17, 14, 6, 1, 'm'], [22, 15, 1, 7, 'm'], [17, 15, 1, 7, 'k'], [19, 17, 2, 3, 'k'],
        [3, 4, 2, 14, 'm'], [3, 5, 1, 13, 'M'], [4, 3, 1, 1, 'm'], [1, 18, 6, 1, 'g'], [1, 18, 2, 1, 'G'],
        [3, 19, 2, 3, 'k'], [3, 22, 2, 1, 'G'], [3, 19, 3, 2, 'l'],
      ],
    },
    ranger: {
      label: 'Archer', seat: 2, waist: 22, eyes: [[10, 9], [13, 9]],
      paint: { h: '#9a5430', H: '#683520', d: '#d6b680', D: '#a58551', e: '#4d4037' },
      front: [
        [16, 9, 3, 8, 'L'], [16, 9, 3, 1, 'l'], [18, 10, 1, 7, 'k'], [16, 7, 1, 2, 'w'], [18, 7, 1, 2, 'w'], [17, 6, 1, 3, 'r'],
        [8, 22, 3, 5, 'e'], [13, 22, 3, 5, 'e'], ...BOOTS,
        [7, 14, 10, 9, 'd'], [15, 14, 2, 9, 'D'], [7, 22, 10, 1, 'D'], [11, 15, 2, 4, 'D'],
        [7, 19, 10, 1, 'k'], [11, 19, 2, 1, 'g'],
        [17, 16, 2, 5, 'D'], [17, 19, 2, 2, 'L'], [17, 21, 2, 1, 's'],
        [6, 13, 12, 2, 'B'], [6, 13, 12, 1, 'A'], [5, 14, 2, 10, 'B'], [5, 14, 1, 10, 'A'], [17, 14, 2, 3, 'B'], [18, 14, 1, 3, 'C'],
        [11, 13, 2, 2, 'g'],
        [8, 6, 8, 7, 's'], [15, 7, 1, 6, 'S'], [9, 12, 6, 1, 'S'],
        [8, 5, 8, 2, 'h'], [8, 7, 2, 1, 'h'], [14, 6, 2, 2, 'H'],
        [10, 9, 1, 2, 'x'], [13, 9, 1, 2, 'x'],
        [7, 2, 10, 3, 'B'], [8, 1, 8, 1, 'B'], [10, 0, 4, 1, 'B'], [6, 3, 2, 10, 'B'], [16, 3, 2, 10, 'B'],
        [8, 2, 4, 1, 'A'], [6, 4, 1, 8, 'A'], [13, 2, 4, 3, 'C'], [17, 4, 1, 9, 'C'], [8, 4, 8, 1, 'C'],
        [2, 7, 1, 3, 'L'], [1, 10, 1, 11, 'L'], [2, 21, 1, 3, 'L'], [3, 6, 1, 1, 'l'], [3, 24, 1, 1, 'l'], [3, 7, 1, 17, 'M'],
        [1, 15, 3, 2, 's'],
      ],
      item: [],
      back: [
        [8, 22, 3, 5, 'e'], [13, 22, 3, 5, 'e'], ...BOOTS,
        [6, 13, 12, 12, 'B'], [6, 14, 1, 11, 'A'], [7, 14, 1, 4, 'A'], [16, 14, 2, 11, 'C'], [9, 18, 1, 7, 'C'], [14, 16, 1, 9, 'C'],
        [6, 25, 3, 1, 'B'], [10, 25, 3, 1, 'B'], [14, 25, 3, 1, 'C'],
        [7, 2, 10, 11, 'B'], [8, 1, 8, 1, 'B'], [10, 0, 4, 1, 'B'], [6, 3, 12, 9, 'B'],
        [8, 2, 4, 1, 'A'], [6, 4, 1, 7, 'A'], [7, 3, 1, 3, 'A'], [13, 2, 4, 10, 'C'], [17, 4, 1, 8, 'C'], [11, 5, 1, 7, 'C'],
        [7, 12, 10, 1, 'C'], [5, 13, 14, 2, 'B'], [5, 13, 14, 1, 'A'], [17, 14, 2, 1, 'C'],
        [10, 11, 4, 10, 'L'], [10, 11, 4, 1, 'l'], [13, 12, 1, 9, 'k'], [10, 15, 4, 1, 'k'],
        [10, 8, 1, 3, 'w'], [12, 7, 1, 4, 'r'], [13, 9, 1, 2, 'w'],
        [21, 7, 1, 3, 'L'], [22, 10, 1, 11, 'L'], [21, 21, 1, 3, 'L'], [20, 6, 1, 1, 'l'], [20, 24, 1, 1, 'l'], [20, 7, 1, 17, 'M'],
        [20, 15, 3, 2, 's'],
      ],
    },
    mage: {
      label: 'Mage', seat: 4, waist: 23, eyes: [[10, 9], [13, 9]], paint: {},
      front: [
        [8, 27, 3, 2, 'k'], [13, 27, 3, 2, 'k'],
        [7, 14, 10, 13, 'B'], [6, 20, 12, 7, 'B'], [5, 24, 14, 3, 'B'],
        [7, 14, 1, 6, 'A'], [6, 20, 1, 4, 'A'], [5, 24, 1, 3, 'A'],
        [15, 14, 2, 13, 'C'], [17, 20, 1, 7, 'C'], [18, 24, 1, 3, 'C'],
        [5, 26, 14, 1, 'G'], [5, 26, 5, 1, 'g'], [11, 20, 2, 6, 'A'],
        [7, 19, 10, 1, 'G'], [7, 19, 4, 1, 'g'],
        [4, 15, 3, 6, 'B'], [4, 15, 1, 6, 'A'], [17, 15, 3, 6, 'B'], [19, 15, 1, 6, 'C'], [4, 20, 3, 1, 'g'], [17, 20, 3, 1, 'G'], [5, 21, 2, 1, 's'],
        [8, 7, 8, 6, 's'], [15, 8, 1, 5, 'S'], [7, 8, 1, 6, 'w'], [16, 8, 1, 6, 'M'],
        [9, 8, 2, 1, 'w'], [13, 8, 2, 1, 'w'], [10, 9, 1, 2, 'x'], [13, 9, 1, 2, 'x'],
        [8, 12, 8, 4, 'w'], [9, 16, 6, 2, 'w'], [10, 18, 4, 1, 'w'], [11, 19, 2, 1, 'w'],
        [13, 13, 3, 3, 'M'], [13, 16, 2, 2, 'M'], [12, 18, 2, 1, 'M'],
        [9, 11, 6, 1, 'w'], [11, 10, 2, 2, 'S'],
        [4, 7, 16, 1, 'C'], [5, 6, 14, 1, 'B'], [5, 6, 5, 1, 'A'],
        [7, 4, 10, 2, 'B'], [8, 2, 8, 2, 'B'], [10, 0, 5, 2, 'B'], [14, 0, 3, 1, 'B'], [16, 1, 2, 1, 'C'],
        [7, 4, 2, 2, 'A'], [8, 2, 2, 2, 'A'], [10, 0, 2, 2, 'A'], [14, 2, 2, 2, 'C'], [15, 4, 2, 2, 'C'],
        [7, 5, 10, 1, 'g'], [13, 5, 4, 1, 'G'],
      ],
      item: [
        [20, 7, 2, 21, 'L'], [21, 8, 1, 20, 'k'], [19, 6, 4, 1, 'g'], [19, 2, 4, 4, 't'], [20, 1, 2, 1, 't'], [21, 3, 2, 3, 'T'], [20, 2, 1, 2, 'w'],
        [19, 17, 3, 2, 's'],
      ],
      back: [
        [8, 27, 3, 2, 'k'], [13, 27, 3, 2, 'k'],
        [7, 14, 10, 13, 'B'], [6, 20, 12, 7, 'B'], [5, 24, 14, 3, 'B'],
        [7, 14, 1, 6, 'A'], [6, 20, 1, 4, 'A'], [5, 24, 1, 3, 'A'],
        [15, 14, 2, 13, 'C'], [17, 20, 1, 7, 'C'], [18, 24, 1, 3, 'C'],
        [5, 26, 14, 1, 'G'], [5, 26, 5, 1, 'g'],
        [11, 17, 2, 5, 'g'], [9, 19, 6, 1, 'g'], [10, 18, 4, 3, 'g'], [12, 19, 2, 2, 'G'],
        [4, 15, 3, 6, 'B'], [4, 15, 1, 6, 'A'], [17, 15, 3, 6, 'B'], [19, 15, 1, 6, 'C'], [4, 20, 3, 1, 'g'], [17, 20, 3, 1, 'G'], [18, 21, 2, 1, 's'],
        [8, 7, 8, 8, 'w'], [7, 8, 1, 6, 'w'], [16, 8, 1, 6, 'M'], [12, 8, 1, 7, 'M'], [14, 8, 2, 7, 'M'], [10, 10, 1, 5, 'M'],
        [8, 15, 2, 1, 'w'], [11, 15, 2, 1, 'w'], [14, 15, 2, 1, 'M'], [9, 16, 1, 1, 'w'], [12, 16, 1, 1, 'M'],
        [4, 7, 16, 1, 'C'], [5, 6, 14, 1, 'B'], [5, 6, 5, 1, 'A'],
        [7, 4, 10, 2, 'B'], [8, 2, 8, 2, 'B'], [9, 0, 5, 2, 'B'], [7, 0, 3, 1, 'B'], [6, 1, 2, 1, 'A'],
        [7, 4, 2, 2, 'A'], [8, 2, 2, 2, 'A'], [9, 0, 2, 2, 'A'], [14, 2, 2, 2, 'C'], [15, 4, 2, 2, 'C'],
        [7, 5, 10, 1, 'g'], [13, 5, 4, 1, 'G'],
        [2, 7, 2, 21, 'L'], [2, 8, 1, 20, 'k'], [1, 6, 4, 1, 'g'], [1, 2, 4, 4, 't'], [2, 1, 2, 1, 't'], [3, 3, 2, 3, 'T'], [2, 2, 1, 2, 'w'],
        [2, 17, 3, 2, 's'],
      ],
    },
    rogue: {
      label: 'Rogue', seat: 0, waist: 22, eyes: [[10, 8], [13, 8]],
      paint: { h: '#40344f', H: '#2c2439', d: '#5c546e', D: '#3d374c', e: '#2c2738' },
      front: [
        [8, 22, 3, 5, 'e'], [13, 22, 3, 5, 'e'], [8, 22, 1, 5, 'D'], [13, 22, 1, 5, 'D'],
        [7, 26, 4, 3, 'D'], [13, 26, 4, 3, 'D'], [7, 26, 4, 1, 'd'], [13, 26, 4, 1, 'd'], [7, 28, 4, 1, 'e'], [13, 28, 4, 1, 'e'],
        [7, 14, 10, 8, 'D'], [7, 14, 1, 8, 'd'], [15, 14, 2, 8, 'e'],
        [8, 15, 2, 1, 'L'], [10, 16, 2, 1, 'L'], [12, 17, 2, 1, 'L'], [14, 18, 2, 1, 'L'],
        [7, 20, 10, 1, 'L'], [11, 20, 2, 1, 'm'],
        [7, 21, 10, 1, 'B'], [8, 22, 2, 3, 'B'], [8, 24, 1, 2, 'C'],
        [5, 15, 2, 5, 'D'], [5, 15, 1, 5, 'd'], [17, 15, 2, 5, 'e'], [5, 18, 2, 2, 'L'], [17, 18, 2, 2, 'L'], [5, 20, 2, 2, 's'], [17, 20, 2, 2, 's'],
        [4, 21, 1, 1, 'g'], [3, 22, 2, 1, 'm'], [2, 23, 2, 1, 'm'], [1, 24, 2, 1, 'M'], [1, 25, 1, 1, 'M'],
        [8, 7, 8, 6, 's'], [15, 7, 1, 6, 'S'],
        [10, 8, 1, 2, 'x'], [13, 8, 1, 2, 'x'],
        [8, 10, 8, 3, 'D'], [8, 10, 8, 1, 'd'], [14, 11, 2, 2, 'e'],
        [7, 3, 10, 3, 'h'], [8, 2, 8, 1, 'h'], [7, 1, 2, 2, 'h'], [10, 0, 2, 2, 'h'], [13, 1, 2, 1, 'h'], [15, 2, 2, 2, 'H'], [13, 3, 4, 2, 'H'],
        [6, 5, 2, 6, 'h'], [16, 5, 2, 6, 'H'], [8, 7, 2, 1, 'h'],
        [6, 5, 12, 2, 'B'], [6, 5, 12, 1, 'A'], [15, 6, 3, 1, 'C'], [3, 6, 3, 1, 'B'], [2, 7, 2, 2, 'B'], [2, 8, 1, 2, 'C'],
        [7, 13, 10, 2, 'B'], [7, 13, 10, 1, 'A'], [16, 14, 4, 2, 'B'], [19, 15, 3, 2, 'B'], [20, 17, 2, 1, 'C'], [16, 15, 3, 1, 'C'],
      ],
      item: [[19, 21, 1, 1, 'G'], [19, 22, 2, 1, 'm'], [20, 23, 2, 1, 'm'], [21, 24, 2, 1, 'M'], [22, 25, 1, 1, 'M']],
      side: {
        eye: [15, 8], flame: [20, 7],
        stand: [
          [9, 22, 3, 5, 'e'], [9, 26, 4, 3, 'e'], [9, 26, 4, 1, 'D'],
          [12, 22, 3, 5, 'e'], [14, 22, 1, 5, 'D'], [12, 26, 5, 3, 'D'], [12, 26, 5, 1, 'd'], [12, 28, 5, 1, 'e'],
        ],
        stride: [
          [9, 22, 3, 2, 'e'], [8, 23, 3, 2, 'e'], [7, 25, 3, 1, 'e'], [6, 25, 4, 3, 'e'], [6, 25, 4, 1, 'D'],
          [12, 22, 3, 2, 'e'], [13, 23, 3, 2, 'e'], [14, 25, 3, 1, 'e'], [14, 22, 1, 2, 'D'], [15, 23, 1, 3, 'D'],
          [14, 26, 5, 3, 'D'], [14, 26, 5, 1, 'd'], [14, 28, 5, 1, 'e'],
        ],
        body: [
          [7, 19, 1, 1, 'G'], [6, 20, 2, 1, 'm'], [5, 21, 2, 1, 'm'], [4, 22, 2, 1, 'M'], [4, 23, 1, 1, 'M'],
          [8, 14, 8, 8, 'D'], [8, 14, 2, 8, 'e'], [15, 14, 1, 8, 'd'],
          [8, 20, 8, 1, 'L'], [15, 20, 1, 1, 'm'],
          [8, 21, 8, 1, 'B'], [9, 22, 2, 3, 'B'], [9, 24, 1, 2, 'C'],
          [11, 7, 6, 3, 's'], [11, 7, 1, 3, 'S'], [15, 8, 1, 2, 'x'],
          [10, 10, 7, 3, 'D'], [10, 10, 7, 1, 'd'], [10, 11, 2, 2, 'e'],
          [7, 3, 10, 2, 'h'], [8, 2, 8, 1, 'h'], [7, 1, 2, 2, 'H'], [10, 0, 2, 2, 'h'], [13, 1, 2, 1, 'h'], [15, 2, 2, 1, 'h'], [7, 3, 3, 2, 'H'],
          [7, 7, 4, 3, 'h'], [7, 10, 3, 2, 'h'], [7, 7, 2, 5, 'H'], [8, 12, 2, 1, 'H'],
          [7, 5, 10, 2, 'B'], [7, 5, 10, 1, 'A'], [7, 6, 3, 1, 'C'], [4, 6, 3, 1, 'B'], [3, 7, 2, 2, 'B'], [3, 8, 1, 2, 'C'],
          [8, 13, 9, 2, 'B'], [8, 13, 9, 1, 'A'], [5, 14, 3, 2, 'B'], [3, 15, 3, 2, 'B'], [2, 17, 2, 1, 'C'], [5, 15, 3, 1, 'C'],
          ...torch(19, 7, 11),
          [10, 15, 3, 3, 'd'], [10, 17, 3, 1, 'D'], [12, 18, 7, 2, 'd'], [12, 19, 7, 1, 'D'], [15, 18, 2, 2, 'L'], [19, 18, 3, 2, 's'],
        ],
      },
      back: [
        [8, 22, 3, 5, 'e'], [13, 22, 3, 5, 'e'], [8, 22, 1, 5, 'D'], [13, 22, 1, 5, 'D'],
        [7, 26, 4, 3, 'D'], [13, 26, 4, 3, 'D'], [7, 26, 4, 1, 'd'], [13, 26, 4, 1, 'd'], [7, 28, 4, 1, 'e'], [13, 28, 4, 1, 'e'],
        [7, 14, 10, 8, 'D'], [7, 20, 10, 1, 'L'], [7, 21, 10, 1, 'e'],
        [5, 15, 2, 5, 'D'], [5, 15, 1, 5, 'd'], [17, 15, 2, 5, 'e'], [5, 18, 2, 2, 'L'], [17, 18, 2, 2, 'L'], [5, 20, 2, 2, 's'], [17, 20, 2, 2, 's'],
        [4, 21, 1, 1, 'G'], [3, 22, 2, 1, 'm'], [2, 23, 2, 1, 'm'], [1, 24, 2, 1, 'M'], [1, 25, 1, 1, 'M'],
        [19, 21, 1, 1, 'g'], [19, 22, 2, 1, 'm'], [20, 23, 2, 1, 'm'], [21, 24, 2, 1, 'M'], [22, 25, 1, 1, 'M'],
        [7, 13, 10, 8, 'B'], [7, 13, 10, 1, 'A'], [7, 14, 1, 7, 'A'], [15, 14, 2, 7, 'C'], [10, 16, 1, 5, 'C'], [13, 15, 1, 6, 'C'],
        [7, 21, 3, 1, 'B'], [11, 21, 2, 1, 'B'], [14, 21, 3, 1, 'C'],
        [7, 3, 10, 10, 'h'], [8, 2, 8, 1, 'h'], [7, 1, 2, 2, 'h'], [10, 0, 2, 2, 'h'], [13, 1, 2, 1, 'h'], [15, 2, 2, 2, 'H'], [13, 3, 4, 10, 'H'],
        [6, 5, 2, 7, 'h'], [16, 5, 2, 7, 'H'],
        [6, 5, 12, 2, 'B'], [6, 5, 12, 1, 'A'], [15, 6, 3, 1, 'C'], [11, 7, 2, 2, 'B'], [10, 9, 2, 3, 'B'], [12, 9, 2, 4, 'C'],
      ],
    },
    dwarf: {
      label: 'Dwarf', seat: 3, waist: 24, eyes: [[10, 12], [13, 12]],
      paint: { h: '#dc6a2e', H: '#9c4219', e: '#5a4a3c' },
      front: [
        [7, 24, 4, 1, 'e'], [13, 24, 4, 1, 'e'],
        [6, 25, 5, 4, 'L'], [13, 25, 5, 4, 'L'], [6, 25, 5, 1, 'l'], [13, 25, 5, 1, 'l'], [6, 28, 5, 1, 'k'], [13, 28, 5, 1, 'k'],
        [5, 16, 14, 8, 'B'], [5, 16, 1, 8, 'A'], [17, 16, 2, 8, 'C'], [5, 23, 14, 1, 'C'],
        [5, 21, 14, 2, 'k'], [10, 21, 4, 2, 'g'], [12, 21, 2, 2, 'G'],
        [3, 16, 3, 5, 'B'], [3, 16, 1, 5, 'A'], [18, 16, 3, 5, 'B'], [20, 16, 1, 5, 'C'], [3, 20, 3, 2, 'M'], [3, 22, 3, 2, 's'],
        [2, 15, 5, 2, 'm'], [2, 16, 5, 1, 'M'], [17, 15, 5, 2, 'm'], [19, 15, 3, 2, 'M'],
        [8, 10, 8, 5, 's'], [15, 11, 1, 4, 'S'],
        [9, 11, 2, 1, 'H'], [13, 11, 2, 1, 'H'], [10, 12, 1, 1, 'x'], [13, 12, 1, 1, 'x'], [11, 12, 2, 3, 'S'],
        [7, 14, 10, 5, 'h'], [8, 19, 8, 2, 'h'], [9, 21, 6, 1, 'h'], [13, 14, 4, 5, 'H'], [13, 19, 3, 2, 'H'], [12, 21, 3, 1, 'H'],
        [6, 12, 2, 4, 'h'], [16, 12, 2, 4, 'H'], [11, 15, 2, 1, 'H'],
        [8, 21, 2, 3, 'h'], [14, 21, 2, 3, 'H'], [8, 23, 2, 1, 'g'], [14, 23, 2, 1, 'g'],
        [7, 6, 10, 4, 'm'], [8, 5, 8, 1, 'm'], [13, 6, 4, 4, 'M'], [16, 7, 1, 3, 'n'], [7, 9, 10, 1, 'n'], [9, 6, 3, 1, 'w'], [11, 9, 2, 2, 'M'],
        [5, 7, 2, 2, 'w'], [4, 5, 2, 3, 'w'], [3, 3, 2, 3, 'w'], [3, 3, 1, 1, 'M'],
        [17, 7, 2, 2, 'w'], [18, 5, 2, 3, 'w'], [19, 3, 2, 3, 'w'], [20, 3, 1, 1, 'M'], [18, 7, 1, 2, 'M'],
      ],
      item: [
        [20, 12, 2, 11, 'L'], [21, 13, 1, 10, 'k'], [20, 11, 2, 1, 'G'],
        [18, 22, 5, 6, 'm'], [18, 22, 5, 1, 'w'], [20, 22, 2, 6, 'n'], [18, 27, 5, 1, 'M'], [17, 23, 1, 4, 'M'],
        [19, 18, 3, 2, 's'],
      ],
      back: [
        [7, 24, 4, 1, 'e'], [13, 24, 4, 1, 'e'],
        [6, 25, 5, 4, 'L'], [13, 25, 5, 4, 'L'], [6, 25, 5, 1, 'l'], [13, 25, 5, 1, 'l'], [6, 28, 5, 1, 'k'], [13, 28, 5, 1, 'k'],
        [5, 16, 14, 8, 'e'], [5, 21, 14, 2, 'k'],
        [3, 16, 3, 5, 'B'], [3, 16, 1, 5, 'A'], [18, 16, 3, 5, 'B'], [20, 16, 1, 5, 'C'], [18, 20, 3, 2, 'n'], [18, 22, 3, 2, 's'],
        [2, 15, 5, 2, 'm'], [2, 16, 5, 1, 'M'], [17, 15, 5, 2, 'm'], [19, 15, 3, 2, 'M'],
        [9, 13, 6, 12, 'm'], [7, 14, 10, 10, 'm'], [6, 16, 12, 6, 'm'],
        [9, 14, 6, 10, 'B'], [8, 15, 8, 8, 'B'], [7, 16, 10, 6, 'B'],
        [8, 15, 3, 3, 'A'], [7, 16, 1, 3, 'A'], [14, 19, 3, 3, 'C'], [13, 22, 2, 2, 'C'], [11, 18, 2, 2, 'g'], [12, 19, 1, 1, 'G'],
        [7, 10, 10, 5, 'h'], [12, 11, 5, 4, 'H'], [6, 12, 2, 4, 'h'], [16, 12, 2, 4, 'H'],
        [7, 6, 10, 4, 'm'], [8, 5, 8, 1, 'm'], [12, 6, 5, 4, 'M'], [16, 7, 1, 3, 'n'], [7, 9, 10, 1, 'n'], [9, 6, 3, 1, 'w'],
        [5, 7, 2, 2, 'w'], [4, 5, 2, 3, 'w'], [3, 3, 2, 3, 'w'], [3, 3, 1, 1, 'M'],
        [17, 7, 2, 2, 'w'], [18, 5, 2, 3, 'w'], [19, 3, 2, 3, 'w'], [20, 3, 1, 1, 'M'], [18, 7, 1, 2, 'M'],
        [2, 12, 2, 11, 'L'], [2, 13, 1, 10, 'k'], [2, 11, 2, 1, 'G'],
        [1, 22, 5, 6, 'm'], [1, 22, 5, 1, 'w'], [2, 22, 2, 6, 'n'], [1, 27, 5, 1, 'M'], [6, 23, 1, 4, 'M'],
        [2, 18, 3, 2, 's'],
      ],
    },
  };
  const LABELS = Object.fromEntries(Object.entries(HEROES).map(([id, h]) => [id, h.label]));
  const heroOf = id => (Object.prototype.hasOwnProperty.call(HEROES, id) ? HEROES[id] : HEROES.knight);
  const seatOf = (hero, seat) => (Number.isInteger(seat) && seat >= 0 && seat < SEATS.length ? seat : heroOf(hero).seat);

  // The pixels of one hero: colours by cell (null where empty), with the outline added. `edge`
  // marks the outline, which is where the firelight catches. view: 'front', 'back', or for the
  // delver 'side' (standing) and 'stride' (mid step).
  const sideOf = (h, view) => (view === 'side' || view === 'stride' ? h.side : null);
  function rectsOf(h, view) {
    if (view === 'back') return h.back;
    const side = sideOf(h, view);
    return side ? [...side[view === 'stride' ? 'stride' : 'stand'], ...side.body] : [...h.front, ...h.item];
  }
  const grids = new Map();
  function gridFor(hero, view, seat) {
    const key = `${hero}|${view}|${seat}`;
    if (grids.has(key)) return grids.get(key);
    const h = heroOf(hero), [, A, B, C] = SEATS[seatOf(hero, seat)];
    const paint = { ...PAINT, A, B, C, ...h.paint };
    const px = new Array(CW * CH).fill(null);
    for (const [x, y, w, hh, c] of rectsOf(h, view)) {
      const col = hex(paint[c] || '#ff00ff');
      for (let yy = Math.max(0, y); yy < Math.min(CH, y + hh); yy++) for (let xx = Math.max(0, x); xx < Math.min(CW, x + w); xx++) px[yy * CW + xx] = col;
    }
    const out = px.slice(), edge = new Uint8Array(CW * CH);
    for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) {
      const i = y * CW + x;
      if (px[i]) continue;
      const n = (x > 0 && px[i - 1]) || (x < CW - 1 && px[i + 1]) || (y > 0 && px[i - CW]) || (y < CH - 1 && px[i + CW]);
      if (n) { out[i] = mix(n, INK, 0.82); edge[i] = 1; }
    }
    const g = { px: out, edge, top: Math.floor(out.findIndex(Boolean) / CW) };
    grids.set(key, g);
    return g;
  }

  function canvasOf(colourAt) {
    const c = document.createElement('canvas');
    c.width = CW; c.height = CH;
    const g = c.getContext('2d'), img = g.createImageData(CW, CH);
    for (let i = 0; i < CW * CH; i++) {
      const col = colourAt(i);
      if (!col) continue;
      img.data[i * 4] = col[0]; img.data[i * 4 + 1] = col[1]; img.data[i * 4 + 2] = col[2]; img.data[i * 4 + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    return c;
  }
  // Everything the scene draws of one hero: the sprite, the same with eyes shut, and flat
  // copies of its shape for shadows, firelight on its edges, a hit and a ghost.
  const sprites = new Map();
  function spriteFor(hero, view, seat) {
    const s = seatOf(hero, seat), key = `${hero}|${view}|${s}`;
    if (sprites.has(key)) return sprites.get(key);
    const g = gridFor(hero, view, s), h = heroOf(hero);
    const at = (x, y) => (x < 0 || x >= CW || y < 0 || y >= CH ? null : g.px[y * CW + x]);
    const skin = hex(PAINT.S), dark = hex('#07040c'), warm = hex('#ffc27a'), red = hex('#ff5548');
    const side = sideOf(h, view);
    const shut = new Set(view === 'back' ? [] : (side ? [side.eye] : h.eyes).map(([x, y]) => y * CW + x));
    const sp = {
      waist: h.waist, top: g.top,
      img: canvasOf(i => g.px[i]),
      blink: canvasOf(i => (shut.has(i) ? skin : g.px[i])),
      shade: canvasOf(i => (g.px[i] ? dark : null)),
      warm: canvasOf(i => (g.px[i] ? warm : null)),
      hurt: canvasOf(i => (g.px[i] ? red : null)),
      // The outline where nothing is to its right, or on any side but below.
      rimR: canvasOf(i => (g.edge[i] && !at(i % CW + 1, Math.floor(i / CW)) ? warm : null)),
      rimAll: canvasOf(i => {
        const x = i % CW, y = Math.floor(i / CW);
        return g.edge[i] && (!at(x + 1, y) || !at(x - 1, y) || !at(x, y - 1)) ? warm : null;
      }),
      ghost: canvasOf(i => {
        const c = g.px[i];
        return c ? mix([96, 150, 214], [236, 246, 255], Math.min(1, (c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11) / 235)) : null;
      }),
    };
    sprites.set(key, sp);
    return sp;
  }

  // A hero as a small picture (our own markup: numbers and colours only), for the hero picker
  // and the tables. seat: the player's colour; left out, the hero's own. size is its height in
  // CSS pixels: 30 is one screen pixel for each of the hero's, 60 two. bust: only the head and
  // shoulders, a square 20 pixels a side, for where there is little room.
  const BUST = { x: 2, y: 0, s: 20 };
  const icons = new Map();
  function icon(hero, seat, size = 30, bust = false) {
    const s = seatOf(hero, seat), key = `${hero}|${s}`;
    if (!icons.has(key)) {
      const g = gridFor(hero, 'front', s);
      let rects = '';
      for (let y = 0; y < CH; y++) for (let x = 0; x < CW;) {
        const c = g.px[y * CW + x], col = c && css(c);
        let w = 1;
        if (c) while (x + w < CW && g.px[y * CW + x + w] && css(g.px[y * CW + x + w]) === col) w++;
        if (c) rects += `<rect x="${x}" y="${y}" width="${w}" height="1" fill="${col}"/>`;
        x += w;
      }
      icons.set(key, rects);
    }
    const box = bust ? `${BUST.x} ${BUST.y} ${BUST.s} ${BUST.s}` : `0 0 ${CW} ${CH}`;
    return `<svg viewBox="${box}" width="${bust ? size : Math.round(size * CW / CH)}" height="${size}" shape-rendering="crispEdges">${icons.get(key)}</svg>`;
  }
  // Who wears which colour: each player keeps their hero's own colour unless someone who joined
  // before them has it. Then they take a colour no hero starts in (teal, orange, rose) while
  // one is free, so the heroes who join later still find their own. list: [{ playerId, hero }]
  // in the order they joined. Returns Map(playerId -> seat).
  const OWN = new Set(Object.values(HEROES).map(h => h.seat));
  const SPARE = [...SEATS.keys()].filter(i => !OWN.has(i)).concat([...OWN].sort((a, b) => a - b));
  function seats(list) {
    const taken = new Set(), out = new Map();
    for (const p of list) {
      let s = heroOf(p.hero).seat;
      if (taken.has(s)) s = SPARE.find(i => !taken.has(i)) ?? s;
      taken.add(s);
      out.set(p.playerId, s);
    }
    return out;
  }

  return {
    CW, CH, SEATS, LABELS, seatOf, seats, icon, sprite: spriteFor,
    // Where the torch's flame sits on a hero seen from the side: the left of its two middle
    // columns and the row just under it.
    flame: hero => ({ x: heroOf(hero).side.flame[0], y: heroOf(hero).side.flame[1] }),
  };
})();
