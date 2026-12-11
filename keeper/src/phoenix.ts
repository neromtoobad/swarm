// A second opinion on the SOL price: Phoenix's SOL-PERP mark price, streamed
// from Phoenix's public market feed (no key needed).
//
// The program records the rollup oracle's price; this only checks it. When
// the two stay more than `GAP_LIMIT_BPS` apart for `STRIKES` updates in a row,
// the keeper stops recording live rounds. The program then voids them through
// its existing missed-second rule and every stake is refunded in full. If
// Phoenix's feed is down or stale the check stands aside and rounds play on,
// so Phoenix can never void a round by going quiet.

export const PHOENIX_WS = process.env.SWARM_PHOENIX_WS || "wss://perp-api.phoenix.trade/v1/ws";
export const PHOENIX_TRADE_URL = "https://www.phoenix.trade/SOL";
/** How far apart the two prices may be before rounds stop: 1%. */
export const GAP_LIMIT_BPS = Number(process.env.SWARM_PHOENIX_GAP_BPS || 100);
/** Updates in a row past the limit before the check acts (Phoenix sends one a second). */
const STRIKES = 2;
/** A Phoenix price older than this is ignored. */
const FRESH_MS = 5_000;

export type PhoenixView = {
  mark: number | null; // USD
  ageMs: number | null;
  gapBps: number | null;
  limitBps: number;
  holding: boolean;
  trade: string;
};

export class Phoenix {
  mark: number | null = null;
  at = 0;
  private strikes = 0;
  private ws: WebSocket | null = null;
  private retryMs = 1_000;

  constructor(
    /** The rollup oracle's SOL price, 8 decimals (0 until known). */
    private oracle: () => number,
    private log: (...a: unknown[]) => void,
  ) {}

  start(): void {
    const ws = new WebSocket(PHOENIX_WS);
    this.ws = ws;
    ws.onopen = () => {
      this.retryMs = 1_000;
      ws.send(JSON.stringify({ type: "subscribe", subscription: { channel: "marketStatsV2", symbols: ["SOL"] } }));
    };
    ws.onmessage = (e) => {
      try {
        const m = JSON.parse(String(e.data));
        const sol = m.channel === "marketStatsV2" ? m.stats?.find((s: { symbol: string }) => s.symbol === "SOL") : null;
        if (sol && typeof sol.markPrice === "number" && sol.markPrice > 0) this.update(sol.markPrice);
      } catch {
        /* not a stats message */
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      setTimeout(() => this.start(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    };
    // Closing a socket that failed to connect fires "error" again, so close
    // once only; calling close() on every error recursed until the stack
    // overflowed and took the keeper down (Dec 11) when Phoenix's feed failed.
    let closing = false;
    ws.onerror = () => {
      if (closing) return;
      closing = true;
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    };
  }

  /** One Phoenix price update (from the stream; tests call it directly). */
  update(mark: number) {
    this.mark = mark;
    this.at = Date.now();
    const gap = this.gapBps();
    const was = this.strikes >= STRIKES;
    this.strikes = gap !== null && gap > GAP_LIMIT_BPS ? this.strikes + 1 : 0;
    const now = this.strikes >= STRIKES;
    if (now !== was) {
      this.log(now ? `Phoenix check: prices ${gap} bps apart (limit ${GAP_LIMIT_BPS}); holding live rounds` : "Phoenix check: prices agree again");
    }
  }

  private fresh(): boolean {
    return this.mark !== null && Date.now() - this.at < FRESH_MS;
  }

  /** Gap between Phoenix's mark and the oracle, in basis points of the oracle price. */
  gapBps(): number | null {
    const o = this.oracle() / 1e8;
    if (!this.fresh() || !(o > 0) || this.mark === null) return null;
    return Math.round((Math.abs(this.mark - o) / o) * 10_000);
  }

  /** True while the two prices disagree: the keeper must not record live rounds. */
  disagrees(): boolean {
    return this.fresh() && this.strikes >= STRIKES;
  }

  view(): PhoenixView {
    return {
      mark: this.fresh() ? this.mark : null,
      ageMs: this.mark !== null ? Date.now() - this.at : null,
      gapBps: this.gapBps(),
      limitBps: GAP_LIMIT_BPS,
      holding: this.disagrees(),
      trade: PHOENIX_TRADE_URL,
    };
  }
}
