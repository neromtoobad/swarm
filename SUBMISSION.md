# SWARM: submission text

Copy-ready text for the form at hackathons.solana.com (Perps and Prediction Markets). Each heading is a form field. The full description is Markdown and renders as written.

## Project Name

SWARM

## Short Description

A 20-second SOL price game on a MagicBlock rollup: draw a gate ahead of the live price, and everyone whose gate the price threads splits the pot. No house.

## Links

| Field | Value |
|---|---|
| GitHub Repository | https://github.com/neromtoobad/swarm |
| Demo URL | https://playswarm.xyz/?intro=0 |
| Pitch Video URL | _to add once the demo video is recorded_ |
| Technical Video URL | _optional; leave empty unless we record one_ |

## Bounty Tracks

None. SWARM doesn't use the PREDICT pm-AMM, and the Helius and OrbitFlare plans weren't used, so ticking them would be a false claim.

## Contact for judges

_The builder fills this in (Telegram or email). Only judges see it._

## Full Description (Markdown)

```markdown
**SWARM is a game where you call where SOL's price will be a few seconds from now, and split the pot with everyone who called it too.** You press ahead of the live SOL price, inside a round that hasn't started, and drag to draw a **gate**: a price range at one second of that round. When the round plays out, the price either threads your gate at that second or it doesn't. Everyone who threaded splits the pot, and tighter gates take bigger shares.

**Live on devnet:** https://playswarm.xyz/?intro=0. Press **Connect → Play as guest**: no wallet, no install, $100 of test tokens in one transaction.

### Why it matters

Quick price calls are a popular bet, but today they're sold by operators who bank every bet: they set the payout table and take the other side, so the player's real opponent is the house edge. Up/down contracts give you two buttons. SWARM lets you call **where and when** the price will be, and the crowd is the other side:

- Every gate is priced the same way for everyone, by the program, from the oracle price and posted volatility (a normal-CDF chance).
- Payouts are a public split of the pot: stake ÷ chance, plus a streak bonus. Gates under a 10% chance are **queens** and also share half the jackpot.
- The rake is fixed on chain at 5% (2% fee, 3% to the jackpot), and no admin instruction can touch stakes or winnings.

### Why Solana

A round needs a price written on chain **every second**, and gates placed in under a second with no popup. A MagicBlock ephemeral rollup gives that on ordinary Solana accounts: rounds, the ledger and players are delegated to the rollup, the SOL oracle lives there, and stakes sit in SPL token custody. Joining, and moving money back to your wallet, are one base-layer transaction each.

### What works today

- **17,000+ rounds** recorded, scored and paid on the rollup since Dec 2, and **53,000+ gates** placed. Most of that play is 4 house bots, labelled as bots on [/stats](https://playswarm.xyz/stats), which splits people from bots. People, our own testing included, have placed 145 gates so far.
- **Every step is a real transaction:** join, place gate, record (every second), score, pay, claim, post volatility. `npx tsx tools/check-live.ts` re-checks 14 claims against the live chain and prints fresh transaction links. Saved runs are in `evidence/`.
- **Fair-timing rule:** the keeper only triggers each second's record. The program reads the oracle itself and rejects stale prices. A second recorded more than 2 s late voids the whole round with full refunds, and anyone can trigger the void.
- **Gates can't be made safe:** a gate likelier than 50% is refused, and one player's gates in a round add up to at most 65%, so straddling the price can't make a sure win. Playing alone never beats break-even.
- **Phoenix price check:** the keeper streams Phoenix's SOL-PERP mark price as a second opinion on the oracle. If the two stay more than 1% apart, it holds live rounds and they void and refund. The app shows Phoenix's price next to the oracle's and links to SOL-PERP on Phoenix, for players who want a bigger position than a 20-second round.
- **No popups in play:** guests sign on their own, and wallet players can turn on **fast play**, a MagicBlock session key that can only place and pull gates and collect, never send tokens elsewhere. Guest and fast-play winnings move to the player's balance on their own as soon as a round pays.
- **Share and join:** after a win, **Share this win** makes a card drawn from the round's on-chain `Paid` event, sealed so nobody can fake one. The Join **Blink** is a Solana Action that opens a player account with one signature.
- **Sound and motion answer real results only:** a thread, a miss and "So close" are judged with the price the program recorded for that second.

### How it's built

- **Anchor program** (`programs/swarm`): rounds, gates, record, score, pay, refund, claim, with MagicBlock delegation and ephemeral SPL custody. Pure maths crate (`crates/swarm-math`) with unit tests. Full rounds tested in MagicSVM (`tests-magicsvm`).
- **Keeper** (`keeper/`): one Node process that records prices, posts volatility, runs the permissionless cranks, runs the Phoenix check, and serves the app and a read API.
- **App** (`web/`): a canvas board with the live price on the left and the open rounds' gates on the right; Wallet Standard (Phantom, Solflare, Backpack) or a devnet guest wallet.

### Trust model, plainly

The program upgrade key and the admin key are single keys on devnet. The admin can pause new gates, replace the keeper and set the rake up to 10%, but can't move stakes or winnings. The keeper can't choose a price, only the moment within a 2 s window. Skipping a second voids a round with full refunds: it can cancel a round, never take a stake. The README's Trust model section lists every key and what it can do.

### Built at the event

Every commit in the repo is from the hackathon. The first commit was Dec 2, after the start. The game was prototyped in October–November 2026 (never published). This repo was written during the event with that prototype as the reference; the README lists the few pieces carried over nearly as-is. MagicBlock's MIT `binary-prediction` example is the basis of the custody helpers, credited in the file.

**AI usage:** built with Claude Code as the coding agent. The game design and rules were the builder's calls; the agent wrote and tested the code, ran the devnet deploys and wrote the docs.

### Not built yet

Mainnet (the code is network-aware, but no mainnet arena exists), a multisig admin and upgrade key, and an end-to-end test with an installed wallet extension. The guest wallet path is tested end to end.

**Repo:** https://github.com/neromtoobad/swarm. The README starts with a 2-minute "verify it yourself" table and a claims table with `file:line` for every claim.
```
