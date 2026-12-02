// Win records for share cards. Each one comes from a `Paid` event in a pay
// transaction this keeper sent (amount and gate count are the program's own
// numbers) plus the player's scored gate read from the rollup just before pay.
//
// A card link carries its facts in the URL, sealed with an HMAC, so links keep
// working after a redeploy and nobody can mint a card for a win that didn't
// happen. The pay transaction is kept in memory only, for the "verify" link.
import { createHmac, createHash } from "node:crypto";
import anchor from "@coral-xyz/anchor";
import type { Program } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { RING } from "./chain.js";
import type { Gate, Player, Round } from "./snapshot.js";

export type Win = {
  roundId: number;
  user: string;
  /** USDC base units (6 decimals) paid by the program */
  amount: number;
  /** gates threaded in this round */
  threaded: number;
  /** the rarest threaded gate */
  tick: number;
  chanceBps: number;
  stake: number;
  /** recorded SOL/USD price at that second, 1e8 units */
  price: number;
  /** unix seconds */
  at: number;
};
export type WinRecord = Win & { id: string; sig?: string };

const VERSION = 1;
const LEN = 1 + 4 + 32 + 8 + 1 + 1 + 2 + 8 + 8 + 4;
const MAC = 9;
const KEEP = 500;

export class Wins {
  private list: WinRecord[] = [];
  private key: Buffer;

  constructor(
    secret: Uint8Array,
    private er: Connection,
    private program: Program,
    private log: (...a: unknown[]) => void,
  ) {
    this.key = createHash("sha256").update("swarm share cards").update(secret).digest();
  }

  /** Called after a pay transaction confirms: turns its Paid events into win records. */
  async fromPay(sig: string, r: Round, players: Player[]) {
    const tx = await this.er.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const logs = tx?.meta?.logMessages ?? [];
    const parser = new anchor.EventParser(this.program.programId, new anchor.BorshCoder(this.program.idl));
    const slot = r.roundId % RING;
    for (const ev of parser.parseLogs(logs)) {
      if (ev.name !== "paid" && ev.name !== "Paid") continue;
      const d = ev.data as { roundId: { toString(): string }; user: PublicKey; amount: { toString(): string }; threaded: number };
      const amount = Number(d.amount.toString());
      if (Number(d.roundId.toString()) !== r.roundId || amount <= 0) continue;
      const p = players.find((x) => x.user.equals(d.user));
      const gates = p?.hands[slot]?.roundId === r.roundId ? p.hands[slot].gates.filter((g) => g.threaded) : [];
      const best = gates.reduce<Gate | null>((a, g) => (!a || g.chanceBps < a.chanceBps ? g : a), null);
      if (!best) continue;
      const win: Win = {
        roundId: r.roundId,
        user: d.user.toBase58(),
        amount,
        threaded: d.threaded,
        tick: best.tick,
        chanceBps: best.chanceBps,
        stake: best.stake,
        price: r.prices[best.tick] ?? 0,
        at: Math.floor(Date.now() / 1000),
      };
      this.list.unshift({ ...win, id: this.seal(win), sig });
    }
    this.list.length = Math.min(this.list.length, KEEP);
  }

  forUser(user: string, limit = 10): WinRecord[] {
    return this.list.filter((w) => w.user === user).slice(0, limit);
  }

  /** A win from a card id, or null if the id is malformed or its seal is wrong. */
  open(id: string): WinRecord | null {
    let buf: Buffer;
    try {
      buf = Buffer.from(id, "base64url");
    } catch {
      return null;
    }
    if (buf.length !== LEN + MAC || buf[0] !== VERSION) return null;
    const body = buf.subarray(0, LEN);
    if (!this.mac(body).equals(buf.subarray(LEN))) return null;
    let o = 1;
    const u32 = () => ((o += 4), body.readUInt32LE(o - 4));
    const u64 = () => ((o += 8), Number(body.readBigUInt64LE(o - 8)));
    const roundId = u32();
    const user = new PublicKey(body.subarray(o, (o += 32))).toBase58();
    const amount = u64();
    const threaded = body[o++];
    const tick = body[o++];
    const chanceBps = ((o += 2), body.readUInt16LE(o - 2));
    const stake = u64();
    const price = u64();
    const at = u32();
    const win: Win = { roundId, user, amount, threaded, tick, chanceBps, stake, price, at };
    return { ...win, id, sig: this.list.find((w) => w.id === id)?.sig };
  }

  private seal(w: Win): string {
    const b = Buffer.alloc(LEN);
    let o = 0;
    b[o++] = VERSION;
    o = b.writeUInt32LE(w.roundId, o);
    new PublicKey(w.user).toBuffer().copy(b, o);
    o += 32;
    o = b.writeBigUInt64LE(BigInt(w.amount), o);
    b[o++] = w.threaded;
    b[o++] = w.tick;
    o = b.writeUInt16LE(w.chanceBps, o);
    o = b.writeBigUInt64LE(BigInt(w.stake), o);
    o = b.writeBigUInt64LE(BigInt(w.price), o);
    b.writeUInt32LE(w.at, o);
    return Buffer.concat([b, this.mac(b)]).toString("base64url");
  }

  private mac(body: Buffer): Buffer {
    return createHmac("sha256", this.key).update(body).digest().subarray(0, MAC);
  }
}
