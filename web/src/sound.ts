// Game sounds, synthesised with Web Audio: no audio files, nothing to load.
// Every sound answers something real on the board (a gate placed, the price
// reaching a gate, a payout), never a timer of its own.

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let muted = (() => {
  try {
    return localStorage.getItem("swarm.muted") === "1";
  } catch {
    return false;
  }
})();

/**
 * Browsers only start audio inside a user gesture, and phones are strict about
 * which: a finger landing (pointerdown, touchstart) doesn't count, lifting it
 * (pointerup, touchend, click) does. So this runs on all of them, and keeps
 * trying to resume until the context is running: iOS also suspends it again
 * ("interrupted") after a call or a trip to another app.
 */
export function unlock() {
  if (ctx) {
    if (ctx.state !== "running") void ctx.resume().catch(() => undefined);
    return;
  }
  const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return;
  // iPhones mute web audio with the ring/silent switch unless the page asks
  // for media playback, like a video does (Safari 16.4+)
  const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
  if (session) {
    try {
      session.type = "playback";
    } catch {
      /* older Safari: the silent switch still applies */
    }
  }
  ctx = new AC();
  master = ctx.createGain();
  master.gain.value = muted ? 0 : 0.5;
  const comp = ctx.createDynamicsCompressor();
  master.connect(comp).connect(ctx.destination);
  // a one-sample silent buffer started inside the gesture finishes unlocking older iOS
  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, 1, 22_050);
  src.connect(ctx.destination);
  src.start(0);
  if (ctx.state !== "running") void ctx.resume().catch(() => undefined);
}

export const isMuted = () => muted;
export function setMuted(m: boolean) {
  muted = m;
  try {
    localStorage.setItem("swarm.muted", m ? "1" : "0");
  } catch {
    /* private window: the choice lasts this visit */
  }
  if (master && ctx) master.gain.setTargetAtTime(m ? 0 : 0.5, ctx.currentTime, 0.02);
}

function live() {
  return ctx && master && !muted && ctx.state === "running" ? ctx : null;
}

