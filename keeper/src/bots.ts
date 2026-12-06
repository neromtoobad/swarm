// House bots, devnet only: a few labelled wallets that place gates so a judge
// who opens the app alone still sees a crowd. They play by the same rules and
// the same instructions as everyone, with test tokens. They never run on
// mainnet: main.ts refuses to start them there, and so does this file.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Program } from "@coral-xyz/anchor";
import anchor from "@coral-xyz/anchor";
import { delegateSpl } from "@magicblock-labs/ephemeral-rollups-sdk";
import { createMintToInstruction } from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { ata, NETWORK, playerPda, PROGRAM_ID, RING, send } from "./chain.js";
import { ensureAtaIx } from "./custody.js";
import { DEVNET_FAUCET_LAMPORTS, joinTx } from "./join.js";
import { chanceBps, GATE_REACH_BPS, HAND_SAFE_BPS, sigmaOver, TOO_SAFE_BPS } from "./pricing.js";
import type { Snapshot } from "./snapshot.js";

const { BN } = anchor;
const BOTS_FILE = path.join(os.homedir(), ".swarm-v2", "bots.json");
const STYLES = ["steady", "steady", "bold", "wander"] as const;
type Bot = { kp: Keypair; style: (typeof STYLES)[number] };
/** A bot below this on the rollup gets a refill, so the board never goes quiet. */
const REFILL_BELOW = 25_000_000;
const REFILL = 200_000_000n;

function gauss(): number {
  let u = 0;
  while (u === 0) u = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}

export class Bots {
  readonly list: Bot[] = [];
  private plans = new Map<string, number>();
  // chance already used by each bot in each round: the program caps the sum
  private spent = new Map<string, number>();

  constructor(
    private base: Connection,
    private er: Connection,
    private program: Program,
    private erProgram: Program,
    private admin: Keypair,
    private arena: PublicKey,
    private ledger: PublicKey,
    private mint: PublicKey,
    private vault: PublicKey,
    private feed: PublicKey,
    private validator: PublicKey,
    private roundSecs: number,
    private lockSecs: number,
    private snap: Snapshot,
    private log: (...a: unknown[]) => void,
  ) {
    if (NETWORK !== "devnet") throw new Error("house bots only run on devnet");
  }

  keys(): Set<string> {
    return new Set(this.list.map((b) => b.kp.publicKey.toBase58()));
  }

  /** Loads (or makes) the bot wallets and joins any that haven't joined yet. */
  async start(count: number): Promise<void> {
    const raw: number[][] = process.env.SWARM_BOTS_JSON
      ? JSON.parse(process.env.SWARM_BOTS_JSON)
      : fs.existsSync(BOTS_FILE)
        ? JSON.parse(fs.readFileSync(BOTS_FILE, "utf8"))
        : [];
    while (raw.length < count) raw.push(Array.from(Keypair.generate().secretKey));
    if (!process.env.SWARM_BOTS_JSON) {
      fs.mkdirSync(path.dirname(BOTS_FILE), { recursive: true, mode: 0o700 });
      fs.writeFileSync(BOTS_FILE, JSON.stringify(raw), { mode: 0o600 });
    }
    raw.slice(0, count).forEach((sk, i) => this.list.push({ kp: Keypair.fromSecretKey(Uint8Array.from(sk)), style: STYLES[i % STYLES.length] }));
    for (const b of this.list) {
      if (await this.base.getAccountInfo(playerPda(this.arena, b.kp.publicKey))) continue;
      const tx = await joinTx(this.program, this.arena, this.mint, this.validator, {
        user: b.kp.publicKey,
        payer: this.admin.publicKey,
        faucet: { mintAuthority: this.admin.publicKey, amount: 500_000_000n, lamports: DEVNET_FAUCET_LAMPORTS },
        deposit: 500_000_000n,
      });
      await send(this.base, tx, this.admin, [b.kp]);
      this.log("house bot joined", b.kp.publicKey.toBase58());
    }
  }

