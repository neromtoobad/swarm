# SWARM design

SWARM is a 20-second prediction game on the SOL price. You draw a gate ahead of the live price: a price range at one second of the next round. If the price passes through your gate at that second, you share the round's pot with everyone else who threaded theirs. There is no house: players are paid from each other's stakes.

## Rules

- **Rounds.** A round lasts 20 seconds. Gates go into the next round until 5 seconds before it starts.
- **Gates.** A gate is a price range `[lo, hi]` at one whole second (1–20) of the round. Each player may hold up to 3 gates per round.
- **Chance.** When a gate is placed, the program prices it: the chance the price sits inside the range at that second, treating the price as a random walk at the recent volatility, `p = Φ((hi − p₀)/s) − Φ((lo − p₀)/s)`. The chance is clamped to 2–99%. Gates likelier than 85% are refused as too safe.
- **Payouts.** Every threaded gate shares the pot by weight = stake ÷ chance, so a tight gate earns a bigger share than a wide one for the same stake.
- **Rake.** 5% of each pot: 2% fee, 3% to the jackpot. A round nobody threads sends its pot, less the fee, to the jackpot.
- **Jackpot drip.** A round with winners also pays out 5% of the jackpot (capped at the pot). Every fifth round is a **honey rush**: 15%, capped at twice the pot.
- **Queen gate.** A threaded gate whose chance was 10% or less also splits half of the jackpot with any other threaded queens.
- **Streak.** Each round in a row with a threaded gate adds 10% to the weight of your next gates, up to 5 rounds.
- **Pulling out.** Before lock you can pull a gate out and get 90% of its stake back.
- **Fair timing.** Only the keeper records prices, and it must record each second within 2 seconds. A missed second voids the whole round and every stake is refunded in full, so nobody can choose the moment a price is taken.

## Why Solana, and why an ephemeral rollup

A round needs a price recorded on chain every second, and players placing gates with no wallet popup and no fee. A MagicBlock ephemeral rollup (ER) gives sub-second, fee-free transactions on Solana accounts delegated from the base layer, with the SOL/USD oracle updating on the rollup about every half second. Settlement and custody stay Solana accounts; deposits and withdrawals are ordinary USDC transfers.

## Architecture

```
wallet (Phantom / Solflare / Backpack)
   │ one approval: deposit USDC + create session key
   ▼
base layer ──delegate──▶ MagicBlock ER (EU)
 Arena (config, admin)     Round ring ×5   enter / bail / claim  (session key, no popups)
                           Jar             sample / set_vol       (keeper only)
                           Player          score / pay / refund   (anyone, deterministic)
                           token accounts  (MagicBlock ephemeral SPL custody)
```

- `crates/swarm-math`: pure, `no_std` gate maths (chance, weight, settlement, share), used by the program and mirrored in the tests.
- `programs/swarm`: the Anchor program.
- `keeper/`: one Node process that records prices, posts volatility, cranks rounds, and serves the web app and a read API.
- `web/`: the game UI, with wallet-standard connect and session keys.

## New in this build (compared with the pre-hackathon prototype)

The game rules were prototyped in November 2026 in a private, local-only folder. This repo is a fresh implementation written during the hackathon, designed for real money from the start:

1. **Admin and safety:** a separate admin key, `pause`, `set_config` with bounded values, `withdraw_fees`, and a per-update cap on how far the keeper can move volatility.
2. **Real wallets:** wallet-standard connect (Phantom, Solflare, Backpack) and a session key, instead of a browser burner wallet.
3. **Real money:** deposit and withdraw USDC; the test faucet only exists on devnet.
4. **Proof for judges:** a `/stats` page and API read from chain (gates, wallets, volume, fees, biggest win) and a `check-live` script.
5. **Keeper hardening:** restart-safe (rounds it can't record are voided and refunded, never kept), health endpoint, house bots off outside devnet and labelled when on.
