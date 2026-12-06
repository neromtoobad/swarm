//! SWARM: draw a gate ahead of the SOL price.
//!
//! A gate is a price range at one second of a 20-second round. Every gate the
//! price threads shares the round's pot, weighted by stake ÷ the chance it had
//! when placed. There is no house: players are paid from each other's stakes.
//!
//! Setup happens on the Solana base layer, then the round ring, the ledger and
//! each player are delegated to a MagicBlock ephemeral rollup, where play is
//! fast and free: players place and pull gates with a session key, the keeper
//! records the oracle price every second, and anyone can crank scoring and
//! payouts, which are deterministic.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::MagicIntentBundleBuilder;
use session_keys::{session_auth_or, Session, SessionError, SessionTokenV2};
use swarm_math as math;

mod custody;
mod errors;
mod state;

use custody::*;
use errors::SwarmError;
pub use state::*;

declare_id!("2eyBvSz77oo9HNHFuN1wZJBVcXxqxXMVzy9NySau1huU");

pub const ARENA_SEED: &[u8] = b"arena";
pub const LEDGER_SEED: &[u8] = b"ledger";
pub const ROUND_SEED: &[u8] = b"round";
pub const PLAYER_SEED: &[u8] = b"player";

pub const EPHEMERAL_SPL_TOKEN_PROGRAM_ID: Pubkey = pubkey!("SPLxh1LVZzEkX99H6rqYizhytLWPZVV296zyYDPagv2");
pub const DELEGATION_PROGRAM_ID: Pubkey = pubkey!("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Pubkey = pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/// Each second's price must be recorded within this many seconds of it, or the round is void.
pub const RECORD_GRACE_SECS: i64 = 2;
/// New gates are priced with volatility no older than this.
pub const VOL_MAX_AGE_SECS: i64 = 120;
/// A gate's edges must sit within this share of the current price.
pub const GATE_REACH_BPS: i64 = 500;
/// The rake can never be set above this.
pub const RAKE_CAP_BPS: u16 = 1_000;

#[event]
pub struct GatePlaced {
    pub round_id: u64,
    pub user: Pubkey,
    pub tick: u8,
    pub lo: i64,
    pub hi: i64,
    pub stake: u64,
    pub chance_bps: u16,
}

#[event]
pub struct GatePulled {
    pub round_id: u64,
    pub user: Pubkey,
    pub refund: u64,
}

#[event]
pub struct RoundSplit {
    pub round_id: u64,
    pub players: u32,
    pub gates: u32,
    pub threaded: u32,
    pub pot: u64,
    pub winners_pool: u64,
    pub queens_pool: u64,
    pub fee: u64,
    pub jackpot: u64,
}

#[event]
pub struct RoundVoided {
    pub round_id: u64,
    pub missed_tick: u8,
}

#[event]
pub struct Paid {
    pub round_id: u64,
    pub user: Pubkey,
    pub amount: u64,
    pub threaded: u8,
}

#[ephemeral]
#[program]
pub mod swarm {
    use super::*;

    // ---- base layer --------------------------------------------------------

    /// Creates an arena for one token and one price feed, seeds the jackpot,
    /// and moves the arena's tokens into rollup custody.
    /// Remaining account 0 (optional): the rollup validator to pin to.
    pub fn create_arena(
        ctx: Context<CreateArena>,
        price_feed: Pubkey,
        price_feed_id: [u8; 32],
        round_secs: u32,
        lock_secs: u32,
        settings: Settings,
        seed_jackpot: u64,
    ) -> Result<()> {
        require!(seed_jackpot > 0, SwarmError::ZeroAmount);
        require!(
            round_secs >= 4 && (round_secs as usize) < MAX_TICKS && lock_secs >= 1 && lock_secs < round_secs,
            SwarmError::BadSettings
        );
        check_settings(&settings)?;

        let a = &mut *ctx.accounts;
        a.arena.set_inner(Arena {
            admin: a.admin.key(),
            mint: a.mint.key(),
            price_feed,
            price_feed_id,
            vault: a.vault.key(),
            round_secs,
            lock_secs,
            bump: ctx.bumps.arena,
        });
        a.ledger.set_inner(Ledger {
            arena: a.arena.key(),
            settings,
            jackpot: seed_jackpot,
            fees: 0,
            vol_bps: 0,
            vol_at: 0,
            totals: Totals::default(),
            bump: ctx.bumps.ledger,
        });

        owner_transfer(
            a.admin_tokens.to_account_info(),
            a.vault.to_account_info(),
            a.admin.to_account_info(),
            &a.token_program,
            seed_jackpot,
        )?;

        // Custody on the rollup: an ephemeral ATA for the arena, and the
        // mint's shared vault, both delegated.
        let validator = ctx.remaining_accounts.first().map(|v| v.key());
        let espl = a.ephemeral_token_program.to_account_info();
        let payer = a.admin.to_account_info();
        let system = a.system_program.to_account_info();
        let mint = a.mint.to_account_info();
        let token = a.token_program.to_account_info();
        let ata_program = a.associated_token_program.to_account_info();
        create_ephemeral_ata(&espl, &a.arena_eata, &payer, &a.arena.to_account_info(), &mint, &system)?;
        create_mint_vault(&espl, &a.mint_vault, &payer, &mint, &a.mint_vault_eata, &a.mint_vault_ata, &token, &ata_program, &system)?;
        create_ata_idempotent(&ata_program, &payer, &a.mint_vault_ata, &a.mint_vault, &mint, &system, &token)?;
        delegate_ephemeral_ata(
            &espl,
            &payer,
            &a.mint_vault_eata,
            &a.mint_vault_eata_buffer,
            &a.mint_vault_eata_record,
            &a.mint_vault_eata_metadata,
            &a.delegation_program,
            &system,
            validator,
        )?;
        let signer = ArenaSigner::new(a.arena.mint, price_feed, a.arena.bump);
        let seeds = signer.seeds();
        deposit_to_ephemeral(
            &espl,
            &a.arena_eata,
            &a.mint_vault,
            &mint,
            &a.vault.to_account_info(),
            &a.mint_vault_ata,
            &a.arena.to_account_info(),
            &token,
            seed_jackpot,
            Some(&seeds),
        )?;
        delegate_ephemeral_ata(
            &espl,
            &payer,
            &a.arena_eata,
            &a.arena_eata_buffer,
            &a.arena_eata_record,
            &a.arena_eata_metadata,
            &a.delegation_program,
            &system,
            validator,
        )?;
        Ok(())
    }

    /// Creates one slot of the round ring. Admin only; call for slots `0..RING`.
    pub fn create_round(ctx: Context<CreateRound>, slot: u8) -> Result<()> {
        require!((slot as usize) < RING, SwarmError::BadSettings);
        let round = &mut ctx.accounts.round;
        round.arena = ctx.accounts.arena.key();
        round.slot = slot;
        round.round_id = 0;
        round.phase = Phase::Idle;
        round.bump = ctx.bumps.round;
        Ok(())
    }

    pub fn delegate_round(ctx: Context<DelegateRound>, slot: u8) -> Result<()> {
        let validator = ctx.remaining_accounts.first().map(|v| v.key());
        let arena = ctx.accounts.arena.key();
        ctx.accounts.delegate_round(
            &ctx.accounts.admin,
            &[ROUND_SEED, arena.as_ref(), &[slot]],
            DelegateConfig { validator, ..Default::default() },
        )?;
        Ok(())
    }

    pub fn delegate_ledger(ctx: Context<DelegateLedger>) -> Result<()> {
        let validator = ctx.remaining_accounts.first().map(|v| v.key());
        let arena = ctx.accounts.arena.key();
        ctx.accounts.delegate_ledger(
            &ctx.accounts.admin,
            &[LEDGER_SEED, arena.as_ref()],
            DelegateConfig { validator, ..Default::default() },
        )?;
        Ok(())
    }

    /// Creates a player's account: one hand per ring slot, reused round after round.
    pub fn create_player(ctx: Context<CreatePlayer>) -> Result<()> {
        ctx.accounts.player.set_inner(Player {
            arena: ctx.accounts.arena.key(),
            user: ctx.accounts.user.key(),
            hands: [Hand::default(); RING],
            streak: 0,
            credit: 0,
            record: Record::default(),
            bump: ctx.bumps.player,
        });
        Ok(())
    }

    pub fn delegate_player(ctx: Context<DelegatePlayer>) -> Result<()> {
        let validator = ctx.remaining_accounts.first().map(|v| v.key());
        let arena = ctx.accounts.arena.key();
        let user = ctx.accounts.user.key();
        ctx.accounts.delegate_player(
            &ctx.accounts.payer,
            &[PLAYER_SEED, arena.as_ref(), user.as_ref()],
            DelegateConfig { validator, ..Default::default() },
        )?;
        Ok(())
    }

    /// Commits a player account back to the base layer (on the rollup).
    pub fn undelegate_player(ctx: Context<UndelegatePlayer>) -> Result<()> {
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.player.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    // ---- rollup: admin -----------------------------------------------------

    /// Pause, change the keeper, the stake limits or the rake (bounded).
    pub fn update_settings(ctx: Context<AdminLedger>, settings: Settings) -> Result<()> {
        check_settings(&settings)?;
        ctx.accounts.ledger.settings = settings;
        Ok(())
    }

    /// Sends the fees earned so far to the admin's token account.
    pub fn withdraw_fees(ctx: Context<WithdrawFees>) -> Result<()> {
        let fees = ctx.accounts.ledger.fees;
        require!(fees > 0, SwarmError::NoFees);
        let arena = &ctx.accounts.arena;
        arena_transfer(
            ctx.accounts.vault.to_account_info(),
            ctx.accounts.admin_tokens.to_account_info(),
            arena.to_account_info(),
            &ctx.accounts.token_program,
            fees,
            &ArenaSigner::new(arena.mint, arena.price_feed, arena.bump),
        )?;
        ctx.accounts.ledger.fees = 0;
        Ok(())
    }

    // ---- rollup: keeper ----------------------------------------------------

    /// The keeper posts the recent realised volatility, which prices new
    /// gates. Each update can move it by at most a quarter of the last posted
    /// value, however long ago that was, so pausing updates can't unlock a jump.
    pub fn post_vol(ctx: Context<KeeperLedger>, vol_bps: u32) -> Result<()> {
        let ledger = &mut ctx.accounts.ledger;
        require_keys_eq!(ctx.accounts.keeper.key(), ledger.settings.keeper, SwarmError::NotKeeper);
        ledger.vol_bps = math::next_vol(ledger.vol_bps, vol_bps).ok_or(SwarmError::VolOutOfRange)?;
        ledger.vol_at = Clock::get()?.unix_timestamp;
        Ok(())
    }

    /// Records the oracle price for every second of the round that has come
    /// due. Keeper only. A second recorded more than `RECORD_GRACE_SECS` late
    /// voids the round, so nobody can pick when a price is taken.
    pub fn record(ctx: Context<Record_>, round_id: u64) -> Result<()> {
        let arena = &ctx.accounts.arena;
        let ledger = &mut ctx.accounts.ledger;
        require_keys_eq!(ctx.accounts.keeper.key(), ledger.settings.keeper, SwarmError::NotKeeper);
        require_keys_eq!(ctx.accounts.price_feed.key(), arena.price_feed, SwarmError::WrongFeed);
        let round = &mut ctx.accounts.round;
        require!(round.round_id == round_id, SwarmError::WrongRound);
        require!(round.phase == Phase::Open, SwarmError::NotOpen);

        let now = Clock::get()?.unix_timestamp;
        if let Some(tick) = missed_tick(arena, round, now) {
            void(round, ledger, tick);
            return Ok(());
        }
        let price = read_price(&ctx.accounts.price_feed, &arena.price_feed_id)?;
        let start = arena.start_of(round_id);
        for k in 1..=arena.round_secs as usize {
            if round.recorded & (1 << k) == 0 && now >= start + k as i64 {
                round.prices[k] = price;
                round.recorded |= 1 << k;
            }
        }
        if round.fully_recorded(arena.round_secs) {
            round.phase = Phase::Scoring;
            if round.players == 0 {
                split_round(round, ledger);
            }
        }
        Ok(())
    }

    // ---- rollup: anyone ----------------------------------------------------

    /// Puts an upcoming round into its ring slot.
    pub fn open_round(ctx: Context<OpenRound>, round_id: u64) -> Result<()> {
        let arena = &ctx.accounts.arena;
        let now = Clock::get()?.unix_timestamp;
        let round = &mut ctx.accounts.round;
        require!(round.phase == Phase::Idle, SwarmError::SlotBusy);
        // only rounds still taking gates, and no further ahead than the ring covers
        let horizon = now + (RING as i64 - 1) * arena.round_secs as i64;
        require!(
            round_id > round.round_id && arena.lock_of(round_id) > now && arena.start_of(round_id) <= horizon,
            SwarmError::CantOpen
        );
        round.reset(round_id);
        Ok(())
    }

    /// Voids a round whose price wasn't recorded in time, so stakes are
    /// refunded even if the keeper is down.
    pub fn void_missed(ctx: Context<Crank>, round_id: u64) -> Result<()> {
        let arena = &ctx.accounts.arena;
        let round = &mut ctx.accounts.round;
        require!(round.round_id == round_id, SwarmError::WrongRound);
        require!(round.phase == Phase::Open, SwarmError::NotOpen);
        let tick = missed_tick(arena, round, Clock::get()?.unix_timestamp).ok_or(SwarmError::NotVoid)?;
        void(round, &mut ctx.accounts.ledger, tick);
        Ok(())
    }

    /// Marks which gates were threaded. Remaining accounts: Player accounts.
    /// Once every player in the round is scored, the round is split.
    pub fn score<'info>(ctx: Context<'info, Crank<'info>>, round_id: u64) -> Result<()> {
        let arena_key = ctx.accounts.arena.key();
        let round = &mut ctx.accounts.round;
        require!(round.round_id == round_id, SwarmError::WrongRound);
        require!(round.phase == Phase::Scoring, SwarmError::NotScoring);
        let slot = ring_slot(round_id) as usize;

        for info in ctx.remaining_accounts.iter() {
            let mut player = Account::<Player>::try_from(info)?;
            require_keys_eq!(player.arena, arena_key, SwarmError::WrongArena);
            let hand = &mut player.hands[slot];
            if hand.stage != Stage::Placed || hand.round_id != round_id {
                continue;
            }
            for g in hand.gates[..hand.count as usize].iter_mut() {
                let price = round.prices[g.tick as usize];
                g.threaded = g.lo <= price && price <= g.hi;
                if g.threaded {
                    round.threaded += 1;
                    round.threaded_weight = round.threaded_weight.checked_add(g.weight).ok_or(SwarmError::Overflow)?;
                    if math::is_queen(g.chance_bps) {
                        round.queen_weight = round.queen_weight.checked_add(g.weight).ok_or(SwarmError::Overflow)?;
                    }
                }
            }
            hand.stage = Stage::Scored;
            round.scored += 1;
            player.exit(&crate::ID)?;
        }
        if round.scored == round.players {
            split_round(round, &mut ctx.accounts.ledger);
        }
        Ok(())
    }

    /// Credits each scored player their share and updates streaks.
    /// Remaining accounts: Player accounts. After the last one, rounding dust
    /// goes to the jackpot and the slot is free again.
    pub fn pay<'info>(ctx: Context<'info, Crank<'info>>, round_id: u64) -> Result<()> {
        let arena_key = ctx.accounts.arena.key();
        let round = &mut ctx.accounts.round;
        let ledger = &mut ctx.accounts.ledger;
        require!(round.round_id == round_id, SwarmError::WrongRound);
        require!(round.phase == Phase::Paying, SwarmError::NotPaying);
        let slot = ring_slot(round_id) as usize;

        for info in ctx.remaining_accounts.iter() {
            let mut player = Account::<Player>::try_from(info)?;
            require_keys_eq!(player.arena, arena_key, SwarmError::WrongArena);
            let hand = player.hands[slot];
            if hand.stage != Stage::Scored || hand.round_id != round_id {
                continue;
            }
            let mut amount = 0u64;
            let mut threaded = 0u8;
            for g in hand.live_gates().iter().filter(|g| g.threaded) {
                threaded += 1;
                amount += math::pro_rata(round.winners_pool, g.weight, round.threaded_weight);
                if math::is_queen(g.chance_bps) {
                    amount += math::queen_win(round.queens_pool, g.weight, round.queen_weight, g.stake);
                }
            }
            player.credit = player.credit.checked_add(amount).ok_or(SwarmError::Overflow)?;
            player.streak = if threaded > 0 { (player.streak + 1).min(math::STREAK_CAP) } else { 0 };
            player.record.threaded += threaded as u64;
            player.record.won += amount;
            player.record.best_streak = player.record.best_streak.max(player.streak);
            player.hands[slot] = Hand::default();
            player.exit(&crate::ID)?;

            round.paid_out += amount;
            round.settled += 1;
            ledger.totals.paid += amount;
            ledger.totals.biggest_win = ledger.totals.biggest_win.max(amount);
            emit!(Paid { round_id, user: player.user, amount, threaded });
        }
        if round.settled == round.players {
            ledger.jackpot += round.winners_pool + round.queens_pool - round.paid_out;
            round.phase = Phase::Idle;
        }
        Ok(())
    }

    /// Refunds every stake of a void round in full, as credit.
    /// Remaining accounts: Player accounts.
    pub fn refund<'info>(ctx: Context<'info, Crank<'info>>, round_id: u64) -> Result<()> {
        let arena_key = ctx.accounts.arena.key();
        let round = &mut ctx.accounts.round;
        require!(round.round_id == round_id, SwarmError::WrongRound);
        require!(round.phase == Phase::Void, SwarmError::NotVoid);
        let slot = ring_slot(round_id) as usize;

        for info in ctx.remaining_accounts.iter() {
            let mut player = Account::<Player>::try_from(info)?;
            require_keys_eq!(player.arena, arena_key, SwarmError::WrongArena);
            let hand = player.hands[slot];
            if hand.stage == Stage::Empty || hand.round_id != round_id {
                continue;
            }
            let back: u64 = hand.live_gates().iter().map(|g| g.stake).sum();
            player.credit = player.credit.checked_add(back).ok_or(SwarmError::Overflow)?;
            player.hands[slot] = Hand::default();
            player.exit(&crate::ID)?;
            round.paid_out += back;
            round.settled += 1;
        }
        if round.settled == round.players {
            // what pulled-out gates left in the pot joins the jackpot
            ctx.accounts.ledger.jackpot += round.pot - round.paid_out;
            round.phase = Phase::Idle;
        }
        Ok(())
    }

    // ---- rollup: players (wallet or session key) ----------------------------

    /// Places a gate: the price range `[lo, hi]` at second `tick` of round
    /// `round_id`, staking `stake`. Its chance is fixed now, from the oracle
    /// price and the posted volatility.
    #[session_auth_or(ctx.accounts.user.key() == ctx.accounts.signer.key(), SessionError::InvalidToken)]
    pub fn place_gate(ctx: Context<Play>, round_id: u64, tick: u8, lo: i64, hi: i64, stake: u64) -> Result<()> {
        let arena = &ctx.accounts.arena;
        let ledger = &ctx.accounts.ledger;
        let s = &ledger.settings;
        require!(!s.paused, SwarmError::Paused);
        require!(stake >= s.min_stake && stake <= s.max_stake, SwarmError::StakeOutOfRange);
        let now = Clock::get()?.unix_timestamp;
        require_taking_gates(arena, &ctx.accounts.round, round_id, now)?;
        require!(tick >= 1 && tick as u32 <= arena.round_secs && hi > lo, SwarmError::BadGate);
        require_keys_eq!(ctx.accounts.price_feed.key(), arena.price_feed, SwarmError::WrongFeed);
        let price = read_price(&ctx.accounts.price_feed, &arena.price_feed_id)?;
        let reach = price.saturating_mul(GATE_REACH_BPS) / math::BPS as i64;
        require!((lo - price).abs() <= reach && (hi - price).abs() <= reach, SwarmError::GateTooFar);
        require!(ledger.vol_bps > 0 && now - ledger.vol_at <= VOL_MAX_AGE_SECS, SwarmError::VolStale);
        let secs_ahead = arena.start_of(round_id) + tick as i64 - now;
        let chance = math::chance_bps(price, lo, hi, secs_ahead, ledger.vol_bps);
        require!(chance <= math::TOO_SAFE_BPS, SwarmError::GateTooSafe);

        let slot = ring_slot(round_id) as usize;
        let hand = ctx.accounts.player.hands[slot];
        let first = hand.stage == Stage::Empty;
        require!(first || (hand.stage == Stage::Placed && hand.round_id == round_id), SwarmError::HandBusy);
        require!((hand.count as usize) < MAX_GATES_PER_ROUND, SwarmError::HandFull);
        // all of a player's gates in a round together stay under the same cap
        // as one gate, so two gates on either side of the price can't make a
        // near-sure win
        let held: u32 = if first { 0 } else { hand.live_gates().iter().map(|g| g.chance_bps as u32).sum() };
        require!(held + chance as u32 <= math::TOO_SAFE_BPS as u32, SwarmError::HandTooSafe);

        // take the stake: directly if the wallet signed, through the arena's
        // approval if a session key signed
        if ctx.accounts.signer.key() == ctx.accounts.user.key() {
            owner_transfer(
                ctx.accounts.user_tokens.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                ctx.accounts.signer.to_account_info(),
                &ctx.accounts.token_program,
                stake,
            )?;
        } else {
            require_arena_approved(&ctx.accounts.user_tokens, arena.key(), stake)?;
            arena_transfer(
                ctx.accounts.user_tokens.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                arena.to_account_info(),
                &ctx.accounts.token_program,
                stake,
                &ArenaSigner::new(arena.mint, arena.price_feed, arena.bump),
            )?;
        }

        let player = &mut ctx.accounts.player;
        let weight = math::gate_weight(stake, chance, player.streak);
        let hand = &mut player.hands[slot];
        if first {
            *hand = Hand { round_id, stage: Stage::Placed, ..Default::default() };
        }
        hand.gates[hand.count as usize] = Gate { tick, lo, hi, stake, chance_bps: chance, weight, threaded: false };
        hand.count += 1;
        player.record.gates += 1;
        player.record.staked += stake;

        let round = &mut ctx.accounts.round;
        if first {
            round.players += 1;
        }
        round.gates += 1;
        round.pot = round.pot.checked_add(stake).ok_or(SwarmError::Overflow)?;
        let totals = &mut ctx.accounts.ledger.totals;
        totals.gates += 1;
        totals.staked += stake;

        emit!(GatePlaced { round_id, user: ctx.accounts.user.key(), tick, lo, hi, stake, chance_bps: chance });
        Ok(())
    }

    /// Pulls gate `index` out before lock, returning 90% of its stake.
    #[session_auth_or(ctx.accounts.user.key() == ctx.accounts.signer.key(), SessionError::InvalidToken)]
    pub fn pull_out(ctx: Context<Play>, round_id: u64, index: u8) -> Result<()> {
        let arena = &ctx.accounts.arena;
        require_taking_gates(arena, &ctx.accounts.round, round_id, Clock::get()?.unix_timestamp)?;
        let slot = ring_slot(round_id) as usize;
        let hand = ctx.accounts.player.hands[slot];
        require!(
            hand.stage == Stage::Placed && hand.round_id == round_id && index < hand.count,
            SwarmError::NoSuchGate
        );
        let stake = hand.gates[index as usize].stake;
        let back = math::pull_out_refund(stake);
        arena_transfer(
            ctx.accounts.vault.to_account_info(),
            ctx.accounts.user_tokens.to_account_info(),
            arena.to_account_info(),
            &ctx.accounts.token_program,
            back,
            &ArenaSigner::new(arena.mint, arena.price_feed, arena.bump),
        )?;

        let player = &mut ctx.accounts.player;
        let hand = &mut player.hands[slot];
        let last = hand.count as usize - 1;
        hand.gates[index as usize] = hand.gates[last];
        hand.gates[last] = Gate::default();
        hand.count -= 1;
        player.record.gates -= 1;
        player.record.staked -= stake;
        let round = &mut ctx.accounts.round;
        if player.hands[slot].count == 0 {
            player.hands[slot] = Hand::default();
            round.players -= 1;
        }
        round.gates -= 1;
        round.pot -= back;
        let totals = &mut ctx.accounts.ledger.totals;
        totals.gates -= 1;
        totals.staked -= stake;
        emit!(GatePulled { round_id, user: ctx.accounts.user.key(), refund: back });
        Ok(())
    }

    /// Moves the player's winnings and refunds to their token account.
    #[session_auth_or(ctx.accounts.user.key() == ctx.accounts.signer.key(), SessionError::InvalidToken)]
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let amount = ctx.accounts.player.credit;
        require!(amount > 0, SwarmError::NothingToClaim);
        let arena = &ctx.accounts.arena;
        arena_transfer(
            ctx.accounts.vault.to_account_info(),
            ctx.accounts.user_tokens.to_account_info(),
            arena.to_account_info(),
            &ctx.accounts.token_program,
            amount,
            &ArenaSigner::new(arena.mint, arena.price_feed, arena.bump),
        )?;
        ctx.accounts.player.credit = 0;
        Ok(())
    }
}

