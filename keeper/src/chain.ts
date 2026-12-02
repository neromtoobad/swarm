// Chain access shared by the keeper and the setup script: connections, the
// program client, account addresses and a confirmed send.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import anchor from "@coral-xyz/anchor";
import type { Idl } from "@coral-xyz/anchor";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, Keypair, PublicKey, Transaction, type SignatureStatus } from "@solana/web3.js";

const { AnchorProvider, Program, Wallet } = anchor;

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const IDL: Idl = JSON.parse(fs.readFileSync(path.join(ROOT, "keeper/idl/swarm.json"), "utf8"));
export const PROGRAM_ID = new PublicKey(IDL.address);

export const ORACLE_PROGRAM_ID = new PublicKey("PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd");
/** MagicBlock's SOL/USD feed (Pyth Lazer symbol 6) on every rollup, price at 1e-8 USD. */
export const SOL_FEED = new PublicKey("ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu");
/** Where the price sits in the feed account (PriceUpdateV2: price as i64). */
export const FEED_PRICE_OFFSET = 73;

export type Network = "devnet" | "mainnet";

/** Public addresses of one arena, written by scripts/arena.ts. */
export type ArenaFile = {
  network: Network;
  programId: string;
  base: string;
  er: string;
  validator: string;
  mint: string;
  decimals: number;
  feed: string;
  arena: string;
  ledger: string;
  vault: string;
  createdAt: string;
};

export const NETWORK = (process.env.SWARM_NETWORK ?? "devnet") as Network;
export const arenaFilePath = (network: Network = NETWORK) => path.join(ROOT, `arena.${network}.json`);

export const DEFAULTS: Record<Network, { base: string; er: string; validator: string }> = {
  devnet: {
    // MagicBlock's devnet RPC: the public one rate-limits polling
    base: "https://rpc.magicblock.app/devnet",
    er: "https://devnet-eu.magicblock.app",
    validator: "MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e",
  },
  mainnet: {
    base: "https://api.mainnet-beta.solana.com",
    er: "https://eu.magicblock.app",
    validator: "MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e",
  },
};

export function loadArenaFile(network: Network = NETWORK): ArenaFile {
  return JSON.parse(fs.readFileSync(arenaFilePath(network), "utf8"));
}

/** A key from an env var holding a JSON byte array, or from a file. */
export function loadKey(envVar: string, file: string): Keypair {
  const raw = process.env[envVar] ?? fs.readFileSync(file.replace(/^~/, os.homedir()), "utf8");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}

export function clients(baseUrl: string, erUrl: string, signer: Keypair) {
  const base = new Connection(baseUrl, "confirmed");
  const er = new Connection(erUrl, "confirmed");
  const wallet = new Wallet(signer);
  return {
    base,
    er,
    program: new Program(IDL, new AnchorProvider(base, wallet)),
    erProgram: new Program(IDL, new AnchorProvider(er, wallet)),
  };
}

// ---- addresses -----------------------------------------------------------------

const seed = (s: string) => Buffer.from(s);
export const pda = (seeds: Buffer[], programId = PROGRAM_ID) => PublicKey.findProgramAddressSync(seeds, programId)[0];
export const arenaPda = (mint: PublicKey, feed: PublicKey) => pda([seed("arena"), mint.toBuffer(), feed.toBuffer()]);
export const ledgerPda = (arena: PublicKey) => pda([seed("ledger"), arena.toBuffer()]);
export const roundPda = (arena: PublicKey, slot: number) => pda([seed("round"), arena.toBuffer(), Buffer.from([slot])]);
export const playerPda = (arena: PublicKey, user: PublicKey) => pda([seed("player"), arena.toBuffer(), user.toBuffer()]);
export const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);

export const RING = 5;
export const ringSlot = (roundId: number) => roundId % RING;

// ---- sending ---------------------------------------------------------------------

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Signs, sends and waits until the transaction is confirmed (or failed). It
 * polls signature statuses: the websocket confirm can stall for ~30 s on the
 * rollup, long enough for the oracle price to go stale. It waits for
 * "confirmed", not "processed", so the next read sees the change.
 */
export async function send(connection: Connection, tx: Transaction, payer: Keypair, extra: Keypair[] = []): Promise<string> {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = blockhash;
  const signers = new Map([payer, ...extra].map((k) => [k.publicKey.toBase58(), k]));
  tx.partialSign(...signers.values());
  const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const settled = (s: SignatureStatus | null) => !!s && (s.err !== null || (s.confirmationStatus ?? "processed") !== "processed");
  let status: SignatureStatus | null = null;
  for (let i = 0; i < 400 && !settled(status); i++) {
    status = (await connection.getSignatureStatuses([sig])).value[0];
    if (!settled(status)) await sleep(100);
  }
  if (!status || !settled(status)) throw new Error(`not confirmed: ${sig}`);
  if (status.err) {
    const info = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const why = (info?.meta?.logMessages ?? []).filter((l) => /Error|failed/.test(l)).join(" | ");
    throw new Error(`failed ${sig}: ${JSON.stringify(status.err)} ${why}`);
  }
  return sig;
}

/** The variant name of an Anchor enum value, e.g. { open: {} } → "open". */
export const variant = (v: object) => Object.keys(v)[0];
