# SWARM: submission text

Copy-ready text for the form at hackathons.solana.com (Perps and Prediction Markets). Each heading is a form field. The full description is Markdown and renders as written; the form caps it at 5,000 characters (this one is about 4,840).

## Project Name

SWARM

## Short Description

A 20-second SOL price game on a MagicBlock rollup. Draw a gate where you think the price will be at one second of the round; everyone whose gate the price passes through splits the pot. The program prices every gate, and no house takes the other side.

## Links

| Field | Value |
|---|---|
| GitHub Repository | https://github.com/neromtoobad/swarm |
| Demo URL | https://playswarm.xyz/?intro=0 |
| Pitch Video URL | https://youtu.be/rV1gwRmMWYU |
| Technical Video URL | https://youtu.be/ak94OEHDlAU |

## Bounty Tracks

None. SWARM doesn't use the PREDICT pm-AMM, and the Helius and OrbitFlare plans weren't used, so ticking them would be a false claim.

## Contact for judges

_The builder fills this in (Telegram or email). Only judges see it._

## Full Description (Markdown)

```markdown
**SWARM is a 20-second SOL price game where the crowd is the other side of every bet.** You draw a **gate**, a small price range at one second of an upcoming round. When the round plays, the on-chain oracle price either passes through your gate at that second or it doesn't. Everyone whose gate it passes through splits the pot, and long shots take bigger shares. No house sets odds or takes the other side.

**Play it now (devnet):** https://playswarm.xyz/?intro=0. Press **Connect → Play as guest**: no wallet or install, and $100 of test tokens arrive in one transaction.

**Videos:** pitch https://youtu.be/rV1gwRmMWYU · technical walkthrough (follows one gate through the code) https://youtu.be/ak94OEHDlAU

### One gate, start to finish

1. **Place.** You press ahead of the live price and drag. `place_gate` reads the rollup's SOL oracle itself and prices the gate from the price, the seconds ahead and the posted volatility (a normal-CDF chance, `crates/swarm-math`). The browser never sends odds.
2. **Record.** Every second the program reads the oracle and writes the price into the round. The keeper only triggers this, and stale prices are rejected.
3. **Score and pay.** Anyone can run these. A gate wins if the recorded price at its second sits inside it. Winners split the pot by stake ÷ chance, plus a streak bonus. Gates under a 10% chance are **queens** and also share half the jackpot.
4. **Claim.** Winnings move to the player's own token account. Guests and fast-play players collect with no popup.

### Why you can trust a round

Each rule is enforced by the program, not the app:

- **No safe bets:** a gate likelier than 50% is refused (`lib.rs:515`), and one player's gates in a round add up to 65% at most (`lib.rs:525`), so nobody can cover both sides for a sure win.
- **Keeper can't pick the price:** only the set keeper can trigger `record` (`lib.rs:319`), and the price comes from the oracle account, at most 10 s old (`custody.rs:20`).
- **Keeper can't skip a second:** a second recorded more than 2 s late voids the round and refunds every stake (`lib.rs:326`). Anyone can call `void_missed`.
- **Second price source:** the keeper compares Phoenix's SOL-PERP mark with the oracle (`keeper/src/phoenix.ts`). If they stay more than 1% apart, live rounds void and refund.
- **Fixed rake:** 5% on chain (2% fee, 3% jackpot), capped at 10% by the program.

### Why Solana and MagicBlock

A round needs a price written on chain every second and gates placed in under a second. A MagicBlock ephemeral rollup gives that on ordinary Solana accounts: the rounds, ledger and players are delegated to the rollup, the SOL oracle updates there, and stakes sit in SPL token custody on the rollup.

### Live numbers (Dec 7)

- **21,000+ rounds** recorded, scored and paid on the rollup since Dec 2, **65,000+ gates**, **70,000 test USDC** paid out, and 42 rounds voided and refunded.
- **22 players:** 18 people and 4 house bots, labelled on [/stats](https://playswarm.xyz/stats), which splits the two.
- `npx tsx tools/check-live.ts` checks 14 claims against the live chain and prints fresh transactions. All 14 pass.

### How it's built

- **Anchor program** (`programs/swarm`): MagicBlock delegation, ephemeral SPL custody and session keys. Maths in a separate crate with unit tests, and full rounds tested in MagicSVM (13 maths, 10 keeper and 2 round tests pass).
- **Keeper** (`keeper/`): triggers record every second, posts volatility, runs the cranks and the Phoenix check, and serves the app.
- **App** (`web/`): a canvas board with Wallet Standard (Phantom, Solflare, Backpack) or a devnet guest wallet. **Fast play** is a MagicBlock session key that can only place and pull gates and collect. Also: Sign in with X, a leaderboard read from on-chain records, **Share this win** cards built from the round's `Paid` event, and a Join **Blink**.

### Trust model

Program upgrade and admin keys are single keys on devnet. The admin can pause new gates, replace the keeper and set the rake up to 10%, but can't touch stakes or winnings. The keeper chooses only the moment within a 2 s window, never the price.

### Built at the event

Every commit is from the hackathon (first commit Dec 2). The game was prototyped in Oct–Nov 2026 and never published; the README lists the few pieces carried over. MagicBlock's MIT `binary-prediction` example is the basis of the custody helpers, credited in the file.

**AI usage:** built with Claude Code as the coding agent. The game design and rules were the builder's calls; the agent wrote and tested the code, ran the devnet deploys and wrote the docs.

### Not built yet

Mainnet, a multisig admin and upgrade key, and an end-to-end test with an installed wallet extension.

**Repo:** https://github.com/neromtoobad/swarm. The README has a 2-minute "verify it yourself" table.
```