fn check_settings(s: &Settings) -> Result<()> {
    require!(
        s.min_stake > 0 && s.max_stake >= s.min_stake && s.rake_bps <= RAKE_CAP_BPS && s.fee_bps <= s.rake_bps,
        SwarmError::BadSettings
    );
    Ok(())
}

fn require_taking_gates(arena: &Arena, round: &Round, round_id: u64, now: i64) -> Result<()> {
    require!(round.round_id == round_id, SwarmError::WrongRound);
    require!(round.phase == Phase::Open, SwarmError::NotOpen);
    require!(now <= arena.lock_of(round_id), SwarmError::Locked);
    Ok(())
}

/// The first second of an open round that is past its grace and still unrecorded.
fn missed_tick(arena: &Arena, round: &Round, now: i64) -> Option<u8> {
    let start = arena.start_of(round.round_id);
    (1..=arena.round_secs as usize)
        .find(|&k| round.recorded & (1 << k) == 0 && now > start + k as i64 + RECORD_GRACE_SECS)
        .map(|k| k as u8)
}

fn void(round: &mut Round, ledger: &mut Ledger, missed_tick: u8) {
    round.phase = Phase::Void;
    ledger.totals.voided += 1;
    if round.players == 0 {
        ledger.jackpot += round.pot;
        round.phase = Phase::Idle;
    }
    emit!(RoundVoided { round_id: round.round_id, missed_tick });
}

