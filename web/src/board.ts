// The board: time runs left to right, SOL's price up and down. The live price
// line moves in from the left; the next rounds wait on the right. Press inside
// a round that's still open to drop a gate at that second, drag up or down to
// size its gap, let go to place it. Tap one of your gates to pull it out.
import type { Config, Gate, RoundView, State } from "./net.js";
import { chanceBps, sigmaOver } from "../../keeper/src/pricing.js";

export type Draft = { roundId: number; tick: number; lo: number; hi: number; chance: number; ok: boolean; why: string };
export type Pending = { roundId: number; tick: number; lo: number; hi: number; at: number };

type Theme = Record<"bg" | "card" | "ink" | "muted" | "faint" | "line" | "hair" | "honey" | "honeyLt" | "honeyDeep" | "win" | "lose", string>;

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const readTheme = (): Theme => ({
  bg: css("--bg"),
  card: css("--card"),
  ink: css("--ink"),
  muted: css("--muted"),
  faint: css("--faint"),
  line: css("--line"),
  hair: css("--hair"),
  honey: css("--honey"),
  honeyLt: css("--honey-lt"),
  honeyDeep: css("--honey-deep"),
  win: css("--win"),
  lose: css("--lose"),
});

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
    cv.addEventListener("pointercancel", () => {
      this.drag = null;
      this.draft = null;
    });
    requestAnimationFrame((t) => this.frame(t));
  }

  now = () => Date.now() / 1000 + this.offset;

  push(state: State) {
    this.state = state;
    this.offset = state.now - Date.now() / 1000;
    if (this.history.length < 3) {
      // first load: draw the seconds the rollup already recorded, so the line has a past
      const seen = state.rounds
        .flatMap((r) => r.prices.map((p, k) => ({ t: r.start + k, p })))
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
    this.cv.setPointerCapture(e.pointerId);
    const tick = Math.max(1, Math.min(this.cfg.roundSecs, Math.round(t - round.start)));
    const secs = round.start + tick - this.now();
    const half = sigmaOver(this.state!.price, secs, this.vol()) * 0.6;
    this.drag = { x, y, roundId: round.roundId, tick, centre: this.pAt(y), half, moved: false };
    this.updateDraft();
  }

  private move(e: PointerEvent) {
    if (!this.drag) return;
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
    if (draft?.ok) this.onPlace(draft);
    else if (draft) this.onHint(draft.why);
  }

  private updateDraft(d = this.drag) {
    const s = this.state;
    if (!d || !s) return;
    const round = s.rounds.find((r) => r.roundId === d.roundId);
    if (!round) return;
    const lo = Math.round(d.centre - d.half);
    const hi = Math.round(d.centre + d.half);
    const secs = round.start + d.tick - this.now();
    const chance = chanceBps(s.price, lo, hi, secs, this.vol());
    const reach = (s.price * this.cfg.rules.reachBps) / 10_000;
    let why = "";
    if (chance > this.cfg.rules.tooSafeBps) why = "Too safe: make the gap narrower";
    else if (Math.abs(lo - s.price) > reach || Math.abs(hi - s.price) > reach) why = "Too far from the price";
    this.draft = { roundId: d.roundId, tick: d.tick, lo, hi, chance, ok: !why, why };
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
      c.font = "600 14px Nunito, system-ui, sans-serif";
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
    this.drawDraft(now);
  }

  private drawRows() {
    const c = this.ctx;
    const th = this.theme;
    const spanP = this.h / this.ppu;
    const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5].map((d) => d * PRICE_UNIT);
    const step = steps.find((st) => st * this.ppu >= 28) ?? steps[steps.length - 1];
    const first = Math.floor(this.pAt(this.h) / step) * step;
    c.font = "400 11px 'DM Mono', ui-monospace, monospace";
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
      if (y - 8 < 40) continue;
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

    c.save();
    if (r.rush) {
      c.fillStyle = th.honeyLt;
      c.globalAlpha = 0.22;
      c.fillRect(x0, 0, x1 - x0, this.h);
      c.globalAlpha = 1;
    }
    if (taking) {
      c.fillStyle = th.honey;
      c.globalAlpha = 0.06;
      c.fillRect(x0, 0, x1 - x0, this.h);
      c.globalAlpha = 1;
      c.setLineDash([5, 5]);
      c.strokeStyle = th.honeyDeep;
    } else {
      c.strokeStyle = th.line;
    }
    c.lineWidth = 1.5;
    c.strokeRect(Math.round(x0) + 0.5, 30.5, Math.round(x1 - x0), this.h - 31);
    c.setLineDash([]);

    // label, kept inside its own round
    c.beginPath();
    c.rect(x0 + 2, 0, x1 - x0 - 4, 30);
    c.clip();
    c.font = "700 12px Nunito, system-ui, sans-serif";
    c.textAlign = "left";
    c.textBaseline = "middle";
    const left = Math.max(x0 + 8, 8);
    const n = this.narrow;
    let label: string;
    if (r.phase === "void") label = n ? "Void" : "Void: refunding";
    else if (r.phase === "scoring" || r.phase === "paying")
      label = r.threaded ? (n ? "Paying" : `Paying ${r.threaded} gate${r.threaded === 1 ? "" : "s"}`) : "Scoring";
    else if (live && now >= r.start + this.cfg.roundSecs) label = "Scoring";
    else if (live) label = "Live";
    else if (taking) label = n ? `Open · ${Math.ceil(lock - now)}s` : `Open · locks in ${Math.ceil(lock - now)}s`;
    else label = n ? "Locked" : `Locked · starts in ${Math.ceil(r.start - now)}s`;
    c.fillStyle = taking ? th.ink : th.muted;
    c.fillText(label, left, 16);
    const w = c.measureText(label).width;
    c.font = "400 11px 'DM Mono', ui-monospace, monospace";
    c.fillStyle = th.muted;
    const extra = `${r.rush ? "honey rush · " : ""}pot $${(r.pot / 1e6).toFixed(2)} · ${r.players} in`;
    if (!n && left + w + 10 + c.measureText(extra).width < x1 - 4) c.fillText(extra, left + w + 10, 16);
    c.restore();
  }

  private drawPriceLine(now: number, ts: number) {
    const c = this.ctx;
    const th = this.theme;
    const pts = this.history.filter((h) => h.t >= now - this.span.past - 2);
    if (pts.length < 2) return;
    // now line
    c.strokeStyle = th.ink;
    c.globalAlpha = 0.15;
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(Math.round(this.nowX) + 0.5, 30);
    c.lineTo(Math.round(this.nowX) + 0.5, this.h);
    c.stroke();
    c.globalAlpha = 1;

    c.strokeStyle = th.ink;
    c.lineWidth = 2.5;
    c.lineJoin = "round";
    c.beginPath();
    pts.forEach((h, i) => (i ? c.lineTo(this.xAt(h.t), this.yAt(h.p)) : c.moveTo(this.xAt(h.t), this.yAt(h.p))));
    const last = pts[pts.length - 1];
    const hx = this.nowX;
    const hy = this.yAt(last.p);
    c.lineTo(hx, hy);
    c.stroke();

    // the bee: a honey hex at the head of the line
    const r = 9 + Math.sin(ts / 180) * 0.6;
    hex(c, hx, hy, r);
    c.fillStyle = th.honey;
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = th.ink;
    c.stroke();

    // price tag
    const label = fmtPrice(last.p, 0.01 * PRICE_UNIT);
    c.font = "500 12px 'DM Mono', ui-monospace, monospace";
    const tw = c.measureText(label).width + 12;
    const tx = Math.max(4, hx - tw - 14);
    c.fillStyle = th.ink;
    roundRect(c, tx, hy - 11, tw, 22, 6);
    c.fill();
    c.fillStyle = th.honeyLt;
    c.textAlign = "left";
    c.textBaseline = "middle";
    c.fillText(label, tx + 6, hy + 0.5);
  }

  /** A gate: the gap between two caps. Mine get an ink outline. */
  private gateShape(x: number, lo: number, hi: number, fill: string, stroke: string | null, alpha: number, thick = false) {
    const c = this.ctx;
    const yHi = this.yAt(hi);
    const yLo = this.yAt(lo);
    const bw = thick ? 12 : 8;
    const cap = thick ? 6 : 4;
    c.globalAlpha = alpha * (thick ? 0.35 : 0.22);
    c.fillStyle = fill;
    roundRect(c, x - bw / 2, yHi, bw, Math.max(2, yLo - yHi), 3);
    c.fill();
    c.globalAlpha = alpha;
    roundRect(c, x - bw / 2 - 2, yHi - cap, bw + 4, cap, 2);
    c.fill();
    if (stroke) {
      c.strokeStyle = stroke;
      c.lineWidth = 1.5;
      c.stroke();
    }
    roundRect(c, x - bw / 2 - 2, yLo, bw + 4, cap, 2);
    c.fill();
    if (stroke) {
      c.stroke();
      c.globalAlpha = alpha * 0.8;
      c.setLineDash([3, 3]);
      c.beginPath();
      c.moveTo(x - bw / 2, yHi);
      c.lineTo(x - bw / 2, yLo);
      c.moveTo(x + bw / 2, yHi);
      c.lineTo(x + bw / 2, yLo);
      c.stroke();
      c.setLineDash([]);
    }
    c.globalAlpha = 1;
  }

  private drawGates(r: RoundView, now: number) {
    const th = this.theme;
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
      const color = scored ? (g.threaded ? th.win : th.faint) : th.honeyDeep;
      this.gateShape(x, g.lo, g.hi, color, null, scored && !g.threaded ? 0.35 : passed ? 0.55 : 0.75);
    }
    for (const g of mine) {
      const x = this.xAt(r.start + g.tick);
      const color = scored ? (g.threaded ? th.win : th.faint) : th.honey;
      this.gateShape(x, g.lo, g.hi, color, th.ink, 1, true);
      if (g.chanceBps <= this.cfg.rules.queenMaxBps) this.tag(x, this.yAt(g.hi) - 30, "queen");
    }
  }

  private drawPending(now: number) {
    this.pending = this.pending.filter((p) => now - p.at < 20);
    for (const p of this.pending) {
      const r = this.state?.rounds.find((x) => x.roundId === p.roundId);
      if (!r) continue;
      this.gateShape(this.xAt(r.start + p.tick), p.lo, p.hi, this.theme.honey, this.theme.ink, 0.5, true);
    }
  }

  private drawDraft(now: number) {
    const d = this.draft;
    const s = this.state;
    if (!d || !s) return;
    const r = s.rounds.find((x) => x.roundId === d.roundId);
    if (!r) return;
    const th = this.theme;
    const x = this.xAt(r.start + d.tick);
    this.gateShape(x, d.lo, d.hi, d.ok ? th.honey : th.lose, th.ink, 0.95, true);
    const pct = d.chance / 100;
    const text = d.ok ? `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}% chance · second ${d.tick}` : d.why;
    this.tag(x, this.yAt(d.hi) - 34, text, d.ok && d.chance <= this.cfg.rules.queenMaxBps ? "queen gate · " : "");
    void now;
  }

  private tag(x: number, y: number, text: string, prefix = "") {
    const c = this.ctx;
    const th = this.theme;
    const full = prefix + text;
    c.font = "700 12px Nunito, system-ui, sans-serif";
    const w = c.measureText(full).width + 14;
    const tx = Math.min(this.w - w - 4, Math.max(4, x - w / 2));
    const ty = Math.max(34, y - 12);
    c.fillStyle = th.ink;
    roundRect(c, tx, ty, w, 22, 7);
    c.fill();
    c.fillStyle = th.honeyLt;
    c.textAlign = "left";
    c.textBaseline = "middle";
    c.fillText(full, tx + 7, ty + 11.5);
  }
}

function hex(c: CanvasRenderingContext2D, x: number, y: number, r: number) {
  c.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i + Math.PI / 6;
    const px = x + r * Math.cos(a);
    const py = y + r * Math.sin(a);
    if (i) c.lineTo(px, py);
    else c.moveTo(px, py);
  }
  c.closePath();
}

function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
}
