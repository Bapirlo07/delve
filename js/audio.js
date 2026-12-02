// Small synthesized sound effects. No audio files needed.

const Sfx = (() => {
  'use strict';
  let ctx = null, master = null, enabled = true, noiseBuf = null;

  function ac() {
    if (!enabled) return null;
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.22;
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  function tone(freq, dur, { type = 'square', vol = 0.3, at = 0, to = null } = {}) {
    const c = ac(); if (!c) return;
    const t = c.currentTime + at;
    const o = c.createOscillator(), g = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(master);
    o.start(t); o.stop(t + dur + 0.02);
  }

  function noise(dur, { vol = 0.2, at = 0, freq = 800, q = 1 } = {}) {
    const c = ac(); if (!c) return;
    if (!noiseBuf) {
      noiseBuf = c.createBuffer(1, c.sampleRate, c.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    const t = c.currentTime + at;
    const s = c.createBufferSource(); s.buffer = noiseBuf;
    const f = c.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = freq; f.Q.value = q;
    const g = c.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f).connect(g).connect(master);
    s.start(t); s.stop(t + dur + 0.02);
  }

  const NOTES = {
    copper: [523, 659],
    silver: [523, 659, 784],
    gold: [523, 659, 784, 1047],
    relic: [523, 659, 784, 1047, 1319, 1568],
  };

  return {
    get enabled() { return enabled; },
    set enabled(v) { enabled = !!v; },
    unlock() { ac(); },
    key() { tone(1400 + Math.random() * 300, 0.018, { vol: 0.035 }); },
    click() { tone(660, 0.04, { vol: 0.08 }); },
    step() { noise(0.05, { vol: 0.1, freq: 500 + Math.random() * 300, q: 2 }); },
    correct(tier) {
      const n = NOTES[tier] || NOTES.copper;
      n.forEach((f, i) => tone(f, 0.14, { vol: 0.13, at: i * 0.07 }));
      if (tier === 'relic') {
        n.forEach((f, i) => tone(f * 2, 0.22, { type: 'triangle', vol: 0.08, at: 0.45 + i * 0.05 }));
        noise(0.6, { vol: 0.07, at: 0.4, freq: 5000, q: 0.7 });
      }
    },
    wrong() {
      tone(196, 0.18, { type: 'sawtooth', vol: 0.11, to: 98 });
      tone(147, 0.3, { vol: 0.07, at: 0.1, to: 73 });
      noise(0.35, { vol: 0.12, freq: 300 });
    },
    tick() { tone(1046, 0.03, { vol: 0.05 }); },
    gong() {
      tone(98, 1.4, { type: 'triangle', vol: 0.35 });
      tone(147, 1.2, { type: 'sine', vol: 0.15 });
      noise(0.5, { vol: 0.13, freq: 180 });
    },
    gate() {
      for (let i = 0; i < 7; i++) tone(90 + i * 5, 0.07, { vol: 0.05, at: i * 0.09 });
      noise(0.8, { vol: 0.12, freq: 260 });
    },
    burnout() { noise(0.5, { vol: 0.14, freq: 1200, q: 0.5 }); tone(300, 0.4, { type: 'triangle', vol: 0.08, to: 120 }); },
    finish() { [392, 523, 659, 784, 1047].forEach((f, i) => tone(f, 0.22, { vol: 0.11, at: i * 0.12 })); },
  };
})();
