# SWARM: a 20-second SOL price game where players bet against each other, not a house

You draw a **gate** ahead of the live SOL price: a price range at one second of the next 20-second round. If the price passes through your gate at that second, you split the round's pot with everyone else who threaded theirs. Tighter gates take bigger shares. Every price, gate and payout is on a MagicBlock ephemeral rollup on Solana.

**Live (devnet):** https://keeper-production-5d1aa693.up.railway.app/?intro=0 · **Stats:** [/stats](https://keeper-production-5d1aa693.up.railway.app/stats) · **Built at:** Solana Foundation, Perps and Prediction Markets, Dec 1–8 2026

**Proof:** program [`2eyBvSz7…huU`](https://explorer.solana.com/address/2eyBvSz77oo9HNHFuN1wZJBVcXxqxXMVzy9NySau1huU?cluster=devnet) on devnet, 365+ rounds played and paid on the rollup (most of the play so far is the 4 labelled house bots; [/stats](https://keeper-production-5d1aa693.up.railway.app/stats) splits people from bots). `npx tsx tools/check-live.ts` re-checks every claim below against the live chain and prints fresh transaction links.

![The SWARM board: the live SOL price on the left, open rounds with players' gates on the right](docs/board.png)

## For judges: verify in 2 minutes

| Do this | You see |
|---|---|
| Open the [live board](https://keeper-production-5d1aa693.up.railway.app/?intro=0) | The SOL price from the rollup oracle, moving every ~half second, and other players' gates in the open rounds |
| Press **Connect → Play as guest** (no wallet or install) | A devnet wallet with $100 of test tokens, created and moved onto the rollup in one transaction |
| Press inside an open round, drag up or down, let go | "Gate placed · NN% chance". The chance is computed by the program, not the browser |
| Wait for that round to play out (≤ 45 s) | Your gate turns green if the price threaded it; Winnings goes up; tap it to collect |
| After a win, press **Share this win** | Your card, drawn on the server from that round's `Paid` event: payout, the gate's chance, the recorded SOL price at that second. Its `/w/…` link previews as that card on X |
| Open the [Join Blink](https://dial.to/?action=solana-action%3Ahttps%3A%2F%2Fkeeper-production-5d1aa693.up.railway.app%2Fapi%2Factions%2Fjoin&cluster=devnet) with a devnet wallet | A Solana Action with a **Join SWARM** button: one signature opens your player account and puts 100 test USDC on the rollup, then **Play now** |
| Open [/stats](https://keeper-production-5d1aa693.up.railway.app/stats) | Rounds, gates, staked, paid, fees and top winners read from the chain, with explorer links |
| `curl https://keeper-production-5d1aa693.up.railway.app/api/health` | `lastRecordAgeMs` under 2000: the keeper is recording a price every second |
| `npx tsx tools/check-live.ts` | 14 PASS lines (program, delegation, oracle, vault solvency, keeper, one fresh tx per step of a round). Saved runs are in [evidence/](evidence) |

## Claims

| Claim | Where in code | Check |
|---|---|---|
| A gate's chance is computed on chain at placement, from the oracle price and the posted volatility (normal-CDF of the price at that second) | `programs/swarm/src/lib.rs:509-514`, `crates/swarm-math/src/lib.rs:59` | `npm run test:math`; `tests-magicsvm/tests/rounds.rs:762` |
| Gates top out at a medium length: likelier than 50% is refused, both edges must sit within 5% of the price, and a player drops at most 2 gates per round | `programs/swarm/src/lib.rs:510-515`, `:521`, `crates/swarm-math/src/lib.rs:19`, `programs/swarm/src/state.rs:12` | `rounds.rs:711-716` (`GateTooSafe`, `GateTooFar`), `rounds.rs:743` (`HandFull`) |
| Threaded gates split the pot by stake ÷ chance (+10% per streak round, up to 5); queens (≤ 10% chance) also share half the jackpot, up to 5× their stake each | `crates/swarm-math/src/lib.rs:82`, `:103`, `programs/swarm/src/lib.rs:434-440` | `rounds.rs:793-803`, `npm run test:math` (`a_queen_takes_at_most_five_times_its_stake`) |
| 5% rake: 2% fee, 3% to the jackpot; a round nobody threads sends its pot (less the fee) to the jackpot; the jackpot drip is capped at 10% of the pot (20% on rushes), so playing alone is never +EV | `crates/swarm-math/src/lib.rs:141-158` | `rounds.rs:816-817` |
| The keeper records each second's price; the program reads the oracle itself and rejects prices older than 10 s, so the keeper can't choose the price | `programs/swarm/src/lib.rs:316-345`, `programs/swarm/src/custody.rs:20-27` | `rounds.rs:774` |
| A second recorded more than 2 s late voids the whole round and refunds every stake in full; anyone can trigger the void | `programs/swarm/src/lib.rs:42`, `:367-375`, `:649-654`, `:464-491` | `rounds.rs:845` `a_missed_second_voids_and_refunds` |
| Scoring, payouts and refunds are permissionless cranks | `programs/swarm/src/lib.rs:379`, `:417`, `:898-906` (`Crank`: any signer) | Rollup txs from `tools/check-live.ts` |
| Pulling a gate out before lock returns 90% | `programs/swarm/src/lib.rs:572-612`, `crates/swarm-math/src/lib.rs:89` | `rounds.rs:753-755` |
| Fast play: a session key places gates, pulls out and claims with no wallet popup; it spends only through an SPL approval the wallet signed | `programs/swarm/src/lib.rs:498`, `:525-543`; `web/src/main.ts:201-224`; `web/src/net.ts:164-191` | `rounds.rs:746`, `:808` |
| Moving tokens between your wallet and the rollup is one base-layer transaction each way (MagicBlock shuttle transfers) | `web/src/net.ts:199-204`, `web/src/main.ts:226-275` | Account sheet in the live app |
| No admin instruction can touch stakes or winnings: the only admin money path moves the fee counter, and the rake is capped at 10% (the program upgrade key is separate; see Trust model) | `programs/swarm/src/lib.rs:284-298`, `:48`, `:633-639` | `rounds.rs:726` (`NotAdmin`) |
| Volatility comes from the rollup's own SOL feed; the program holds it to 6–250% a year and to a 25% move per update | `keeper/src/vol.ts:40-56`, `crates/swarm-math/src/lib.rs:163-174`, `programs/swarm/src/lib.rs:302-311` | `npm run test:math` |
| The vault always covers the jackpot, the fees and every unclaimed win | (conservation across all instructions) | `tools/check-live.ts` "Vault covers…" |
| Devnet join is one transaction; the keeper co-signs only the exact transaction it built, with rate limits | `keeper/src/join.ts:24`, `:72`; `keeper/src/api.ts:30-31` | Play as guest in the live app |
| Every effect and sound answers a real result: thread, miss and "So close" are judged with the price recorded on chain for that second (the program's own `lo <= p <= hi` test), payouts pop from the on-chain record, and ranks (Larva to Swarm Lord) are computed from the player's on-chain record (gates, threads, best streak), so no progress is kept in the browser | `web/src/board.ts:496`, `web/src/main.ts:40`, `web/src/sound.ts:94` | Play a round in the live app |
| Share cards show only paid wins: each comes from a `Paid` event in a pay transaction the keeper sent and saw confirmed, and the card link carries its facts sealed with an HMAC, so nobody can make a card for a win that didn't happen | `keeper/src/wins.ts:52`, `:87`, `:113`; `keeper/src/crank.ts:128` | Change one character of a `/w/…` link: the page falls back to the plain SWARM card |
| The Join Blink is a Solana Action (`/actions.json`, `/api/actions/join`): it returns the devnet join transaction signed by the faucet only; the wallet adds its signature and sends it, and can't change what it does without breaking the faucet's signature | `keeper/src/api.ts:210-235`, `:300-317` | [Join Blink](https://dial.to/?action=solana-action%3Ahttps%3A%2F%2Fkeeper-production-5d1aa693.up.railway.app%2Fapi%2Factions%2Fjoin&cluster=devnet) |
| House bots run only on devnet and are marked on the stats page | `keeper/src/bots.ts:48`, `web/src/stats.ts:37`, `:48` | [/stats](https://keeper-production-5d1aa693.up.railway.app/stats) |

## What's real

| Part | Status | Proof |
|---|---|---|
| Anchor program | live on Solana devnet, rounds on MagicBlock's devnet-eu rollup | [program](https://explorer.solana.com/address/2eyBvSz77oo9HNHFuN1wZJBVcXxqxXMVzy9NySau1huU?cluster=devnet) · [arena](https://explorer.solana.com/address/CmUpgDpCgYYHJtx2HNu5ahQHLGpvF8FFdSrTcvvLjHN3?cluster=devnet) |
| A round, step by step | real rollup transactions | [place gate](https://explorer.solana.com/tx/5t81Lg5PWcayi7KC5yDMgPqV9EfC9iBoaE8mp1V38my68ufUaQYViVkqsLU3L72RmMQgGrBAuTpA6ftyZEvTQMey?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) · [record](https://explorer.solana.com/tx/xfhUYSojYcFiuxALKFqZe559p61kaF1vMeZjvLe3d1N9wqpFthzggGrZFeLXbnvEddn3Nub5iPmarn2qGwGEDq6?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) · [score](https://explorer.solana.com/tx/whdD4TLx78USZYWkr3V8oWtPrk4ppDCUPG7w5SqPnryHGM934rTFiM5UgGELScjF7bHtdM7EqnbASTiT6AMXZS8?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) · [pay](https://explorer.solana.com/tx/5PpXeXeRgFZCDtgL9gngZ3HzBWj4g4E7TnWwBgyhztDXJU3Mmnw2TpsjteHXtrN8kkWh86P1CBT2KXYPxrNyCM1c?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) · [claim](https://explorer.solana.com/tx/5eYCitXUFsD2afq7aC3kJo86MTMGoT3k3hCsvn2KUafs2UwkiDNm1UUpWrLMfptzY35BzQ564wuxegnQZujWsCWF?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) |
| Price | MagicBlock's rollup SOL/USD oracle feed ([`ENYweb…`](https://explorer.solana.com/address/ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app)), read by the program | `programs/swarm/src/custody.rs:23` |
| Keeper + web app | live on Railway | [/api/health](https://keeper-production-5d1aa693.up.railway.app/api/health) |
| Money | devnet test token (6 decimals) from a faucet; nothing real at stake | `keeper/src/join.ts:21` |
| Other players | real wallets plus 4 house bots run by the keeper (devnet only), playing through the same program | `keeper/src/bots.ts` |

Rollup explorers keep a limited history; if a link above has expired, `tools/check-live.ts` prints fresh ones.

## Not built yet

- **Mainnet.** The program, keeper and app are network-aware (`SWARM_NETWORK=mainnet` refuses bots and the faucet, and `npm run arena` needs `SWARM_CONFIRM_MAINNET=yes`), but no mainnet arena exists. It needs SOL for rent and a USDC jackpot seed.
- **Multisig admin and upgrade key.** Both are single keys on devnet.
- **Browser-extension wallets, tested end to end.** Wallet-standard connect (Phantom, Solflare, Backpack) and the fast-play session flow are written; the session flow is tested in the program tests and by script, and the app is tested end to end with the guest wallet, not yet with an installed extension.
- **Demo video** and a custom domain.
- The keeper's recent-rounds list on `/stats` is kept in memory and restarts empty after a deploy; the totals come from the chain.
- **Blinks unfurling inside X.** X shows a Blink inline only once Dialect's registry approves the domain; until then the share link previews as a card and the Blink opens on dial.to.
- A win card's link to its pay transaction is kept in memory; after a redeploy the card still opens (its facts are in the link) and links to the player account instead.

## Judging criteria

| Criterion (quoted) | Where we meet it |
|---|---|
| "a real user and problem" | People who play quick price calls. The fast price games we looked at (Euphoria, Duelbits) are house-banked: the operator sets the odds and takes the other side. In SWARM the crowd is the other side, the odds come from a published formula, and the rake is fixed on chain. |
| "a working end-to-end demo" | Join, place, thread, collect and move tokens out all work on the live devnet app, no install needed. `tools/check-live.ts` proves it against the chain. |
| "a reason it belongs on Solana" | A round needs a price written on chain every second and gates placed in under a second with no popup. A MagicBlock rollup gives that on ordinary Solana accounts, with the SOL oracle on the rollup and custody in SPL token accounts. |
| "quality of execution" | Pure maths crate with tests, full-round program tests in MagicSVM, bounded admin powers, void-and-refund instead of trusting the keeper, a health endpoint and a live claim checker. |
| "Pick one wedge and make it excellent" | One market (SOL/USD), one 20-second round format, one gesture. |

## The problem

A 20-second price call is a fun, quick bet. Today it's offered by operators who bank every bet themselves, so they need a bankroll, they set the payout table, and the player's real opponent is the house edge. SWARM removes the house. Players stake against each other, the program prices each gate the same way for everyone, and payouts are a public split of the pot.

## How it works

1. **Join.** A wallet signs one base-layer transaction that creates a player account, delegates it to the rollup, and moves tokens onto the rollup (`keeper/src/join.ts`, `web/src/main.ts:165`).
2. **Place.** Pressing inside an open round and dragging sets the price range and the second; `place_gate` prices it from the oracle and takes the stake into the program vault (`programs/swarm/src/lib.rs:499`, `web/src/board.ts`).
3. **Record.** Every second the keeper calls `record`, which writes the oracle price into the round (`programs/swarm/src/lib.rs:316`, `keeper/src/crank.ts`). Miss a second by more than 2 s and the round is void.
4. **Score and pay.** After the last second, `score` marks threaded gates, the pot is split, and `pay` credits each player (`programs/swarm/src/lib.rs:379`, `:417`).
5. **Collect.** `claim` moves winnings to the player's rollup token account; the account sheet moves them to the wallet in one transaction (`programs/swarm/src/lib.rs:616`, `web/src/net.ts:199`).

```
wallet ──join (1 tx)──▶ base layer ──delegate──▶ MagicBlock rollup (devnet-eu)
                                                  Round ×5   place_gate / pull_out / claim   (wallet or session key)
                                                  Ledger     record / post_vol               (keeper key)
                                                  Player     score / pay / refund / void     (anyone)
```

Full rules and numbers: [DESIGN.md](DESIGN.md).

## Sponsor and partner tech

- **MagicBlock ephemeral rollups** are the core: rounds, ledger and players are delegated with `#[ephemeral]` and `delegate_*` (`programs/swarm/src/lib.rs:95`, `:214-260`); stakes sit in MagicBlock ephemeral SPL custody (`programs/swarm/src/custody.rs`); the price is the rollup's oracle feed; tokens move with the SDK's shuttle `withdrawSpl` / `delegateSpl` (`web/src/net.ts:199-204`); fast play uses MagicBlock session keys (`programs/swarm/src/lib.rs:498`).
- **Solana devnet** base layer for accounts, custody and delegation.
- **Solana Actions and Blinks**: `/actions.json` and `/api/actions/join` serve a Join action with the spec's CORS, `X-Action-Version` and `X-Blockchain-Ids` headers (`keeper/src/api.ts:36-44`, `:300-317`).

## Trust model

- **Upgrade key** (`DhRZCvbx…`, one key on devnet): the program is upgradeable, so whoever holds this key could replace the code, including the rules for the vault. It is the biggest trust assumption today. Before mainnet it moves to a multisig or the program is made immutable.
- **The vault is program-owned.** Tokens leave it only through `pull_out` (90% back to the player), `claim` (the player's own credit, to the player's own token account) and `withdraw_fees` (the fee counter only, to the admin).
- **Keeper key** (`Ddw9JRSB…`): may call `record` and `post_vol` only. It can't choose the price (the program reads the oracle and rejects stale prices) and can only choose the moment within a 2 s window; missing it voids and refunds the round. Volatility posts are held to 6–250% and to 25% of the last posted value per update, however long ago it was posted. Volatility sets the odds of new gates only.
- **Admin key** (`BYVwi3sz…`, one key on devnet): `update_settings` can pause new gates (rounds in play still settle and claims still work), replace the keeper, change stake limits and set the rake up to 10%. A rake change applies to rounds split after it, including rounds already in play. On devnet the admin key is also the test token's mint authority and co-signs faucet joins.
- **Fast play:** the session key lives in the browser for 12 hours. The program lets it act only for its own wallet, and it can spend stakes only through the SPL approval the wallet signed (`web/src/main.ts:213`).
- **Guest wallets** (devnet only) are keypairs stored in the browser's localStorage. Clearing site data loses the test tokens.
- **House bots** (devnet only) are 4 keeper-run wallets placing gates through the same program and rules.
- **Join Blink** (devnet only): the faucet signs before the player does, so Blink joins share one budget of 20 an hour instead of the per-network limit (Blink clients call through a proxy). A signed join that is never sent costs nothing; spamming the endpoint can only use up that hour's Blink budget.

## Run it

```bash
npm install
npx tsx tools/check-live.ts                    # check the live deployment, read only
npm run test:math && npm run test:program      # maths tests + full rounds in MagicSVM
npm run keeper                                 # web app + keeper on :8787 (needs the arena's keeper key)
```

Each arena runs one keeper. To run your own: build and deploy the program (`npm run build:program`, `solana program deploy`), set the program id, then `npm run arena` to create an arena and `npm run keeper`. Every setting is in [.env.example](.env.example).

## Built at the event

- First commit: 2026-12-02 03:07 UTC, after the event start (2026-12-01 13:30 UTC). Every file in this repo was written during the hackathon.
- **Before the event:** the game was prototyped in October–November 2026 (`../swarm-program`, never published; a playable copy ran on devnet). It already had the same core: gates, the chance formula, the pari-mutuel split, queens, streaks, honey rush, a round ring on a MagicBlock rollup, rollup token custody, cranker-recorded prices with void-and-refund, a co-signed devnet join and house bots.
- **This repo** was written during the event, with the prototype open as the reference, so parts are close to it. Carried over nearly as-is: the house-bot gate heuristic (`keeper/src/bots.ts:99-109`), several `swarm-math` constants and comments, and `Cargo.lock` (which itself came from MagicBlock's `binary-prediction` template). [DESIGN.md](DESIGN.md#new-in-this-build-compared-with-the-pre-hackathon-prototype) lists what is new.
- **Open source used:** MagicBlock's `binary-prediction` example (MIT) is the basis of the custody helpers (`programs/swarm/src/custody.rs`, credited in the file); MagicBlock's Rust `test-utils` and the oracle and session-keys program builds are vendored for tests (`tests-magicsvm/vendor/README.md`). Libraries: Anchor, the MagicBlock ephemeral-rollups SDK and session keys, `@solana/web3.js`, `@solana/spl-token`, Wallet Standard.

## Team

[neromtoobad](https://github.com/neromtoobad)