  /** Each bot drops zero to two gates on the next round that still takes them. */
  async play(): Promise<void> {
    const ledger = this.snap.ledger;
    if (!ledger || !ledger.volBps || !this.snap.price) return;
    const now = this.snap.now();
    const id = Math.floor((now + this.lockSecs) / this.roundSecs) + 1;
    const round = this.snap.round(id);
    if (!round || round.phase !== "open") return;
    const start = id * this.roundSecs;
    if (start - this.lockSecs - now < 1.5) return;
    const p0 = this.snap.price;
    for (const b of this.list) {
      const key = `${b.kp.publicKey.toBase58()}|${id}`;
      if (!this.plans.has(key)) this.plans.set(key, Math.random() < 0.3 ? 0 : Math.random() < 0.6 ? 1 : 2);
      if (!this.plans.get(key) || Math.random() > 0.2) continue;
      this.plans.set(key, this.plans.get(key)! - 1);

      const tick = 2 + Math.floor(Math.random() * (this.roundSecs - 1));
      const secs = start + tick - now;
      const sd = sigmaOver(p0, secs, ledger.volBps);
      const bold = b.style === "bold" ? Math.random() < 0.7 : Math.random() < 0.15;
      const centre = p0 + gauss() * sd * (bold ? 1.4 : b.style === "wander" ? 0.9 : 0.5);
      const half = Math.max(1, sd * (bold ? 0.12 + Math.random() * 0.15 : 0.3 + Math.random() * 0.6));
      const lo = Math.round(centre - half);
      const hi = Math.round(centre + half);
      const reach = (p0 * GATE_REACH_BPS) / 10_000;
      if (Math.abs(lo - p0) > reach || Math.abs(hi - p0) > reach) continue;
      const chance = chanceBps(p0, lo, hi, secs, ledger.volBps);
      const spent = this.spent.get(key) ?? 0;
      // one gate stays under the single-gate cap, and the hand under the round cap
      if (chance > TOO_SAFE_BPS - 300 || spent + chance > HAND_SAFE_BPS - 300) continue;
      const stake = [0.5, 0.5, 1, 1, 2, 5][Math.floor(Math.random() * 6)] * 1_000_000;
      const ix = await this.erProgram.methods
        .placeGate(new BN(id), tick, new BN(lo), new BN(hi), new BN(stake))
        .accountsPartial(this.playAccounts(b.kp.publicKey, round.key))
        .instruction();
      await send(this.er, new Transaction().add(ix), b.kp)
        .then(() => this.spent.set(key, spent + chance))
        .catch((e) => this.log("bot gate", String(e).slice(0, 160)));
    }
    for (const m of [this.plans, this.spent]) for (const k of m.keys()) if (Number(k.split("|")[1]) < id - RING) m.delete(k);
  }

  /**
   * The rake and the jackpot slowly drain the bots, so a bot that runs low on
   * the rollup gets fresh test tokens from the devnet faucet, moved onto the
   * rollup in one base-layer transaction. Test tokens only; devnet only.
   */
  async refill(): Promise<void> {
    for (const b of this.list) {
      const me = b.kp.publicKey;
      const info = await this.er.getAccountInfo(ata(this.mint, me));
      const onRollup = info && info.data.length >= 72 ? Number(info.data.readBigUInt64LE(64)) : 0;
      if (onRollup >= REFILL_BELOW) continue;
      const tx = new Transaction();
      if ((await this.base.getBalance(me)) < 0.01 * LAMPORTS_PER_SOL) {
        tx.add(SystemProgram.transfer({ fromPubkey: this.admin.publicKey, toPubkey: me, lamports: DEVNET_FAUCET_LAMPORTS }));
      }
      tx.add(
        ensureAtaIx(this.admin.publicKey, me, this.mint),
        createMintToInstruction(this.mint, ata(this.mint, me), this.admin.publicKey, REFILL),
        ...(await delegateSpl(me, this.mint, REFILL, { validator: this.validator, initIfMissing: false })),
      );
      await send(this.base, tx, this.admin, [b.kp])
        .then(() => this.log("house bot refilled", me.toBase58(), `had ${(onRollup / 1e6).toFixed(2)}`))
        .catch((e) => this.log("bot refill", String(e).slice(0, 160)));
    }
  }

  /** Bots move their winnings back to their rollup balance now and then. */
  async claim(): Promise<void> {
    for (const b of this.list) {
      const p = this.snap.player(b.kp.publicKey);
      if (!p || p.credit < 5_000_000) continue;
      const ix = await this.erProgram.methods
        .claim()
        .accountsPartial({
          signer: b.kp.publicKey,
          user: b.kp.publicKey,
          arena: this.arena,
          player: p.key,
          userTokens: ata(this.mint, b.kp.publicKey),
          vault: this.vault,
          sessionToken: PROGRAM_ID, // no session: the program id stands for "none"
        })
        .instruction();
      await send(this.er, new Transaction().add(ix), b.kp).catch((e) => this.log("bot claim", String(e).slice(0, 160)));
    }
  }

  private playAccounts(user: PublicKey, round: PublicKey) {
    return {
      signer: user,
      user,
      arena: this.arena,
      ledger: this.ledger,
      round,
      player: playerPda(this.arena, user),
      userTokens: ata(this.mint, user),
      vault: this.vault,
      priceFeed: this.feed,
      sessionToken: PROGRAM_ID, // no session: the program id stands for "none"
    };
  }
}
