//! Token custody on the rollup and oracle reads.
//!
//! The ephemeral-token calls (create an ephemeral ATA, create the mint's vault,
//! deposit into it, delegate it) follow MagicBlock's `binary-prediction`
//! example, magicblock-labs/magicblock-engine-examples (MIT licence).

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::{invoke, invoke_signed},
    program_option::COption,
};
use anchor_spl::token::{self, Token, TokenAccount, Transfer};
use pyth_solana_receiver_sdk::price_update::PriceUpdateV2;

use crate::errors::SwarmError;
use crate::{ARENA_SEED, ASSOCIATED_TOKEN_PROGRAM_ID, DELEGATION_PROGRAM_ID, EPHEMERAL_SPL_TOKEN_PROGRAM_ID};

/// The rollup oracle updates about every 50 ms; older than this means the feed stalled.
pub const MAX_PRICE_AGE_SECS: u64 = 10;

/// The feed's price, rejected if stale.
pub fn read_price(feed: &AccountInfo, feed_id: &[u8; 32]) -> Result<i64> {
    let data = feed.try_borrow_data()?;
    let update = PriceUpdateV2::try_deserialize_unchecked(&mut data.as_ref()).map_err(Into::<Error>::into)?;
    Ok(update.get_price_no_older_than(&Clock::get()?, MAX_PRICE_AGE_SECS, feed_id)?.price)
}

/// Seeds the arena PDA signs with.
pub struct ArenaSigner {
    mint: Pubkey,
    feed: Pubkey,
    bump: [u8; 1],
}

impl ArenaSigner {
    pub fn new(mint: Pubkey, feed: Pubkey, bump: u8) -> Self {
        Self { mint, feed, bump: [bump] }
    }

    pub fn seeds(&self) -> [&[u8]; 4] {
        [ARENA_SEED, self.mint.as_ref(), self.feed.as_ref(), &self.bump]
    }
}

/// Moves tokens out of an account the arena PDA owns or is approved to spend.
pub fn arena_transfer<'info>(
    from: AccountInfo<'info>,
    to: AccountInfo<'info>,
    arena: AccountInfo<'info>,
    token_program: &Program<'info, Token>,
    amount: u64,
    signer: &ArenaSigner,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds = signer.seeds();
    token::transfer(
        CpiContext::new_with_signer(token_program.key(), Transfer { from, to, authority: arena }, &[&seeds]),
        amount,
    )
}

/// Moves tokens with the transaction signer as owner.
pub fn owner_transfer<'info>(
    from: AccountInfo<'info>,
    to: AccountInfo<'info>,
    owner: AccountInfo<'info>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    token::transfer(CpiContext::new(token_program.key(), Transfer { from, to, authority: owner }), amount)
}

/// The arena PDA must be the account's SPL delegate for at least `amount`.
pub fn require_arena_approved(account: &TokenAccount, arena: Pubkey, amount: u64) -> Result<()> {
    match account.delegate {
        COption::Some(delegate) if delegate == arena => {
            require!(account.delegated_amount >= amount, SwarmError::NotApproved);
            Ok(())
        }
        _ => err!(SwarmError::NotApproved),
    }
}

fn espl_call<'info>(accounts: Vec<AccountMeta>, data: Vec<u8>, infos: &[AccountInfo<'info>], seeds: Option<&[&[u8]]>) -> Result<()> {
    let ix = Instruction { program_id: EPHEMERAL_SPL_TOKEN_PROGRAM_ID, accounts, data };
    match seeds {
        Some(s) => invoke_signed(&ix, infos, &[s])?,
        None => invoke(&ix, infos)?,
    }
    Ok(())
}

/// Creates the ephemeral ATA that holds `owner`'s tokens while they're on the rollup.
pub fn create_ephemeral_ata<'info>(
    espl: &AccountInfo<'info>,
    eata: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    owner: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
) -> Result<()> {
    espl_call(
        vec![
            AccountMeta::new(eata.key(), false),
            AccountMeta::new(payer.key(), true),
            AccountMeta::new_readonly(owner.key(), false),
            AccountMeta::new_readonly(mint.key(), false),
            AccountMeta::new_readonly(system.key(), false),
        ],
        vec![0],
        &[eata.clone(), payer.clone(), owner.clone(), mint.clone(), system.clone(), espl.clone()],
        None,
    )
}

