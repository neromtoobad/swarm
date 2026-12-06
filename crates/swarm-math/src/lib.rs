//! The numbers behind SWARM gates.
//!
//! A gate is a price range at one second of a round. When it is placed, it is
//! priced: the chance that the price sits inside the range at that second.
//! Every gate the price threads shares the pot by `stake ÷ chance`, so a tight
//! gate earns more than a wide one for the same stake. Nothing here touches
//! accounts, so the program, the keeper and the tests all use the same code.
#![no_std]

/// Basis points: 10_000 = 100%.
pub const BPS: u64 = 10_000;
const SECS_PER_YEAR: f64 = 31_536_000.0;

/// Chances are clamped to `[CHANCE_FLOOR_BPS, CHANCE_CEIL_BPS]`.
pub const CHANCE_FLOOR_BPS: u16 = 200;
pub const CHANCE_CEIL_BPS: u16 = 9_900;
/// A gate likelier than this is refused: gates top out at a medium (coin-flip)
/// length, so nobody can buy a near-sure thing.
pub const TOO_SAFE_BPS: u16 = 5_000;
/// The sum of one player's gates in a round is held to this, so the chance
/// that any of them threads is at most this: a second gate gets some room,
/// but two gates on either side of the price can't make a near-sure win.
pub const HAND_SAFE_BPS: u16 = 6_500;

/// A threaded gate placed at this chance or lower is a queen gate.
pub const QUEEN_MAX_BPS: u16 = 1_000;
/// Queens split this share of the jackpot.
pub const QUEEN_JACKPOT_BPS: u64 = 5_000;
/// A queen takes at most this many times its stake from the jackpot, so a
/// minimum-stake queen can't empty it. What it can't take stays in the jackpot.
pub const QUEEN_CAP_X: u64 = 5;

/// A round with winners pays this share of the jackpot on top of the pot,
/// capped at `DRIP_POT_CAP_BPS` of the pot.
pub const DRIP_BPS: u64 = 500;
pub const DRIP_POT_CAP_BPS: u64 = 1_000;
/// Every `RUSH_EVERY`th round is a honey rush: a bigger drip, capped at
/// `RUSH_DRIP_POT_CAP_BPS` of the pot. Both caps keep even the safest gate
/// (50%) playing alone below break-even: 0.50 × (0.95 + 0.20) < 1.
pub const RUSH_DRIP_BPS: u64 = 1_500;
pub const RUSH_DRIP_POT_CAP_BPS: u64 = 2_000;
pub const RUSH_EVERY: u64 = 5;

/// Each round in a row with a threaded gate adds this to the weight of the next gates.
pub const STREAK_BONUS_BPS: u64 = 1_000;
pub const STREAK_CAP: u8 = 5;

/// Pulling a gate out before lock returns this share of its stake; the rest stays in the pot.
pub const PULL_OUT_REFUND_BPS: u64 = 9_000;

/// Volatility the keeper may post, annualised, and how far one update may move it.
pub const VOL_FLOOR_BPS: u32 = 600;
pub const VOL_CEIL_BPS: u32 = 25_000;
pub const VOL_STEP_BPS: u64 = 2_500;

fn normal_cdf(z: f64) -> f64 {
    0.5 * (1.0 + libm::erf(z / core::f64::consts::SQRT_2))
}

/// The chance, in bps, that a price now at `price` sits in `[lo, hi]` after
/// `secs_ahead` seconds, if it moves as a random walk with annualised
/// volatility `vol_bps`. Clamped to `[CHANCE_FLOOR_BPS, CHANCE_CEIL_BPS]`.
pub fn chance_bps(price: i64, lo: i64, hi: i64, secs_ahead: i64, vol_bps: u32) -> u16 {
    let years = secs_ahead.max(1) as f64 / SECS_PER_YEAR;
    let sigma = price as f64 * (vol_bps as f64 / BPS as f64) * libm::sqrt(years);
    let p = if sigma > 0.0 {
        normal_cdf((hi - price) as f64 / sigma) - normal_cdf((lo - price) as f64 / sigma)
    } else if (lo..=hi).contains(&price) {
        1.0
    } else {
        0.0
    };
    let bps = libm::round(p * BPS as f64) as i64;
    bps.clamp(CHANCE_FLOOR_BPS as i64, CHANCE_CEIL_BPS as i64) as u16
}

