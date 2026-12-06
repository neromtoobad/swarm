# SWARM: a 20-second SOL price game where players bet against each other, not a house

You draw a **gate** ahead of the live SOL price: a price range at one second of the next 20-second round. If the price passes through your gate at that second, you split the round's pot with everyone else who threaded theirs. Tighter gates take bigger shares. Every price, gate and payout is on a MagicBlock ephemeral rollup on Solana.

**Live (devnet):** https://playswarm.xyz/?intro=0 · **Leaderboard:** [/leaderboard](https://playswarm.xyz/leaderboard) · **Stats:** [/stats](https://playswarm.xyz/stats) · **Built at:** Solana Foundation, Perps and Prediction Markets, Dec 1–8 2026

**Proof:** program [`2eyBvSz7…huU`](https://explorer.solana.com/address/2eyBvSz77oo9HNHFuN1wZJBVcXxqxXMVzy9NySau1huU?cluster=devnet) on devnet, 16,000+ rounds played and paid on the rollup (most of the play so far is the 4 labelled house bots; [/stats](https://playswarm.xyz/stats) splits people from bots). `npx tsx tools/check-live.ts` re-checks every claim below against the live chain and prints fresh transaction links.

![The SWARM board: the live SOL price on the left, open rounds with players' gates on the right](docs/board.png)

## For judges: verify in 2 minutes

| Do this | You see |
|---|---|
| Open the [live board](https://playswarm.xyz/?intro=0) | The SOL price from the rollup oracle, moving every ~half second, and other players' gates in the open rounds |
| Press **Connect → Play as guest** (no wallet or install) | A devnet wallet with $100 of test tokens, created and moved onto the rollup in one transaction |
| Press inside an open round, drag up or down, let go | "Gate placed · NN% chance". The chance is computed by the program, not the browser |
| Wait for that round to play out (≤ 45 s) | Your gate turns green if the price threaded it. Guest and fast-play winnings move to your balance on their own ("… collected to your balance"); a wallet without fast play taps Collect |
| After a win, press **Share this win** | Your card, drawn on the server from that round's `Paid` event: payout, the gate's chance, the recorded SOL price at that second. Its `/w/…` link previews as that card on X |
| Open the [Join Blink](https://dial.to/?action=solana-action%3Ahttps%3A%2F%2Fplayswarm.xyz%2Fapi%2Factions%2Fjoin&cluster=devnet) with a devnet wallet | A Solana Action with a **Join SWARM** button: one signature opens your player account and puts 100 test USDC on the rollup, then **Play now** |
| Open [/stats](https://playswarm.xyz/stats) | Rounds, gates, staked, paid, fees and top winners read from the chain, with explorer links |
| Open [/leaderboard](https://playswarm.xyz/leaderboard) | Every person who played, ranked by profit (won − staked from their on-chain record), with a top-3 podium and rank names. House bots are left out. Players who connected X show their name and picture |
| In the game, press your account button → **Connect X** | Your wallet signs one line of text, X asks you to approve read-only access, and you come back as @you in the header and on the leaderboard |
| Look at the header, next to the SOL price | **Phoenix $…**: Phoenix's SOL-PERP mark price, streamed live. Click it to trade SOL-PERP on Phoenix |
| `curl https://playswarm.xyz/api/health` | `lastRecordAgeMs` under 2000: the keeper is recording a price every second; `phoenix.gapBps`: how far the oracle is from Phoenix's mark (`holding` turns true past 1%) |
| `npx tsx tools/check-live.ts` | 14 PASS lines (program, delegation, oracle, vault solvency, keeper, one fresh tx per step of a round). Saved runs are in [evidence/](evidence) |

## Claims

| Claim | Where in code | Check |
|---|---|---|
| A gate's chance is computed on chain at placement, from the oracle price and the posted volatility (normal-CDF of the price at that second) | `programs/swarm/src/lib.rs:509-514`, `crates/swarm-math/src/lib.rs:59` | `npm run test:math`; `tests-magicsvm/tests/rounds.rs:766` |
| Gates top out at a medium length: likelier than 50% is refused, both edges must sit within 5% of the price, a player drops at most 2 gates per round, and one player's gates in a round add up to at most 50% (so two gates either side of the price can't make a sure thing) | `programs/swarm/src/lib.rs:510-515`, `:521`, `:522-526`, `crates/swarm-math/src/lib.rs:21`, `programs/swarm/src/state.rs:12` | `rounds.rs:711-716` (`GateTooSafe`, `GateTooFar`), `rounds.rs:743` (`HandFull`), `rounds.rs:756` (`HandTooSafe`) |
| Threaded gates split the pot by stake ÷ chance (+10% per streak round, up to 5); queens (≤ 10% chance) also share half the jackpot, up to 5× their stake each | `crates/swarm-math/src/lib.rs:84`, `:105`, `programs/swarm/src/lib.rs:434-440` | `rounds.rs:797-807`, `npm run test:math` (`a_queen_takes_at_most_five_times_its_stake`) |
| 5% rake: 2% fee, 3% to the jackpot; a round nobody threads sends its pot (less the fee) to the jackpot; the jackpot drip is capped at 10% of the pot (20% on rushes). With a player's gates capped at 50% in total, playing alone is never +EV: 0.50 × (0.95 + 0.20) < 1 | `crates/swarm-math/src/lib.rs:143-160`, `programs/swarm/src/lib.rs:522-526` | `rounds.rs:820-821`, `npm run test:math` (`playing_alone_never_beats_break_even`) |
| The keeper triggers each second's record, but the price written is the oracle's: the program reads the feed itself and rejects prices older than 10 s. The keeper only picks the moment within a 2 s window, and a skipped second voids the round with full refunds (see Trust model) | `programs/swarm/src/lib.rs:316-345`, `programs/swarm/src/custody.rs:20-27` | `rounds.rs:778` (every recorded second equals the oracle price) |
| A second recorded more than 2 s late voids the whole round and refunds every stake in full; anyone can trigger the void | `programs/swarm/src/lib.rs:42`, `:367-375`, `:654-659`, `:464-491` | `rounds.rs:849` `a_missed_second_voids_and_refunds` |
| The keeper cross-checks the oracle against Phoenix's SOL-PERP mark price (Phoenix's public `marketStatsV2` stream). If they stay more than 1% apart for two updates in a row, it stops recording live rounds, so they void and refund through the rule above. A quiet or stale Phoenix feed (over 5 s) never holds a round | `keeper/src/phoenix.ts:14-18`, `:68-78`, `:92`; `keeper/src/crank.ts:113-119`; `keeper/src/main.ts:73` | `npm run test:keeper`; `phoenix` in `/api/health` |
| Scoring, payouts and refunds are permissionless cranks | `programs/swarm/src/lib.rs:379`, `:417`, `:903-911` (`Crank`: any signer) | Rollup txs from `tools/check-live.ts` |
| Pulling a gate out before lock returns 90% | `programs/swarm/src/lib.rs:577-617`, `crates/swarm-math/src/lib.rs:91` | `rounds.rs:757-759` |
| Fast play: a session key places gates, pulls out and claims with no wallet popup; it spends only through an SPL approval the wallet signed | `programs/swarm/src/lib.rs:498`, `:530-548`; `web/src/main.ts:370-392`; `web/src/net.ts:173-198`, `:201` | `rounds.rs:746`, `:812` |
| Guest and fast-play players never press Collect: as soon as a round pays, the browser sends `claim` signed by the player's own guest key or session key (never the keeper) | `web/src/main.ts:484-508`, `:550-551` | Play as guest: a win shows "… collected to your balance" and Winnings stays at $0.00 |
| Moving tokens between your wallet and the rollup is one base-layer transaction each way (MagicBlock shuttle transfers) | `web/src/net.ts:209-214`, `web/src/main.ts:395-429` | Account sheet in the live app |
| No admin instruction can touch stakes or winnings: the only admin money path moves the fee counter, and the rake is capped at 10%. The admin can replace the keeper, and the program upgrade key is separate (see Trust model) | `programs/swarm/src/lib.rs:284-298`, `:48`, `:638-644` | `rounds.rs:726` (`NotAdmin`) |
| Volatility comes from the rollup's own SOL feed; the program holds it to 6–250% a year and to a 25% move per update | `keeper/src/vol.ts:40-56`, `crates/swarm-math/src/lib.rs:165-176`, `programs/swarm/src/lib.rs:302-311` | `npm run test:math` |
| The vault always covers the jackpot, the fees and every unclaimed win | (conservation across all instructions) | `tools/check-live.ts` "Vault covers…" |
| Devnet join is one transaction; the keeper co-signs only the exact transaction it built, with rate limits | `keeper/src/join.ts:24`, `:72`; `keeper/src/api.ts:34-38` | Play as guest in the live app |
| Every effect and sound answers a real result: thread, miss and "So close" are judged with the price recorded on chain for that second (the program's own `lo <= p <= hi` test), payouts pop from the on-chain record, and ranks (Larva to Swarm Lord) are computed from the player's on-chain record (gates, threads, best streak), so no progress is kept in the browser | `web/src/board.ts:496`, `web/src/ranks.ts:8`, `web/src/sound.ts:153` | Play a round in the live app |
| Share cards show only paid wins: each comes from a `Paid` event in a pay transaction the keeper sent and saw confirmed, and the card link carries its facts sealed with an HMAC, so nobody can make a card for a win that didn't happen | `keeper/src/wins.ts:52`, `:87`, `:113`; `keeper/src/crank.ts:146` | Change one character of a `/w/…` link: the page falls back to the plain SWARM card |
| The Join Blink is a Solana Action (`/actions.json`, `/api/actions/join`): it returns the devnet join transaction signed by the faucet only; the wallet adds its signature and sends it, and can't change what it does without breaking the faucet's signature | `keeper/src/api.ts:250-275`, `:346-357` | [Join Blink](https://dial.to/?action=solana-action%3Ahttps%3A%2F%2Fplayswarm.xyz%2Fapi%2Factions%2Fjoin&cluster=devnet) |
| House bots run only on devnet and are marked on the stats page | `keeper/src/bots.ts:56`, `web/src/stats.ts:39`, `:42` | [/stats](https://playswarm.xyz/stats) |
| The leaderboard's numbers are each player's on-chain record (gates, threaded, staked, won, best streak), ranked by won − staked; house bots are left out | `keeper/src/api.ts:187-210`, `:400`; `web/src/leaderboard.ts` | [/leaderboard](https://playswarm.xyz/leaderboard) |
| Sign in with X needs two proofs: the wallet signs a timestamped message (checked as ed25519 on the server, 5-minute window), then X's OAuth 2.0 with PKCE and read-only scopes names the X account. SWARM keeps only the public profile and revokes X's token straight away. One X account shows on one wallet | `keeper/src/social.ts:87-106`, `:109-153`, `:132`, `:147`, `:169-180`; `web/src/wallet.ts:66`, `:116`; `web/src/main.ts:285-311` | `npm run test:keeper` (`social.test.ts`: forged and stale signatures refused, PKCE checked, state used once, token revoked) |

## What's real

| Part | Status | Proof |
|---|---|---|
| Anchor program | live on Solana devnet, rounds on MagicBlock's devnet-eu rollup | [program](https://explorer.solana.com/address/2eyBvSz77oo9HNHFuN1wZJBVcXxqxXMVzy9NySau1huU?cluster=devnet) · [arena](https://explorer.solana.com/address/CmUpgDpCgYYHJtx2HNu5ahQHLGpvF8FFdSrTcvvLjHN3?cluster=devnet) |
| A round, step by step | real rollup transactions | [place gate](https://explorer.solana.com/tx/5t81Lg5PWcayi7KC5yDMgPqV9EfC9iBoaE8mp1V38my68ufUaQYViVkqsLU3L72RmMQgGrBAuTpA6ftyZEvTQMey?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) · [record](https://explorer.solana.com/tx/xfhUYSojYcFiuxALKFqZe559p61kaF1vMeZjvLe3d1N9wqpFthzggGrZFeLXbnvEddn3Nub5iPmarn2qGwGEDq6?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) · [score](https://explorer.solana.com/tx/whdD4TLx78USZYWkr3V8oWtPrk4ppDCUPG7w5SqPnryHGM934rTFiM5UgGELScjF7bHtdM7EqnbASTiT6AMXZS8?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) · [pay](https://explorer.solana.com/tx/5PpXeXeRgFZCDtgL9gngZ3HzBWj4g4E7TnWwBgyhztDXJU3Mmnw2TpsjteHXtrN8kkWh86P1CBT2KXYPxrNyCM1c?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) · [claim](https://explorer.solana.com/tx/5eYCitXUFsD2afq7aC3kJo86MTMGoT3k3hCsvn2KUafs2UwkiDNm1UUpWrLMfptzY35BzQ564wuxegnQZujWsCWF?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app) |
| Price | MagicBlock's rollup SOL/USD oracle feed ([`ENYweb…`](https://explorer.solana.com/address/ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu?cluster=custom&customUrl=https%3A%2F%2Fdevnet-eu.magicblock.app)), read by the program | `programs/swarm/src/custody.rs:23` |
| Keeper + web app | live on Railway | [/api/health](https://playswarm.xyz/api/health) |
| Money | devnet test token (6 decimals) from a faucet; nothing real at stake | `keeper/src/join.ts:21` |
| Other players | real wallets plus 4 house bots run by the keeper (devnet only), playing through the same program | `keeper/src/bots.ts` |

Rollup explorers keep a limited history; if a link above has expired, `tools/check-live.ts` prints fresh ones.

## Not built yet

- **Mainnet.** The program, keeper and app are network-aware (`SWARM_NETWORK=mainnet` refuses bots and the faucet, and `npm run arena` needs `SWARM_CONFIRM_MAINNET=yes`), but no mainnet arena exists. What's left is in [Path to mainnet](#path-to-mainnet).
- **Multisig admin and upgrade key.** Both are single keys on devnet.
- **Browser-extension wallets, tested end to end.** Wallet-standard connect (Phantom, Solflare, Backpack) and the fast-play session flow are written; the session flow is tested in the program tests and by script, and the app is tested end to end with the guest wallet, not yet with an installed extension.
- **Demo video.**
- The keeper's recent-rounds list on `/stats` is kept in memory and restarts empty after a deploy; the totals come from the chain.
- **Blinks unfurling inside X.** X shows a Blink inline only once Dialect's registry approves the domain; until then the share link previews as a card and the Blink opens on dial.to.
- **Sign in with X on the live site** waits on X developer app keys (`X_CLIENT_ID`, `X_CLIENT_SECRET`). Until they're set, the Connect X button stays hidden and the leaderboard shows every player as Guest plus their address.
- A win card's link to its pay transaction is kept in memory; after a redeploy the card still opens (its facts are in the link) and links to the player account instead.

## Path to mainnet

None of this is built yet. SWARM stays on devnet for judging: a mainnet arena with no house bots would be empty, and the steps below come first.

**Already in the code**
- A network switch. `SWARM_NETWORK=mainnet` points the keeper at mainnet (`keeper/src/chain.ts:52`), never starts house bots (`keeper/src/main.ts:76`, `keeper/src/bots.ts:56`), and has players pay their own join fees with real USDC (`keeper/src/join.ts:4`, `:13`).
- Creating a mainnet arena needs `SWARM_CONFIRM_MAINNET=yes` and the real USDC mint (`scripts/arena.ts:43`, `:53`).
- On-chain limits that don't depend on trust: a player's gates in one round add up to at most a 50% chance (`programs/swarm/src/lib.rs:526`), the rake can't go above 10% (`programs/swarm/src/lib.rs:48`, `:640`), and a missed second voids and refunds the round in full.

**Left before real money, in order**
1. **Keeper apart from any player.** On devnet one operator runs the keeper and the house bots, so it could skip a second to void a round its bots were losing (a void refunds every stake; it can't take one). Mainnet runs no house bots, and the keeper key goes to an operator that doesn't play. The lasting fix is a permissionless recorder: anyone may write the oracle price each second.
2. **Multisig keys.** The upgrade and admin keys move to a multisig, or the program is frozen after the audit.
3. **Fresher prices.** Gates are priced from an oracle accepted up to 10 s old (`programs/swarm/src/custody.rs:20`). Mainnet cuts that to 1–2 s and locks rounds a little earlier, so a faster price feed can't pick off the pot.
4. **An external audit** of `programs/swarm` and `crates/swarm-math`.
5. **MagicBlock mainnet terms**: rollup fees for the once-a-second `record` crank, and access to the SOL price feed on a mainnet rollup.
6. **Where it may be offered.** A real-money price game needs a legal review per country, with geo-blocking where it isn't allowed.
7. **Extension wallets end to end** (Phantom, Solflare, Backpack), including the fast-play session flow.

**Rough launch cost**
- Program rent: the 465 KB program needs about 3.2 SOL at its current size, or about 6.5 SOL with room to double. The rent comes back if the program is closed.
- A USDC jackpot seed, sized by the operator.
- Rollup fees for the keeper's per-second crank, per item 5.

## Judging criteria

| Criterion (quoted) | Where we meet it |
|---|---|
| "a real user and problem" | People who play quick price calls. The fast price games we looked at (Euphoria, Duelbits) are house-banked: the operator sets the odds and takes the other side. In SWARM the crowd is the other side, the odds come from a published formula, and the rake is fixed on chain. |
| "a working end-to-end demo" | Join, place, thread, collect and move tokens out all work on the live devnet app, no install needed. `tools/check-live.ts` proves it against the chain. |
| "a reason it belongs on Solana" | A round needs a price written on chain every second and gates placed in under a second with no popup. A MagicBlock rollup gives that on ordinary Solana accounts, with the SOL oracle on the rollup and custody in SPL token accounts. |
| "quality of execution" | Pure maths crate with tests, full-round program tests in MagicSVM, bounded admin powers, void-and-refund instead of trusting the keeper, a live price cross-check against Phoenix, a health endpoint and a live claim checker. |
| "Pick one wedge and make it excellent" | One market (SOL/USD), one 20-second round format, one gesture. |

## The problem

A 20-second price call is a fun, quick bet. Today it's offered by operators who bank every bet themselves, so they need a bankroll, they set the payout table, and the player's real opponent is the house edge. SWARM removes the house. Players stake against each other, the program prices each gate the same way for everyone, and payouts are a public split of the pot.

## How it works

1. **Join.** A wallet signs one base-layer transaction that creates a player account, delegates it to the rollup, and moves tokens onto the rollup (`keeper/src/join.ts`, `web/src/main.ts:268`).
2. **Place.** Pressing inside an open round and dragging sets the price range and the second; `place_gate` prices it from the oracle and takes the stake into the program vault (`programs/swarm/src/lib.rs:499`, `web/src/board.ts`).
3. **Record.** Every second the keeper calls `record`, which writes the oracle price into the round (`programs/swarm/src/lib.rs:316`, `keeper/src/crank.ts`). Miss a second by more than 2 s and the round is void.
4. **Score and pay.** After the last second, `score` marks threaded gates, the pot is split, and `pay` credits each player (`programs/swarm/src/lib.rs:379`, `:417`).
5. **Collect.** `claim` moves winnings to the player's rollup token account, on its own for guest and fast-play players; the account sheet moves them to the wallet in one transaction (`programs/swarm/src/lib.rs:621`, `web/src/main.ts:418`, `web/src/net.ts:209`).

```
wallet ──join (1 tx)──▶ base layer ──delegate──▶ MagicBlock rollup (devnet-eu)
                                                  Round ×5   place_gate / pull_out / claim   (wallet or session key)
                                                  Ledger     record / post_vol               (keeper key)
                                                  Player     score / pay / refund / void     (anyone)
```

Full rules and numbers: [DESIGN.md](DESIGN.md).

## Sponsor and partner tech

- **MagicBlock ephemeral rollups** are the core: rounds, ledger and players are delegated with `#[ephemeral]` and `delegate_*` (`programs/swarm/src/lib.rs:95`, `:214-260`); stakes sit in MagicBlock ephemeral SPL custody (`programs/swarm/src/custody.rs`); the price is the rollup's oracle feed; tokens move with the SDK's shuttle `withdrawSpl` / `delegateSpl` (`web/src/net.ts:199-204`); fast play uses MagicBlock session keys (`programs/swarm/src/lib.rs:498`).
- **Phoenix**: the keeper streams Phoenix's SOL-PERP mark price as a second opinion on the oracle and holds live rounds (they void and refund) when the two disagree by more than 1% (`keeper/src/phoenix.ts`, `keeper/src/crank.ts:113-119`). The app shows Phoenix's price next to the oracle's and links to SOL-PERP on Phoenix for players who want a bigger position than a 20-second round (`web/index.html`, `web/src/main.ts`).
- **Solana devnet** base layer for accounts, custody and delegation.
- **Solana Actions and Blinks**: `/actions.json` and `/api/actions/join` serve a Join action with the spec's CORS, `X-Action-Version` and `X-Blockchain-Ids` headers (`keeper/src/api.ts:36-44`, `:300-317`).

## Trust model

- **Upgrade key** (`DhRZCvbx…`, one key on devnet): the program is upgradeable, so whoever holds this key could replace the code, including the rules for the vault. It is the biggest trust assumption today. Before mainnet it moves to a multisig or the program is made immutable.
- **The vault is program-owned.** Tokens leave it only through `pull_out` (90% back to the player), `claim` (the player's own credit, to the player's own token account) and `withdraw_fees` (the fee counter only, to the admin).
- **Keeper key** (`Ddw9JRSB…`): may call `record` and `post_vol` only. It can't choose the price (the program reads the oracle and rejects stale prices) and can only choose the moment within a 2 s window; missing it voids and refunds the round. Volatility posts are held to 6–250% and to 25% of the last posted value per update, however long ago it was posted. Volatility sets the odds of new gates only. The same operator runs the devnet house bots, so in principle the keeper could skip a second to void a round its bots were losing; a void refunds every stake in full, so it can cancel a round but never take a stake. Separate keeper and bot operators, or a permissionless recorder, would close this on mainnet.
- **Admin key** (`BYVwi3sz…`, one key on devnet): `update_settings` can pause new gates (rounds in play still settle and claims still work), replace the keeper, change stake limits and set the rake up to 10%. A rake change applies to rounds split after it, including rounds already in play. On devnet the admin key is also the test token's mint authority and co-signs faucet joins.
- **Fast play:** the session key lives in the browser for 12 hours. The program lets it act only for its own wallet, and it can spend stakes only through the SPL approval the wallet signed (`web/src/main.ts:370-392`).
- **Phoenix price check:** Phoenix's mark only ever stops the keeper from recording; it never sets a price or a payout. Since the keeper could already skip a second, the check adds no power it didn't have; it makes one reason to skip automatic and logged (`/stats` marks those rounds "void · prices disagreed").
- **Price freshness:** a gate is priced from the rollup oracle, which the program accepts up to 10 s old. A player with a faster SOL feed could spot a move before the oracle shows it. Mainnet would tighten this limit and lock rounds a little earlier.
- **Guest wallets** (devnet only) are keypairs stored in the browser's localStorage. Clearing site data loses the test tokens.
- **House bots** (devnet only) are 4 keeper-run wallets placing gates through the same program and rules.
- **X names on the leaderboard** are kept by the keeper in a JSON file (`SWARM_DATA_DIR`), not on chain. They are display only: every number next to a name is read from the chain, and a link needs both the wallet's signature and the X account's approval. The keeper operator could still edit that file, so a name is a claim by the player, checked once at link time.
- **Join Blink** (devnet only): the faucet signs before the player does, so Blink joins share one budget of 20 an hour instead of the per-network limit (Blink clients call through a proxy). A signed join that is never sent costs nothing; spamming the endpoint can only use up that hour's Blink budget.

## Run it

```bash
npm install
npx tsx tools/check-live.ts                    # check the live deployment, read only
npm run test:math && npm run test:program      # maths tests + full rounds in MagicSVM
npm run test:keeper                            # the Phoenix price check and Sign in with X
npm run keeper                                 # web app + keeper on :8787 (needs the arena's keeper key)
```

Each arena runs one keeper. To run your own: build and deploy the program (`npm run build:program`, `solana program deploy`), set the program id, then `npm run arena` to create an arena and `npm run keeper`. Every setting is in [.env.example](.env.example).

## Built at the event

- First commit: 2026-12-02 03:07 UTC, after the event start (2026-12-01 13:30 UTC). Every commit is from the hackathon; what came over from the earlier prototype is listed below.
- **Before the event:** the game was prototyped in October–November 2026 (`../swarm-program`, never published; a playable copy ran on devnet). It already had the same core: gates, the chance formula, the pari-mutuel split, queens, streaks, honey rush, a round ring on a MagicBlock rollup, rollup token custody, cranker-recorded prices with void-and-refund, a co-signed devnet join and house bots.
- **This repo** was written during the event, with the prototype open as the reference, so parts are close to it. Carried over nearly as-is: the house-bot gate heuristic (`keeper/src/bots.ts:99-109`), several `swarm-math` constants and comments, and `Cargo.lock` (which itself came from MagicBlock's `binary-prediction` template). [DESIGN.md](DESIGN.md#new-in-this-build-compared-with-the-pre-hackathon-prototype) lists what is new.
- **Open source used:** MagicBlock's `binary-prediction` example (MIT) is the basis of the custody helpers (`programs/swarm/src/custody.rs`, credited in the file); MagicBlock's Rust `test-utils` and the oracle and session-keys program builds are vendored for tests (`tests-magicsvm/vendor/README.md`). Libraries: Anchor, the MagicBlock ephemeral-rollups SDK and session keys, `@solana/web3.js`, `@solana/spl-token`, Wallet Standard.
- **AI usage:** built with Claude Code as the coding agent. The game design, rules and limits (for example the 50% gate cap and two gates per round) were the builder's calls; the agent wrote and tested the code, ran the devnet deploys and wrote these docs. Every claim above is checked against the code and the chain by `tools/check-live.ts` and the program tests.

## Team

[neromtoobad](https://github.com/neromtoobad)
