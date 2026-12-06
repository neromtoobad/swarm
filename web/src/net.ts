// What the browser needs from the keeper API and the chain: config, live
// state, and the instructions a player signs (join, place, pull out, claim,
// session key). The keeper never signs a player's move.
import { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import type { Idl } from "@coral-xyz/anchor";
import { getAssociatedTokenAddressSync, createApproveInstruction } from "@solana/spl-token";
import { delegateSpl, withdrawSpl } from "@magicblock-labs/ephemeral-rollups-sdk";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import idlJson from "../../keeper/idl/swarm.json";

export type Config = {
  network: "devnet" | "mainnet";
  programId: string;
  base: string;
  er: string;
  validator: string;
  arena: string;
  ledger: string;
  vault: string;
  mint: string;
  decimals: number;
  feed: string;
  roundSecs: number;
  lockSecs: number;
  faucet: boolean;
  /** Sign in with X is set up on this keeper. */
  x?: boolean;
  rules: { tooSafeBps: number; handSafeBps?: number; queenMaxBps: number; reachBps: number; gatesPerPlayer: number; pullOutRefundBps: number; rushEvery: number };
};
export type Gate = { tick: number; lo: number; hi: number; stake: number; chanceBps: number; weight: number; threaded: boolean; user?: string; bot?: boolean };
export type RoundView = {
  roundId: number;
  slot: number;
  phase: "idle" | "open" | "scoring" | "paying" | "void";
  start: number;
  pot: number;
  players: number;
  gates: number;
  threaded: number;
  winnersPool: number;
  queensPool: number;
  rush: boolean;
  /** The keeper stopped recording it because Phoenix and the oracle disagree. */
  held?: boolean;
  prices: (number | null)[];
  crowd: Gate[];
};
export type Me = {
  player: string;
  streak: number;
  credit: number;
  record: { gates: number; threaded: number; staked: number; won: number; bestStreak: number };
  hands: { slot: number; roundId: number; stage: "empty" | "placed" | "scored"; gates: Gate[] }[];
};
export type Balance = { wallet: number; rollup: number; parked: number; delegated: boolean; sol: number };
export type State = {
  now: number;
  price: number;
  /** Phoenix's SOL-PERP mark price, the keeper's second opinion on the oracle. */
  phoenix?: { mark: number | null; gapBps: number | null; limitBps: number; holding: boolean; trade: string };
  volBps: number;
  jackpot: number;
  paused: boolean;
  minStake: number;
  maxStake: number;
  rounds: RoundView[];
  trail?: { t: number; p: number }[];
  me: Me | null;
};

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path, { cache: "no-store" });
  const body = await r.json();
  if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  return body as T;
}

async function post<T>(path: string, data: unknown): Promise<T> {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  const body = await r.json();
  if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  return body as T;
}

export const api = {
  config: () => get<Config>("/api/config"),
  state: (me?: PublicKey, trail = false) => {
    const q = new URLSearchParams();
    if (me) q.set("me", me.toBase58());
    if (trail) q.set("trail", "1");
    return get<State>(`/api/state${q.size ? `?${q}` : ""}`);
  },
  balance: (me: PublicKey) => get<Balance>(`/api/balance?me=${me.toBase58()}`),
  stats: () => get<Record<string, unknown>>("/api/stats"),
  wins: (me: PublicKey) => get<{ wins: ShareWin[] }>(`/api/wins?player=${me.toBase58()}`),
  startJoin: (user: PublicKey) => post<{ joined?: boolean; tx?: string }>("/api/join", { user: user.toBase58() }),
  finishJoin: (user: PublicKey, signed: string) => post<{ joined: boolean; signature: string }>("/api/join", { user: user.toBase58(), signed }),
  xProfile: (user: PublicKey) => get<{ profile: XProfile | null }>(`/api/x/profile?user=${user.toBase58()}`),
  xStart: (user: PublicKey, ts: number, sig: string) => post<{ url: string }>("/api/x/start", { user: user.toBase58(), ts, sig }),
  xUnlink: (user: PublicKey, ts: number, sig: string) => post<{ unlinked: boolean }>("/api/x/unlink", { user: user.toBase58(), ts, sig }),
};

