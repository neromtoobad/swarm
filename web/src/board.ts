// The board: time runs left to right, SOL's price up and down. The live price
// line moves in from the left; the next rounds wait on the right. Press inside
// a round that's still open to drop a gate at that second, drag up or down to
// size its gap, let go to place it. Tap one of your gates to pull it out.
import type { Config, Gate, RoundView, State } from "./net.js";
import { chanceBps, sigmaOver } from "../../keeper/src/pricing.js";

export type Draft = { roundId: number; tick: number; lo: number; hi: number; chance: number; ok: boolean; why: string; longest: boolean };
/** Moments the page answers with sound: all of them read from the rollup's recorded prices and clock. */
export type BoardEvent =
  | { kind: "thread"; queen: boolean; combo: number }
  | { kind: "crowd" }
  | { kind: "miss"; near: boolean }
  | { kind: "beat"; left: number }
  | { kind: "lock" }
  | { kind: "rush" };

export type Pending = { roundId: number; tick: number; lo: number; hi: number; chance: number; at: number };

type Theme = Record<"card" | "ink" | "muted" | "faint" | "line" | "hair" | "accent" | "accentSoft" | "mint" | "win" | "lose" | "crowd", string>;

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const readTheme = (): Theme => ({
  card: css("--card"),
  ink: css("--ink"),
  muted: css("--muted"),
  faint: css("--faint"),
  line: css("--line"),
  hair: css("--hair"),
  accent: css("--accent"),
  accentSoft: css("--accent-soft"),
  mint: css("--mint"),
  win: css("--win"),
  lose: css("--lose"),
  crowd: css("--crowd"),
});

// Solana's two brand colours: the player's own gates are drawn in them
const SOL_PURPLE = "#9945FF";
const SOL_GREEN = "#14F195";
const SANS = "Geist, system-ui, sans-serif";
const MONO = "'Geist Mono', ui-monospace, monospace";

const PRICE_UNIT = 1e8;
const fmtPrice = (p: number, step: number) => `$${(p / PRICE_UNIT).toFixed(step < 0.01 * PRICE_UNIT ? 3 : 2)}`;

export class Board {
  private ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private theme: Theme = readTheme();
  private history: { t: number; p: number }[] = [];
  private camP = 0; // price at the board's middle, eased
  private ppu = 0; // pixels per price unit, eased
  private tilt = 0; // the bee's heading, eased
  private drag: { x: number; y: number; roundId: number; tick: number; centre: number; half: number; moved: boolean } | null = null;
  state: State | null = null;
  offset = 0; // rollup time minus local time
  pending: Pending[] = [];
  me: string | null = null;
  canPlay = false;
  onPlace: (d: Draft) => void = () => undefined;
  onPull: (roundId: number, index: number) => void = () => undefined;
  onHint: (text: string) => void = () => undefined;
  draft: Draft | null = null;
  // the mouse over the board, for the gate preview (mouse only: phones have no hover)
  private hover: { x: number; y: number } | null = null;
  // gates the price has already reached, so each pass is celebrated once
  private seen = new Set<string>();
  private rings: { t: number; p: number; at: number; mine: boolean; tap?: boolean }[] = [];
  private sparks: { t: number; p: number; at: number; vx: number; vy: number; color: string }[] = [];
  private floats: { t: number; p: number; at: number; text: string; color?: string; size?: number; sub?: string }[] = [];
  private confetti: { x: number; y: number; vx: number; vy: number; r: number; vr: number; color: string; at: number }[] = [];
  private banners: { text: string; sub: string; at: number; color: string }[] = [];
  private shake = { at: 0, amp: 0 };
  private combos = new Map<number, number>(); // round → your gates threaded so far
  private cued = new Set<string>(); // heartbeat, lock and rush cues already played
  onEvent: (e: BoardEvent) => void = () => undefined;

