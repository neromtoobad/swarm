# SWARM design

SWARM is a 20-second prediction game on the SOL price. You draw a gate ahead of the live price: a price range at one second of the next round. If the price passes through your gate at that second, you share the round's pot with everyone else who threaded theirs. There is no house: players are paid from each other's stakes.

## Rules

- **Rounds.** A round lasts 20 seconds. Gates go into the next round until 5 seconds before it starts.
- **Gates.** A gate is a price range `[lo, hi]` at one whole second (1–20) of the round. Each player may drop up to 2 gates per round.
- **Chance.** When a gate is placed, the program prices it: the chance the price sits inside the range at that second, treating the price as a random walk at the recent volatility, `p = Φ((hi − p₀)/s) − Φ((lo − p₀)/s)`. The chance is clamped to 2–99%. Gates likelier than 50% are refused: a gate can be at most medium length. A player's gates in one round may add up to at most 65%, so a second gate has some room but two gates either side of the price can't make a sure thing.
- **Payouts.** Every threaded gate shares the pot by weight = stake ÷ chance, so a tight gate earns a bigger share than a wide one for the same stake.
- **Rake.** 5% of each pot: 2% fee, 3% to the jackpot. A round nobody threads sends its pot, less the fee, to the jackpot.
- **Jackpot drip.** A round with winners also pays out 5% of the jackpot, capped at 10% of the pot. Every fifth round is a **rush round**: 15%, capped at 20% of the pot. The caps keep even the safest hand (gates adding up to 65%) played alone below break-even: 0.65 × (0.95 + 0.20) ≈ 0.75 < 1.
- **Queen gate.** A threaded gate whose chance was 10% or less also shares half of the jackpot with any other threaded queens, by weight, up to 5× its own stake. What a queen can't take stays in the jackpot, so a minimum-stake queen can't empty it.
- **Streak.** Each round in a row with a threaded gate adds 10% to the weight of your next gates, up to 5 rounds.
- **Pulling out.** Before lock you can pull a gate out and get 90% of its stake back.
- **Fair timing.** Only the keeper records prices, and it must record each second within 2 seconds. A missed second voids the whole round and every stake is refunded in full, so nobody can choose the moment a price is taken.
- **Price cross-check.** The keeper streams Phoenix's SOL-PERP mark price. If it and the oracle stay more than 1% apart for two updates in a row, the keeper stops recording live rounds, and they void and refund like any missed second. A quiet Phoenix feed never holds a round.

## Why Solana, and why an ephemeral rollup

A round needs a price recorded on chain every second, and players placing gates with no wallet popup and no fee. A MagicBlock ephemeral rollup (ER) gives sub-second, fee-free transactions on Solana accounts delegated from the base layer, with the SOL/USD oracle updating on the rollup about every half second. Settlement and custody stay Solana accounts, and moving tokens between a wallet and the rollup is one base-layer transaction each way (MagicBlock shuttle transfers).

## Architecture

```
wallet (Phantom / Solflare / Backpack, or a devnet guest wallet)
   │ join: player account + tokens onto the rollup, one signature
   │ fast play (optional): session key + spend approval, two signatures
   ▼
base layer ──delegate──▶ MagicBlock ER (devnet-eu)
 Arena (mint, feed, admin)   Round ring ×5   place_gate / pull_out / claim     (wallet or session key)
                             Ledger          record / post_vol                 (keeper only)
                             Player          score / pay / refund / void_missed (anyone)
                             token accounts  (MagicBlock ephemeral SPL custody)
```

- `crates/swarm-math`: pure, `no_std` gate maths (chance, weight, split, share, volatility step), used by the program and mirrored in `keeper/src/pricing.ts` for the UI.
- `programs/swarm`: the Anchor program.
- `keeper/`: one Node process that records prices, posts volatility, cranks rounds, and serves the web app and a read API.
- `web/`: the game UI, with wallet-standard connect and session keys.

## New in this build (compared with the pre-hackathon prototype)

The game was prototyped in October–November 2026. That code was never published (a playable copy ran on devnet). It already had the gates, the pricing and split maths, the round ring on a MagicBlock rollup, rollup token custody, cranker-recorded prices with void-and-refund, a co-signed devnet join and house bots. This repo was rewritten during the hackathon with that prototype as the reference. New here:

1. **Admin and safety:** a separate admin key; `update_settings` (pause, keeper key, stake limits, rake capped at 10%); `withdraw_fees`, which can only move the fee counter; and a per-update cap on how far the keeper can move volatility.
2. **Real wallets:** wallet-standard connect (Phantom, Solflare, Backpack) and an optional session key in the app; the prototype's app only had a browser burner wallet.
3. **Moving money:** players move tokens between their wallet and the rollup with MagicBlock's shuttle transfers, one transaction each way, from an account sheet in the app.
4. **Proof for judges:** a `/stats` page and API read from chain (rounds, gates, staked, paid, fees, biggest win, players) and `tools/check-live.ts`.
5. **Keeper and settlement:** `void_missed` lets anyone void a round the keeper failed to record; a health endpoint; house bots refuse to run outside devnet and are marked on the stats page.
6. **Phoenix price check:** the keeper holds live rounds when Phoenix's SOL-PERP mark and the oracle disagree by more than 1%, and the app shows Phoenix's price with a link to trade SOL-PERP there.
7. **Automatic payouts:** guest and fast-play players' winnings move to their balance as soon as a round pays, signed in the browser by the player's own key.