pub fn is_queen(chance_bps: u16) -> bool {
    chance_bps <= QUEEN_MAX_BPS
}

pub fn is_rush(round_id: u64) -> bool {
    round_id % RUSH_EVERY == 0
}

/// A gate's share weight: `stake ÷ chance`, plus the streak bonus.
pub fn gate_weight(stake: u64, chance_bps: u16, streak: u8) -> u64 {
    let bonus = BPS + streak.min(STREAK_CAP) as u64 * STREAK_BONUS_BPS;
    let w = stake as u128 * BPS as u128 / chance_bps.max(1) as u128 * bonus as u128 / BPS as u128;
    w.min(u64::MAX as u128) as u64
}

/// What a player gets back for pulling a gate out before lock.
pub fn pull_out_refund(stake: u64) -> u64 {
    (stake as u128 * PULL_OUT_REFUND_BPS as u128 / BPS as u128) as u64
}

/// `amount × part ÷ whole`, rounded down. Rounding dust goes back to the jackpot.
pub fn pro_rata(amount: u64, part: u64, whole: u64) -> u64 {
    if whole == 0 {
        return 0;
    }
    (amount as u128 * part as u128 / whole as u128) as u64
}

/// A threaded queen's take from the queens' pool: its share by weight, but
/// never more than `QUEEN_CAP_X` times its stake.
pub fn queen_win(pool: u64, weight: u64, whole: u64, stake: u64) -> u64 {
    pro_rata(pool, weight, whole).min(stake.saturating_mul(QUEEN_CAP_X))
}

fn bps_of(amount: u64, bps: u64) -> u64 {
    (amount as u128 * bps as u128 / BPS as u128) as u64
}

/// A finished round, as the settlement needs it.
#[derive(Debug, Clone, Copy)]
pub struct Finished {
    pub pot: u64,
    pub jackpot: u64,
    pub rake_bps: u16,
    pub fee_bps: u16,
    pub rush: bool,
    pub any_threaded: bool,
    pub any_queen: bool,
}

/// How a finished round's pot and the jackpot are split.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Split {
    /// Goes to the arena's fees.
    pub fee: u64,
    /// The jackpot after this round.
    pub jackpot: u64,
    /// Shared by every threaded gate, by weight.
    pub winners: u64,
    /// Shared by the threaded queen gates, by weight.
    pub queens: u64,
}

/// Splits a round. The rake comes off every pot: `fee_bps` of the pot is the
/// fee and the rest of the rake feeds the jackpot. If nobody threaded a gate,
/// the whole pot less the fee goes to the jackpot. Otherwise the winners share
/// the pot less the rake plus the jackpot drip, and threaded queens split half
/// of what is left in the jackpot.
pub fn split(r: Finished) -> Split {
    let fee_bps = r.fee_bps.min(r.rake_bps) as u64;
    let rake = bps_of(r.pot, r.rake_bps as u64);
    let fee = bps_of(r.pot, fee_bps);
    if !r.any_threaded {
        return Split { fee, jackpot: r.jackpot + (r.pot - fee), winners: 0, queens: 0 };
    }
    let mut jackpot = r.jackpot + (rake - fee);
    let drip = if r.rush {
        bps_of(jackpot, RUSH_DRIP_BPS).min(bps_of(r.pot, RUSH_DRIP_POT_CAP_BPS))
    } else {
        bps_of(jackpot, DRIP_BPS).min(bps_of(r.pot, DRIP_POT_CAP_BPS))
    };
    jackpot -= drip;
    let queens = if r.any_queen { bps_of(jackpot, QUEEN_JACKPOT_BPS) } else { 0 };
    jackpot -= queens;
    Split { fee, jackpot, winners: r.pot - rake + drip, queens }
}

