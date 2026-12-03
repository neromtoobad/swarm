use anchor_lang::prelude::*;

/// Round accounts form a fixed ring that is reused forever, so the rollup never
/// has to create an account. Round `id` lives in slot `id % RING`.
pub const RING: usize = 5;
/// Recorded prices per round, one per whole second; `round_secs` must be below this.
pub const MAX_TICKS: usize = 32;
/// Room for gates in a hand. The account layout keeps three slots; only
/// `MAX_GATES_PER_ROUND` of them can be filled.
pub const GATES_PER_PLAYER: usize = 3;
/// A player can drop at most this many gates in one round.
pub const MAX_GATES_PER_ROUND: usize = 2;

pub fn ring_slot(round_id: u64) -> u8 {
    (round_id % RING as u64) as u8
}

/// One arena per token and price feed. Created on the base layer and never
/// delegated, so its fields are fixed after creation. Everything that changes
/// lives in the delegated `Ledger`.
#[account]
#[derive(InitSpace)]
pub struct Arena {
    pub admin: Pubkey,
    pub mint: Pubkey,
    pub price_feed: Pubkey,
    pub price_feed_id: [u8; 32],
    /// The arena's own token account: every stake, pot, jackpot, fee and
    /// unclaimed credit sits here.
    pub vault: Pubkey,
    pub round_secs: u32,
    pub lock_secs: u32,
    pub bump: u8,
}

impl Arena {
    pub fn start_of(&self, round_id: u64) -> i64 {
        round_id as i64 * self.round_secs as i64
    }

    pub fn lock_of(&self, round_id: u64) -> i64 {
        self.start_of(round_id) - self.lock_secs as i64
    }
}

/// Settings the admin can change.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug, PartialEq, Eq)]
pub struct Settings {
    /// No new gates while paused. Rounds in play still settle, and claims still work.
    pub paused: bool,
    /// The only key that may record prices and post volatility.
    pub keeper: Pubkey,
    pub min_stake: u64,
    pub max_stake: u64,
    /// Taken from every pot; `fee_bps` of the pot is the fee, the rest of the rake feeds the jackpot.
    pub rake_bps: u16,
    pub fee_bps: u16,
}

/// Running totals for the arena, kept on chain so anyone can check the numbers.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, Debug)]
pub struct Totals {
    pub gates: u64,
    pub staked: u64,
    pub paid: u64,
    pub rounds: u64,
    pub voided: u64,
    pub biggest_win: u64,
}

/// The arena's moving parts, delegated to the rollup.
#[account]
#[derive(InitSpace)]
pub struct Ledger {
    pub arena: Pubkey,
    pub settings: Settings,
    pub jackpot: u64,
    /// Fees earned and not yet withdrawn.
    pub fees: u64,
    /// The keeper's last annualised volatility, which prices new gates, and when it was posted.
    pub vol_bps: u32,
    pub vol_at: i64,
    pub totals: Totals,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum Phase {
    /// Free: never used, or finished.
    Idle,
    /// Taking gates until lock, then recording a price each second.
    Open,
    /// Every second recorded; checking which gates were threaded.
    Scoring,
    /// Split; crediting the winners.
    Paying,
    /// A second was missed, so every stake goes back in full.
    Void,
}

#[account]
#[derive(InitSpace)]
pub struct Round {
    pub arena: Pubkey,
    pub slot: u8,
    pub round_id: u64,
    pub phase: Phase,
    pub pot: u64,
    /// The price recorded at each second of the round (index 1..=round_secs).
    pub prices: [i64; MAX_TICKS],
    /// Bit k is set once second k is recorded.
    pub recorded: u32,
    /// Players holding gates in this round, and how many have been scored and paid.
    pub players: u32,
    pub scored: u32,
    pub settled: u32,
    pub gates: u32,
    pub threaded: u32,
    pub threaded_weight: u64,
    pub queen_weight: u64,
    /// The split, once scored.
    pub winners_pool: u64,
    pub queens_pool: u64,
    pub paid_out: u64,
    pub bump: u8,
}

impl Round {
    pub fn fully_recorded(&self, round_secs: u32) -> bool {
        let want = (((1u64 << (round_secs + 1)) - 1) & !1) as u32; // bits 1..=round_secs
        self.recorded & want == want
    }

    pub fn reset(&mut self, round_id: u64) {
        let (arena, slot, bump) = (self.arena, self.slot, self.bump);
        *self = Round {
            arena,
            slot,
            round_id,
            phase: Phase::Open,
            pot: 0,
            prices: [0; MAX_TICKS],
            recorded: 0,
            players: 0,
            scored: 0,
            settled: 0,
            gates: 0,
            threaded: 0,
            threaded_weight: 0,
            queen_weight: 0,
            winners_pool: 0,
            queens_pool: 0,
            paid_out: 0,
            bump,
        };
    }
}

/// A price range at one second of a round.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, Debug)]
pub struct Gate {
    pub tick: u8,
    pub lo: i64,
    pub hi: i64,
    pub stake: u64,
    /// The chance it had when placed, and its share weight.
    pub chance_bps: u16,
    pub weight: u64,
    pub threaded: bool,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, PartialEq, Eq, InitSpace, Debug)]
pub enum Stage {
    #[default]
    Empty,
    Placed,
    Scored,
}

/// One player's gates in one round.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, Debug)]
pub struct Hand {
    pub round_id: u64,
    pub stage: Stage,
    pub count: u8,
    pub gates: [Gate; GATES_PER_PLAYER],
}

impl Hand {
    pub fn live_gates(&self) -> &[Gate] {
        &self.gates[..self.count as usize]
    }
}

/// A player's lifetime numbers, for the leaderboard and stats.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace, Debug)]
pub struct Record {
    pub gates: u64,
    pub threaded: u64,
    pub staked: u64,
    pub won: u64,
    pub best_streak: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Player {
    pub arena: Pubkey,
    pub user: Pubkey,
    /// One hand per ring slot.
    pub hands: [Hand; RING],
    /// Rounds in a row with a threaded gate.
    pub streak: u8,
    /// Winnings and refunds waiting to be claimed.
    pub credit: u64,
    pub record: Record,
    pub bump: u8,
}
