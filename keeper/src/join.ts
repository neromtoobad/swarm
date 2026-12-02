// Joining an arena: one base-layer transaction that makes the player account,
// hands it to the rollup, and moves the player's stake tokens onto the rollup.
// On devnet the admin pays and drops test tokens and a little SOL in the same
// transaction (the faucet). On mainnet the player pays and brings real USDC.
import type { Program } from "@coral-xyz/anchor";
import { createMintToInstruction } from "@solana/spl-token";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { ata, playerPda, PROGRAM_ID } from "./chain.js";
import { DELEGATION_PROGRAM_ID, delegationAccounts, ensureAtaIx, toRollupIxs, withValidator } from "./custody.js";

export type JoinPlan = {
  user: PublicKey;
  /** pays fees and rent: the admin on devnet, the player on mainnet */
  payer: PublicKey;
  /** devnet only: mint this many test tokens to the player first */
  faucet?: { mintAuthority: PublicKey; amount: bigint; lamports: number };
  /** tokens to move onto the rollup */
  deposit: bigint;
};

export const DEVNET_FAUCET_TOKENS = 100_000_000n; // 100 test USDC at 6 decimals
export const DEVNET_FAUCET_LAMPORTS = 0.02 * LAMPORTS_PER_SOL; // session-key rent and rollup fees

export async function joinTx(
  program: Program,
  arena: PublicKey,
  mint: PublicKey,
  validator: PublicKey,
  plan: JoinPlan,
): Promise<Transaction> {
  const { user, payer } = plan;
  const player = playerPda(arena, user);
  const d = delegationAccounts(player);
  const tx = new Transaction();
  if (plan.faucet) {
    tx.add(
      SystemProgram.transfer({ fromPubkey: payer, toPubkey: user, lamports: plan.faucet.lamports }),
      ensureAtaIx(payer, user, mint),
      createMintToInstruction(mint, ata(mint, user), plan.faucet.mintAuthority, plan.faucet.amount),
    );
  }
  tx.add(
    await program.methods
      .createPlayer()
      .accountsPartial({ payer, user, arena, player, systemProgram: SystemProgram.programId })
      .instruction(),
    withValidator(
      await program.methods
        .delegatePlayer()
        .accountsPartial({
          payer,
          user,
          arena,
          bufferPlayer: d.buffer,
          delegationRecordPlayer: d.record,
          delegationMetadataPlayer: d.metadata,
          player,
          ownerProgram: PROGRAM_ID,
          delegationProgram: DELEGATION_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .instruction(),
      validator,
    ),
    ...toRollupIxs(payer, user, mint, plan.deposit, validator),
  );
  tx.feePayer = payer;
  return tx;
}

/** Signs and checks a join a player sent back: it must be the exact message we built. */
export function checkReturnedJoin(returned: Transaction, built: Buffer, admin: Keypair): Transaction {
  if (!returned.serializeMessage().equals(built)) throw new Error("the transaction changed after we built it");
  returned.partialSign(admin);
  if (!returned.verifySignatures()) throw new Error("missing a signature");
  return returned;
}
