// The Raid's shared world: a ruined courtyard at night, every player's hero gathered around one
// campfire. It stays on screen for the whole Raid: the lobby, every turn, every reveal. Only the
// spotlight (whose turn it is), the hearts and small effects change. After the last round it
// becomes the Deep Vault, with a podium for the top three.
//
// Drawn like the dungeon (js/scene.js): a small canvas scaled up by whole pixels, so the art
// stays crisp. The courtyard is drawn once per size into a cached layer, lit by the fire; the
// flames, the heroes with their shadows and the gliding spotlight are drawn over it each frame.
// Heroes behind the fire face us and are lit from the front; the ones in front of it turn their
// backs, dark against the flames with a warm edge. Every player wears their own colour.
// Nameplates and hearts are HTML laid over the canvas, so they stay sharp and readable by screen
// readers.
const Campfire = (() => {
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
  // body bobs above; eyes: the top pixel of each eye, for blinking.
  const CW = 24, CH = 30;
  const LEGS = [[8, 22, 3, 5, 'n'], [13, 22, 3, 5, 'n'], [8, 23, 3, 1, 'M'], [13, 23, 3, 1, 'M']];
  const BOOTS = [[7, 26, 4, 3, 'L'], [13, 26, 4, 3, 'L'], [7, 26, 4, 1, 'l'], [13, 26, 4, 1, 'l'], [7, 28, 4, 1, 'k'], [13, 28, 4, 1, 'k']];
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
        [19, 21, 1, 1, 'G'], [19, 22, 2, 1, 'm'], [20, 23, 2, 1, 'm'], [21, 24, 2, 1, 'M'], [22, 25, 1, 1, 'M'],
        [8, 7, 8, 6, 's'], [15, 7, 1, 6, 'S'],
        [10, 8, 1, 2, 'x'], [13, 8, 1, 2, 'x'],
        [8, 10, 8, 3, 'D'], [8, 10, 8, 1, 'd'], [14, 11, 2, 2, 'e'],
        [7, 3, 10, 3, 'h'], [8, 2, 8, 1, 'h'], [7, 1, 2, 2, 'h'], [10, 0, 2, 2, 'h'], [13, 1, 2, 1, 'h'], [15, 2, 2, 2, 'H'], [13, 3, 4, 2, 'H'],
        [6, 5, 2, 6, 'h'], [16, 5, 2, 6, 'H'], [8, 7, 2, 1, 'h'],
        [6, 5, 12, 2, 'B'], [6, 5, 12, 1, 'A'], [15, 6, 3, 1, 'C'], [3, 6, 3, 1, 'B'], [2, 7, 2, 2, 'B'], [2, 8, 1, 2, 'C'],
        [7, 13, 10, 2, 'B'], [7, 13, 10, 1, 'A'], [16, 14, 4, 2, 'B'], [19, 15, 3, 2, 'B'], [20, 17, 2, 1, 'C'], [16, 15, 3, 1, 'C'],
      ],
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
  // marks the outline, which is where the firelight catches.
  const grids = new Map();
  function gridFor(hero, view, seat) {
    const key = `${hero}|${view}|${seat}`;
    if (grids.has(key)) return grids.get(key);
    const h = heroOf(hero), [, A, B, C] = SEATS[seatOf(hero, seat)];
    const paint = { ...PAINT, A, B, C, ...h.paint };
    const px = new Array(CW * CH).fill(null);
    for (const [x, y, w, hh, c] of (view === 'back' ? h.back : h.front)) {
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
    const shut = new Set(view === 'front' ? h.eyes.map(([x, y]) => y * CW + x) : []);
    const sp = {
      waist: h.waist, top: g.top,
      img: canvasOf(i => g.px[i]),
      blink: canvasOf(i => (shut.has(i) ? skin : g.px[i])),
      shade: canvasOf(i => (g.px[i] ? dark : null)),
      warm: canvasOf(i => (g.px[i] ? warm : null)),
      hurt: canvasOf(i => (g.px[i] ? red : null)),
      // The outline where nothing is to its right, to its left, or on any side but below.
      rimR: canvasOf(i => (g.edge[i] && !at(i % CW + 1, Math.floor(i / CW)) ? warm : null)),
      rimL: canvasOf(i => (g.edge[i] && !at(i % CW - 1, Math.floor(i / CW)) ? warm : null)),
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
  // before them has it, and then takes the next one free. list: [{ playerId, hero }] in the
  // order they joined. Returns Map(playerId -> seat).
  function seats(list) {
    const taken = new Set(), out = new Map();
    for (const p of list) {
      let s = heroOf(p.hero).seat;
      for (let k = 0; k < SEATS.length && taken.has(s); k++) s = (s + 1) % SEATS.length;
      taken.add(s);
      out.set(p.playerId, s);
    }
    return out;
  }
  const seatColor = seat => SEATS[seat]?.[2] || null;

  // ---------- state ----------
  let cv, ctx, over, bg, fg;
  let W = 196, H = 152, S = 2, offX = 0, offY = 0;
  let running = false, raf = 0, last = 0, t = 0, rm = false, built = '';
  let mode = 'camp'; // 'camp' | 'vault'
  let players = [], active = null, you = null, unlimited = false;
  let spot = null; // { x, y }: where the spotlight is now
  const acts = new Map(); // playerId -> { shake, cheer }: seconds left of each
  let embers = [], twinkles = [], glints = [];
  const act = id => { if (!acts.has(id)) acts.set(id, { shake: 0, cheer: 0 }); return acts.get(id); };

  // ---------- seeded randomness, so the courtyard looks the same every time ----------
  function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x ^= x + Math.imul(x ^ (x >>> 7), 61 | x); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }
  const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  const dither = (x, y) => BAYER[(y & 3) * 4 + (x & 3)] / 16;

  // ---------- layout ----------
  // How tall a nameplate, the YOUR TURN badge and a Vault nameplate (a name alone) are, in
  // canvas pixels. Only used to leave them room, so close is enough.
  const plateH = () => Math.ceil((S >= 4 ? 50 : 34) / S);
  const badgeH = () => Math.ceil((S >= 4 ? 28 : 20) / S);
  const nameH = () => Math.ceil((S >= 4 ? 34 : 23) / S);
  const ringRy = () => Math.max(20, Math.min(Math.round(H * 0.2), 36));
  // The fire sits low in the yard, but never so low that the hero in front of it has no room
  // under its feet for a nameplate and the badge.
  const fire = () => ({ x: Math.round(W / 2), y: Math.min(Math.round(H * 0.67), H - 2 - plateH() - badgeH() - ringRy()) });
  // The wall ends just behind the heroes furthest from us.
  const wallTop = () => Math.min(Math.round(H * 0.34), fire().y - ringRy() - 22);
  // A balanced ring around the fire, closer in when there are few. Two sit side by side behind
  // it; four follow the classic table (top, left, right, bottom); eight make two arcs, four
  // behind the fire and four in front, spread so that no hero hides another.
  const EIGHT = [[0.33, -0.94], [0.85, -0.56], [1, 0.25], [0.46, 0.94], [-0.46, 0.94], [-1, 0.25], [-0.85, -0.56], [-0.33, -0.94]];
  function ring(n) {
    const f = fire(), rx = Math.min(W * (n <= 3 ? 0.3 : n <= 5 ? 0.36 : 0.4), 88), ry = ringRy();
    const rad = a => a * Math.PI / 180;
    const unit = n === 8 ? EIGHT : (n === 2 ? [215, -35] : n === 4 ? [-90, 180, 0, 90] : Array.from({ length: n }, (_, i) => -90 + (i * 360) / n))
      .map(a => [Math.cos(rad(a)), Math.sin(rad(a))]);
    return unit.map(([x, y]) => ({ x: Math.round(f.x + rx * x), y: Math.round(f.y + ry * y) }));
  }
  // The Deep Vault's podium: three blocks, the winner's in the middle. Everyone else stands in
  // front of it, looking up at them.
  const PODIUM = [{ dx: 0, h: 30 }, { dx: -26, h: 21 }, { dx: 26, h: 14 }];
  const CROWD = 24; // how far in front of the podium the others stand
  function vaultFloor() {
    const min = 72 + nameH(), max = H - 7 - nameH() - CROWD;
    return Math.max(min, Math.min(Math.round(H * 0.62), max));
  }
  function places() {
    if (mode === 'vault') {
      // Players come sorted by rank: the top three on the podium, the rest in a row.
      const f = fire(), floor = vaultFloor(), m = players.length - 3, gap = Math.min(W / Math.max(1, m), 46);
      return players.map((_p, i) => (i < 3
        ? { x: f.x + PODIUM[i].dx, y: floor - 2 - PODIUM[i].h }
        : { x: Math.round(f.x + (i - 3 - (m - 1) / 2) * gap), y: floor + CROWD + ((i - 3) % 2 ? 3 : 0) }));
    }
    return ring(players.length);
  }

  function resize() {
    const r = cv.parentElement.getBoundingClientRect();
    if (!r.width || !r.height) return;
    S = Math.max(2, Math.round(Math.min(r.width / 196, r.height / 152)));
    W = Math.ceil(r.width / S); H = Math.ceil(r.height / S);
    cv.width = W; cv.height = H;
    cv.style.width = W * S + 'px'; cv.style.height = H * S + 'px';
    offX = (r.width - W * S) / 2; offY = 0;
    ctx.imageSmoothingEnabled = false;
    built = '';
    buildBg();
    layoutOverlay();
  }

  // ---------- the courtyard (drawn once per size and mode) ----------
  function buildBg() {
    const key = `${mode}:${W}x${H}`;
    if (built === key) return;
    built = key;
    bg = document.createElement('canvas'); bg.width = W; bg.height = H;
    fg = document.createElement('canvas'); fg.width = W; fg.height = H;
    const g = bg.getContext('2d'), gf = fg.getContext('2d');
    const on = c => (x, y, w, h, col) => { if (w > 0 && h > 0) { c.fillStyle = col; c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h)); } };
    const r = on(g), rf = on(gf);
    twinkles = []; glints = [];
    if (mode === 'vault') return drawVault(r, rf);
    const rand = rng(7), f = fire(), yh = wallTop();

    // the night sky, darkest at the top, each band dithered into the next
    const sky = ['#080512', '#0c0818', '#110b1f', '#160f28', '#1c1332', '#23183d', '#2b1e48', '#342552'];
    const bh = Math.max(3, Math.ceil((yh + 2) / sky.length));
    sky.forEach((c, i) => {
      r(0, i * bh, W, bh, c);
      if (i) for (let x = 0; x < W; x++) { if ((x + i) % 2) r(x, i * bh, 1, 1, sky[i - 1]); if ((x + i) % 4 === 0) r(x, i * bh + 1, 1, 1, sky[i - 1]); }
    });
    for (let k = 0; k < (W * yh) / 110; k++) {
      const x = Math.floor(rand() * W), y = Math.floor(rand() * Math.max(1, yh - 14)), c = ['#cfc6ea', '#8f86b0', '#fff3d6', '#6f6790'][Math.floor(rand() * 4)];
      r(x, y, 1, 1, c);
      if (rand() < 0.12) { r(x - 1, y, 3, 1, c); r(x, y - 1, 1, 3, c); twinkles.push({ x, y, ph: rand() * 6 }); }
    }
    // the moon, with a faint ring around it
    const mx = Math.round(W * 0.83), my = Math.round(Math.max(13, H * 0.1)), mr = Math.max(6, Math.round(W / 26));
    for (let dy = -mr - 4; dy <= mr + 4; dy++) for (let dx = -mr - 4; dx <= mr + 4; dx++) {
      const d = Math.hypot(dx, dy);
      if (d > mr + 0.5 && d < mr + 4.5 && dither(mx + dx, my + dy) < 0.5 - (d - mr) * 0.1) r(mx + dx, my + dy, 1, 1, '#2f2752');
    }
    for (let dy = -mr; dy <= mr; dy++) {
      const sp = Math.floor(Math.sqrt(mr * mr - dy * dy));
      r(mx - sp, my + dy, sp * 2 + 1, 1, '#efe7c9');
      r(mx + sp - Math.floor(sp / 3), my + dy, Math.floor(sp / 3) + 1, 1, '#d8cda8');
    }
    r(mx - 3, my - 2, 2, 2, '#cdc19a'); r(mx + 1, my + 2, 2, 1, '#cdc19a'); r(mx - 1, my + 3, 1, 1, '#cdc19a'); r(mx + 2, my - 3, 1, 1, '#cdc19a');
    // far hills, a keep on the left one, and pines against the sky
    for (let x = 0; x < W; x++) {
      const h = Math.round(13 + 7 * Math.sin(x / 27 + 1.2) + 4 * Math.sin(x / 11 + 2.6));
      r(x, yh - h, 1, h, '#150f25');
    }
    const kx = Math.round(W * 0.16), ky = yh - Math.round(13 + 7 * Math.sin(kx / 27 + 1.2) + 4 * Math.sin(kx / 11 + 2.6));
    r(kx - 4, ky - 9, 9, 10, '#120c20'); r(kx - 5, ky - 11, 3, 2, '#120c20'); r(kx - 1, ky - 11, 3, 2, '#120c20'); r(kx + 3, ky - 11, 3, 2, '#120c20');
    r(kx, ky - 6, 1, 2, '#f2c060');
    for (let x = -4; x < W;) {
      const h = 10 + Math.floor(rand() * 13), w = 7 + Math.floor(rand() * 5);
      for (let k = 0; k < h; k++) { const half = Math.round((k / h) * w / 2); r(x + Math.floor(w / 2) - half, yh - h + k, half * 2 + 1, 1, '#0f0a19'); }
      x += 5 + Math.floor(rand() * 6);
    }

    // the wall, with battlements
    const wt = yh - 4, wb = yh + 19;
    r(0, wt, W, wb - wt, '#2c2439');
    for (let cx = -2; cx < W; cx += 12) { r(cx, wt - 5, 7, 5, '#2c2439'); r(cx, wt - 5, 7, 1, '#463b59'); r(cx + 6, wt - 4, 1, 4, '#221b2e'); }
    r(0, wt, W, 1, '#3b314b');
    let row = 0;
    for (let yy = wt + 4; yy < wb; yy += 5, row++) {
      r(0, yy, W, 1, '#1d1727');
      for (let bx = (row % 2) * 6 - 2; bx < W; bx += 12) {
        r(bx, yy - 4, 1, 4, '#1d1727');
        const k = rand();
        if (k < 0.2) r(bx + 1, yy - 4, 11, 4, '#342b44'); else if (k < 0.34) r(bx + 1, yy - 4, 11, 4, '#262031');
      }
    }
    r(0, wb - 2, W, 2, '#18121f');
    // ivy hanging over the wall
    for (const ix of [0.08, 0.37, 0.61, 0.88]) {
      for (let k = 0; k < 7; k++) {
        const x = Math.round(W * ix) + k * 2 - 6, len = 3 + Math.floor(rand() * 9);
        for (let j = 0; j < len; j++) r(x + (j % 3 === 2 ? 1 : 0), wt - 2 + j, 1, 1, rand() < 0.4 ? '#3f6645' : '#2b4733');
      }
    }
    // banners
    for (const bx of [Math.round(W * 0.25) - 5, Math.round(W * 0.75) - 5]) {
      r(bx - 2, wt + 1, 14, 1, '#6b5340'); r(bx - 2, wt + 1, 1, 2, '#8a6d52'); r(bx + 11, wt + 1, 1, 2, '#8a6d52');
      r(bx, wt + 2, 10, 14, '#5d2b70'); r(bx, wt + 2, 2, 14, '#7b3b90'); r(bx + 8, wt + 2, 2, 14, '#431f52'); r(bx, wt + 2, 10, 1, '#7b3b90');
      r(bx + 4, wt + 6, 2, 6, '#f2c230'); r(bx + 2, wt + 8, 6, 2, '#f2c230'); r(bx + 5, wt + 6, 1, 6, '#cf9a20');
      r(bx, wt + 16, 3, 2, '#5d2b70'); r(bx + 7, wt + 16, 3, 2, '#431f52'); r(bx, wt + 18, 1, 1, '#5d2b70'); r(bx + 9, wt + 18, 1, 1, '#431f52');
    }
    // the gate, with its portcullis
    const aw = 34, at = yh - 21, ax = Math.round(f.x - aw / 2);
    r(ax - 4, at + 5, aw + 8, wb - at - 5, '#4b4458'); r(ax - 4, at + 5, 2, wb - at - 5, '#625a72'); r(ax + aw + 2, at + 5, 2, wb - at - 5, '#373042');
    for (let k = 0; k < 5; k++) { r(ax - 2 + k * 2, at + 4 - k, aw + 4 - k * 4, 1, '#5f5770'); }
    r(ax + 6, at - 1, aw - 12, 1, '#766d88');
    r(ax - 4, at + 5, aw + 8, 1, '#6f6781');
    for (let yy = at + 10; yy < wb; yy += 6) r(ax - 4, yy, aw + 8, 1, '#3a3346');
    r(ax + 5, at + 8, aw - 10, wb - at - 8, '#040208'); r(ax + 7, at + 6, aw - 14, 2, '#040208'); r(ax + 6, at + 9, aw - 12, wb - at - 9, '#120a1e');
    for (let gx = ax + 7; gx < ax + aw - 6; gx += 4) r(gx, at + 7, 1, wb - at - 9, '#3d3649');
    for (const yy of [at + 12, at + 19]) r(ax + 5, yy, aw - 10, 1, '#3d3649');
    r(ax - 6, wb - 1, aw + 12, 2, '#3f3850'); r(ax - 6, wb - 1, aw + 12, 1, '#544c66');
    for (const tx of [ax - 10, ax + aw + 9]) { r(tx - 1, yh - 3, 3, 7, '#6b5340'); r(tx - 2, yh - 3, 5, 1, '#8a6d52'); r(tx, yh + 4, 1, 3, '#4a3220'); }
    // two broken pillars
    for (const [px, top] of [[Math.round(W * 0.035), wt - 15], [Math.round(W * 0.905), wt - 7]]) {
      const ph = wb + 8 - top;
      r(px, top, 12, ph, '#3e3552'); r(px, top, 3, ph, '#544a6b'); r(px + 9, top, 3, ph, '#2a2338'); r(px + 5, top, 1, ph, '#352d47');
      r(px - 2, top, 16, 3, '#625a74'); r(px - 2, top, 16, 1, '#7a718f'); r(px + 3, top - 2, 4, 2, '#3e3552');
      r(px - 2, top + ph - 3, 16, 3, '#4b4260'); r(px - 2, top + ph - 3, 16, 1, '#625a74');
      for (let yy = top + 9; yy < top + ph - 3; yy += 9) r(px, yy, 12, 1, '#2a2338');
    }

    // the ground, then the flagstones around the fire: rows get taller towards us, and every
    // stone is lit by how far it is from the flames
    r(0, wb, W, H - wb, '#191320');
    for (let k = 0; k < (W * (H - wb)) / 14; k++) r(Math.floor(rand() * W), wb + Math.floor(rand() * (H - wb)), 1, 1, rand() < 0.5 ? '#221a2c' : '#140f1a');
    for (let gx = 0; gx < W; gx += 2) if (rand() < 0.5) { const gy = wb + Math.floor(rand() * 4); r(gx, gy, 1, 2 + Math.floor(rand() * 2), '#2b3d2c'); }
    const prx = W * 0.485, pry = H * 0.285, ptop = Math.round(f.y - pry), pbot = Math.round(f.y + pry);
    const tone = ['#9a745a', '#7d6256', '#635053', '#4d424f', '#3d3649', '#322d40'], line = ['#6a4c3b', '#544139', '#423538', '#342d39', '#2a2535', '#231f2f'];
    const rows = [];
    for (let y0 = ptop, k = 0; y0 <= pbot; k++) { const hh = 3 + Math.floor(((y0 - ptop) / (pbot - ptop)) * 4.5); rows.push({ y0, hh, k, bw: 9 + Math.floor(((y0 - ptop) / (pbot - ptop)) * 9) }); y0 += hh; }
    for (const rw of rows) for (let yy = rw.y0; yy < rw.y0 + rw.hh && yy <= pbot && yy < H; yy++) {
      const dy = (yy - f.y) / pry;
      if (Math.abs(dy) > 1) continue;
      const span = prx * Math.sqrt(1 - dy * dy), x0 = Math.max(0, Math.round(f.x - span)), x1 = Math.min(W, Math.round(f.x + span));
      for (let x = x0; x < x1; x++) {
        const rel = x - f.x + (rw.k % 2) * Math.floor(rw.bw / 2) + rw.bw * 40, stone = Math.floor(rel / rw.bw);
        const d = Math.hypot((x - f.x) / (W * 0.36), (yy - f.y) / (H * 0.21));
        const lvl = Math.max(0, Math.min(5, Math.floor(d * 2.7 + dither(x, yy) * 0.9 - 0.3 + (((stone * 7 + rw.k * 13) % 5) - 2) * 0.12)));
        const rim = (Math.hypot((x - f.x) / prx, dy) > 0.965);
        g.fillStyle = rim ? '#221d2d' : (yy === rw.y0 || rel % rw.bw === 0) ? line[lvl] : tone[lvl];
        g.fillRect(x, yy, 1, 1);
      }
    }
    // things left around the yard, behind the ring
    const barrel = (c, bx, by, shade) => {
      const [a, b, d, band] = shade ? ['#0d0913', '#0d0913', '#0a070f', '#17111f'] : ['#7a5430', '#94683c', '#56381f', '#9a93aa'];
      c(bx, by - 13, 11, 13, a); c(bx + 1, by - 14, 9, 1, a); c(bx + 1, by - 13, 2, 12, b); c(bx + 8, by - 13, 3, 13, d);
      c(bx, by - 11, 11, 1, band); c(bx, by - 4, 11, 1, band);
    };
    const crate = (c, bx, by, s, shade) => {
      const [a, b, d] = shade ? ['#0d0913', '#17111f', '#0a070f'] : ['#7d5833', '#a0763f', '#4b3320'];
      c(bx, by - s, s, s, a); c(bx, by - s, s, 1, b); c(bx, by - 1, s, 1, d); c(bx, by - s, 1, s, d); c(bx + s - 1, by - s, 1, s, d);
      for (let k = 1; k < s - 1; k++) c(bx + k, by - s + k, 1, 1, d);
    };
    barrel(r, W * 0.115, wb + 9); barrel(r, W * 0.165, wb + 12); crate(r, W * 0.8, wb + 11, 11); crate(r, W * 0.845, wb + 8, 8);
    // the near corners, dark against the fire, with its light on their tops
    barrel(rf, -3, H + 2, true); barrel(rf, 7, H + 6, true); rf(-3, H - 12, 9, 1, '#4f3324'); rf(7, H - 8, 9, 1, '#4f3324');
    crate(rf, W - 15, H + 4, 16, true); crate(rf, W - 26, H + 5, 11, true); rf(W - 14, H - 12, 14, 1, '#4f3324'); rf(W - 25, H - 6, 9, 1, '#4f3324');
    for (let x = 16; x < W - 28; x += 3) if (rand() < 0.3 && (x < W * 0.2 || x > W * 0.8)) { const hh = 2 + Math.floor(rand() * 4); rf(x, H - hh, 1, hh, '#0d0913'); }
  }

  function drawVault(r, rf) {
    const rand = rng(3), f = fire(), floor = vaultFloor(), base = floor - 8;
    // the hall: dressed stone, lighter towards the floor where the gold lights it
    const bands = ['#0d0920', '#120c2a', '#181034', '#1f1540', '#271a4b', '#2f2056'];
    const bh = Math.ceil(base / bands.length);
    bands.forEach((c, i) => { r(0, i * bh, W, bh, c); if (i) for (let x = i % 2; x < W; x += 2) r(x, i * bh, 1, 1, bands[i - 1]); });
    for (let yy = base - 9, row = 0; yy > -9; yy -= 9, row++) {
      r(0, yy, W, 1, 'rgba(6,4,16,0.4)');
      for (let x = (row % 2) * 9 + (f.x % 18) - 18; x < W; x += 18) r(x, yy + 1, 1, 8, 'rgba(6,4,16,0.28)');
    }
    // the alcove behind the podium, glowing with what it holds
    const half = 44, top = Math.max(4, floor - 100), curve = 16;
    const span = y => Math.round(y - top < curve ? half * Math.sqrt(1 - ((curve - (y - top)) / curve) ** 2) : half);
    const glowTones = ['#140d2e', '#1c123c', '#29194c', '#3b2350', '#55354a', '#74503a', '#96702e'];
    for (let y = top - 3; y < base; y++) { const w = y < top ? span(top + 1) : span(y) + 3; r(f.x - w, y, w * 2, 1, '#43346e'); }
    for (let y = top; y < base; y++) {
      const w = span(y), k = (y - top) / (base - top);
      for (let x = f.x - w; x < f.x + w; x++) {
        const side = 1 - Math.abs(x - f.x) / (half * 1.6);
        r(x, y, 1, 1, glowTones[Math.max(0, Math.min(6, Math.floor(k * 5.4 * side + dither(x, y) * 1.1)))]);
      }
    }
    for (let y = top - 3; y < base; y++) { const w = y < top ? span(top + 1) : span(y) + 3; r(f.x - w, y, 1, 1, '#5d4b92'); r(f.x + w - 1, y, 1, 1, '#2a1f4a'); }
    // pillars down the hall, banners between them
    for (let k = 1; f.x + 54 + (k - 1) * 40 - 5 < W + 40; k++) for (const sgn of [-1, 1]) {
      const px = f.x + sgn * (54 + (k - 1) * 40) - 5;
      r(px, 0, 10, base, '#2b2050'); r(px, 0, 2, base, '#40317a'); r(px + 7, 0, 3, base, '#1b1336'); r(px + 4, 0, 1, base, '#241a44');
      r(px - 2, 5, 14, 4, '#4a3a86'); r(px - 2, 5, 14, 1, '#6654a8'); r(px - 2, base - 5, 14, 5, '#3a2c6c'); r(px - 2, base - 5, 14, 1, '#52429a');
      const bx = px + sgn * 20 - 2, by = Math.max(8, top);
      r(bx - 1, by, 16, 1, '#8a6d52'); r(bx, by + 1, 14, 30, '#7a2f8c'); r(bx, by + 1, 2, 30, '#9a45ae'); r(bx + 12, by + 1, 2, 30, '#55206a');
      r(bx, by + 31, 4, 3, '#7a2f8c'); r(bx + 10, by + 31, 4, 3, '#55206a'); r(bx + 5, by + 31, 4, 1, '#7a2f8c');
      // a crown on each
      r(bx + 4, by + 13, 6, 3, '#f2c230'); r(bx + 4, by + 10, 1, 3, '#ffe27e'); r(bx + 6, by + 9, 2, 4, '#ffe27e'); r(bx + 9, by + 10, 1, 3, '#ffe27e'); r(bx + 4, by + 15, 6, 1, '#b98420');
    }
    // the floor: flagstones running away from us, and a carpet up to the podium
    r(0, base, W, H - base, '#1d1436'); r(0, base, W, 1, '#43346e');
    const vy = floor - 70;
    for (let yy = base + 1, k = 0; yy < H; k++) { const hh = 3 + k * 2; if (k) r(0, yy, W, 1, '#120c26'); yy += hh; }
    for (let y = base + 1; y < H; y++) for (let j = -12; j <= 12; j++) {
      const x = Math.round(f.x + (j + 0.5) * 30 * (y - vy) / (H - vy));
      if (x >= 0 && x < W) r(x, y, 1, 1, '#120c26');
    }
    for (let k = 0; k < (W * (H - base)) / 40; k++) r(Math.floor(rand() * W), base + 2 + Math.floor(rand() * (H - base - 2)), 2, 1, rand() < 0.5 ? '#251a44' : '#171030');
    for (let y = base + 1; y < H; y++) {
      const w = Math.round(15 * (y - vy) / (base - vy));
      r(f.x - w, y, w * 2, 1, '#5a2f86'); r(f.x - w, y, 2, 1, '#f2c230'); r(f.x + w - 2, y, 2, 1, '#b98420'); r(f.x - w + 3, y, 1, 1, '#7443a6'); r(f.x + w - 4, y, 1, 1, '#41205f');
    }
    // heaps of gold, with gems in them; a chest; crystals at the sides
    const heap = (cx, by, w, h) => {
      cx = Math.round(cx);
      for (let k = 0; k < h; k++) { const hw = Math.round(w / 2 * Math.sqrt(1 - (k / h) ** 2)); r(cx - hw, by - k, hw * 2, 1, k > h * 0.5 ? '#f2c230' : '#c9971f'); r(cx - hw, by - k, Math.ceil(hw / 3), 1, k > h * 0.5 ? '#ffe27e' : '#e2ab30'); }
      for (let k = 0; k < w * h / 7; k++) {
        const dx = Math.round((rand() - 0.5) * w * 0.85), dy = Math.round(rand() * h * 0.85);
        if (Math.abs(dx) < w / 2 * Math.sqrt(Math.max(0, 1 - (dy / h) ** 2)) - 1) {
          r(cx + dx, by - dy, 2, 1, ['#ffe27e', '#fff3b0', '#9a6f14', '#e2ab30'][Math.floor(rand() * 4)]);
          if (rand() < 0.1) r(cx + dx, by - dy, 2, 2, ['#74f4e2', '#ff8fc4', '#86c4ff'][Math.floor(rand() * 3)]);
          if (rand() < 0.22) glints.push({ x: cx + dx, y: by - dy, ph: rand() * 6 });
        }
      }
    };
    const crystal = (cx, by, h, c) => {
      for (let k = 0; k < h; k++) { const hw = Math.max(0, Math.round((1 - k / h) * (h / 4))); c(cx - hw, by - k, hw * 2 + 1, 1, '#1fae9f'); c(cx - hw, by - k, Math.max(1, hw), 1, '#74f4e2'); }
      c(cx, by - h, 1, 1, '#d9fff9');
    };
    for (const [k, h] of [[0.025, 19], [0.07, 12], [0.93, 13], [0.975, 22]]) crystal(Math.round(W * k), base + 3, h, r);
    heap(f.x - 44, base + 1, 22, 9); heap(f.x + 45, base + 1, 24, 10);
    heap(f.x - 68, base + 3, 44, 15); heap(f.x + 70, base + 3, 40, 13);
    if (W > 230) { heap(f.x - 112, base + 3, 30, 9); heap(f.x + 112, base + 3, 34, 10); }
    const cx = f.x + 52, cy = base + 5;
    r(cx, cy - 9, 17, 9, '#6b4423'); r(cx, cy - 9, 17, 1, '#8d5e30'); r(cx, cy - 5, 17, 1, '#e2ab30'); r(cx + 7, cy - 6, 3, 3, '#ffe27e'); r(cx, cy - 9, 1, 9, '#8d5e30'); r(cx + 16, cy - 9, 1, 9, '#4b2e16');
    r(cx + 1, cy - 12, 15, 3, '#f2c230'); r(cx + 3, cy - 13, 4, 1, '#fff3b0'); r(cx + 10, cy - 13, 3, 1, '#74f4e2');
    r(cx - 1, cy - 18, 19, 6, '#573820'); r(cx - 1, cy - 18, 19, 1, '#e2ab30'); r(cx - 1, cy - 13, 19, 1, '#8d5e30');
    // the podium
    const metal = [['#ffe27e', '#e2ab30', '#6d4a10'], ['#eef2f7', '#aab5c5', '#444c5e'], ['#f0a878', '#c9703a', '#5c2f18']];
    PODIUM.forEach((p, i) => {
      const x = f.x + p.dx - 13, y = floor - 2 - p.h, [hi, mid, lo] = metal[i];
      r(x, y, 26, p.h + 8, '#332a4e'); r(x, y, 3, p.h + 8, '#463b6a'); r(x + 23, y, 3, p.h + 8, '#221b38');
      r(x - 1, y, 28, 3, mid); r(x - 1, y, 28, 1, hi); r(x - 1, y + 2, 28, 1, lo);
      // its number
      const nx = x + 11, ny = y + 7, d = (dx, dy, w, h) => r(nx + dx, ny + dy, w, h, mid);
      if (i === 0) { d(1, 0, 2, 7); d(0, 1, 1, 1); d(0, 6, 4, 1); }
      if (i === 1) { d(0, 0, 4, 1); d(3, 1, 1, 2); d(0, 3, 4, 1); d(0, 4, 1, 2); d(0, 6, 4, 1); }
      if (i === 2) { d(0, 0, 4, 1); d(3, 1, 1, 2); d(1, 3, 3, 1); d(3, 4, 1, 2); d(0, 6, 4, 1); }
    });
    // the near corners
    for (const [k, h] of [[0.0, 15], [0.05, 8], [1.0, 13], [0.95, 9]]) crystal(Math.round(W * k), H, h, (x, y, w, hh, c) => rf(x, y, w, hh, c === '#74f4e2' ? '#1c6e68' : c === '#d9fff9' ? '#4fd0c2' : '#0c2a2e'));
  }

  // ---------- each frame ----------
  function blit(img, x, y, flip, breathe, waist) {
    if (flip) { ctx.save(); ctx.translate(x + CW, y); ctx.scale(-1, 1); x = 0; y = 0; }
    if (breathe) {
      ctx.drawImage(img, 0, waist, CW, CH - waist, x, y + waist, CW, CH - waist);
      ctx.drawImage(img, 0, 0, CW, waist, x, y + 1, CW, waist);
    } else ctx.drawImage(img, x, y);
    if (flip) ctx.restore();
  }
  const flicker = () => (rm ? 1 : 0.9 + 0.1 * (Math.floor(t / 0.13) % 3 === 0 ? 0 : 1) - 0.05 * (Math.floor(t / 0.21) % 2));

  function drawHero(p, i, at, dt, f) {
    const camp = mode === 'camp', isActive = camp && p.playerId === active;
    // In front of the fire, or in the crowd before the podium: seen from behind.
    const back = camp ? at.y > f.y + 3 : i >= 3;
    const sp = spriteFor(p.hero, back ? 'back' : 'front', p.seat);
    const a = act(p.playerId), ph = i * 0.37, fl = flicker();
    const flip = back ? at.x < f.x - 1 : camp && at.x > f.x + 1;
    // out of hearts: a ghost of the hero, hovering where they sat
    if (p.out) {
      const hover = 3 + (rm ? 0 : Math.round(Math.sin(t * 2 + ph * 5) * 1.5));
      ctx.fillStyle = 'rgba(116,200,255,0.16)'; ctx.fillRect(at.x - 7, at.y - 2, 14, 2); ctx.fillRect(at.x - 4, at.y, 8, 1);
      ctx.globalAlpha = 0.6; blit(sp.ghost, at.x - CW / 2, at.y - CH - hover, flip, 0, sp.waist); ctx.globalAlpha = 1;
      a.shake = 0; a.cheer = 0;
      return;
    }
    let dx = 0, lift = 0, breathe = 0, img = sp.img;
    if (a.shake > 0) { dx = rm ? 0 : Math.round(Math.sin(t * 60) * 2); }
    if (!rm) {
      breathe = Math.floor((t * 1.5 + ph) % 2);
      if (a.cheer > 0) lift = Math.round(Math.abs(Math.sin(a.cheer * Math.PI * 2.2)) * 5);
      else if (!camp && i === 0) lift = Math.round(Math.abs(Math.sin(t * 3.2)) * 3);
      else if (!camp && back) lift = Math.round(Math.max(0, Math.sin(t * 5 + i * 1.9)) * 2);
      else if (isActive) lift = Math.round(Math.abs(Math.sin(t * 4.5)) * 2);
      if (!back && ((t + ph * 9) % 4.3) < 0.13) img = sp.blink;
    }
    // its shadow, lying on the stones and pointing away from the fire, longer as the flames jump
    const vx = at.x - f.x, vy = (at.y - f.y) * 1.6, len = Math.hypot(vx, vy) || 1;
    const sx = camp ? (vx / len) * 0.8 : ((at.x - f.x) / W) * 0.6;
    let sy = camp ? (vy / len) * 0.5 : 0.16;
    if (Math.abs(sy) < 0.16) sy = sy < 0 ? -0.16 : 0.16;
    const stretch = rm ? 1 : 1 + 0.06 * Math.sin(t * 11 + i);
    ctx.save();
    ctx.globalAlpha = camp ? 0.4 : 0.3;
    ctx.setTransform(1, 0, -sx * stretch, -sy * stretch, at.x + dx, at.y);
    ctx.drawImage(sp.shade, -CW / 2, -CH);
    ctx.restore();
    ctx.fillStyle = 'rgba(7,4,12,0.5)'; ctx.fillRect(at.x - 6 + dx, at.y - 2, 12, 2); ctx.fillRect(at.x - 4 + dx, at.y, 8, 1);

    const x = at.x - CW / 2 + dx, y = at.y - CH - lift;
    const draw = (im, alpha) => { ctx.globalAlpha = alpha; blit(im, x, y, flip, breathe, sp.waist); ctx.globalAlpha = 1; };
    draw(img, 1);
    if (back) { draw(sp.shade, camp ? 0.36 : 0.3); draw(sp.rimAll, (camp ? 0.8 : 0.55) * fl); }
    else if (camp) {
      draw(sp.warm, 0.13 * fl);
      if (Math.abs(at.x - f.x) > 5) draw((at.x < f.x) !== flip ? sp.rimR : sp.rimL, 0.78 * fl);
    }
    if (a.shake > 0) draw(sp.hurt, 0.5);
    if (p.connected === false) {
      // away: dimmed and dozing
      draw(sp.shade, 0.45);
      ctx.fillStyle = '#c9bfe6';
      for (let k = 0; k < 2; k++) {
        const u = rm ? k * 0.5 : (t * 0.5 + k * 0.5) % 1, zx = at.x + 7 + Math.round(u * 5), zy = y + sp.top - 1 - Math.round(u * 8), s = k ? 3 : 4;
        ctx.fillRect(zx, zy, s, 1); ctx.fillRect(zx, zy + s - 1, s, 1);
        for (let j = 1; j < s - 1; j++) ctx.fillRect(zx + s - 1 - j, zy + j, 1, 1);
      }
    }
    if (a.cheer > 0 && !rm) {
      // a find: sparks around the hero
      ctx.fillStyle = '#fff3b0';
      for (let k = 0; k < 5; k++) {
        const ang = a.cheer * 7 + k * 1.2566, px = Math.round(at.x + Math.cos(ang) * 12), py = Math.round(y + 13 + Math.sin(ang) * 11);
        ctx.fillRect(px - 1, py, 3, 1); ctx.fillRect(px, py - 1, 1, 3);
      }
    }
    if (mode === 'vault' && i === 0) {
      // the winner's crown
      const cx = at.x - 4, cy = y + sp.top - 5;
      ctx.fillStyle = '#e2ab30'; ctx.fillRect(cx, cy + 2, 8, 2);
      ctx.fillStyle = '#ffe27e'; ctx.fillRect(cx, cy, 1, 2); ctx.fillRect(cx + 3, cy - 1, 2, 3); ctx.fillRect(cx + 7, cy, 1, 2); ctx.fillRect(cx, cy + 2, 8, 1);
      ctx.fillStyle = '#e45a4e'; ctx.fillRect(cx + 3, cy + 3, 2, 1);
    }
    if (a.shake > 0) a.shake -= dt;
    if (a.cheer > 0) a.cheer -= dt;
  }

  // The fire: a ring of stones, two logs, and flames that never hold still.
  function stone(x, y) {
    ctx.fillStyle = '#676078'; ctx.fillRect(x - 2, y - 1, 4, 3);
    ctx.fillStyle = '#8d86a2'; ctx.fillRect(x - 1, y - 2, 3, 1); ctx.fillRect(x - 2, y - 1, 2, 1);
    ctx.fillStyle = '#413b50'; ctx.fillRect(x - 1, y + 2, 3, 1); ctx.fillRect(x + 1, y + 1, 1, 1);
  }
  function drawFire(f) {
    const tick = rm ? 3 : Math.floor(t / 0.1);
    const rr = (x, y, w, h, c) => { ctx.fillStyle = c; ctx.fillRect(f.x + x, f.y + y, w, h); };
    for (let k = 0; k < 5; k++) stone(f.x - 12 + k * 6, f.y - 3 - (k === 0 || k === 4 ? 0 : 1));
    rr(-10, -2, 14, 3, '#6b4528'); rr(-10, -2, 14, 1, '#8a5d38'); rr(-11, -2, 2, 3, '#b98a56');
    rr(-3, -4, 14, 3, '#5a3a22'); rr(-3, -4, 14, 1, '#7a5030'); rr(10, -4, 2, 3, '#a67a4a');
    rr(-4, -1, 8, 2, tick % 2 ? '#ff9a3a' : '#ffb84a'); rr(-2, 0, 4, 1, '#fff0b8');
    const base = f.y - 3;
    const layers = [[9, 15, 9, '#cf3b28', 0], [7, 12, 8, '#f0762a', 1.7], [5, 9, 6, '#ffb941', 3.1], [3, 5, 4, '#fff0b8', 4.9]];
    for (const [half, tall, wave, col, off] of layers) {
      ctx.fillStyle = col;
      for (let x = -half; x <= half; x++) {
        const p = 1 - (x / (half + 1)) ** 2;
        const n = 0.5 + 0.5 * Math.sin(x * 1.7 + tick * 1.9 + off) * Math.sin(x * 0.6 - tick * 1.3 + off * 2);
        const h = Math.round(p * (tall + wave * n));
        if (h > 0) ctx.fillRect(f.x + x, base - h, 1, h);
      }
    }
    // loose tongues of flame
    for (let k = 0; k < 3; k++) {
      const x = Math.round(Math.sin(tick * 1.3 + k * 2.1) * 5), y = base - 22 - ((tick + k * 3) % 6);
      ctx.fillStyle = k ? '#f0762a' : '#ffb941'; ctx.fillRect(f.x + x, y, 1, 2);
    }
    for (let k = 0; k < 5; k++) stone(f.x - 13 + k * 6 + (k > 2 ? 2 : 0), f.y + 1 + (k === 0 || k === 4 ? -1 : k === 2 ? 1 : 0));
  }
  function glow(x, y, radius, rgb, alpha) {
    const g = ctx.createRadialGradient(x, y, 1, x, y, radius);
    g.addColorStop(0, `rgba(${rgb},${alpha})`); g.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = g; ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }

  function render(dt) {
    ctx.drawImage(bg, 0, 0);
    const f = fire(), at = places(), fl = flicker();
    // stars that twinkle
    for (const s of twinkles) if (!rm && Math.sin(t * 2.3 + s.ph) > 0.6) { ctx.fillStyle = '#fff8e6'; ctx.fillRect(s.x - 1, s.y, 3, 1); ctx.fillRect(s.x, s.y - 1, 1, 3); }
    if (mode === 'camp') {
      // torches by the gate
      const yh = wallTop(), ax = Math.round(f.x - 17);
      for (const tx of [ax - 10, ax + 43]) {
        const k = rm ? 0 : Math.floor(t / 0.12 + tx) % 3;
        glow(tx, yh - 6, 16, '255,170,80', 0.3 * fl);
        ctx.fillStyle = '#e8602a'; ctx.fillRect(tx - 2, yh - 8, 5, 5); ctx.fillRect(tx - 1 + (k === 1 ? 1 : 0), yh - 11 - (k === 2 ? 1 : 0), 3, 3);
        ctx.fillStyle = '#ffb941'; ctx.fillRect(tx - 1, yh - 7, 3, 4); ctx.fillRect(tx, yh - 9 - (k ? 1 : 0), 1, 2);
        ctx.fillStyle = '#fff0b8'; ctx.fillRect(tx, yh - 6, 1, 2);
      }
      // the pool of light the fire throws on the stones
      glow(f.x, f.y, Math.round(W * 0.3), '255,170,80', 0.2 * fl);
    } else {
      // the gold's glow behind the podium, and light falling on it
      glow(f.x, vaultFloor() - 30, Math.round(W * 0.42), '255,214,130', 0.2);
      for (const p of PODIUM) {
        const x = f.x + p.dx, top = vaultFloor() - 2 - p.h;
        const g = ctx.createLinearGradient(0, 0, 0, top);
        g.addColorStop(0, 'rgba(255,226,126,0)'); g.addColorStop(1, `rgba(255,226,126,${p.dx ? 0.1 : 0.17})`);
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x + 15, top); ctx.lineTo(x - 15, top); ctx.closePath(); ctx.fill();
      }
      for (const s of glints) if (rm ? s.ph < 1 : Math.sin(t * 3 + s.ph) > 0.86) { ctx.fillStyle = '#fffbe0'; ctx.fillRect(s.x - 1, s.y, 3, 1); ctx.fillRect(s.x, s.y - 1, 1, 3); }
    }
    // the spotlight glides between heroes
    const ai = players.findIndex(p => p.playerId === active);
    if (mode === 'camp' && ai >= 0 && at[ai]) {
      const target = at[ai];
      if (!spot || rm) spot = { x: target.x, y: target.y };
      else { const k = Math.min(1, dt * 9); spot.x += (target.x - spot.x) * k; spot.y += (target.y - spot.y) * k; }
      const sx = Math.round(spot.x), sy = Math.round(spot.y);
      glow(sx, sy - 13, 26, '255,214,130', 0.5);
      const turn = rm ? 0 : Math.floor(t * 8);
      for (let k = -12; k <= 12; k++) {
        const dy = Math.round(4 * Math.sqrt(Math.max(0, 1 - (k / 12.5) ** 2)));
        ctx.fillStyle = (k + turn) % 4 < 2 ? '#ffe08a' : '#f2a93b'; ctx.fillRect(sx + k, sy - dy, 1, 1);
        ctx.fillStyle = (k - turn) % 4 < 2 ? '#f2a93b' : '#c97f1e'; ctx.fillRect(sx + k, sy + dy, 1, 1);
      }
    } else spot = null;
    // heroes and the fire, back to front
    const order = players.map((_p, i) => ({ y: at[i]?.y ?? 0, i })).sort((a, b) => a.y - b.y);
    let fireDrawn = mode !== 'camp';
    for (const { y, i } of order) {
      if (!fireDrawn && y > f.y) { drawFire(f); fireDrawn = true; }
      if (at[i]) drawHero(players[i], i, at[i], dt, f);
    }
    if (!fireDrawn) drawFire(f);
    // sparks from the fire; in the vault, confetti in the players' colours
    if (!rm) {
      if (mode === 'camp') {
        if (embers.length < 22 && Math.random() < dt * 11) embers.push({ x: f.x + (Math.random() - 0.5) * 12, y: f.y - 16, v: 9 + Math.random() * 9, sway: Math.random() * 6, life: 0, max: 1.4 + Math.random() * 1.4 });
        embers = embers.filter(e => (e.life += dt) < e.max);
        for (const e of embers) {
          const k = e.life / e.max;
          ctx.fillStyle = k < 0.3 ? '#fff0b8' : k < 0.6 ? '#ffb941' : k < 0.85 ? '#f0762a' : '#a8322e';
          ctx.fillRect(Math.round(e.x + Math.sin(e.life * 3 + e.sway) * 3), Math.round(e.y - e.life * e.v), 1, 1);
        }
      } else {
        const cols = players.length ? players.map(p => SEATS[seatOf(p.hero, p.seat)][2]) : ['#ffe27e'];
        for (let k = 0; k < 34; k++) {
          const x = (k * 53 + Math.sin(t * 1.3 + k) * 5) % W, y = ((k * 37 + t * (9 + (k % 5) * 3)) % (H + 8)) - 4;
          ctx.fillStyle = k % 4 === 0 ? '#ffe27e' : cols[k % cols.length];
          ctx.fillRect(Math.round((x + W) % W), Math.round(y), 1, (k + Math.floor(t * 4)) % 3 ? 2 : 1);
        }
      }
    }
    ctx.drawImage(fg, 0, 0);
    // warm light from the fire, darkness at the edges
    const ly = mode === 'vault' ? vaultFloor() - 34 : f.y - 6;
    const lg = ctx.createRadialGradient(f.x, ly, 2, f.x, ly, Math.max(W, H) * 0.62);
    const warm = mode === 'vault' ? '255,214,130' : '255,170,80';
    lg.addColorStop(0, `rgba(${warm},${(mode === 'vault' ? 0.2 : 0.3) * fl})`); lg.addColorStop(0.4, `rgba(${warm},${0.1 * fl})`); lg.addColorStop(0.8, `rgba(${warm},0)`);
    ctx.fillStyle = lg; ctx.fillRect(0, 0, W, H);
    if (mode === 'camp') { ctx.globalCompositeOperation = 'lighter'; glow(f.x, f.y - 12, 22, '255,150,60', 0.3 * fl); ctx.globalCompositeOperation = 'source-over'; }
    const dk = ctx.createRadialGradient(W / 2, ly + 6, Math.min(W, H) * 0.36, W / 2, ly + 6, Math.max(W, H) * 0.8);
    dk.addColorStop(0, 'rgba(7,5,11,0)'); dk.addColorStop(1, 'rgba(7,5,11,0.72)');
    ctx.fillStyle = dk; ctx.fillRect(0, 0, W, H);
  }

  function loop(now) {
    raf = 0;
    if (!running || document.hidden) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now; t += dt;
    render(dt);
    raf = requestAnimationFrame(loop);
  }

  // ---------- nameplates ----------
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function heartSvg(full, size, broken) {
    const fill = full ? '#ff6f91' : '#4b4160';
    const crack = broken ? '<rect x="3" y="1" width="1" height="2" fill="#1b1624"/><rect x="2" y="3" width="1" height="1" fill="#1b1624"/>' : '';
    return `<svg viewBox="0 0 7 6" width="${size}" height="${Math.round(size * 6 / 7)}" shape-rendering="crispEdges" aria-hidden="true"><g fill="${fill}"><rect x="1" y="0" width="2" height="1"/><rect x="4" y="0" width="2" height="1"/><rect x="0" y="1" width="7" height="2"/><rect x="1" y="3" width="5" height="1"/><rect x="2" y="4" width="3" height="1"/><rect x="3" y="5" width="1" height="1"/></g>${crack}</svg>`;
  }
  // Hearts as markup (our own; numbers only). of = 0: unlimited.
  function heartsHtml(left, of, size = 9, broken = -1) {
    if (!of || left == null) return `<span class="hearts" aria-label="unlimited hearts">${heartSvg(true, size)}<b class="inf" aria-hidden="true">&#8734;</b></span>`;
    let out = '';
    for (let i = 0; i < of; i++) out += heartSvg(i < left, size, i === broken);
    return `<span class="hearts" aria-label="${left} of ${of} hearts">${out}</span>`;
  }

  const broken = new Map(); // playerId -> heart index cracking just now
  const tops = new Map(); // playerId -> the top of their nameplate, where it sits above their head
  const overlap = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  // Each nameplate goes above its hero's head or below its feet, straight or a little to the
  // outside, wherever it covers the least of the other heroes, the fire and the plates already
  // placed. Whoever's turn it is chooses first.
  function layoutOverlay() {
    if (!over) return;
    const at = places(), f = fire(), many = players.length > 6;
    const big = S >= 4;
    over.innerHTML = '';
    over.classList.toggle('big', big);
    over.classList.toggle('many', many);
    // In the Vault's crowd each name gets its share of the width and no more.
    const crowd = players.length - 3, share = crowd > 2 ? Math.floor(Math.min(W / crowd, 46) * S) - 8 : 0;
    const sw = over.clientWidth || W * S, sh = over.clientHeight || H * S;
    const px = v => offX + v * S, py = v => offY + v * S;
    const bodies = players.map((_p, i) => (at[i] ? { x0: px(at[i].x - 8), x1: px(at[i].x + 8), y0: py(at[i].y - CH + 3), y1: py(at[i].y) } : null));
    const flames = mode === 'camp' ? { x0: px(f.x - 10), x1: px(f.x + 10), y0: py(f.y - 22), y1: py(f.y + 3) } : null;
    const items = [];
    players.forEach((p, i) => {
      const pos = at[i];
      if (!pos) return;
      const isActive = mode === 'camp' && p.playerId === active;
      const plate = document.createElement('div');
      plate.className = `plate${isActive ? ' active' : ''}${p.out ? ' out' : ''}${p.playerId === you ? ' is-you' : ''}${p.connected === false && !p.out ? ' away' : ''}`;
      plate.style.setProperty('--seat', SEATS[seatOf(p.hero, p.seat)][2]);
      const of = unlimited ? 0 : p.of;
      const status = p.out ? 'eliminated' : isActive ? 'taking their turn' : p.connected === false ? 'reconnecting' : 'waiting';
      plate.setAttribute('aria-label', `${p.name}, ${status}`);
      // Out of hearts: the plate says so itself, so with eight players no badge lands on a neighbour.
      const below = mode !== 'camp' ? '' : p.out ? '<small class="elim-tag">ELIMINATED</small>'
        : heartsHtml(p.lives, of, big ? 14 : many ? 7 : 9, broken.get(p.playerId) ?? -1);
      plate.innerHTML = `<b>${esc(p.name)}</b>${below}`;
      if (mode === 'vault' && i >= 3 && share) { plate.style.maxWidth = share + 'px'; plate.classList.add('tight'); }
      over.appendChild(plate);
      let badge = null;
      if (isActive && !p.out) {
        badge = document.createElement('span');
        badge.className = 'turnbadge';
        badge.textContent = p.playerId === you ? 'YOUR TURN' : 'THEIR TURN';
        over.appendChild(badge);
      }
      items.push({ p, i, pos, plate, badge, isActive, w: plate.offsetWidth, h: plate.offsetHeight + (badge ? badge.offsetHeight + 4 : 0) });
    });
    const placed = [];
    tops.clear();
    items.sort((a, b) => (b.isActive - a.isActive) || a.pos.y - b.pos.y);
    for (const it of items) {
      const { pos, w, h } = it;
      const sp = spriteFor(it.p.hero, 'front', it.p.seat);
      const up = py(pos.y - CH + sp.top - (mode === 'vault' && it.i === 0 ? 7 : 1)) - 3 - h, down = py(pos.y + 2) + 2;
      const out = (pos.x < f.x - 1 ? -1 : pos.x > f.x + 1 ? 1 : 0) * Math.min(w * 0.45, 9 * S);
      const behind = mode === 'camp' ? pos.y < f.y - 2 : it.i < 3;
      const first = behind ? up : down, second = behind ? down : up;
      const tries = [[0, first], [out, first], [0, second], [out, second]];
      let best = null;
      tries.forEach(([dx, top], k) => {
        const cx = Math.max(w / 2 + 3, Math.min(sw - w / 2 - 3, px(pos.x) + dx));
        const y = Math.max(2, Math.min(sh - h - 2, top));
        const box = { x0: cx - w / 2 - 2, x1: cx + w / 2 + 2, y0: y - 2, y1: y + h + 2 };
        let cost = k * 40 + Math.abs(y - top) * 30 + Math.abs(cx - px(pos.x) - dx) * 4;
        bodies.forEach(b => { if (b) cost += overlap(box, b); });
        if (flames) cost += overlap(box, flames) * 0.6;
        for (const q of placed) cost += overlap(box, q) * 4;
        if (!best || cost < best.cost) best = { cost, cx, y, box, above: top === up };
      });
      placed.push(best.box);
      if (best.above) tops.set(it.p.playerId, best.y);
      const ph = it.plate.offsetHeight;
      it.plate.style.left = best.cx + 'px';
      it.plate.style.top = (best.above && it.badge ? best.y + h - ph : best.y) + 'px';
      if (it.badge) {
        it.badge.style.left = best.cx + 'px';
        it.badge.style.top = (best.above ? best.y : best.y + ph + 4) + 'px';
      }
    }
  }

  // ---------- public ----------
  function init(canvas, overlay) {
    cv = canvas; over = overlay;
    ctx = cv.getContext('2d');
    new ResizeObserver(() => { if (running) resize(); }).observe(cv.parentElement);
    document.addEventListener('visibilitychange', () => {
      if (running && !document.hidden && !raf) { last = performance.now(); raf = requestAnimationFrame(loop); }
    });
    // The plates are measured to place them, so they are placed again once the fonts are in.
    document.fonts?.ready?.then(() => { if (running) layoutOverlay(); });
  }

  function start() {
    if (running) return;
    running = true;
    resize();
    last = performance.now();
    raf = requestAnimationFrame(loop);
  }
  function stop() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (over) over.innerHTML = '';
  }

  // players: [{ playerId, name, hero, seat, lives, of, out, connected }]; active: whose turn.
  function set(next) {
    const sig = () => JSON.stringify([mode, players.map(p => [p.playerId, p.name, p.hero, p.seat, p.lives, p.out, p.connected]), active, unlimited]);
    const before = sig();
    if (next.mode && next.mode !== mode) { mode = next.mode; built = ''; embers = []; if (running) buildBg(); }
    if (next.players) players = next.players;
    if ('active' in next) active = next.active;
    if ('you' in next) you = next.you;
    if ('unlimited' in next) unlimited = !!next.unlimited;
    if (before !== sig()) layoutOverlay();
  }

  // Screen position (inside the stage) above a player's head, or above their nameplate where
  // that sits over it, for floating text.
  function headOf(playerId) {
    const i = players.findIndex(p => p.playerId === playerId), at = places()[i];
    if (!at) return null;
    const top = tops.get(playerId);
    return { x: offX + at.x * S, y: top != null ? Math.max(26, top - 3) : (at.y - CH - 5) * S + offY };
  }

  // A player's answer was wrong: their hero shakes and flashes, and the heart they just lost
  // cracks. lives is what they have left now, so the lost heart is the one at that index.
  function hurt(playerId, lives) {
    act(playerId).shake = 0.4;
    const p = players.find(x => x.playerId === playerId);
    if (!p || lives == null) return;
    p.lives = lives;
    broken.set(playerId, lives);
    layoutOverlay();
    setTimeout(() => { if (broken.get(playerId) === lives) { broken.delete(playerId); layoutOverlay(); } }, 900);
  }
  // A player found an answer: their hero jumps for joy.
  function cheer(playerId) { act(playerId).cheer = 0.9; }

  return {
    init, start, stop, set, headOf, hurt, cheer, heartsHtml, icon, seats, seatColor, LABELS,
    setReducedMotion(v) { rm = !!v; },
    get running() { return running; },
  };
})();
