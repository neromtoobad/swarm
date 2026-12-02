// Reads the arena's live accounts from the rollup and keeps the rollup clock.
import type { Program } from "@coral-xyz/anchor";
import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { FEED_PRICE_OFFSET, IDL, RING, roundPda, variant } from "./chain.js";

type BNish = { toNumber(): number; toString(): string };

export type Gate = { tick: number; lo: number; hi: number; stake: number; chanceBps: number; weight: number; threaded: boolean };
export type Hand = { roundId: number; stage: "empty" | "placed" | "scored"; gates: Gate[] };
export type Player = {
  key: PublicKey;
  user: PublicKey;
  hands: Hand[];
  streak: number;
  credit: number;
  record: { gates: number; threaded: number; staked: number; won: number; bestStreak: number };
};
export type Phase = "idle" | "open" | "scoring" | "paying" | "void";
export type Round = {
  key: PublicKey;
  slot: number;
  roundId: number;
  phase: Phase;
  pot: number;
  prices: number[];
  recorded: number;
  players: number;
  scored: number;
  settled: number;
  gates: number;
  threaded: number;
  winnersPool: number;
  queensPool: number;
  paidOut: number;
};
export type Totals = { gates: number; staked: number; paid: number; rounds: number; voided: number; biggestWin: number };
export type Ledger = {
  settings: { paused: boolean; keeper: PublicKey; minStake: number; maxStake: number; rakeBps: number; feeBps: number };
  jackpot: number;
  fees: number;
  volBps: number;
  volAt: number;
  totals: Totals;
};

const n = (v: BNish | number) => (typeof v === "number" ? v : Number(v.toString()));
const disc = (name: string) => Buffer.from((IDL.accounts ?? []).find((a) => a.name === name)!.discriminator);
const DISC = { Round: disc("Round"), Player: disc("Player"), Ledger: disc("Ledger") };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any;

const toGate = (g: Raw): Gate => ({
  tick: g.tick,
  lo: n(g.lo),
  hi: n(g.hi),
  stake: n(g.stake),
  chanceBps: g.chanceBps,
  weight: n(g.weight),
  threaded: g.threaded,
});

export function decodeRound(program: Program, key: PublicKey, data: Buffer): Round {
  const r: Raw = program.coder.accounts.decode("round", data);
  return {
    key,
    slot: r.slot,
    roundId: n(r.roundId),
    phase: variant(r.phase) as Phase,
    pot: n(r.pot),
    prices: r.prices.map(n),
    recorded: r.recorded,
    players: r.players,
    scored: r.scored,
    settled: r.settled,
    gates: r.gates,
    threaded: r.threaded,
    winnersPool: n(r.winnersPool),
    queensPool: n(r.queensPool),
    paidOut: n(r.paidOut),
  };
}

export function decodePlayer(program: Program, key: PublicKey, data: Buffer): Player {
  const p: Raw = program.coder.accounts.decode("player", data);
  return {
    key,
    user: p.user,
    hands: p.hands.map((h: Raw) => ({ roundId: n(h.roundId), stage: variant(h.stage), gates: h.gates.slice(0, h.count).map(toGate) })),
    streak: p.streak,
    credit: n(p.credit),
    record: {
      gates: n(p.record.gates),
      threaded: n(p.record.threaded),
      staked: n(p.record.staked),
      won: n(p.record.won),
      bestStreak: p.record.bestStreak,
    },
  };
}

export function decodeLedger(program: Program, data: Buffer): Ledger {
  const l: Raw = program.coder.accounts.decode("ledger", data);
  const s = l.settings;
  const t = l.totals;
  return {
    settings: { paused: s.paused, keeper: s.keeper, minStake: n(s.minStake), maxStake: n(s.maxStake), rakeBps: s.rakeBps, feeBps: s.feeBps },
    jackpot: n(l.jackpot),
    fees: n(l.fees),
    volBps: l.volBps,
    volAt: n(l.volAt),
    totals: { gates: n(t.gates), staked: n(t.staked), paid: n(t.paid), rounds: n(t.rounds), voided: n(t.voided), biggestWin: n(t.biggestWin) },
  };
}

