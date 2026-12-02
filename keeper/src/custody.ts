// Moving tokens onto and off the rollup with MagicBlock's ephemeral-token
// program, and the delegation addresses our own accounts need.
import { createAssociatedTokenAccountIdempotentInstruction, createApproveInstruction, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { AccountMeta, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { ata, pda, PROGRAM_ID } from "./chain.js";

export const ESPL_PROGRAM_ID = new PublicKey("SPLxh1LVZzEkX99H6rqYizhytLWPZVV296zyYDPagv2");
export const DELEGATION_PROGRAM_ID = new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");

/** Where `owner`'s tokens of `mint` sit while they are on the rollup. */
export const ephemeralAta = (owner: PublicKey, mint: PublicKey) => pda([owner.toBuffer(), mint.toBuffer()], ESPL_PROGRAM_ID);
/** The ephemeral-token program's vault for `mint` on the base layer. */
export const mintVault = (mint: PublicKey) => pda([mint.toBuffer()], ESPL_PROGRAM_ID);

/** Delegation buffer, record and metadata for an account owned by `owner`. */
export function delegationAccounts(account: PublicKey, owner: PublicKey = PROGRAM_ID) {
  return {
    buffer: pda([Buffer.from("buffer"), account.toBuffer()], owner),
    record: pda([Buffer.from("delegation"), account.toBuffer()], DELEGATION_PROGRAM_ID),
    metadata: pda([Buffer.from("delegation-metadata"), account.toBuffer()], DELEGATION_PROGRAM_ID),
  };
}

/** Pins a delegation to one validator: it's read as the last account. */
export function withValidator(ix: TransactionInstruction, validator: PublicKey): TransactionInstruction {
  ix.keys.push({ pubkey: validator, isSigner: false, isWritable: false });
  return ix;
}

const espl = (keys: AccountMeta[], data: number[] | Buffer) => new TransactionInstruction({ programId: ESPL_PROGRAM_ID, keys, data: Buffer.from(data) });
const w = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: false });
const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};

/**
 * Moves `amount` of `owner`'s base-layer tokens onto the rollup: creates the
 * ephemeral ATA, deposits into the mint vault and delegates the ephemeral ATA
 * to `validator`. `payer` pays rent; `owner` signs the deposit.
 */
export function toRollupIxs(payer: PublicKey, owner: PublicKey, mint: PublicKey, amount: bigint, validator: PublicKey): TransactionInstruction[] {
  const e = ephemeralAta(owner, mint);
  const v = mintVault(mint);
  const d = delegationAccounts(e, ESPL_PROGRAM_ID);
  return [
    espl([w(e), w(payer, true), r(owner), r(mint), r(SystemProgram.programId)], [0]),
    espl([w(e), r(v), r(mint), w(ata(mint, owner)), w(ata(mint, v)), r(owner, true), r(TOKEN_PROGRAM_ID)], Buffer.concat([Buffer.from([2]), u64(amount)])),
    espl(
      [w(payer, true), w(e), r(ESPL_PROGRAM_ID), w(d.buffer), w(d.record), w(d.metadata), r(DELEGATION_PROGRAM_ID), r(SystemProgram.programId)],
      Buffer.concat([Buffer.from([4]), validator.toBuffer()]),
    ),
  ];
}

/** Base-layer ATA for `owner`, created if missing. */
export const ensureAtaIx = (payer: PublicKey, owner: PublicKey, mint: PublicKey) =>
  createAssociatedTokenAccountIdempotentInstruction(payer, ata(mint, owner), owner, mint);

/**
 * On the rollup: lets the arena spend up to `amount` of the owner's tokens, so a
 * session key can place gates without the wallet signing each one.
 */
export const approveArenaIx = (owner: PublicKey, mint: PublicKey, arena: PublicKey, amount: bigint) =>
  createApproveInstruction(ata(mint, owner), arena, owner, amount);