/// Splits the pot (see `swarm_math::split`) and moves the round on to paying.
fn split_round(round: &mut Round, ledger: &mut Ledger) {
    let s = math::split(math::Finished {
        pot: round.pot,
        jackpot: ledger.jackpot,
        rake_bps: ledger.settings.rake_bps,
        fee_bps: ledger.settings.fee_bps,
        rush: math::is_rush(round.round_id),
        any_threaded: round.threaded_weight > 0,
        any_queen: round.queen_weight > 0,
    });
    ledger.fees += s.fee;
    ledger.jackpot = s.jackpot;
    round.winners_pool = s.winners;
    round.queens_pool = s.queens;
    round.phase = if round.players == 0 { Phase::Idle } else { Phase::Paying };
    if round.players > 0 {
        ledger.totals.rounds += 1;
    }
    emit!(RoundSplit {
        round_id: round.round_id,
        players: round.players,
        gates: round.gates,
        threaded: round.threaded,
        pot: round.pot,
        winners_pool: s.winners,
        queens_pool: s.queens,
        fee: s.fee,
        jackpot: s.jackpot,
    });
}

// ---- accounts ------------------------------------------------------------------

#[derive(Accounts)]
#[instruction(price_feed: Pubkey)]
pub struct CreateArena<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(
        init,
        payer = admin,
        space = 8 + Arena::INIT_SPACE,
        seeds = [ARENA_SEED, mint.key().as_ref(), price_feed.as_ref()],
        bump
    )]
    pub arena: Box<Account<'info, Arena>>,
    #[account(init, payer = admin, space = 8 + Ledger::INIT_SPACE, seeds = [LEDGER_SEED, arena.key().as_ref()], bump)]
    pub ledger: Box<Account<'info, Ledger>>,
    /// The arena's own token account on the base layer.
    #[account(init_if_needed, payer = admin, associated_token::mint = mint, associated_token::authority = arena)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, token::authority = admin)]
    pub admin_tokens: Box<Account<'info, TokenAccount>>,
    /// CHECK: address checked; created and delegated by the ephemeral token program.
    #[account(mut, address = ephemeral_ata_address(&arena.key(), &mint.key()) @ SwarmError::WrongEphemeralAta)]
    pub arena_eata: UncheckedAccount<'info>,
    /// CHECK: address checked; delegation buffer.
    #[account(mut, address = espl_buffer_address(&arena_eata.key()) @ SwarmError::WrongDelegationPda)]
    pub arena_eata_buffer: UncheckedAccount<'info>,
    /// CHECK: address checked; delegation record.
    #[account(mut, address = delegation_record_address(&arena_eata.key()) @ SwarmError::WrongDelegationPda)]
    pub arena_eata_record: UncheckedAccount<'info>,
    /// CHECK: address checked; delegation metadata.
    #[account(mut, address = delegation_metadata_address(&arena_eata.key()) @ SwarmError::WrongDelegationPda)]
    pub arena_eata_metadata: UncheckedAccount<'info>,
    /// CHECK: address checked; the ephemeral token program's vault for this mint.
    #[account(mut, address = mint_vault_address(&mint.key()) @ SwarmError::WrongVault)]
    pub mint_vault: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(mut, address = ephemeral_ata_address(&mint_vault.key(), &mint.key()) @ SwarmError::WrongEphemeralAta)]
    pub mint_vault_eata: UncheckedAccount<'info>,
    /// CHECK: address checked; created idempotently.
    #[account(mut, address = ata_address(&mint_vault.key(), &mint.key()) @ SwarmError::WrongVault)]
    pub mint_vault_ata: UncheckedAccount<'info>,
    /// CHECK: address checked; delegation buffer.
    #[account(mut, address = espl_buffer_address(&mint_vault_eata.key()) @ SwarmError::WrongDelegationPda)]
    pub mint_vault_eata_buffer: UncheckedAccount<'info>,
    /// CHECK: address checked; delegation record.
    #[account(mut, address = delegation_record_address(&mint_vault_eata.key()) @ SwarmError::WrongDelegationPda)]
    pub mint_vault_eata_record: UncheckedAccount<'info>,
    /// CHECK: address checked; delegation metadata.
    #[account(mut, address = delegation_metadata_address(&mint_vault_eata.key()) @ SwarmError::WrongDelegationPda)]
    pub mint_vault_eata_metadata: UncheckedAccount<'info>,
    /// CHECK: fixed program id.
    #[account(address = EPHEMERAL_SPL_TOKEN_PROGRAM_ID)]
    pub ephemeral_token_program: UncheckedAccount<'info>,
    /// CHECK: fixed program id.
    #[account(address = DELEGATION_PROGRAM_ID)]
    pub delegation_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct CreateRound<'info> {
    #[account(mut, address = arena.admin @ SwarmError::NotAdmin)]
    pub admin: Signer<'info>,
    pub arena: Account<'info, Arena>,
    #[account(init, payer = admin, space = 8 + Round::INIT_SPACE, seeds = [ROUND_SEED, arena.key().as_ref(), &[slot]], bump)]
    pub round: Box<Account<'info, Round>>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(slot: u8)]