type Wave = OscillatorType;
/** One note: frequency (Hz), when (s from now), length (s), shape, peak level, optional glide target. */
function tone(f: number, at: number, dur: number, wave: Wave = "sine", peak = 0.3, glide?: number) {
  const c = live();
  if (!c) return;
  const t = c.currentTime + at;
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = wave;
  o.frequency.setValueAtTime(f, t);
  if (glide) o.frequency.exponentialRampToValueAtTime(glide, t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(master!);
  o.start(t);
  o.stop(t + dur + 0.02);
}

/** A short filtered noise burst: clicks, thuds, whooshes. */
function noise(at: number, dur: number, freq: number, peak = 0.2, q = 1, sweepTo?: number) {
  const c = live();
  if (!c) return;
  const t = c.currentTime + at;
  const len = Math.ceil(c.sampleRate * dur);
  const buf = c.createBuffer(1, len, c.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  const src = c.createBufferSource();
  src.buffer = buf;
  const f = c.createBiquadFilter();
  f.type = "bandpass";
  f.frequency.setValueAtTime(freq, t);
  if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
  f.Q.value = q;
  const g = c.createGain();
  g.gain.setValueAtTime(peak, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f).connect(g).connect(master!);
  src.start(t);
}

const buzz = (ms: number | number[]) => {
  if (!muted && "vibrate" in navigator) navigator.vibrate(ms);
};

// C major pentatonic, for anything that climbs
const SCALE = [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.51, 1567.98, 1760];

export const sfx = {
  /** UI tap on a chip or button. */
  click() {
    tone(1400, 0, 0.04, "triangle", 0.12);
  },
  /** A gate dropped: a pluck, higher the rarer the gate. */
  place(chanceBps: number, queen: boolean) {
    const f = 330 + (1 - Math.min(1, chanceBps / 5000)) * 520;
    tone(f, 0, 0.18, "triangle", 0.35, f * 0.98);
    tone(f * 2, 0.005, 0.08, "sine", 0.12);
    noise(0, 0.05, 2500, 0.08, 2);
    if (queen) {
      tone(1568, 0.07, 0.16, "sine", 0.16);
      tone(2093, 0.12, 0.2, "sine", 0.12);
    }
    buzz(12);
  },
  /** Pulled out: a soft reverse swoop. */
  pull() {
    tone(700, 0, 0.16, "sine", 0.2, 300);
  },
  /** Seconds before your gate is judged: a heartbeat that quickens. */
  beat(left: number) {
    const f = left <= 1 ? 220 : 180;
    tone(f, 0, 0.09, "sine", 0.28, f * 0.7);
    tone(f * 0.75, 0.11, 0.08, "sine", 0.16, f * 0.5);
  },
  /** A round with your gates locks: a wooden clack. */
  lock() {
    noise(0, 0.06, 1800, 0.25, 6);
    tone(420, 0, 0.06, "square", 0.05);
  },
  /** Someone else's gate threaded: a faint blip. */
  crowd() {
    tone(1200 + Math.random() * 400, 0, 0.05, "sine", 0.04);
  },
  /** Your gate threaded: a bright arpeggio. Queens add a shimmer on top. */
  thread(queen: boolean, combo: number) {
    const base = Math.min(combo - 1, 4);
    [0, 2, 4, 5].forEach((k, i) => tone(SCALE[k + base], i * 0.055, 0.22, "triangle", 0.3));
    tone(SCALE[5 + base] * 2, 0.22, 0.35, "sine", 0.1);
    if (queen) {
      for (let i = 0; i < 8; i++) tone(2000 + i * 260, 0.3 + i * 0.035, 0.18, "sine", 0.07);
      noise(0.28, 0.5, 6000, 0.06, 0.8, 9000);
    }
    buzz(queen ? [30, 40, 30, 40, 60] : [25, 30, 25]);
  },
  /** Your gate missed: a soft low bonk. */
  miss() {
    tone(160, 0, 0.18, "sine", 0.25, 90);
    noise(0, 0.05, 400, 0.08, 1);
  },
  /** Missed by a hair: a falling "ohh". */
  nearMiss() {
    tone(620, 0, 0.32, "triangle", 0.2, 380);
    tone(930, 0.02, 0.28, "sine", 0.08, 560);
    buzz([15, 40, 15]);
  },
  /** Money in: coins, more for bigger wins. */
  coins(usd: number) {
    const n = Math.max(3, Math.min(12, Math.round(3 + Math.log2(1 + usd) * 2)));
    for (let i = 0; i < n; i++) {
      const f = 1800 + Math.random() * 900;
      tone(f, i * 0.045, 0.09, "square", 0.04);
      tone(f * 1.5, i * 0.045 + 0.01, 0.07, "sine", 0.07);
    }
  },
  /** Streak up: a rising two-note step, higher each level. */
  streak(level: number) {
    const k = Math.min(level, 6);
    tone(SCALE[k], 0, 0.12, "triangle", 0.25);
    tone(SCALE[k + 2], 0.09, 0.2, "triangle", 0.25);
  },
  /** Rank up or a Queen hit: a short fanfare. */
  fanfare() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((f, i) => {
      tone(f, i * 0.09, 0.3, "sawtooth", 0.07);
      tone(f, i * 0.09, 0.32, "triangle", 0.2);
    });
    tone(1046.5, 0.38, 0.7, "triangle", 0.22);
    tone(1318.51, 0.38, 0.7, "sine", 0.12);
    buzz([40, 50, 40, 50, 120]);
  },
  /** A rush round about to start: a riser. */
  rush() {
    noise(0, 0.6, 600, 0.12, 1.5, 4000);
    tone(300, 0, 0.6, "sawtooth", 0.04, 900);
  },
};