/** The X account a wallet linked (keeper/src/social.ts). The messages must match the keeper's word for word. */
export type XProfile = { user: string; xId: string; username: string; name: string; avatar: string; linkedAt: number };
export const linkMessage = (user: string, ts: number) => `SWARM: show my X account on the leaderboard for ${user} at ${ts}`;
export const unlinkMessage = (user: string, ts: number) => `SWARM: remove my X account from ${user} at ${ts}`;

/** A paid win with its sealed card id (keeper/src/wins.ts). */
export type ShareWin = { id: string; roundId: number; amount: number; chanceBps: number; tick: number; stake: number; price: number; threaded: number };

export const SESSION_PROGRAM_ID = new PublicKey("KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5");
const CREATE_SESSION_V2 = Buffer.from([223, 233, 108, 7, 65, 194, 235, 38]);

/** Everything a player signs, for one arena. */
export class Chain {
  readonly base: Connection;
  readonly er: Connection;
  readonly program: Program;
  readonly programId: PublicKey;
  readonly arena: PublicKey;
  readonly ledger: PublicKey;
  readonly vault: PublicKey;
  readonly mint: PublicKey;
  readonly feed: PublicKey;

  constructor(readonly cfg: Config) {
    this.base = new Connection(cfg.base, "confirmed");
    this.er = new Connection(cfg.er, "confirmed");
    const readOnly = { publicKey: PublicKey.default, signTransaction: async <T>(t: T) => t, signAllTransactions: async <T>(t: T[]) => t };
    this.program = new Program(idlJson as Idl, new AnchorProvider(this.er, readOnly as never, {}));
    this.programId = new PublicKey(cfg.programId);
    this.arena = new PublicKey(cfg.arena);
    this.ledger = new PublicKey(cfg.ledger);
    this.vault = new PublicKey(cfg.vault);
    this.mint = new PublicKey(cfg.mint);
    this.feed = new PublicKey(cfg.feed);
  }