pub struct DelegateRound<'info> {
    #[account(mut, address = arena.admin @ SwarmError::NotAdmin)]
    pub admin: Signer<'info>,
    pub arena: Account<'info, Arena>,
    /// CHECK: seeds checked; delegated to the rollup.
    #[account(mut, del, seeds = [ROUND_SEED, arena.key().as_ref(), &[slot]], bump)]
    pub round: UncheckedAccount<'info>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateLedger<'info> {
    #[account(mut, address = arena.admin @ SwarmError::NotAdmin)]
    pub admin: Signer<'info>,
    pub arena: Account<'info, Arena>,
    /// CHECK: seeds checked; delegated to the rollup.
    #[account(mut, del, seeds = [LEDGER_SEED, arena.key().as_ref()], bump)]
    pub ledger: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct CreatePlayer<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: the player's wallet.
    pub user: UncheckedAccount<'info>,
    pub arena: Account<'info, Arena>,
    #[account(
        init,
        payer = payer,
        space = 8 + Player::INIT_SPACE,
        seeds = [PLAYER_SEED, arena.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub player: Box<Account<'info, Player>>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
pub struct DelegatePlayer<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub user: Signer<'info>,
    pub arena: Account<'info, Arena>,
    /// CHECK: seeds checked; delegated to the rollup.
    #[account(mut, del, seeds = [PLAYER_SEED, arena.key().as_ref(), user.key().as_ref()], bump)]
    pub player: UncheckedAccount<'info>,
}

#[commit]
#[derive(Accounts)]
pub struct UndelegatePlayer<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub user: Signer<'info>,
    pub arena: Account<'info, Arena>,
    #[account(mut, seeds = [PLAYER_SEED, arena.key().as_ref(), user.key().as_ref()], bump = player.bump)]
    pub player: Account<'info, Player>,
}