/// Creates the ephemeral-token program's per-mint vault and its own ephemeral ATA.
#[allow(clippy::too_many_arguments)]
pub fn create_mint_vault<'info>(
    espl: &AccountInfo<'info>,
    vault: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    vault_eata: &AccountInfo<'info>,
    vault_ata: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    ata_program: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
) -> Result<()> {
    espl_call(
        vec![
            AccountMeta::new(vault.key(), false),
            AccountMeta::new(payer.key(), true),
            AccountMeta::new_readonly(mint.key(), false),
            AccountMeta::new(vault_eata.key(), false),
            AccountMeta::new(vault_ata.key(), false),
            AccountMeta::new_readonly(token_program.key(), false),
            AccountMeta::new_readonly(ata_program.key(), false),
            AccountMeta::new_readonly(system.key(), false),
        ],
        vec![1],
        &[
            vault.clone(),
            payer.clone(),
            mint.clone(),
            vault_eata.clone(),
            vault_ata.clone(),
            token_program.clone(),
            ata_program.clone(),
            system.clone(),
            espl.clone(),
        ],
        None,
    )
}

/// Creates an associated token account if it doesn't exist yet.
pub fn create_ata_idempotent<'info>(
    ata_program: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    ata: &AccountInfo<'info>,
    owner: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
) -> Result<()> {
    let ix = Instruction {
        program_id: ASSOCIATED_TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(payer.key(), true),
            AccountMeta::new(ata.key(), false),
            AccountMeta::new_readonly(owner.key(), false),
            AccountMeta::new_readonly(mint.key(), false),
            AccountMeta::new_readonly(system.key(), false),
            AccountMeta::new_readonly(token_program.key(), false),
        ],
        data: vec![1],
    };
    invoke(
        &ix,
        &[payer.clone(), ata.clone(), owner.clone(), mint.clone(), system.clone(), token_program.clone(), ata_program.clone()],
    )?;
    Ok(())
}

/// Deposits base-layer tokens from `source` into `owner`'s ephemeral ATA.
#[allow(clippy::too_many_arguments)]
pub fn deposit_to_ephemeral<'info>(
    espl: &AccountInfo<'info>,
    eata: &AccountInfo<'info>,
    vault: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    source: &AccountInfo<'info>,
    vault_ata: &AccountInfo<'info>,
    owner: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    amount: u64,
    owner_seeds: Option<&[&[u8]]>,
) -> Result<()> {
    let mut data = vec![2];
    data.extend_from_slice(&amount.to_le_bytes());
    espl_call(
        vec![
            AccountMeta::new(eata.key(), false),
            AccountMeta::new_readonly(vault.key(), false),
            AccountMeta::new_readonly(mint.key(), false),
            AccountMeta::new(source.key(), false),
            AccountMeta::new(vault_ata.key(), false),
            AccountMeta::new_readonly(owner.key(), true),
            AccountMeta::new_readonly(token_program.key(), false),
        ],
        data,
        &[
            eata.clone(),
            vault.clone(),
            mint.clone(),
            source.clone(),
            vault_ata.clone(),
            owner.clone(),
            token_program.clone(),
            espl.clone(),
        ],
        owner_seeds,
    )
}

/// Delegates an ephemeral ATA to the rollup, pinned to `validator` if given.
#[allow(clippy::too_many_arguments)]
pub fn delegate_ephemeral_ata<'info>(
    espl: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    eata: &AccountInfo<'info>,
    buffer: &AccountInfo<'info>,
    record: &AccountInfo<'info>,
    metadata: &AccountInfo<'info>,
    delegation_program: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    validator: Option<Pubkey>,
) -> Result<()> {
    let mut data = vec![4];
    if let Some(v) = validator {
        data.extend_from_slice(v.as_ref());
    }
    espl_call(
        vec![
            AccountMeta::new(payer.key(), true),
            AccountMeta::new(eata.key(), false),
            AccountMeta::new_readonly(EPHEMERAL_SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new(buffer.key(), false),
            AccountMeta::new(record.key(), false),
            AccountMeta::new(metadata.key(), false),
            AccountMeta::new_readonly(delegation_program.key(), false),
            AccountMeta::new_readonly(system.key(), false),
        ],
        data,
        &[
            payer.clone(),
            eata.clone(),
            espl.clone(),
            buffer.clone(),
            record.clone(),
            metadata.clone(),
            delegation_program.clone(),
            system.clone(),
        ],
        None,
    )
}

pub fn ephemeral_ata_address(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), mint.as_ref()], &EPHEMERAL_SPL_TOKEN_PROGRAM_ID).0
}

pub fn mint_vault_address(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[mint.as_ref()], &EPHEMERAL_SPL_TOKEN_PROGRAM_ID).0
}

pub fn ata_address(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), Token::id().as_ref(), mint.as_ref()], &ASSOCIATED_TOKEN_PROGRAM_ID).0
}

pub fn espl_buffer_address(delegated: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"buffer", delegated.as_ref()], &EPHEMERAL_SPL_TOKEN_PROGRAM_ID).0
}

pub fn delegation_record_address(delegated: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"delegation", delegated.as_ref()], &DELEGATION_PROGRAM_ID).0
}

pub fn delegation_metadata_address(delegated: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"delegation-metadata", delegated.as_ref()], &DELEGATION_PROGRAM_ID).0
}