/// The keeper's new volatility, held to `[VOL_FLOOR_BPS, VOL_CEIL_BPS]` and to
/// at most a `VOL_STEP_BPS` relative move from the last posted value, so a bad
/// or hostile update can't reprice gates in one jump. `None` if out of bounds.
pub fn next_vol(last_bps: u32, wanted_bps: u32) -> Option<u32> {
    if !(VOL_FLOOR_BPS..=VOL_CEIL_BPS).contains(&wanted_bps) {
        return None;
    }
    if last_bps == 0 {
        return Some(wanted_bps);
    }
    let step = bps_of(last_bps as u64, VOL_STEP_BPS).max(1);
    let lo = (last_bps as u64).saturating_sub(step).max(VOL_FLOOR_BPS as u64);
    let hi = (last_bps as u64 + step).min(VOL_CEIL_BPS as u64);
    Some((wanted_bps as u64).clamp(lo, hi) as u32)
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use std::vec::Vec;

    /// $120.00 at the oracle's 1e-8 scale.
    const PRICE: i64 = 12_000_000_000;
    /// 60% a year.
    const VOL: u32 = 6_000;

    fn sigma(secs: f64) -> i64 {
        (PRICE as f64 * 0.6 * (secs / SECS_PER_YEAR).sqrt()) as i64
    }

    #[test]
    fn chance_follows_the_normal_curve() {
        let s = sigma(12.0);
        // ±1σ around the price: about 68.3%
        let c = chance_bps(PRICE, PRICE - s, PRICE + s, 12, VOL);
        assert!((6_810..=6_850).contains(&c), "{c}");
        // from the price up to +2σ: Φ(2) − Φ(0) ≈ 47.7%
        let c = chance_bps(PRICE, PRICE, PRICE + 2 * s, 12, VOL);
        assert!((4_750..=4_790).contains(&c), "{c}");
        // a symmetric gate is symmetric
        let up = chance_bps(PRICE, PRICE + s, PRICE + 2 * s, 12, VOL);
        let down = chance_bps(PRICE, PRICE - 2 * s, PRICE - s, 12, VOL);
        assert_eq!(up, down);
    }

    #[test]
    fn further_ahead_is_less_certain() {
        let s = sigma(5.0);
        assert!(chance_bps(PRICE, PRICE - s, PRICE + s, 25, VOL) < chance_bps(PRICE, PRICE - s, PRICE + s, 5, VOL));
    }

    #[test]
    fn chance_is_clamped() {
        let far = PRICE / 10;
        assert_eq!(chance_bps(PRICE, PRICE + far, PRICE + far + 1, 10, VOL), CHANCE_FLOOR_BPS);
        assert_eq!(chance_bps(PRICE, PRICE - far, PRICE + far, 10, VOL), CHANCE_CEIL_BPS);
        // zero volatility: certain if inside, floored if outside
        assert_eq!(chance_bps(PRICE, PRICE - 1, PRICE + 1, 10, 0), CHANCE_CEIL_BPS);
        assert_eq!(chance_bps(PRICE, PRICE + 1, PRICE + 2, 10, 0), CHANCE_FLOOR_BPS);
    }

    #[test]
    fn weight_rewards_tight_gates_and_streaks() {
        assert_eq!(gate_weight(1_000_000, 5_000, 0), 2_000_000);
        assert_eq!(gate_weight(1_000_000, 1_000, 0), 10_000_000);
        assert_eq!(gate_weight(1_000_000, 5_000, 2), 2_400_000);
        assert_eq!(gate_weight(1_000_000, 5_000, 200), 3_000_000);
    }

    #[test]
    fn pulling_out_keeps_a_tenth() {
        assert_eq!(pull_out_refund(1_000_000), 900_000);
        assert_eq!(pull_out_refund(7), 6);
    }

    fn round(pot: u64, jackpot: u64, rush: bool, any_threaded: bool, any_queen: bool) -> Finished {
        Finished { pot, jackpot, rake_bps: 500, fee_bps: 200, rush, any_threaded, any_queen }
    }

    #[test]
    fn an_empty_round_feeds_the_jackpot() {
        let s = split(round(10_000_000, 5_000_000, false, false, false));
        assert_eq!(s, Split { fee: 200_000, jackpot: 14_800_000, winners: 0, queens: 0 });
    }

    #[test]
    fn winners_share_the_pot_and_a_drip() {
        // rake 500k = fee 200k + 300k to the jackpot (5.3M); drip 5% = 265k
        let s = split(round(10_000_000, 5_000_000, false, true, false));
        assert_eq!(s, Split { fee: 200_000, jackpot: 5_035_000, winners: 9_765_000, queens: 0 });
        // the drip never exceeds a tenth of the pot
        assert_eq!(split(round(100_000, 50_000_000, false, true, false)).winners, 95_000 + 10_000);
    }

    #[test]
    fn a_rush_drips_more() {
        // 15% of 5.3M = 795k, capped at a fifth of the pot (2M): not capped
        assert_eq!(split(round(10_000_000, 5_000_000, true, true, false)).winners, 9_500_000 + 795_000);
        assert_eq!(split(round(100_000, 50_000_000, true, true, false)).winners, 95_000 + 20_000);
    }

    #[test]
    fn playing_alone_never_beats_break_even() {
        // the safest hand allowed (any gates adding up to HAND_SAFE_BPS, so at
        // most that chance that one threads), alone in a round, huge jackpot
        for rush in [false, true] {
            let s = split(round(1_000_000, 1_000_000_000, rush, true, false));
            let ev = s.winners as u128 * HAND_SAFE_BPS as u128 / BPS as u128;
            assert!(ev < 1_000_000, "rush {rush}: {ev}");
        }
    }

    #[test]
    fn a_queen_takes_at_most_five_times_its_stake() {
        // a $0.10 queen alone with a $500 queens' pool
        assert_eq!(queen_win(500_000_000, 1_000_000, 1_000_000, 100_000), 500_000);
        // two queens under the cap share by weight
        assert_eq!(queen_win(1_000_000, 1, 2, 1_000_000), 500_000);
    }

    #[test]
    fn queens_take_half_the_jackpot() {
        let s = split(round(10_000_000, 5_000_000, false, true, true));
        assert_eq!((s.queens, s.jackpot), (2_517_500, 2_517_500));
    }

    #[test]
    fn volatility_moves_in_steps() {
        assert_eq!(next_vol(0, 6_000), Some(6_000));
        assert_eq!(next_vol(6_000, 20_000), Some(7_500));
        assert_eq!(next_vol(6_000, 1_000), Some(4_500));
        assert_eq!(next_vol(6_000, 6_200), Some(6_200));
        assert_eq!(next_vol(700, 600), Some(600));
        assert_eq!(next_vol(6_000, 100), None);
        assert_eq!(next_vol(6_000, 30_000), None);
    }

    #[test]
    fn every_token_is_accounted_for() {
        // 300 pseudo-random rounds: what came in = paid out + fees + jackpot change
        let mut x = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move || { x ^= x << 13; x ^= x >> 7; x ^= x << 17; x };
        let start = 7_000_000u64;
        let mut jackpot = start;
        let (mut fees, mut paid, mut staked) = (0u64, 0u64, 0u64);
        for id in 0..300u64 {
            let gates: Vec<(u64, u16, bool, u8)> = (0..next() % 16)
                .map(|_| {
                    let stake = [100_000, 500_000, 1_000_000, 5_000_000][(next() % 4) as usize];
                    let chance = (CHANCE_FLOOR_BPS as u64 + next() % (TOO_SAFE_BPS - CHANCE_FLOOR_BPS) as u64) as u16;
                    (stake, chance, next() % BPS < chance as u64, (next() % 7) as u8)
                })
                .collect();
            let pot: u64 = gates.iter().map(|g| g.0).sum();
            let w = |g: &(u64, u16, bool, u8)| gate_weight(g.0, g.1, g.3);
            let hit_w: u64 = gates.iter().filter(|g| g.2).map(w).sum();
            let queen_w: u64 = gates.iter().filter(|g| g.2 && is_queen(g.1)).map(w).sum();
            let s = split(round(pot, jackpot, is_rush(id), hit_w > 0, queen_w > 0));
            let mut out = 0;
            for g in gates.iter().filter(|g| g.2) {
                out += pro_rata(s.winners, w(g), hit_w);
                if is_queen(g.1) {
                    out += queen_win(s.queens, w(g), queen_w, g.0);
                }
            }
            assert!(out <= s.winners + s.queens);
            jackpot = s.jackpot + (s.winners + s.queens - out);
            fees += s.fee;
            paid += out;
            staked += pot;
        }
        assert_eq!(start + staked, jackpot + fees + paid);
    }
}