  constructor(
    private cv: HTMLCanvasElement,
    private cfg: Config,
  ) {
    this.ctx = cv.getContext("2d")!;
    new ResizeObserver(() => this.resize()).observe(cv);
    matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => (this.theme = readTheme()));
    this.resize();
    cv.addEventListener("pointerdown", (e) => this.down(e));
    cv.addEventListener("pointermove", (e) => this.move(e));
    cv.addEventListener("pointerup", (e) => this.up(e));
    cv.addEventListener("pointerleave", () => (this.hover = null));
    cv.addEventListener("pointercancel", () => {
      this.drag = null;
      this.draft = null;
    });
    requestAnimationFrame((t) => this.frame(t));
  }

  now = () => Date.now() / 1000 + this.offset;
  /** true once the line has its past drawn, so the trail is only fetched once */
  get hasPast() {
    return this.history.length >= 3;
  }

  push(state: State) {
    this.state = state;
    this.offset = state.now - Date.now() / 1000;
    if (this.history.length < 3) {
      // first load: draw the line's past, from the keeper's trail or the rollup's recorded seconds
      const seen = (state.trail?.length ? state.trail : state.rounds.flatMap((r) => r.prices.map((p, k) => ({ t: r.start + k, p }))))
        .filter((x): x is { t: number; p: number } => x.p !== null && x.t < state.now - 0.5)
        .sort((a, b) => a.t - b.t);
      this.history = [...seen, ...this.history];
    }
    if (state.price) {
      const last = this.history[this.history.length - 1];
      if (!last || state.now - last.t > 0.05) this.history.push({ t: state.now, p: state.price });
      while (this.history.length && this.history[0].t < state.now - 120) this.history.shift();
    }
  }

  private resize() {
    const r = this.cv.getBoundingClientRect();
    this.dpr = Math.min(2, devicePixelRatio || 1);
    this.w = r.width;
    this.h = r.height;
    this.cv.width = Math.round(r.width * this.dpr);
    this.cv.height = Math.round(r.height * this.dpr);
  }

  // ---- geometry --------------------------------------------------------------

  private get narrow() {
    return this.w < 640;
  }
  /** seconds of past and future on screen */
  private get span() {
    // phones show the live round and the next one or two, wide enough to draw in
    return this.narrow ? { past: 10, future: 42 } : { past: 24, future: 84 };
  }
  private get nowX() {
    return (this.w * this.span.past) / (this.span.past + this.span.future);
  }
  private get pps() {
    return this.w / (this.span.past + this.span.future);
  }
  xAt = (t: number) => this.nowX + (t - this.now()) * this.pps;
  tAt = (x: number) => this.now() + (x - this.nowX) / this.pps;
  yAt = (p: number) => this.h / 2 - (p - this.camP) * this.ppu;
  pAt = (y: number) => this.camP + (this.h / 2 - y) / this.ppu;

  private vol() {
    return this.state?.volBps || 6_000;
  }

  // ---- input -----------------------------------------------------------------

  private local(e: PointerEvent) {
    const r = this.cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** The open round under time `t`, if it still takes gates. */
  private roundAt(t: number): RoundView | null {
    const s = this.state;
    if (!s) return null;
    return s.rounds.find((r) => r.phase === "open" && t >= r.start + 0.5 && t <= r.start + this.cfg.roundSecs + 0.5) ?? null;
  }

  private myGateAt(x: number, y: number): { roundId: number; index: number } | null {
    const s = this.state;
    if (!s?.me) return null;
    for (const hand of s.me.hands) {
      if (hand.stage !== "placed") continue;
      const round = s.rounds.find((r) => r.roundId === hand.roundId);
      if (!round || round.phase !== "open" || this.now() >= round.start - this.cfg.lockSecs) continue;
      for (let i = 0; i < hand.gates.length; i++) {
        const g = hand.gates[i];
        if (!g.stake) continue;
        const gx = this.xAt(round.start + g.tick);
        if (Math.abs(gx - x) < 14 && y > this.yAt(g.hi) - 18 && y < this.yAt(g.lo) + 18) return { roundId: round.roundId, index: i };
      }
    }
    return null;
  }

  private down(e: PointerEvent) {
    const { x, y } = this.local(e);
    const t = this.tAt(x);
    const round = this.roundAt(t);
    if (!round) {
      this.onHint(t < this.now() ? "That moment has passed. Drop gates on the right, ahead of the price" : "Rounds open a little ahead. Pick one with a dashed outline");
      return;
    }
    if (this.now() >= round.start - this.cfg.lockSecs) {
      this.onHint("That round has locked. Try the next one");
      return;
    }
    if (!this.canPlay) {
      this.onHint("Join first to place gates");
      return;
    }
    // the program takes at most this many gates per player per round; tapping
    // one of your own gates (to pull it out) still works
    if (!this.myGateAt(x, y)) {
      if (this.myGates(round.roundId).count >= this.cfg.rules.gatesPerPlayer) {
        this.onHint(`${this.cfg.rules.gatesPerPlayer} gates per round: this one is full`);
        return;
      }
      // the smallest gate the board can draw prices around 2%; leave room for it
      if (this.chanceLeft(round.roundId) < 400) {
        this.onHint(`Your gates here already add up to ${Math.round((this.cfg.rules.handSafeBps ?? this.cfg.rules.tooSafeBps) / 100)}%`);
        return;
      }
    }
    this.cv.setPointerCapture(e.pointerId);
    const tick = Math.max(1, Math.min(this.cfg.roundSecs, Math.round(t - round.start)));
    const secs = round.start + tick - this.now();
    const centre = this.pAt(y);
    const half = Math.min(sigmaOver(this.state!.price, secs, this.vol()) * 0.6, this.maxHalf(round.roundId, centre, secs));
    this.drag = { x, y, roundId: round.roundId, tick, centre, half, moved: false };
    this.updateDraft();
  }

  private move(e: PointerEvent) {
    if (!this.drag) {
      this.hover = e.pointerType === "mouse" ? this.local(e) : null;
      return;
    }
    const { x, y } = this.local(e);
    if (Math.hypot(x - this.drag.x, y - this.drag.y) > 6) this.drag.moved = true;
    if (this.drag.moved) this.drag.half = Math.max(3 / this.ppu, Math.abs(y - this.drag.y) / this.ppu);
    this.updateDraft();
  }

  private up(e: PointerEvent) {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    const { x, y } = this.local(e);
    if (!d.moved) {
      const mine = this.myGateAt(x, y);
      if (mine) {
        this.draft = null;
        this.onPull(mine.roundId, mine.index);
        return;
      }
    }
    this.updateDraft(d);
    const draft = this.draft;
    this.draft = null;
    if (draft?.ok) {
      this.rings.push({ t: this.tAt(x), p: this.pAt(y), at: this.now(), mine: true, tap: true });
      this.onPlace(draft);
    } else if (draft) this.onHint(draft.why);
  }

  /** My gates in a round: placed on the rollup, plus ones still on their way. */
  private myGates(roundId: number): { count: number; chance: number } {
    const hand = this.state?.me?.hands.find((h) => h.roundId === roundId && h.stage === "placed");
    const placed = hand?.gates.filter((g) => g.stake) ?? [];
    const pending = this.pending.filter((p) => p.roundId === roundId);
    return {
      count: placed.length + pending.length,
      chance: placed.reduce((a, g) => a + g.chanceBps, 0) + pending.reduce((a, p) => a + p.chance, 0),
    };
  }

  /**
   * Chance left for one more gate in this round: one gate is capped at
   * tooSafeBps, and the program caps the sum of a player's gates at handSafeBps.
   */
  private chanceLeft(roundId: number): number {
    const hand = this.cfg.rules.handSafeBps ?? this.cfg.rules.tooSafeBps;
    return Math.min(this.cfg.rules.tooSafeBps, hand - this.myGates(roundId).chance);
  }

  /**
   * Half the longest gap allowed at this centre. The program refuses a gate
   * that takes my gates in the round past `tooSafeBps` together, checked when
   * the move lands, a moment from now and with less time left, so this
   * measures a second later and keeps 1% spare for the price moving meanwhile.
   */
  private maxHalf(roundId: number, centre: number, secs: number): number {
    const s = this.state!;
    const vol = this.vol();
    const later = Math.max(1, Math.floor(secs) - 1);
    const cap = this.chanceLeft(roundId) - 100;
    let lo = 0;
    let hi = sigmaOver(s.price, later, vol) * 4;
    for (let i = 0; i < 24; i++) {
      const m = (lo + hi) / 2;
      if (chanceBps(s.price, Math.round(centre - m), Math.round(centre + m), later, vol) <= cap) lo = m;
      else hi = m;
    }
    return lo;
  }

  private updateDraft(d = this.drag) {
    const s = this.state;
    if (!d || !s) return;
    const round = s.rounds.find((r) => r.roundId === d.roundId);
    if (!round) return;
    const secs = round.start + d.tick - this.now();
    // the gate stops growing at the longest length the program allows
    const max = this.maxHalf(d.roundId, d.centre, secs);
    const longest = d.half >= max;
    const half = Math.min(d.half, max);
    const lo = Math.round(d.centre - half);
    const hi = Math.round(d.centre + half);
    const chance = chanceBps(s.price, lo, hi, secs, this.vol());
    const reach = (s.price * this.cfg.rules.reachBps) / 10_000;
    let why = "";
    if (chance > this.chanceLeft(d.roundId)) why = "Too long: make the gap narrower";
    else if (Math.abs(lo - s.price) > reach || Math.abs(hi - s.price) > reach) why = "Too far from the price";
    this.draft = { roundId: d.roundId, tick: d.tick, lo, hi, chance, ok: !why, why, longest };
  }

  // ---- drawing -----------------------------------------------------------------

  private frame(ts: number) {
    requestAnimationFrame((t) => this.frame(t));
    if (!this.w || !this.h) return;
    const s = this.state;
    const c = this.ctx;
    const th = this.theme;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, this.w, this.h);
    const shook = (performance.now() - this.shake.at) / 1000;
    if (shook < 0.45) {
      const a = this.shake.amp * (1 - shook / 0.45);
      c.translate((Math.random() - 0.5) * 2 * a, (Math.random() - 0.5) * 2 * a);
    }
    if (!s || !s.price) {
      c.fillStyle = th.muted;
      c.font = `500 14px ${SANS}`;
      c.textAlign = "center";
      c.fillText("Waiting for the SOL price from the rollup…", this.w / 2, this.h / 2);
      return;
    }

    // camera: centre on the price, zoom so a 20 s move fills about a sixth of the height
    const now = this.now();
    const target = sigmaOver(s.price, this.cfg.roundSecs, this.vol());
    const wantPpu = this.h / 6 / Math.max(target, 1);
    if (!this.ppu) {
      this.ppu = wantPpu;
      this.camP = s.price;
    }
    const k = 0.06;
    this.ppu += (wantPpu - this.ppu) * k;
    this.camP += (s.price - this.camP) * k * 1.5;

    this.drawRows();
    for (const r of s.rounds) this.drawRound(r, now);
    this.drawPriceLine(now, ts);
    this.drawGuide(now);
    for (const r of s.rounds) this.drawGates(r, now);
    this.drawPending(now);
    this.drawHover(now);
    this.drawDraft(now);
    this.drawEffects(now);
    this.drawBanners();
    this.cues(now);
  }

  // ---- game feel -----------------------------------------------------------------

  /** A big line across the middle of the board: combos, Queens, streaks, ranks. */
  banner(text: string, sub = "", color = this.theme.accent) {
    this.banners = [{ text, sub, at: performance.now(), color }];
  }

  /** Money in: a gold "+$x" rises from the bee. */
  payout(usd: number) {
    const s = this.state;
    if (!s) return;
    this.floats.push({ t: this.now() - 0.4, p: s.price, at: this.now(), text: `+$${usd.toFixed(2)}`, color: "#e8a400", size: 22 });
  }

  private boom(amp: number) {
    this.shake = { at: performance.now(), amp };
  }

  private burstConfetti() {
    const colors = [SOL_PURPLE, SOL_GREEN, "#ffc531", "#ff6fb5", "#4fc3ff"];
    for (let i = 0; i < 90; i++) {
      this.confetti.push({
        x: this.w * (0.2 + Math.random() * 0.6),
        y: this.h * 0.35,
        vx: (Math.random() - 0.5) * 520,
        vy: -200 - Math.random() * 420,
        r: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 12,
        color: colors[i % colors.length],
        at: performance.now(),
      });
    }
  }

  /** Heartbeats before your gates are judged, a clack as your round locks, a riser before a rush round. */
  private cues(now: number) {
    const s = this.state;
    if (!s) return;
    const once = (key: string, fn: () => void) => {
      if (this.cued.has(key)) return;
      if (this.cued.size > 500) this.cued.clear();
      this.cued.add(key);
      fn();
    };
    for (const r of s.rounds) {
      if (r.phase !== "open") continue;
      const lock = r.start - this.cfg.lockSecs;
      if (r.rush && now >= r.start - 1.2 && now < r.start) once(`rush:${r.roundId}`, () => this.onEvent({ kind: "rush" }));
      const mine = r.crowd.filter((g) => g.stake && g.user === this.me);
      if (!mine.length) continue;
      if (now >= lock && now < lock + 0.5) once(`lock:${r.roundId}`, () => this.onEvent({ kind: "lock" }));
      for (const g of mine) {
        const left = r.start + g.tick - now;
        if (left > 0 && left <= 3) {
          const n = Math.ceil(left);
          once(`beat:${r.roundId}:${g.tick}:${n}`, () => this.onEvent({ kind: "beat", left: n }));
        }
      }
    }
  }

  /** Your next gate: a dotted line from the bee to it, green while the price sits inside its gap. */
  private drawGuide(now: number) {
    const s = this.state;
    if (!s?.price || !this.me) return;
    let best: { x: number; lo: number; hi: number; t: number } | null = null;
    for (const r of s.rounds) {
      if (r.phase !== "open") continue;
      for (const g of r.crowd) {
        if (!g.stake || g.user !== this.me) continue;
        const t = r.start + g.tick;
        if (t <= now || t - now > 25) continue;
        if (!best || t < best.t) best = { x: this.xAt(t), lo: g.lo, hi: g.hi, t };
      }
    }
    if (!best) return;
    const c = this.ctx;
    const inside = s.price >= best.lo && s.price <= best.hi;
    const hy = this.yAt(s.price);
    const ty = Math.min(this.yAt(best.lo), Math.max(this.yAt(best.hi), hy));
    c.save();
    c.setLineDash([2, 5]);
    c.lineCap = "round";
    c.lineWidth = 2;
    c.strokeStyle = inside ? this.theme.win : this.theme.accent;
    c.globalAlpha = inside ? 0.75 : 0.35;
    c.beginPath();
    c.moveTo(this.nowX + 14, hy);
    c.lineTo(best.x - 8, ty);
    c.stroke();
    c.restore();
  }

  private drawBanners() {
    const c = this.ctx;
    this.banners = this.banners.filter((b) => performance.now() - b.at < 1800);
    for (const b of this.banners) {
      const age = (performance.now() - b.at) / 1000;
      // spring in, hold, fade
      const k = Math.min(1, age / 0.35);
      const scale = Math.max(0.01, 1 + 2.70158 * (k - 1) ** 3 + 1.70158 * (k - 1) ** 2); // ease out, with a little overshoot
      const alpha = age < 1.4 ? 1 : 1 - (age - 1.4) / 0.4;
      c.save();
      c.globalAlpha = Math.max(0, alpha);
      c.translate(this.w / 2, this.h * 0.36 - age * 6);
      c.scale(scale, scale);
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.font = `800 ${this.narrow ? 30 : 42}px Unbounded, ${SANS}`;
      c.lineJoin = "round";
      c.lineWidth = 10;
      c.strokeStyle = "#fff";
      c.strokeText(b.text, 0, 0);
      c.fillStyle = b.color;
      c.fillText(b.text, 0, 0);
      if (b.sub) {
        c.font = `600 ${this.narrow ? 13 : 15}px ${SANS}`;
        c.lineWidth = 6;
        c.strokeText(b.sub, 0, this.narrow ? 30 : 38);
        c.fillStyle = this.theme.ink;
        c.fillText(b.sub, 0, this.narrow ? 30 : 38);
      }
      c.restore();
    }
  }

  /**
   * The moment the price reaches a gate: a green ring if it threads, and sparks
   * if the gate is yours. It judges with the price the keeper recorded on chain
   * for that second, the same number the program scores with (lo <= p <= hi),
   * so the board never celebrates a gate the program will call a miss.
   */
  private passCheck(r: RoundView, g: Gate, now: number, mine: boolean) {
    const at = r.start + g.tick;
    if (now < at || now - at > 5) return;
    const key = `${r.roundId}:${g.tick}:${g.user}:${g.lo}:${g.hi}`;
    if (this.seen.has(key)) return;
    const p = r.prices[g.tick];
    if (p === null || p === undefined) return; // not recorded yet
    if (this.seen.size > 2000) this.seen.clear();
    this.seen.add(key);
    const th = this.theme;
    if (p < g.lo || p > g.hi) {
      if (!mine) return;
      // how far outside, against the gate's own width: within half a width is a near miss
      const off = p < g.lo ? g.lo - p : p - g.hi;
      const near = off <= (g.hi - g.lo) * 0.5;
      const cents = Math.max(0.01, off / PRICE_UNIT);
      this.floats.push(
        near
          ? { t: at, p, at: now, text: "So close", sub: `$${cents.toFixed(2)} off`, color: "#e07b00" }
          : { t: at, p, at: now, text: "Miss", color: th.muted, size: 13 },
      );
      this.onEvent({ kind: "miss", near });
      return;
    }
    this.rings.push({ t: at, p, at: now, mine });
    if (!mine) {
      this.onEvent({ kind: "crowd" });
      return;
    }
    const combo = (this.combos.get(r.roundId) ?? 0) + 1;
    this.combos.set(r.roundId, combo);
    if (this.combos.size > 50) this.combos.delete(this.combos.keys().next().value!);
    const queen = g.chanceBps <= this.cfg.rules.queenMaxBps;
    const colors = [SOL_PURPLE, SOL_GREEN, "#ffc531"];
    const n = queen ? 60 : 26 + combo * 8;
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n + Math.random() * 0.3;
      const v = 60 + Math.random() * (queen ? 220 : 110);
      this.sparks.push({ t: at, p, at: now, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 40, color: colors[i % 3] });
    }
    this.floats.push({ t: at, p, at: now, text: "Threaded", color: th.win });
    if (queen) {
      this.banner("QUEEN!", `${(g.chanceBps / 100).toFixed(1)}% gate threaded · jackpot share`, "#e8a400");
      this.burstConfetti();
      this.boom(9);
    } else if (combo >= 2) {
      this.banner(combo === 2 ? "Double!" : combo === 3 ? "Triple!" : `${combo}× combo!`, `${combo} gates threaded this round`, SOL_PURPLE);
      this.boom(3 + combo);
    } else this.boom(2);
    this.onEvent({ kind: "thread", queen, combo });
  }

  private drawEffects(now: number) {
    const c = this.ctx;
    const th = this.theme;
    this.rings = this.rings.filter((r) => now - r.at < 0.9);
    for (const r of this.rings) {
      const age = (now - r.at) / 0.9;
      c.globalAlpha = 1 - age;
      c.strokeStyle = r.tap ? th.accent : th.win;
      c.lineWidth = r.mine ? 2.5 : 1.5;
      c.beginPath();
      c.arc(this.xAt(r.t), this.yAt(r.p), (r.mine ? 8 : 5) + age * (r.mine ? 34 : 16), 0, Math.PI * 2);
      c.stroke();
    }
    this.sparks = this.sparks.filter((s) => now - s.at < 1);
    for (const s of this.sparks) {
      const age = now - s.at;
      c.globalAlpha = Math.max(0, 1 - age);
      c.fillStyle = s.color;
      const x = this.xAt(s.t) + s.vx * age;
      const y = this.yAt(s.p) + s.vy * age + 160 * age * age;
      c.beginPath();
      c.arc(x, y, 3 * (1 - age * 0.5), 0, Math.PI * 2);
      c.fill();
    }
    this.floats = this.floats.filter((f) => now - f.at < 1.6);
    for (const f of this.floats) {
      const age = (now - f.at) / 1.6;
      c.globalAlpha = age < 0.7 ? 1 : 1 - (age - 0.7) / 0.3;
      const pop = 1 + Math.max(0, 0.35 - age * 3);
      const size = (f.size ?? 16) * pop;
      c.font = `700 ${size}px ${SANS}`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      const fx = this.xAt(f.t);
      const fy = this.yAt(f.p) - 44 - age * 34;
      c.lineWidth = 5;
      c.lineJoin = "round";
      c.strokeStyle = "#fff";
      c.strokeText(f.text, fx, fy);
      c.fillStyle = f.color ?? th.win;
      c.fillText(f.text, fx, fy);
      if (f.sub) {
        c.font = `500 12px ${MONO}`;
        c.strokeText(f.sub, fx, fy + 17);
        c.fillStyle = th.muted;
        c.fillText(f.sub, fx, fy + 17);
      }
    }
    const nowMs = performance.now();
    this.confetti = this.confetti.filter((p) => nowMs - p.at < 2200);
    for (const p of this.confetti) {
      const age = (nowMs - p.at) / 1000;
      const x = p.x + p.vx * age;
      const y = p.y + p.vy * age + 520 * age * age;
      c.globalAlpha = Math.max(0, 1 - age / 2.2);
      c.save();
      c.translate(x, y);
      c.rotate(p.r + p.vr * age);
      c.fillStyle = p.color;
      c.fillRect(-4, -2.5, 8, 5);
      c.restore();
    }
    c.globalAlpha = 1;
  }

  /** On a mouse, a faint gate follows the pointer over open rounds with its chance, before any click. */
  private drawHover(now: number) {
    const h = this.hover;
    const s = this.state;
    if (!h || !s || this.drag || this.draft) return;
    const t = this.tAt(h.x);
    const round = this.roundAt(t);
    if (!round || now >= round.start - this.cfg.lockSecs) return;
    const tick = Math.max(1, Math.min(this.cfg.roundSecs, Math.round(t - round.start)));
    const secs = round.start + tick - now;
    const half = sigmaOver(s.price, secs, this.vol()) * 0.6;
    const centre = this.pAt(h.y);
    const lo = Math.round(centre - half);
    const hi = Math.round(centre + half);
    const x = this.xAt(round.start + tick);
    this.gateShape(x, lo, hi, "draft", 0.55);
    const chance = chanceBps(s.price, lo, hi, secs, this.vol()) / 100;
    const text = this.canPlay ? `${chance < 10 ? chance.toFixed(1) : Math.round(chance)}% · press and drag` : "Join to place a gate here";
    this.tag(x, this.yAt(hi) - 32, text, "ink", "center");
  }

  private drawRows() {
    const c = this.ctx;
    const th = this.theme;
    const spanP = this.h / this.ppu;
    const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5].map((d) => d * PRICE_UNIT);
    const step = steps.find((st) => st * this.ppu >= 28) ?? steps[steps.length - 1];
    const first = Math.floor(this.pAt(this.h) / step) * step;
    c.font = `400 11px ${MONO}`;
    c.textAlign = "right";
    c.textBaseline = "middle";
    for (let p = first; p < first + spanP + step; p += step) {
      const y = Math.round(this.yAt(p)) + 0.5;
      c.strokeStyle = th.hair;
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(0, y);
      c.lineTo(this.w, y);
      c.stroke();
      if (y - 8 < 44) continue;
      c.fillStyle = th.faint;
      c.fillText(fmtPrice(p, step), this.w - 8, y - 8);
    }
  }

  private drawRound(r: RoundView, now: number) {
    const c = this.ctx;
    const th = this.theme;
    const x0 = this.xAt(r.start);
    const x1 = this.xAt(r.start + this.cfg.roundSecs);
    if (x1 < -20 || x0 > this.w + 20 || r.phase === "idle") return;
    const lock = r.start - this.cfg.lockSecs;
    const taking = r.phase === "open" && now < lock;
    const live = r.phase === "open" && now >= r.start;
    const top = 6;

    c.save();
    // the round's panel: lilac while it plays, outlined and open while it takes gates
    roundRect(c, x0 + 2, top, x1 - x0 - 4, this.h - top - 6, 12);
    if (live) {
      c.fillStyle = th.accentSoft;
      c.fill();
      c.strokeStyle = th.accent;
      c.globalAlpha = 0.25;
      c.lineWidth = 1;
      c.stroke();
    } else if (taking) {
      c.fillStyle = th.card;
      c.globalAlpha = 0.7;
      c.fill();
      c.globalAlpha = 0.55;
      c.strokeStyle = th.accent;
      c.setLineDash([4, 4]);
      c.lineWidth = 1.25;
      c.stroke();
      c.setLineDash([]);
    } else {
      c.strokeStyle = th.line;
      c.lineWidth = 1;
      c.stroke();
    }
    c.globalAlpha = 1;
    if (r.rush) {
      // rush rounds carry a thin Solana stripe along the top
      const g = c.createLinearGradient(x0, 0, x1, 0);
      g.addColorStop(0, SOL_PURPLE);
      g.addColorStop(1, SOL_GREEN);
      c.fillStyle = g;
      roundRect(c, x0 + 14, top, x1 - x0 - 28, 3, 1.5);
      c.fill();
    }

    // labels, kept inside their own round
    c.beginPath();
    c.rect(x0 + 2, 0, x1 - x0 - 4, 40);
    c.clip();
    c.textBaseline = "middle";
    const left = Math.max(x0 + 12, 8);
    const n = this.narrow;
    let label: string;
    if (r.phase === "void") label = n ? "Void" : r.held ? "Void · prices disagreed" : "Void · refunding";
    else if (live && r.held) label = n ? "Held" : "Held · prices disagree";
    else if (r.phase === "scoring" || r.phase === "paying")
      label = r.threaded ? (n ? "Paying" : `Paying ${r.threaded} gate${r.threaded === 1 ? "" : "s"}`) : "Scoring";
    else if (live && now >= r.start + this.cfg.roundSecs) label = "Scoring";
    else if (live) label = `Live · ${Math.max(0, Math.ceil(r.start + this.cfg.roundSecs - now))}s`;
    else if (taking) label = `${r.rush ? "Rush" : "Open"} · ${Math.ceil(lock - now)}s`;
    else label = n ? "Locked" : `Locked · starts ${Math.ceil(r.start - now)}s`;
    c.font = `600 12px ${SANS}`;
    c.textAlign = "left";
    c.fillStyle = live || (taking && r.rush) ? th.accent : taking ? th.ink : th.muted;
    c.fillText(label, left, 23);
    const w = c.measureText(label).width;
    c.font = `400 11px ${MONO}`;
    c.fillStyle = th.muted;
    c.textAlign = "right";
    const extra = n ? `$${(r.pot / 1e6).toFixed(2)}` : `$${(r.pot / 1e6).toFixed(2)} · ${r.players} in`;
    if (left + w + 12 + c.measureText(extra).width < x1 - 12) c.fillText(extra, x1 - 12, 23);
    c.restore();
  }

  private drawPriceLine(now: number, ts: number) {
    const c = this.ctx;
    const th = this.theme;
    const pts = this.history.filter((h) => h.t >= now - this.span.past - 2);
    if (pts.length < 2) return;
    // now line
    c.strokeStyle = th.ink;
    c.globalAlpha = 0.5;
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(Math.round(this.nowX) + 0.5, 40);
    c.lineTo(Math.round(this.nowX) + 0.5, this.h - 6);
    c.stroke();
    c.globalAlpha = 1;

    const last = pts[pts.length - 1];
    const hx = this.nowX;
    const hy = this.yAt(last.p);
    const trace = () => {
      c.beginPath();
      pts.forEach((h, i) => (i ? c.lineTo(this.xAt(h.t), this.yAt(h.p)) : c.moveTo(this.xAt(h.t), this.yAt(h.p))));
      c.lineTo(hx, hy);
    };
    // soft purple wash under the line
    trace();
    c.lineTo(hx, this.h);
    c.lineTo(this.xAt(pts[0].t), this.h);
    c.closePath();
    const wash = c.createLinearGradient(0, hy - 80, 0, this.h);
    wash.addColorStop(0, "rgba(153, 69, 255, 0.13)");
    wash.addColorStop(0.7, "rgba(153, 69, 255, 0)");
    c.fillStyle = wash;
    c.fill();

    trace();
    c.strokeStyle = th.ink;
    c.lineWidth = 2.2;
    c.lineJoin = "round";
    c.stroke();

    // the head: the bee, flying the price, tilted with its climb or dive
    const prev = pts[Math.max(0, pts.length - 5)];
    const want = Math.max(-0.6, Math.min(0.6, Math.atan2(hy - this.yAt(prev.p), Math.max(8, hx - this.xAt(prev.t)))));
    this.tilt += (want - this.tilt) * 0.12;
    this.bee(hx, hy, this.tilt, ts);

    // price tag
    const label = fmtPrice(last.p, 0.01 * PRICE_UNIT);
    c.font = `500 12px ${MONO}`;
    const tw = c.measureText(label).width + 14;
    // to the left of the bee, so it never hides the gates coming up
    const tx = Math.max(4, hx - tw - 22);
    c.fillStyle = th.ink;
    roundRect(c, tx, hy - 12, tw, 24, 6);
    c.fill();
    c.fillStyle = "#fff";
    c.textAlign = "left";
    c.textBaseline = "middle";
    c.fillText(label, tx + 7, hy + 0.5);
  }

  /** The SWARM bee: honey body, ink stripes, flapping wings, facing forward in time. */
  private bee(x: number, y: number, tilt: number, ts: number) {
    const c = this.ctx;
    const th = this.theme;
    c.save();
    c.translate(x, y + Math.sin(ts / 220) * 1.2);
    c.rotate(tilt);
    // soft Solana-green glow under it
    c.globalAlpha = 0.2;
    c.fillStyle = th.mint;
    c.beginPath();
    c.arc(0, 0, 16, 0, Math.PI * 2);
    c.fill();
    c.globalAlpha = 1;
    // wings, beating
    const flap = 0.55 + 0.45 * Math.abs(Math.sin(ts / 45));
    c.lineWidth = 1.2;
    c.strokeStyle = th.ink;
    for (const [wx, rot] of [[-3, -0.5], [2, -0.15]] as const) {
      c.save();
      c.translate(wx, -6);
      c.rotate(rot);
      c.scale(1, flap);
      c.beginPath();
      c.ellipse(0, -6, 4.5, 7, 0, 0, Math.PI * 2);
      c.fillStyle = "rgba(255, 255, 255, 0.9)";
      c.fill();
      c.stroke();
      c.restore();
    }
    // stinger
    c.beginPath();
    c.moveTo(-10, -1.6);
    c.lineTo(-15, 0);
    c.lineTo(-10, 1.6);
    c.closePath();
    c.fillStyle = th.ink;
    c.fill();
    // body with two stripes
    c.beginPath();
    c.ellipse(0, 0, 11, 7.5, 0, 0, Math.PI * 2);
    c.fillStyle = "#ffc531";
    c.fill();
    c.save();
    c.clip();
    c.fillStyle = th.ink;
    c.fillRect(-5.5, -8, 3, 16);
    c.fillRect(0.5, -8, 3, 16);
    c.restore();
    c.lineWidth = 1.6;
    c.stroke();
    // head and eye
    c.beginPath();
    c.arc(10.5, -0.5, 4.8, 0, Math.PI * 2);
    c.fillStyle = th.ink;
    c.fill();
    c.beginPath();
    c.arc(12, -1.8, 1.4, 0, Math.PI * 2);
    c.fillStyle = "#fff";
    c.fill();
    // antennae
    c.beginPath();
    c.moveTo(11, -5);
    c.quadraticCurveTo(12, -10, 15.5, -10.5);
    c.moveTo(9, -5);
    c.quadraticCurveTo(8.5, -10, 11, -12);
    c.lineWidth = 1.2;
    c.strokeStyle = th.ink;
    c.stroke();
    c.restore();
  }

  /** A gate: a rounded bar spanning its price gap. The player's own are in Solana colours. */
  private gateShape(x: number, lo: number, hi: number, kind: "crowd" | "mine" | "won" | "lost" | "draft" | "bad" | "pending", alpha = 1) {
    const c = this.ctx;
    const th = this.theme;
    const yHi = this.yAt(hi);
    const yLo = this.yAt(lo);
    const big = kind !== "crowd" && kind !== "won" && kind !== "lost";
    const bw = big ? 12 : 8;
    const h = Math.max(4, yLo - yHi);
    roundRect(c, x - bw / 2, yHi, bw, h, bw / 2);
    c.globalAlpha = alpha;
    if (kind === "mine" || kind === "pending") {
      const g = c.createLinearGradient(0, yHi, 0, yHi + h);
      g.addColorStop(0, SOL_PURPLE);
      g.addColorStop(1, SOL_GREEN);
      c.fillStyle = g;
      c.fill();
      if (kind === "pending") {
        c.setLineDash([3, 3]);
        c.strokeStyle = th.accent;
        c.lineWidth = 1.5;
        c.stroke();
        c.setLineDash([]);
      }
    } else if (kind === "draft" || kind === "bad") {
      c.fillStyle = kind === "bad" ? "rgba(214, 69, 61, 0.12)" : th.accentSoft;
      c.fill();
      c.setLineDash([3, 3]);
      c.strokeStyle = kind === "bad" ? th.lose : th.accent;
      c.lineWidth = 1.5;
      c.stroke();
      c.setLineDash([]);
    } else {
      c.fillStyle = kind === "won" ? th.win : kind === "lost" ? th.faint : th.crowd;
      c.fill();
    }
    c.globalAlpha = 1;
  }

  /** A soft halo around one of your gates. */
  private glow(x: number, lo: number, hi: number, color: string, alpha: number, spread: number) {
    const c = this.ctx;
    const yHi = this.yAt(hi);
    const h = Math.max(4, this.yAt(lo) - yHi);
    c.save();
    c.globalAlpha = alpha;
    c.fillStyle = color;
    roundRect(c, x - 6 - spread, yHi - spread, 12 + spread * 2, h + spread * 2, 6 + spread);
    c.fill();
    c.restore();
  }

  /** A small green tick over a gate the price threaded. */
  private tick(x: number, y: number) {
    const c = this.ctx;
    c.beginPath();
    c.arc(x, y, 7, 0, Math.PI * 2);
    c.fillStyle = this.theme.win;
    c.fill();
    c.beginPath();
    c.moveTo(x - 3, y);
    c.lineTo(x - 0.8, y + 2.3);
    c.lineTo(x + 3.4, y - 2.2);
    c.strokeStyle = "#fff";
    c.lineWidth = 1.7;
    c.lineCap = "round";
    c.stroke();
    c.lineCap = "butt";
  }

  private drawGates(r: RoundView, now: number) {
    const scored = r.phase === "scoring" || r.phase === "paying";
    const mine: Gate[] = [];
    for (const g of r.crowd) {
      if (!g.stake) continue;
      if (g.user === this.me) {
        mine.push(g);
        continue;
      }
      const x = this.xAt(r.start + g.tick);
      if (x < -20 || x > this.w + 20) continue;
      const passed = now >= r.start + g.tick;
      if (!scored) this.passCheck(r, g, now, false);
      if (scored) this.gateShape(x, g.lo, g.hi, g.threaded ? "won" : "lost", g.threaded ? 0.8 : 0.35);
      else this.gateShape(x, g.lo, g.hi, "crowd", passed ? 0.5 : 0.9);
    }
    // left to right, so a gate's tag can step aside for the one before it
    mine.sort((a, b) => a.tick - b.tick);
    let tagEnd = -Infinity;
    for (const g of mine) {
      const x = this.xAt(r.start + g.tick);
      const queen = g.chanceBps <= this.cfg.rules.queenMaxBps;
      if (!scored) this.passCheck(r, g, now, true);
      if (scored && !g.threaded) {
        this.gateShape(x, g.lo, g.hi, "mine", 0.3);
        continue;
      }
      const left = r.start + g.tick - now;
      const price = this.state?.price ?? 0;
      const onTarget = !scored && left > 0 && left < 25 && price >= g.lo && price <= g.hi;
      if (!scored && left > 0 && left <= 3) {
        // the last seconds: the gate breathes, faster as it nears
        const beat = 0.5 + 0.5 * Math.sin(now * Math.PI * (left < 1.5 ? 8 : 4));
        this.glow(x, g.lo, g.hi, onTarget ? this.theme.win : SOL_PURPLE, 0.25 + beat * 0.35, 6 + beat * 6);
      } else if (onTarget) this.glow(x, g.lo, g.hi, this.theme.win, 0.3, 6);
      this.gateShape(x, g.lo, g.hi, "mine");
      if (scored) this.tick(x, this.yAt(g.hi) - 12);
      else if (left > 0) {
        const pct = g.chanceBps / 100;
        const text = onTarget ? "On target" : `${queen ? "Queen" : "You"} · ${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
        if (x + 12 > tagEnd + 4) tagEnd = this.tag(x + 12, this.yAt(g.hi), text, onTarget ? "win" : queen ? "ink" : "accent", "right");
      }
    }
  }

  private drawPending(now: number) {
    this.pending = this.pending.filter((p) => now - p.at < 20);
    for (const p of this.pending) {
      const r = this.state?.rounds.find((x) => x.roundId === p.roundId);
      if (!r) continue;
      this.gateShape(this.xAt(r.start + p.tick), p.lo, p.hi, "pending", 0.5);
    }
  }

  private drawDraft(now: number) {
    const d = this.draft;
    const s = this.state;
    if (!d || !s) return;
    const r = s.rounds.find((x) => x.roundId === d.roundId);
    if (!r) return;
    const x = this.xAt(r.start + d.tick);
    this.gateShape(x, d.lo, d.hi, d.ok ? "draft" : "bad");
    const pct = d.chance / 100;
    const queen = d.ok && d.chance <= this.cfg.rules.queenMaxBps;
    const text = d.ok
      ? `${queen ? "Queen gate · " : ""}${pct < 10 ? pct.toFixed(1) : Math.round(pct)}% chance · ${d.longest ? "longest allowed" : `second ${d.tick}`}`
      : d.why;
    this.tag(x, this.yAt(d.hi) - 34, text, d.ok ? "accent" : "bad", "center");
    void now;
  }

  /** A small label pill; returns its right edge. */
  private tag(x: number, y: number, text: string, kind: "accent" | "ink" | "bad" | "win", align: "center" | "right"): number {
    const c = this.ctx;
    const th = this.theme;
    c.font = `600 12px ${SANS}`;
    const w = c.measureText(text).width + 16;
    const want = align === "center" ? x - w / 2 : x;
    const tx = Math.min(this.w - w - 4, Math.max(4, want));
    const ty = Math.max(40, y - 11);
    c.fillStyle = kind === "accent" ? th.accent : kind === "bad" ? th.lose : kind === "win" ? th.win : th.ink;
    roundRect(c, tx, ty, w, 22, 6);
    c.fill();
    c.fillStyle = "#fff";
    c.textAlign = "left";
    c.textBaseline = "middle";
    c.fillText(text, tx + 8, ty + 11.5);
    return tx + w;
  }
}

function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
}
