// Keeps the game sized to the part of the screen you can actually see.
// iPhones and iPads don't shrink the page when the on-screen keyboard opens; they slide the page
// up behind it instead, which pushes the prompt and the dungeon out of view. Sizing the app to the
// visible area (and putting the page back in place) keeps the prompt, the timer and the answer box
// all on screen while typing. Other browsers already resize, so this changes nothing there.
(() => {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  let frame = 0;
  const fit = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      // Pinch-zoom shrinks the visible area too; only the keyboard should shrink the game.
      const h = vv.scale > 1.01 ? window.innerHeight : vv.height;
      root.style.setProperty('--app-h', `${Math.round(h)}px`);
      // Little height to show the game in, as when the keyboard is up: the stylesheet tightens
      // the prompt screen so the prompt, the answer box and its button all stay in view.
      root.classList.toggle('short-view', h < 440);
      root.classList.toggle('tiny-view', h < 240);
      if (vv.scale <= 1.01 && (window.scrollY || vv.offsetTop)) window.scrollTo(0, 0);
    });
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  window.addEventListener('orientationchange', fit);
  fit();
})();