  player = (user: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("player"), this.arena.toBuffer(), user.toBuffer()], this.programId)[0];
  round = (slot: number) => PublicKey.findProgramAddressSync([Buffer.from("round"), this.arena.toBuffer(), Buffer.from([slot])], this.programId)[0];
  tokens = (user: PublicKey) => getAssociatedTokenAddressSync(this.mint, user, true);
  session = (signer: PublicKey, user: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("session_token_v2"), this.programId.toBuffer(), signer.toBuffer(), user.toBuffer()], SESSION_PROGRAM_ID)[0];

  private play(user: PublicKey, signer: PublicKey, roundId: number, session: PublicKey | null) {
    return {
      signer,
      user,
      arena: this.arena,
      ledger: this.ledger,
      round: this.round(roundId % 5),
      player: this.player(user),
      userTokens: this.tokens(user),
      vault: this.vault,
      priceFeed: this.feed,
      // Anchor reads the program id as "no session"
      sessionToken: session ?? this.programId,
    };
  }

  placeIx(user: PublicKey, signer: PublicKey, session: PublicKey | null, roundId: number, tick: number, lo: number, hi: number, stake: number) {
    return this.program.methods
      .placeGate(new BN(roundId), tick, new BN(lo), new BN(hi), new BN(stake))
      .accountsPartial(this.play(user, signer, roundId, session))
      .instruction();
  }

  pullIx(user: PublicKey, signer: PublicKey, session: PublicKey | null, roundId: number, index: number) {
    return this.program.methods.pullOut(new BN(roundId), index).accountsPartial(this.play(user, signer, roundId, session)).instruction();
  }

  claimIx(user: PublicKey, signer: PublicKey, session: PublicKey | null) {
    return this.program.methods
      .claim()
      .accountsPartial({
        signer,
        user,
        arena: this.arena,
        player: this.player(user),
        userTokens: this.tokens(user),
        vault: this.vault,
        sessionToken: session ?? this.programId,
      })
      .instruction();
  }

  /** Base layer: a session key that may place gates for `user` until `validUntil`, topped up with SOL for fees. */
  createSessionIx(user: PublicKey, signer: PublicKey, validUntil: number, lamports: number): TransactionInstruction {
    const data = Buffer.alloc(8 + 2 + 9 + 9);
    let o = 0;
    CREATE_SESSION_V2.copy(data, o);
    o += 8;
    data.writeUInt8(1, o++); // top_up: Some(
    data.writeUInt8(1, o++); //   true)
    data.writeUInt8(1, o++); // valid_until: Some(
    data.writeBigInt64LE(BigInt(validUntil), o);
    o += 8;
    data.writeUInt8(1, o++); // lamports: Some(
    data.writeBigUInt64LE(BigInt(lamports), o);
    return new TransactionInstruction({
      programId: SESSION_PROGRAM_ID,
      keys: [
        { pubkey: this.session(signer, user), isSigner: false, isWritable: true },
        { pubkey: signer, isSigner: true, isWritable: true },
        { pubkey: user, isSigner: true, isWritable: true }, // fee payer
        { pubkey: user, isSigner: true, isWritable: false }, // authority
        { pubkey: this.programId, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data,
    });
  }

  /** Rollup: the arena may spend up to `amount` of the player's tokens, for gates placed by the session key. */
  approveIx = (user: PublicKey, amount: number) => createApproveInstruction(this.tokens(user), this.arena, user, BigInt(amount));

  // ---- moving tokens between the wallet and the rollup ---------------------------
  // MagicBlock's shuttle flows: the player's token account stays on the rollup,
  // and a one-off shuttle account carries the tokens across in one base-layer
  // transaction, signed once by the player.

  /** Base layer: move `amount` from the rollup balance to the player's wallet. */
  toWalletIxs = (user: PublicKey, amount: bigint) =>
    withdrawSpl(user, this.mint, amount, { validator: new PublicKey(this.cfg.validator), initIfMissing: false, initAtasIfMissing: true });

  /** Base layer: move `amount` from the player's wallet onto the rollup. */
  toRollupIxs = (user: PublicKey, amount: bigint) =>
    delegateSpl(user, this.mint, amount, { validator: new PublicKey(this.cfg.validator), initIfMissing: false });

  /** Sends a signed transaction and waits until it's confirmed. */
  async send(connection: Connection, tx: Transaction): Promise<string> {
    const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    for (let i = 0; i < 300; i++) {
      const st = (await connection.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new Error(await this.why(connection, sig, st.err));
      if (st && st.confirmationStatus && st.confirmationStatus !== "processed") return sig;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("The network didn't confirm in time. Try again");
  }

  /** The program's own error message for a failed transaction, if it has one. */
  private async why(connection: Connection, sig: string, err: unknown): Promise<string> {
    const info = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
    const logs = info?.meta?.logMessages ?? [];
    const msg = logs.map((l) => /Error Message: (.*)$/.exec(l)?.[1]).find(Boolean);
    return msg ? msg.replace(/\.$/, "") : `Transaction failed: ${JSON.stringify(err)}`;
  }

  async fresh(connection: Connection, feePayer: PublicKey, ixs: TransactionInstruction[]): Promise<Transaction> {
    const tx = new Transaction().add(...ixs);
    tx.feePayer = feePayer;
    tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
    return tx;
  }
}

export const keypairFrom = (raw: string | null): Keypair | null => {
  try {
    return raw ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw))) : null;
  } catch {
    return null;
  }
};
