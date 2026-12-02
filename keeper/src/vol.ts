// Realised volatility from the rollup's own SOL/USD feed, posted to the ledger
// so gate chances follow the market. The program caps each update to a 25%
// move and the range 6%–250% a year, so one bad sample can't swing prices.
import type { Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { send } from "./chain.js";
import { SECS_PER_YEAR, VOL_CEIL_BPS, VOL_FLOOR_BPS } from "./pricing.js";
import type { Snapshot } from "./snapshot.js";

/** Ten minutes of one-second samples. */
const WINDOW = 600;
/** Below this many samples we post the starting guess. */
const MIN_SAMPLES = 60;
const START_BPS = 6_000;

export class Vol {
  private samples: { t: number; p: number }[] = [];
  lastPosted = 0;
  lastPostedAt = 0;

  constructor(
    private er: Connection,
    private program: Program,
    private keeper: Keypair,
    private arena: PublicKey,
    private ledger: PublicKey,
    private snap: Snapshot,
  ) {}

  /** Takes the latest price from the snapshot, once per second. */
  sample(): void {
    const { price, priceAt } = this.snap;
    if (!price) return;
    const last = this.samples[this.samples.length - 1];
    if (last && priceAt - last.t < 0.9) return;
    this.samples.push({ t: priceAt, p: price });
    if (this.samples.length > WINDOW) this.samples.shift();
  }

  /** Annualised volatility in basis points, from per-second log returns. */
  estimate(): number {
    if (this.samples.length < MIN_SAMPLES) return START_BPS;
    const r: number[] = [];
    for (let i = 1; i < this.samples.length; i++) {
      const a = this.samples[i - 1];
      const b = this.samples[i];
      const dt = b.t - a.t;
      if (dt <= 0 || dt > 5) continue;
      r.push(Math.log(b.p / a.p) / Math.sqrt(dt));
    }
    if (r.length < MIN_SAMPLES / 2) return START_BPS;
    const mean = r.reduce((s, x) => s + x, 0) / r.length;
    const varPerSec = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1);
    const bps = Math.round(Math.sqrt(varPerSec * SECS_PER_YEAR) * 10_000);
    return Math.min(VOL_CEIL_BPS, Math.max(VOL_FLOOR_BPS, bps));
  }

  async post(): Promise<void> {
    const volBps = this.estimate();
    const ix = await this.program.methods
      .postVol(volBps)
      .accountsPartial({ keeper: this.keeper.publicKey, arena: this.arena, ledger: this.ledger })
      .instruction();
    await send(this.er, new Transaction().add(ix), this.keeper);
    this.lastPosted = volBps;
    this.lastPostedAt = Date.now();
  }
}