export const isRecorded = (r: Round, k: number) => (r.recorded & (1 << k)) !== 0;

/** The arena's state on the rollup, refreshed by the keeper. */
export class Snapshot {
  rounds: Round[] = [];
  players: Player[] = [];
  ledger: Ledger | null = null;
  price = 0;
  priceAt = 0;
  /** the last two minutes of oracle prices, so a new visitor sees the line's past */
  trail: { t: number; p: number }[] = [];
  at = 0;
  playersAt = 0;
  private offset = 0; // rollup clock minus local clock, in seconds
  private readonly roundKeys: PublicKey[];

  constructor(
    private er: Connection,
    private program: Program,
    private arena: PublicKey,
    private ledgerKey: PublicKey,
    private feed: PublicKey,
  ) {
    this.roundKeys = Array.from({ length: RING }, (_, s) => roundPda(arena, s));
  }

  /** Rollup time in seconds, fractional. */
  now(): number {
    return Date.now() / 1000 + this.offset;
  }

  async syncClock(): Promise<void> {
    const info = await this.er.getAccountInfo(SYSVAR_CLOCK_PUBKEY);
    if (!info) return;
    const unix = Number(info.data.readBigInt64LE(32));
    // unix_timestamp is whole seconds: keep the offset that puts us inside that second
    const local = Date.now() / 1000;
    const off = unix + 0.5 - local;
    this.offset = Math.abs(off - this.offset) > 1 ? off : this.offset * 0.8 + off * 0.2;
  }

  /** Rounds, ledger and price: cheap, every tick. */
  async refresh(): Promise<void> {
    const infos = await this.er.getMultipleAccountsInfo([...this.roundKeys, this.ledgerKey, this.feed], "confirmed");
    const rounds: Round[] = [];
    infos.slice(0, RING).forEach((info, i) => info && rounds.push(decodeRound(this.program, this.roundKeys[i], info.data)));
    this.rounds = rounds;
    const l = infos[RING];
    if (l) this.ledger = decodeLedger(this.program, l.data);
    const f = infos[RING + 1];
    if (f) {
      this.price = Number(f.data.readBigInt64LE(FEED_PRICE_OFFSET));
      this.priceAt = this.now();
      const last = this.trail[this.trail.length - 1];
      if (!last || this.priceAt - last.t >= 0.5) this.trail.push({ t: this.priceAt, p: this.price });
      while (this.trail.length && this.trail[0].t < this.priceAt - 120) this.trail.shift();
    }
    this.at = Date.now();
  }

  /** Every player in the arena: a scan, so less often. */
  async refreshPlayers(): Promise<void> {
    const accounts = await this.er.getProgramAccounts(this.program.programId, {
      commitment: "confirmed",
      filters: [{ memcmp: { offset: 8, bytes: this.arena.toBase58() } }],
    });
    const players: Player[] = [];
    for (const { pubkey, account } of accounts) {
      if (account.data.subarray(0, 8).equals(DISC.Player)) players.push(decodePlayer(this.program, pubkey, account.data));
    }
    this.players = players;
    this.playersAt = Date.now();
  }

  round(roundId: number): Round | undefined {
    return this.rounds.find((r) => r.roundId === roundId);
  }

  /** Players holding a hand in `roundId` at one of `stages`. */
  playersIn(roundId: number, stages: Hand["stage"][]): Player[] {
    const slot = roundId % RING;
    return this.players.filter((p) => p.hands[slot]?.roundId === roundId && stages.includes(p.hands[slot].stage));
  }

  player(user: PublicKey): Player | undefined {
    return this.players.find((p) => p.user.equals(user));
  }
}
