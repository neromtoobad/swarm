# SWARM: submission text

Copy-ready text for the form at hackathons.solana.com (Perps and Prediction Markets). Each heading is a form field. The full description is Markdown and renders as written; the form caps it at 5,000 characters (this one is about 4,270).

## Project Name

SWARM

## Short Description

A 20-second SOL price game on a MagicBlock rollup: draw a gate ahead of the live price, and everyone whose gate the price threads splits the pot. No house.

## Links

| Field | Value |
|---|---|
| GitHub Repository | https://github.com/neromtoobad/swarm |
| Demo URL | https://playswarm.xyz/?intro=0 |
| Pitch Video URL | https://youtu.be/rV1gwRmMWYU |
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

Quick price calls are a popular bet, but operators bank every bet: they set the payout table and take the other side. SWARM lets you call **where and when** the price will be, and the crowd is the other side:

- Every gate is priced the same way for everyone, by the program, from the oracle price and posted volatility (a normal-CDF chance).
- Payouts are a public split of the pot: stake ÷ chance, plus a streak bonus. Gates under a 10% chance are **queens** and also share half the jackpot.
- The rake is fixed on chain at 5% (2% fee, 3% jackpot); no admin instruction can touch stakes or winnings.

### Why Solana

A round needs a price written on chain **every second**, and gates placed in under a second with no popup. A MagicBlock ephemeral rollup gives that on ordinary Solana accounts: rounds, ledger and players are delegated to the rollup, the SOL oracle lives there, and stakes sit in SPL token custody.

### What works today

- **17,000+ rounds** recorded, scored and paid on the rollup since Dec 2, and **53,000+ gates**. Most of that is 4 house bots, labelled on [/stats](https://playswarm.xyz/stats), which splits people from bots.
- **Every step is a real transaction:** join, place gate, record (every second), score, pay, claim. `npx tsx tools/check-live.ts` re-checks 14 claims against the live chain.
- **Fair timing:** the program reads the oracle itself and rejects stale prices. A second recorded more than 2 s late voids the round with full refunds, and anyone can trigger the void.
- **No safe gates:** a gate likelier than 50% is refused, and one player's gates in a round add up to at most 65%.
- **Phoenix price check:** the keeper compares Phoenix's SOL-PERP mark with the oracle; if they stay more than 1% apart, live rounds void and refund.
- **No popups in play:** guests sign on their own; wallet players can turn on **fast play**, a MagicBlock session key that can only place and pull gates and collect. Guest and fast-play winnings move to the balance on their own.
- **Sign in with X**, and a **leaderboard** read from each player's on-chain record.
- **Share and join:** **Share this win** makes a card from the round's on-chain `Paid` event. The Join **Blink** opens a player account with one signature.

### How it's built

- **Anchor program** (`programs/swarm`) with MagicBlock delegation and ephemeral SPL custody; a pure maths crate with unit tests; full rounds tested in MagicSVM.
- **Keeper** (`keeper/`): records prices, posts volatility, runs the cranks and the Phoenix check, serves the app.
- **App** (`web/`): a canvas board; Wallet Standard (Phantom, Solflare, Backpack) or a devnet guest wallet.

### Trust model

Program upgrade and admin keys are single keys on devnet. The admin can pause new gates, replace the keeper and set the rake up to 10%, but can't move stakes or winnings. The keeper can't choose a price, only the moment within a 2 s window; skipping a second voids a round with refunds.

### Built at the event

Every commit is from the hackathon (first commit Dec 2). The game was prototyped in Oct–Nov 2026 (never published); the README lists the few pieces carried over. MagicBlock's MIT `binary-prediction` example is the basis of the custody helpers, credited in the file.

**AI usage:** built with Claude Code as the coding agent. The game design and rules were the builder's calls; the agent wrote and tested the code, ran the devnet deploys and wrote the docs.

### Not built yet

Mainnet, a multisig admin and upgrade key, and an end-to-end test with an installed wallet extension.

**Repo:** https://github.com/neromtoobad/swarm (README has a 2-minute "verify it yourself" table).
```
