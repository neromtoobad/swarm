// The board: time runs left to right, SOL's price up and down. The live price
// line moves in from the left; the next rounds wait on the right. Press inside
// a round that's still open to drop a gate there, sized by the gap you picked
// (Wide, Medium or Tight). Slide before letting go to move it. Tap one of your
// gates to pull it out.
import type { Config, Gate, RoundView, State } from "./net.js";
import { chanceBps, sigmaOver } from "../../keeper/src/pricing.js";

export type Draft = { roundId: number; tick: number; lo: number; hi: number; chance: number; ok: boolean; why: string };
/** Gap sizes: the chance a gate has when centred on the price. Off-centre gates have less. */
export const GAPS = { wide: 4000, medium: 2000, tight: 800 } as const;
export type GapSize = keyof typeof GAPS;
// half-width of a centred gate in sigmas for each chance: Φ⁻¹((1 + p) / 2)
const Z: Record<GapSize, number> = { wide: 0.5244, medium: 0.2533, tight: 0.1004 };

export type Pending = { roundId: number; tick: number; lo: number; hi: number; at: number };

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
  private drag: { x: number; y: number; px: number; py: number; moved: boolean } | null = null;
  gap: GapSize = "medium";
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
  private rings: { t: number; p: number; at: number; mine: boolean }[] = [];
  private sparks: { t: number; p: number; at: number; vx: number; vy: number; color: string }[] = [];
  private floats: { t: number; p: number; at: number; text: string }[] = [];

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
    return this.narrow ? { past: 12, future: 62 } : { past: 24, future: 84 };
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
      this.onHint(t < this.now() ? "That moment has passed. Tap on the right, ahead of the price" : "Rounds open a little ahead. Tap one with a dashed outline");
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
    this.cv.setPointerCapture(e.pointerId);
    this.drag = { x, y, px: x, py: y, moved: false };
    this.updateDraft();
  }

  private move(e: PointerEvent) {
    if (!this.drag) {
      this.hover = e.pointerType === "mouse" ? this.local(e) : null;
      return;
    }
    const { x, y } = this.local(e);
    if (Math.hypot(x - this.drag.x, y - this.drag.y) > 6) this.drag.moved = true;
    this.drag.px = x;
    this.drag.py = y;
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
    d.px = x;
    d.py = y;
    this.updateDraft(d);
    const draft = this.draft;
    this.draft = null;
    if (draft?.ok) this.onPlace(draft);
    else if (draft) this.onHint(draft.why);
  }

  /** The gate a press at (x, y) would place: that round's second, centred on that price, sized by the picked gap. */
  private gateAt(x: number, y: number, now = this.now()): Draft | null {
    const s = this.state;
    if (!s) return null;
    const t = this.tAt(x);
    const round = this.roundAt(t);
    if (!round || now >= round.start - this.cfg.lockSecs) return null;
    const tick = Math.max(1, Math.min(this.cfg.roundSecs, Math.round(t - round.start)));
    const secs = round.start + tick - now;
    const half = Math.max(1, sigmaOver(s.price, secs, this.vol()) * Z[this.gap]);
    const centre = this.pAt(y);
    const lo = Math.round(centre - half);
    const hi = Math.round(centre + half);
    const chance = chanceBps(s.price, lo, hi, secs, this.vol());
    const reach = (s.price * this.cfg.rules.reachBps) / 10_000;
    let why = "";
    if (chance > this.cfg.rules.tooSafeBps) why = "Too safe: pick a tighter gap";
    else if (Math.abs(lo - s.price) > reach || Math.abs(hi - s.price) > reach) why = "Too far from the price";
    return { roundId: round.roundId, tick, lo, hi, chance, ok: !why, why };
  }

  private updateDraft(d = this.drag) {
    if (!d) return;
    this.draft = this.gateAt(d.px, d.py) ?? { roundId: -1, tick: 0, lo: 0, hi: 0, chance: 0, ok: false, why: "Let go inside an open round" };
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
    for (const r of s.rounds) this.drawGates(r, now);
    this.drawPending(now);
    this.drawHover(now);
    this.drawDraft(now);
    this.drawEffects(now);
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
    if (p < g.lo || p > g.hi) return;
    this.rings.push({ t: at, p, at: now, mine });
    if (!mine) return;
    const colors = [SOL_PURPLE, SOL_GREEN, "#ffc531"];
    for (let i = 0; i < 26; i++) {
      const a = (Math.PI * 2 * i) / 26 + Math.random() * 0.3;
      const v = 60 + Math.random() * 110;
      this.sparks.push({ t: at, p, at: now, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 40, color: colors[i % 3] });
    }
    this.floats.push({ t: at, p, at: now, text: "Threaded" });
  }

  private drawEffects(now: number) {
    const c = this.ctx;
    const th = this.theme;
    this.rings = this.rings.filter((r) => now - r.at < 0.9);
    for (const r of this.rings) {
      const age = (now - r.at) / 0.9;
      c.globalAlpha = 1 - age;
      c.strokeStyle = th.win;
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
      c.font = `700 16px ${SANS}`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      const fx = this.xAt(f.t);
      const fy = this.yAt(f.p) - 44 - age * 34;
      c.lineWidth = 5;
      c.lineJoin = "round";
      c.strokeStyle = "#fff";
      c.strokeText(f.text, fx, fy);
      c.fillStyle = th.win;
      c.fillText(f.text, fx, fy);
    }
    c.globalAlpha = 1;
  }

  /** On a mouse, a faint gate follows the pointer over open rounds with its chance, before any click. */
  private drawHover(now: number) {
    const h = this.hover;
    if (!h || this.drag || this.draft) return;
    const g = this.gateAt(h.x, h.y, now);
    if (!g) return;
    const r = this.state!.rounds.find((x) => x.roundId === g.roundId)!;
    const x = this.xAt(r.start + g.tick);
    this.gateShape(x, g.lo, g.hi, g.ok ? "draft" : "bad", 0.55);
    const pct = g.chance / 100;
    const text = !this.canPlay ? "Join to place a gate here" : g.ok ? `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}% · click to place` : g.why;
    this.tag(x, this.yAt(g.hi) - 32, text, g.ok || !this.canPlay ? "ink" : "bad", "center");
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
    if (r.phase === "void") label = n ? "Void" : "Void · refunding";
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
    for (const g of mine) {
      const x = this.xAt(r.start + g.tick);
      const queen = g.chanceBps <= this.cfg.rules.queenMaxBps;
      if (!scored) this.passCheck(r, g, now, true);
      if (scored && !g.threaded) {
        this.gateShape(x, g.lo, g.hi, "mine", 0.3);
        continue;
      }
      this.gateShape(x, g.lo, g.hi, "mine");
      if (scored) this.tick(x, this.yAt(g.hi) - 12);
      else if (now < r.start + g.tick) {
        const pct = g.chanceBps / 100;
        this.tag(x + 12, this.yAt(g.hi), `${queen ? "Queen" : "You"} · ${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`, queen ? "ink" : "accent", "right");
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
    const text = d.ok ? `${queen ? "Queen gate · " : ""}${pct < 10 ? pct.toFixed(1) : Math.round(pct)}% chance · second ${d.tick}` : d.why;
    this.tag(x, this.yAt(d.hi) - 34, text, d.ok ? "accent" : "bad", "center");
    void now;
  }

  private tag(x: number, y: number, text: string, kind: "accent" | "ink" | "bad", align: "center" | "right") {
    const c = this.ctx;
    const th = this.theme;
    c.font = `600 12px ${SANS}`;
    const w = c.measureText(text).width + 16;
    const want = align === "center" ? x - w / 2 : x;
    const tx = Math.min(this.w - w - 4, Math.max(4, want));
    const ty = Math.max(40, y - 11);
    c.fillStyle = kind === "accent" ? th.accent : kind === "bad" ? th.lose : th.ink;
    roundRect(c, tx, ty, w, 22, 6);
    c.fill();
    c.fillStyle = "#fff";
    c.textAlign = "left";
    c.textBaseline = "middle";
    c.fillText(text, tx + 8, ty + 11.5);
  }
}

function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
}