#[derive(Accounts)]
pub struct AdminLedger<'info> {
    #[account(address = arena.admin @ SwarmError::NotAdmin)]
    pub admin: Signer<'info>,
    #[account(seeds = [ARENA_SEED, arena.mint.as_ref(), arena.price_feed.as_ref()], bump = arena.bump)]
    pub arena: Account<'info, Arena>,
    #[account(mut, seeds = [LEDGER_SEED, arena.key().as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
}

#[derive(Accounts)]
pub struct WithdrawFees<'info> {
    #[account(address = arena.admin @ SwarmError::NotAdmin)]
    pub admin: Signer<'info>,
    #[account(seeds = [ARENA_SEED, arena.mint.as_ref(), arena.price_feed.as_ref()], bump = arena.bump)]
    pub arena: Box<Account<'info, Arena>>,
    #[account(mut, seeds = [LEDGER_SEED, arena.key().as_ref()], bump = ledger.bump)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut, address = arena.vault @ SwarmError::WrongVault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = arena.mint, token::authority = admin)]
    pub admin_tokens: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct KeeperLedger<'info> {
    pub keeper: Signer<'info>,
    #[account(seeds = [ARENA_SEED, arena.mint.as_ref(), arena.price_feed.as_ref()], bump = arena.bump)]
    pub arena: Account<'info, Arena>,
    #[account(mut, seeds = [LEDGER_SEED, arena.key().as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct Record_<'info> {
    pub keeper: Signer<'info>,
    #[account(seeds = [ARENA_SEED, arena.mint.as_ref(), arena.price_feed.as_ref()], bump = arena.bump)]
    pub arena: Account<'info, Arena>,
    #[account(mut, seeds = [LEDGER_SEED, arena.key().as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
    #[account(mut, seeds = [ROUND_SEED, arena.key().as_ref(), &[ring_slot(round_id)]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    /// CHECK: the oracle's price account; key checked against the arena.
    pub price_feed: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct OpenRound<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [ARENA_SEED, arena.mint.as_ref(), arena.price_feed.as_ref()], bump = arena.bump)]
    pub arena: Account<'info, Arena>,
    #[account(mut, seeds = [ROUND_SEED, arena.key().as_ref(), &[ring_slot(round_id)]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
}

