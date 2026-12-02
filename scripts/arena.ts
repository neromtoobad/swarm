// Sets up an arena on the base layer and hands its live accounts to the rollup.
//
//   npm run arena                 devnet: makes a test token, then the arena
//   SWARM_NETWORK=mainnet SWARM_MINT=<usdc> SWARM_CONFIRM_MAINNET=yes npm run arena
//
// Keys stay outside the repo: the admin at ~/.swarm-v2/admin.json and the
// keeper at ~/.swarm-v2/keeper.json (both made on first run if missing).
// Safe to run again: every step checks what already exists.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import anchor from "@coral-xyz/anchor";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createMint, getAccount, getMint, mintTo, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  arenaFilePath, arenaPda, ata, clients, DEFAULTS, ledgerPda, NETWORK, PROGRAM_ID, RING, roundPda, send, SOL_FEED, type ArenaFile,
} from "../keeper/src/chain.js";
import { DELEGATION_PROGRAM_ID, delegationAccounts, ephemeralAta, ESPL_PROGRAM_ID, mintVault, toRollupIxs, withValidator } from "../keeper/src/custody.js";

const { BN } = anchor;
const KEY_DIR = path.join(os.homedir(), ".swarm-v2");

function keyAt(name: string): Keypair {
  const file = path.join(KEY_DIR, `${name}.json`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    console.log(`made a new ${name} key at ${file}`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
}

const ROUND_SECS = 20;
const LOCK_SECS = 5;

async function main() {
  const net = DEFAULTS[NETWORK];
  const baseUrl = process.env.SWARM_BASE_RPC ?? net.base;
  const erUrl = process.env.SWARM_ER_RPC ?? net.er;
  const validator = new PublicKey(process.env.SWARM_VALIDATOR ?? net.validator);
  if (NETWORK === "mainnet" && process.env.SWARM_CONFIRM_MAINNET !== "yes") throw new Error("mainnet needs SWARM_CONFIRM_MAINNET=yes");

  const admin = keyAt("admin");
  const keeper = keyAt("keeper");
  const { base, program } = clients(baseUrl, erUrl, admin);
  console.log(`network ${NETWORK}, program ${PROGRAM_ID.toBase58()}, admin ${admin.publicKey.toBase58()}, keeper ${keeper.publicKey.toBase58()}`);
  const sol = (await base.getBalance(admin.publicKey)) / 1e9;
  console.log(`admin holds ${sol} SOL`);
  if (sol < 0.3) throw new Error("the admin needs about 0.3 SOL for rent; on devnet: solana airdrop 1 <admin> -u https://rpc.magicblock.app/devnet");

  // the stake token: a test token on devnet, real USDC on mainnet
  const unit = 1_000_000n;
  let mint: PublicKey;
  const existing = fs.existsSync(arenaFilePath()) ? (JSON.parse(fs.readFileSync(arenaFilePath(), "utf8")) as ArenaFile) : null;
  if (process.env.SWARM_MINT) mint = new PublicKey(process.env.SWARM_MINT);
  else if (existing && existing.programId === PROGRAM_ID.toBase58()) mint = new PublicKey(existing.mint);
  else if (NETWORK === "devnet") {
    mint = await createMint(base, admin, admin.publicKey, null, 6);
    console.log(`made test token ${mint.toBase58()} (6 decimals, faucet: the admin)`);
  } else throw new Error("set SWARM_MINT");
  const decimals = (await getMint(base, mint)).decimals;

  const feed = SOL_FEED;
  const arena = arenaPda(mint, feed);
  const ledger = ledgerPda(arena);
  const vault = ata(mint, arena);
  const seedJackpot = NETWORK === "devnet" ? 50n * unit : BigInt(process.env.SWARM_SEED_JACKPOT ?? "0");

  // saved now, so a rerun after a failed step reuses this token and arena
  const save = () => {
    const out: ArenaFile = {
      network: NETWORK,
      programId: PROGRAM_ID.toBase58(),
      base: baseUrl,
      er: erUrl,
      validator: validator.toBase58(),
      mint: mint.toBase58(),
      decimals,
      feed: feed.toBase58(),
      arena: arena.toBase58(),
      ledger: ledger.toBase58(),
      vault: vault.toBase58(),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    fs.writeFileSync(arenaFilePath(), JSON.stringify(out, null, 2) + "\n");
  };
  save();

  if (!(await base.getAccountInfo(arena))) {
    const adminTokens = ata(mint, admin.publicKey);
    if (NETWORK === "devnet") {
      const tx = new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, adminTokens, admin.publicKey, mint));
      await send(base, tx, admin);
      await mintTo(base, admin, mint, adminTokens, admin, 1_000n * unit);
    }
    if (seedJackpot > 0n && (await getAccount(base, adminTokens)).amount < seedJackpot) throw new Error("the admin can't cover the seed jackpot");

    const ae = ephemeralAta(arena, mint);
    const v = mintVault(mint);
    const ve = ephemeralAta(v, mint);
    const aeD = delegationAccounts(ae, ESPL_PROGRAM_ID);
    const veD = delegationAccounts(ve, ESPL_PROGRAM_ID);
    const settings = {
      paused: false,
      keeper: keeper.publicKey,
      minStake: new BN(String(unit / 10n)),
      maxStake: new BN(String(100n * unit)),
      rakeBps: 500,
      feeBps: 200,
    };
    const create = await program.methods
      .createArena(feed, Array.from(feed.toBytes()), ROUND_SECS, LOCK_SECS, settings, new BN(String(seedJackpot)))
      .accountsPartial({
        admin: admin.publicKey,
        mint,
        arena,
        ledger,
        vault,
        adminTokens,
        arenaEata: ae,
        arenaEataBuffer: aeD.buffer,
        arenaEataRecord: aeD.record,
        arenaEataMetadata: aeD.metadata,
        mintVault: v,
        mintVaultEata: ve,
        mintVaultAta: ata(mint, v),
        mintVaultEataBuffer: veD.buffer,
        mintVaultEataRecord: veD.record,
        mintVaultEataMetadata: veD.metadata,
        ephemeralTokenProgram: ESPL_PROGRAM_ID,
        delegationProgram: DELEGATION_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), withValidator(create, validator));
    console.log("create arena", await send(base, tx, admin));
  } else console.log(`arena ${arena.toBase58()} already exists`);

  for (let slot = 0; slot < RING; slot++) {
    const round = roundPda(arena, slot);
    const info = await base.getAccountInfo(round);
    if (info && info.owner.equals(DELEGATION_PROGRAM_ID)) continue;
    const tx = new Transaction();
    if (!info) {
      tx.add(
        await program.methods
          .createRound(slot)
          .accountsPartial({ admin: admin.publicKey, arena, round, systemProgram: SystemProgram.programId })
          .instruction(),
      );
    }
    const d = delegationAccounts(round);
    tx.add(
      withValidator(
        await program.methods
          .delegateRound(slot)
          .accountsPartial({
            admin: admin.publicKey,
            arena,
            bufferRound: d.buffer,
            delegationRecordRound: d.record,
            delegationMetadataRound: d.metadata,
            round,
            ownerProgram: PROGRAM_ID,
            delegationProgram: DELEGATION_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .instruction(),
        validator,
      ),
    );
    console.log(`round slot ${slot}`, await send(base, tx, admin));
  }

  if (!(await base.getAccountInfo(ledger))?.owner.equals(DELEGATION_PROGRAM_ID)) {
    const d = delegationAccounts(ledger);
    const ix = await program.methods
      .delegateLedger()
      .accountsPartial({
        admin: admin.publicKey,
        arena,
        bufferLedger: d.buffer,
        delegationRecordLedger: d.record,
        delegationMetadataLedger: d.metadata,
        ledger,
        ownerProgram: PROGRAM_ID,
        delegationProgram: DELEGATION_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    console.log("delegate ledger", await send(base, new Transaction().add(withValidator(ix, validator)), admin));
  }

  // the admin's own rollup token account, where withdrawn fees land
  if (!(await base.getAccountInfo(ephemeralAta(admin.publicKey, mint)))) {
    const tx = new Transaction().add(...toRollupIxs(admin.publicKey, admin.publicKey, mint, unit, validator));
    console.log("admin custody on the rollup", await send(base, tx, admin));
  }

  save();
  console.log(`wrote ${arenaFilePath()}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
