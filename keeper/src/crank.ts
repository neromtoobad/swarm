// The keeper's round work on the rollup: open the next rounds, record the
// price every second of a live round, then score, pay or refund it.
//
// While Phoenix's SOL price and the oracle disagree (`guard`, see phoenix.ts)
// the keeper records nothing in live rounds, so they void and refund.
//
// Only `record` and `post_vol` need the keeper's key. Opening, voiding a missed
// second, scoring, paying and refunding are open to anyone, so a second keeper
// (or a player) can finish rounds if this one stops.
import type { Program } from "@coral-xyz/anchor";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { RING, send } from "./chain.js";
import { isRecorded, type Round, type Snapshot } from "./snapshot.js";

const { BN } = anchor;
/** Players per score / pay / refund transaction. */
const BATCH = 12;
/** The program voids a second recorded later than this. */
const RECORD_GRACE_SECS = 2;

export type RoundSummary = {
  roundId: number;
  pot: number;
  players: number;
  gates: number;
  threaded: number;
  winnersPool: number;
  queensPool: number;
  closing: number;
  void: boolean;
  /** Why a void round was voided. */
  reason?: "missed second" | "price check";
  at: string;
};

export class Crank {
  private busy = new Set<string>();
  readonly history: RoundSummary[] = [];
  lastRecordAt = 0;
  errors = 0;
  /** Called with each confirmed pay transaction and the players it paid (read just before). */
  onPaid: ((sig: string, r: Round, players: Snapshot["players"]) => Promise<void>) | null = null;
  /** True while the price check says not to record (Phoenix and the oracle disagree). */
  guard: (() => boolean) | null = null;
  /** Live rounds the keeper stopped recording because of the price check. Once held, a round stays held and voids. */
  readonly held = new Set<number>();

  constructor(
    private er: Connection,
    private program: Program,
    private keeper: Keypair,
    private arena: PublicKey,
    private ledger: PublicKey,
    private feed: PublicKey,
    private roundSecs: number,
    private lockSecs: number,
    private snap: Snapshot,
    private log: (...a: unknown[]) => void,
  ) {}

  private startOf = (id: number) => id * this.roundSecs;

  /**
   * Runs `job` unless the same job is still in flight, then holds the key for
   * `coolMs` so the next pass sees the new state before trying again.
   */
  private once(key: string, job: () => Promise<unknown>, coolMs = 800) {
    if (this.busy.has(key)) return;
    this.busy.add(key);
    job()
      .catch((e) => {
        this.errors++;
        this.log(key, String(e).slice(0, 240));
      })
      .finally(() => setTimeout(() => this.busy.delete(key), coolMs));
  }

  private tx = (ix: Promise<anchor.web3.TransactionInstruction>) =>
    ix.then((i) => send(this.er, new anchor.web3.Transaction().add(i), this.keeper));

  /** One pass over the ring. Called several times a second. */
  tick(): void {
    const now = this.snap.now();
    for (const r of this.snap.rounds) {
      if (r.phase === "open") this.live(r, now);
      else if (r.phase === "scoring") this.settle(r, "score", ["placed"]);
      else if (r.phase === "paying") this.settle(r, "pay", ["scored"]);
      else if (r.phase === "void") this.settle(r, "refund", ["placed", "scored"]);
    }
    this.openAhead(now);
  }

  private live(r: Round, now: number) {
    const start = this.startOf(r.roundId);
    if (now < start + 1) return;
    const missed = Array.from({ length: this.roundSecs }, (_, i) => i + 1).find(
      (k) => !isRecorded(r, k) && now > start + k + RECORD_GRACE_SECS + 1,
    );
    if (missed) {
      const why = this.held.has(r.roundId) ? "the price check held it" : `second ${missed} missed`;
      // record would void it too, but void_missed works without the keeper's key
      this.once(`void ${r.roundId}`, () =>
        this.tx(
          this.program.methods
            .voidMissed(new BN(r.roundId))
            .accountsPartial({ signer: this.keeper.publicKey, arena: this.arena, ledger: this.ledger, round: r.key })
            .instruction(),
        ).then(() => this.log(`round ${r.roundId} void: ${why}`)),
      );
      return;
    }
    if (this.held.has(r.roundId)) return;
    if (this.guard?.()) {
      this.held.add(r.roundId);
      for (const id of this.held) if (id < r.roundId - 20) this.held.delete(id);
      this.log(`round ${r.roundId}: Phoenix and the oracle disagree; not recording, so it voids and refunds`);
      return;
    }
    this.once(`record ${r.roundId}`, () =>
      this.tx(
        this.program.methods
          .record(new BN(r.roundId))
          .accountsPartial({ keeper: this.keeper.publicKey, arena: this.arena, ledger: this.ledger, round: r.key, priceFeed: this.feed })
          .instruction(),
      ).then(() => (this.lastRecordAt = Date.now())),
      150,
    );
  }

  private settle(r: Round, step: "score" | "pay" | "refund", stages: ("placed" | "scored")[]) {
    this.once(`${step} ${r.roundId}`, async () => {
      // the player list must be fresh: a stale one would skip someone
      await this.snap.refreshPlayers();
      const players = this.snap.playersIn(r.roundId, stages);
      if (step === "pay" && r.settled === 0) this.remember(r, false);
      if (step === "refund" && r.settled === 0) this.remember(r, true);
      const batches = players.length ? chunk(players, BATCH) : [[]];
      for (const batch of batches) {
        const ix = await this.program.methods[step](new BN(r.roundId))
          .accountsPartial({ signer: this.keeper.publicKey, arena: this.arena, ledger: this.ledger, round: r.key })
          .remainingAccounts(batch.map((p) => ({ pubkey: p.key, isSigner: false, isWritable: true })))
          .instruction();
        const sig = await send(this.er, new anchor.web3.Transaction().add(ix), this.keeper);
        if (step === "pay" && batch.length && this.onPaid) {
          this.onPaid(sig, r, batch).catch((e) => this.log("win cards", String(e).slice(0, 160)));
        }
      }
      this.log(`round ${r.roundId} ${step}: ${players.length} players`);
    });
  }

  private remember(r: Round, isVoid: boolean) {
    if (this.history.some((h) => h.roundId === r.roundId)) return;
    this.history.unshift({
      roundId: r.roundId,
      pot: r.pot,
      players: r.players,
      gates: r.gates,
      threaded: r.threaded,
      winnersPool: r.winnersPool,
      queensPool: r.queensPool,
      closing: r.prices[this.roundSecs] ?? 0,
      void: isVoid,
      ...(isVoid ? { reason: this.held.has(r.roundId) ? ("price check" as const) : ("missed second" as const) } : {}),
      at: new Date().toISOString(),
    });
    this.history.length = Math.min(this.history.length, 200);
  }

  /** Keeps every ring slot holding the next rounds that still take gates. */
  private openAhead(now: number) {
    const first = Math.floor(now / this.roundSecs) + 1;
    for (let id = first; id < first + RING; id++) {
      const start = this.startOf(id);
      if (start - this.lockSecs <= now + 0.5 || start > now + (RING - 1) * this.roundSecs - 0.5) continue;
      const r = this.snap.rounds.find((x) => x.slot === id % RING);
      if (!r || r.phase !== "idle" || r.roundId >= id) continue;
      this.once(`open ${id}`, () =>
        this.tx(this.program.methods.openRound(new BN(id)).accountsPartial({ signer: this.keeper.publicKey, arena: this.arena, round: r.key }).instruction()),
      );
    }
  }
}

function chunk<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}