/// Scoring, payout, refund and void cranks. Players come as remaining accounts.
#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct Crank<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [ARENA_SEED, arena.mint.as_ref(), arena.price_feed.as_ref()], bump = arena.bump)]
    pub arena: Account<'info, Arena>,
    #[account(mut, seeds = [LEDGER_SEED, arena.key().as_ref()], bump = ledger.bump)]
    pub ledger: Account<'info, Ledger>,
    #[account(mut, seeds = [ROUND_SEED, arena.key().as_ref(), &[ring_slot(round_id)]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
}

/// Placing and pulling gates, signed by the wallet or its session key.
#[derive(Accounts, Session)]
#[instruction(round_id: u64)]
pub struct Play<'info> {
    pub signer: Signer<'info>,
    /// CHECK: the player's wallet; the session token's authority.
    pub user: UncheckedAccount<'info>,
    #[account(seeds = [ARENA_SEED, arena.mint.as_ref(), arena.price_feed.as_ref()], bump = arena.bump)]
    pub arena: Box<Account<'info, Arena>>,
    #[account(mut, seeds = [LEDGER_SEED, arena.key().as_ref()], bump = ledger.bump)]
    pub ledger: Box<Account<'info, Ledger>>,
    #[account(mut, seeds = [ROUND_SEED, arena.key().as_ref(), &[ring_slot(round_id)]], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [PLAYER_SEED, arena.key().as_ref(), user.key().as_ref()], bump = player.bump)]
    pub player: Box<Account<'info, Player>>,
    #[account(mut, token::mint = arena.mint, token::authority = user)]
    pub user_tokens: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = arena.vault @ SwarmError::WrongVault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: the oracle's price account; key checked against the arena.
    pub price_feed: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    #[session(signer = signer, authority = user.key())]
    pub session_token: Option<Account<'info, SessionTokenV2>>,
}

#[derive(Accounts, Session)]
pub struct Claim<'info> {
    pub signer: Signer<'info>,
    /// CHECK: the player's wallet; the session token's authority.
    pub user: UncheckedAccount<'info>,
    #[account(seeds = [ARENA_SEED, arena.mint.as_ref(), arena.price_feed.as_ref()], bump = arena.bump)]
    pub arena: Box<Account<'info, Arena>>,
    #[account(mut, seeds = [PLAYER_SEED, arena.key().as_ref(), user.key().as_ref()], bump = player.bump)]
    pub player: Box<Account<'info, Player>>,
    #[account(mut, token::mint = arena.mint, token::authority = user)]
    pub user_tokens: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = arena.vault @ SwarmError::WrongVault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    #[session(signer = signer, authority = user.key())]
    pub session_token: Option<Account<'info, SessionTokenV2>>,
}
