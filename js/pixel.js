// Pixel-art icons drawn from text grids and rendered as crisp SVG.

const Pix = (() => {
  'use strict';

  function svg(rows, pal, cls = '') {
    const h = rows.length, w = rows[0].length;
    let r = '';
    for (let y = 0; y < h; y++) {
      let x = 0;
      while (x < w) {
        const ch = rows[y][x];
        if (ch === '.') { x++; continue; }
        let x2 = x;
        while (x2 < w && rows[y][x2] === ch) x2++;
        r += `<rect x="${x}" y="${y}" width="${x2 - x}" height="1" fill="${pal[ch]}"/>`;
        x = x2;
      }
    }
    return `<svg class="${cls}" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges" aria-hidden="true">${r}</svg>`;
  }

  const ICONS = {
    copper: {
      rows: ['..oooo..', '.oLLLLo.', 'oLCCCCLo', 'oLCooCLo', 'oLCooCLo', 'oLCCCCLo', '.oCCCCo.', '..oooo..'],
      pal: { o: '#5a2e12', C: '#c8743a', L: '#eaa46e' },
    },
    silver: {
      rows: ['oooooooo', 'oLLSSSSo', 'oLSSSSSo', 'oSSSSSSo', '.oSSSSo.', '.oSSSSo.', '..oSSo..', '...oo...'],
      pal: { o: '#3a3e48', S: '#b8c0cc', L: '#f0f4f8' },
    },
    gold: {
      rows: ['........', 'G..GG..G', 'GG.GG.GG', 'GGGGGGGG', 'GrGLLGrG', 'GGGGGGGG', 'oooooooo', '........'],
      pal: { o: '#6a4a08', G: '#f0c030', L: '#fff0a0', r: '#d03040' },
    },
    relic: {
      rows: ['........', '.oooooo.', 'oLLTTTDo', 'oLTTTTDo', '.oTTTDo.', '..oTDo..', '...oo...', '........'],
      pal: { o: '#0d3a40', T: '#2fd0c0', L: '#c8fff6', D: '#16807e' },
    },
    miss: {
      rows: ['..wwww..', '.wwwwww.', 'wwwwwwww', 'wkkwwkkw', 'wkkwwkkw', 'wwwwkwww', '.wwwwww.', '.w.ww.w.'],
      pal: { w: '#b8b0c4', k: '#1a1420' },
    },
    torch: {
      rows: ['...yy...', '..yOOy..', '..yOWy..', '...OO...', '..mmmm..', '...ww...', '...ww...', '...ww...'],
      pal: { y: '#ffcf4a', O: '#ff7a1a', W: '#fff2b0', m: '#4a4856', w: '#8a5a2b' },
    },
    // How to play: the candle (the timer), and one picture for each way to delve.
    candle: {
      rows: ['...y....', '..yOy...', '...O....', '..wWww..', '..wWww..', '..wWww..', '..wwww..', '.dddddd.'],
      pal: { y: '#ffcf4a', O: '#ff7a1a', w: '#d8c8a4', W: '#fff6e2', d: '#7a6a5a' },
    },
    daily: {
      rows: ['.k....k.', 'rrrrrrrr', 'rrrrrrrr', 'pppppppp', 'pkpkpkpp', 'pppppppp', 'pkpkpppp', 'pppppppp'],
      pal: { r: '#e8604a', p: '#e8d9b5', k: '#3b2a18' },
    },
    endless: {
      rows: ['......tt', '......TT', '....tttt', '....TTTT', '..tttttt', '..TTTTTT', 'tttttttt', 'TTTTTTTT'],
      pal: { t: '#5fe0d2', T: '#2fa69b' },
    },
    raid: {
      rows: ['....y...', '...yO...', '..yOOy..', '..OWWO..', '.yOWWOy.', '..OOOO..', '.bb..bb.', 'bbbbbbbb'],
      pal: { y: '#ffcf4a', O: '#ff7a1a', W: '#fff2b0', b: '#8a5a2b' },
    },
  };

  return {
    svg,
    icon(id, cls = 'px-icon') { const ic = ICONS[id]; return ic ? svg(ic.rows, ic.pal, cls) : ''; },
  };
})();
