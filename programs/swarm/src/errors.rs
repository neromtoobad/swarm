use anchor_lang::prelude::*;

#[error_code]
pub enum SwarmError {
    #[msg("Arena settings are out of bounds")]
    BadSettings,
    #[msg("Only the arena admin can do this")]
    NotAdmin,
    #[msg("Only the keeper can do this")]
    NotKeeper,
    #[msg("The arena is paused: no new gates")]
    Paused,
    #[msg("Amount must be above zero")]
    ZeroAmount,
    #[msg("Stake is outside the arena's limits")]
    StakeOutOfRange,
    #[msg("This round slot is still in use")]
    SlotBusy,
    #[msg("That round can't be opened now")]
    CantOpen,
    #[msg("Wrong round for this slot")]
    WrongRound,
    #[msg("The round isn't open")]
    NotOpen,
    #[msg("The round has locked: no more changes")]
    Locked,
    #[msg("The round isn't being scored")]
    NotScoring,
    #[msg("The round isn't paying out")]
    NotPaying,
    #[msg("The round isn't void")]
    NotVoid,
    #[msg("A gate needs a second inside the round and a top above its bottom")]
    BadGate,
    #[msg("A gate must sit within 5% of the current price")]
    GateTooFar,
    #[msg("That gate is too long: the most it can be is a 50% chance")]
    GateTooSafe,
    #[msg("You can drop two gates per round")]
    HandFull,
    #[msg("Your hand for this slot belongs to an unsettled round")]
    HandBusy,
    #[msg("No such gate")]
    NoSuchGate,
    #[msg("Volatility hasn't been posted recently")]
    VolStale,
    #[msg("Volatility is out of bounds")]
    VolOutOfRange,
    #[msg("Wrong price feed")]
    WrongFeed,
    #[msg("Wrong arena")]
    WrongArena,
    #[msg("Wrong vault")]
    WrongVault,
    #[msg("Token account has the wrong owner")]
    WrongOwner,
    #[msg("Token account has the wrong mint")]
    WrongMint,
    #[msg("The arena isn't approved to spend this stake from the token account")]
    NotApproved,
    #[msg("Wrong ephemeral token account")]
    WrongEphemeralAta,
    #[msg("Wrong delegation account")]
    WrongDelegationPda,
    #[msg("Nothing to claim")]
    NothingToClaim,
    #[msg("Nothing to withdraw")]
    NoFees,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("Your gates in one round can add up to at most a 50% chance")]
    HandTooSafe,
}
