// SWARM play page: wires the board to the player's wallet and the rollup.
import "./shim.js";
import { Keypair, LAMPORTS_PER_SOL, Transaction } from "@solana/web3.js";
import { Board, type Draft } from "./board.js";
import { rankOf } from "./ranks.js";
import { isMuted, setMuted, sfx, unlock } from "./sound.js";
import { api, Chain, linkMessage, unlinkMessage, type Balance, type Config, type ShareWin, type State, type XProfile } from "./net.js";
import {
  connectWallet, dropSession, guest, lastWallet, loadSession, onWalletsChange, rememberGuest, rememberMe, saveSession, walletsAvailable,
  type Player, type Session,
} from "./wallet.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const usd = (n: number) => `$${(n / 1e6).toFixed(2)}`;
const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const X_LOGO = '<svg class="xlogo" viewBox="0 0 24 24" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" /></svg>';

let cfg: Config;
let chain: Chain;
let board: Board;
let player: Player | null = null;
let session: Session | null = null;
let xProfile: XProfile | null = null; // the X account this wallet linked, if any
let joined = false;
let stake = 1_000_000;
let state: State | null = null;
let lastWon = -1;
let balanceOnRollup = 0;
let bal: Balance | null = null;
let watching = false; // closed the welcome card to just watch
let restored = false; // a returning player is reconnected before the welcome card can show
let feedTop = -1;
let lastStreak = -1;
let lastRank = -1;

// ---- money that counts up instead of jumping ----

const rolling = new Map<string, { from: number; to: number; at: number }>();
function money(id: string, n: number | null) {
  const el = $(id);
  if (n === null) {
    rolling.delete(id);
    el.textContent = "–";
    return;
  }
  const cur = rolling.get(id);
  if (!cur) {
    rolling.set(id, { from: n, to: n, at: 0 });
    el.textContent = usd(n);
    return;
  }
  if (cur.to === n) return;
  rolling.set(id, { from: shownValue(cur), to: n, at: performance.now() });
  requestAnimationFrame(roll);
}
const shownValue = (r: { from: number; to: number; at: number }) => {
  const k = Math.min(1, (performance.now() - r.at) / 700);
  return r.from + (r.to - r.from) * (1 - (1 - k) ** 3);
};
function roll() {
  let more = false;
  for (const [id, r] of rolling) {
    $(id).textContent = usd(Math.round(shownValue(r)));
    if (performance.now() - r.at < 700) more = true;
  }
  if (more) requestAnimationFrame(roll);
}

// ---- feedback -------------------------------------------------------------------

let toastTimer = 0;
function toast(text: string, kind: "" | "quiet" | "bad" = "") {
  const t = $("toast");
  t.textContent = text;
  t.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.className = kind), kind === "bad" ? 4200 : 2400);
}

let hintTimer = 0;
function hint(text: string) {
  $("hint").textContent = text;
  clearTimeout(hintTimer);
  hintTimer = window.setTimeout(() => restingHint(), 3500);
}

const phone = matchMedia("(max-width: 760px)");

function restingHint() {
  const h = $("hint");
  if (!player) h.innerHTML = phone.matches ? "<b>Connect</b> to play" : "<b>Press Connect</b> to play. The board is live: SOL's price from the MagicBlock rollup";
  else if (!joined) h.innerHTML = "<b>Join</b> to get your stake onto the rollup";
  else h.innerHTML = phone.matches ? "Drag in an <b>open</b> round to drop a gate" : "Press ahead of the price inside an <b>open</b> round, drag to size the gap, let go to place";
}

// ---- share a win -----------------------------------------------------------------

let shareTimer = 0;
let shownWinId = "";
/** After a payout, ask the keeper for the sealed card of that win and offer it for 30 s. */
async function offerShare(tries = 4) {
  if (!player) return;
  const win = (await api.wins(player.pubkey).catch(() => ({ wins: [] as ShareWin[] }))).wins[0];
  if (!win || win.id === shownWinId) {
    if (tries > 1) setTimeout(() => void offerShare(tries - 1), 1500);
    return;
  }
  shownWinId = win.id;
  const pill = $<HTMLButtonElement>("shareWin");
  pill.hidden = false;
  pill.onclick = () => showShare(win);
  clearTimeout(shareTimer);
  shareTimer = window.setTimeout(() => (pill.hidden = true), 30_000);
}

const chance = (bps: number) => (bps < 1000 ? (bps / 100).toFixed(1) : String(Math.round(bps / 100))) + "%";

function showShare(w: ShareWin) {
  const link = `${location.origin}/w/${w.id}`;
  const text = `Threaded a ${chance(w.chanceBps)} gate on SWARM and took ${usd(w.amount)} from the pot. 20-second SOL rounds, players against players, paid on Solana.`;
  const x = `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(link)}`;
  const blink = `https://dial.to/?action=${encodeURIComponent(`solana-action:${location.origin}/api/actions/join/${w.id}`)}&cluster=devnet`;
  openSheet(
    `<h2>+${usd(w.amount)} on a ${chance(w.chanceBps)} gate</h2>
    <img class="share-card" src="/card/${w.id}.png" alt="Your win card" width="1200" height="630" />
    <div class="row"><a class="btn accent" href="${x}" target="_blank" rel="noopener">Post on X</a><button class="btn ghost" type="button" data-copy>Copy link</button>${"share" in navigator ? '<button class="btn ghost" type="button" data-native>Share…</button>' : ""}</div>
    <p class="note">The link shows this card. Opened as a <a href="${blink}" target="_blank" rel="noopener">Blink</a>, it has a Join button: a friend joins SWARM with one wallet signature and gets 100 test USDC on the rollup (devnet).</p>
    ${cfg.x && !xProfile ? `<p class="note"><a href="/?connectX">Connect X</a> to show this win under your name on the <a href="/leaderboard">leaderboard</a>.</p>` : ""}`,
    (root) => {
      root.querySelector<HTMLButtonElement>("[data-copy]")!.onclick = async (e) => {
        await navigator.clipboard.writeText(link).catch(() => undefined);
        (e.currentTarget as HTMLButtonElement).textContent = "Copied";
        sfx.click();
      };
      const native = root.querySelector<HTMLButtonElement>("[data-native]");
      if (native) native.onclick = () => void navigator.share({ title: "SWARM", text, url: link }).catch(() => undefined);
    },
  );
}

// ---- sheet ----------------------------------------------------------------------

const sheet = () => $<HTMLDialogElement>("sheet");
function openSheet(html: string, wire: (root: HTMLElement) => void = () => undefined) {
  const body = $("sheetBody");
  body.innerHTML = `<button class="close" value="close" aria-label="Close">×</button>${html}`;
  wire(body);
  if (!sheet().open) sheet().showModal();
}
const closeSheet = () => sheet().open && sheet().close();

function showHow() {
  openSheet(`
    <h2>Thread the price</h2>
    <p>Every 20 seconds a new round of SOL's price plays out on a MagicBlock rollup. You bet on where it will be, against everyone else.</p>
    <ol>
      <li><b>Drop a gate</b> on a second of an open round, at a price. Drag to size its gap.</li>
      <li>When the price gets to that second, it <b>threads</b> your gate if it's inside the gap.</li>
      <li>Threaded gates <b>split the round's pot</b>. Tighter gaps take bigger shares. Gates under a 10% chance are <b>queens</b> and also share half the jackpot, up to 5× their stake.</li>
    </ol>
    <p class="note">Your rank (Larva up to Swarm Lord) grows with your record on chain: gates placed, gates threaded and your best streak. Each round in a row with a threaded gate adds 10% to your share, up to 5 in a row.</p>
    <p class="note">No house: players' stakes are the prize, minus 5% (2% fee, 3% to the jackpot). Rounds lock 5 s before they start. Pulling a gate out before lock returns 90%. Every 5th round is a rush round with a bigger jackpot drip.</p>
    <div class="row"><button class="btn" value="ok">Got it</button></div>
    <div class="powered"><svg class="solmark"><use href="#sol" /></svg>Stakes and payouts settle on Solana. Rounds run on a MagicBlock rollup, so a gate lands in under a second with no fee.</div>`);
}

function showConnect() {
  const wallets = walletsAvailable();
  const devnet = cfg.network === "devnet";
  openSheet(
    `<h2>${devnet ? "Play on devnet" : "Connect a wallet"}</h2>
    ${devnet ? `<p>Test tokens only, nothing real at stake. ${cfg.x ? "Continue with X and we make a game wallet in this browser with 100 test USDC, and put your X name on the leaderboard." : "The guest wallet lives in this browser and needs nothing installed."} A few house bots play too, so the board is never empty.</p>` : ""}
    <div class="list">
      ${devnet && cfg.x ? `<button class="btn x" data-xplay type="button">${X_LOGO}Continue with X</button>` : ""}
      ${devnet ? `<button class="btn${cfg.x ? " ghost" : ""}" data-guest type="button">Play as guest</button>` : ""}
      ${wallets.map((w, i) => `<button class="btn ghost" data-wallet="${i}" type="button"><img src="${w.icon}" alt="" />${w.name}</button>`).join("")}
      ${wallets.length ? "" : `<p class="note">No browser wallet found. Phantom, Solflare and Backpack all work${devnet ? " (switch them to devnet)" : ""}.</p>`}
    </div>`,
    (root) => {
      root.querySelector("[data-xplay]")?.addEventListener("click", (e) => playWithX(e.currentTarget as HTMLButtonElement));
      root.querySelector("[data-guest]")?.addEventListener("click", () => {
        rememberGuest();
        void useplayer(guest());
      });
      root.querySelectorAll<HTMLButtonElement>("[data-wallet]").forEach((b) =>
        b.addEventListener("click", async () => {
          try {
            b.disabled = true;
            await useplayer(await connectWallet(wallets[Number(b.dataset.wallet)], cfg.network));
          } catch (e) {
            toast(errText(e), "bad");
          } finally {
            b.disabled = false;
          }
        }),
      );
    },
  );
}

function showAccount() {
  if (!player) return showConnect();
  const p = player;
  const fast = p.kind === "guest" ? "Guest wallets sign on their own: no popups." : session ? `Fast play is on until ${new Date(session.validUntil * 1000).toLocaleTimeString()}.` : "Fast play is off: your wallet asks before each gate.";
  openSheet(
    `<h2>${p.name}</h2>
    <p class="mono">${p.pubkey.toBase58()}</p>
    <p>${fast}</p>
    ${joined && bal ? `<p class="note">On the rollup ${usd(bal.rollup)} · in your wallet ${usd(bal.wallet)}</p>` : ""}
    ${xBlock()}
    <div class="list">
      ${!joined ? `<button class="btn" data-join type="button">Join${cfg.faucet ? " with 100 test USDC" : ""}</button>` : ""}
      ${joined && p.kind === "wallet" && !session ? `<button class="btn" data-fast type="button">Turn on fast play</button>` : ""}
      ${joined && session ? `<button class="btn quiet" data-slow type="button">Turn off fast play</button>` : ""}
      ${joined && bal && bal.delegated && bal.rollup > 0 ? `<button class="btn quiet" data-out-money type="button">Move ${usd(bal.rollup)} to your wallet</button>` : ""}
      ${joined && bal && bal.wallet > 0 ? `<button class="btn" data-in-money type="button">Move ${usd(bal.wallet)} onto the rollup</button>` : ""}
      <a class="btn quiet" href="/leaderboard">Leaderboard</a>
      <a class="btn quiet" href="/stats">Stats and your record</a>
      <button class="btn quiet" data-out type="button">Disconnect</button>
    </div>
    ${p.kind === "guest" ? `<p class="note">This guest key is stored in this browser only. Clearing site data loses it, along with its test tokens.</p>` : ""}`,
    (root) => {
      root.querySelector("[data-join]")?.addEventListener("click", () => void join());
      root.querySelector("[data-x]")?.addEventListener("click", (e) => void linkX(e.currentTarget as HTMLButtonElement));
      root.querySelector("[data-xoff]")?.addEventListener("click", (e) => void unlinkX(e.currentTarget as HTMLButtonElement));
      root.querySelector("[data-fast]")?.addEventListener("click", () => void enableFastPlay());
      root.querySelector("[data-out-money]")?.addEventListener("click", () => void moveToWallet());
      root.querySelector("[data-in-money]")?.addEventListener("click", () => void moveToRollup());
      root.querySelector("[data-slow]")?.addEventListener("click", () => {
        dropSession(p.pubkey);
        session = null;
        closeSheet();
        toast("Fast play off", "quiet");
      });
      root.querySelector("[data-out]")?.addEventListener("click", () => {
        p.disconnect();
        rememberMe(null);
        xProfile = null;
        player = null;
        session = null;
        joined = false;
        board.me = null;
        board.canPlay = false;
        closeSheet();
        render();
      });
    },
  );
}

// ---- wallet flow ----------------------------------------------------------------

async function useplayer(p: Player) {
  player = p;
  rememberMe(p.pubkey);
  xProfile = null;
  void loadX();
  board.me = p.pubkey.toBase58();
  session = p.kind === "wallet" ? loadSession(p.pubkey) : null;
  joined = !!(await chain.base.getAccountInfo(chain.player(p.pubkey)));
  board.canPlay = joined;
  render();
  if (!joined) await join();
  else closeSheet();
}

// ---- X: a name and a face on the leaderboard -------------------------------------

function xBlock(): string {
  if (!cfg.x) return "";
  if (xProfile)
    return `<div class="xcard">${xProfile.avatar ? `<img src="${esc(xProfile.avatar)}" alt="" />` : ""}<div><b>${esc(xProfile.name)}</b><span>@${esc(xProfile.username)} · on the <a href="/leaderboard">leaderboard</a></span></div><button class="btn quiet" type="button" data-xoff>Remove</button></div>`;
  return `<div class="xcard off"><button class="btn x" type="button" data-x>${X_LOGO}Connect X</button><p class="note">Shows your X name and picture next to your record on the public <a href="/leaderboard">leaderboard</a>. Read-only: SWARM can't post or see anything else.</p></div>`;
}

async function loadX() {
  const p = player;
  if (!p || !cfg.x) return;
  const r = await api.xProfile(p.pubkey).catch(() => null);
  if (player !== p) return;
  xProfile = r?.profile ?? null;
  render();
}

/** The wallet signs that it wants its X shown, then X asks the player to approve. */
async function linkX(btn: HTMLButtonElement, p: Player | null = player) {
  if (!p) return;
  btn.disabled = true;
  try {
    const ts = Math.floor(Date.now() / 1000);
    const sig = await p.signMessage(new TextEncoder().encode(linkMessage(p.pubkey.toBase58(), ts)));
    const { url } = await api.xStart(p.pubkey, ts, Buffer.from(sig).toString("base64"));
    location.href = url;
  } catch (e) {
    toast(errText(e), "bad");
    btn.disabled = false;
  }
}

/**
 * First visit, one click: make the guest wallet in this browser, sign the link
 * with it and go to X. When X sends the player back, restore() picks up the
 * guest wallet and join() funds it, so they land in the game with their name on.
 */
function playWithX(btn: HTMLButtonElement) {
  rememberGuest();
  void linkX(btn, guest());
}

async function unlinkX(btn: HTMLButtonElement) {
  if (!player) return;
  btn.disabled = true;
  try {
    const ts = Math.floor(Date.now() / 1000);
    const sig = await player.signMessage(new TextEncoder().encode(unlinkMessage(player.pubkey.toBase58(), ts)));
    await api.xUnlink(player.pubkey, ts, Buffer.from(sig).toString("base64"));
    xProfile = null;
    closeSheet();
    render();
    toast("X removed from the leaderboard", "quiet");
  } catch (e) {
    toast(errText(e), "bad");
    btn.disabled = false;
  }
}

/** Coming back from X (?x=linked|cancelled|error), or sent here to connect it (?connectX). */
async function xReturn() {
  const q = new URLSearchParams(location.search);
  const x = q.get("x");
  const ask = q.has("connectX");
  if (!x && !ask) return;
  const why = q.get("why");
  for (const k of ["x", "why", "connectX"]) q.delete(k);
  history.replaceState(null, "", `${location.pathname}${q.size ? `?${q}` : ""}`);
  if (x === "linked") {
    await loadX();
    toast(xProfile ? `You're on the leaderboard as @${xProfile.username}` : "X connected");
    sfx.fanfare();
  } else if (x === "cancelled") toast(player ? "X skipped. You can connect it later from your account" : "X sign-in cancelled", "quiet");
  else if (x === "error") toast(why || "X sign-in didn't work. Try again", "bad");
  else if (ask) (player ? showAccount : showConnect)();
}

async function join() {
  if (!player) return;
  if (!cfg.faucet) {
    openSheet(`<h2>Joining on mainnet</h2><p>Mainnet joining isn't open yet. SWARM runs on devnet during the hackathon.</p>`);
    return;
  }
  openSheet(`<h2>Joining…</h2><p>One transaction makes your player account, gives you 100 test USDC and a little devnet SOL, and moves the tokens onto the rollup.</p>`);
  try {
    const start = await api.startJoin(player.pubkey);
    if (!start.joined && start.tx) {
      const signed = await player.sign(Transaction.from(Buffer.from(start.tx, "base64")));
      await api.finishJoin(player.pubkey, signed.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"));
    }
    joined = true;
    board.canPlay = true;
    closeSheet();
    toast("You're in. Drop your first gate");
    if (player.kind === "wallet") setTimeout(() => offerFastPlay(), 600);
  } catch (e) {
    openSheet(`<h2>Couldn't join</h2><p>${errText(e)}</p><div class="row"><button class="btn" type="button" data-retry>Try again</button></div>`, (root) =>
      root.querySelector("[data-retry]")?.addEventListener("click", () => void join()),
    );
  }
  render();
}

function offerFastPlay() {
  openSheet(
    `<h2>Turn on fast play?</h2>
    <p>A session key in this browser places gates for you for 12 hours, so your wallet doesn't pop up for each one. It can only place and pull gates and collect winnings in SWARM, never send your tokens anywhere else.</p>
    <p class="note">Two signatures: one creates the session (with 0.01 SOL for its fees), one lets the arena take stakes from your rollup balance.</p>
    <div class="row"><button class="btn" type="button" data-fast>Turn on</button><button class="btn quiet" value="no">Not now</button></div>`,
    (root) => root.querySelector("[data-fast]")?.addEventListener("click", () => void enableFastPlay()),
  );
}

async function enableFastPlay() {
  if (!player || player.kind !== "wallet") return;
  const p = player;
  const signer = Keypair.generate();
  const validUntil = Math.floor(Date.now() / 1000) + 12 * 3600;
  try {
    openSheet(`<h2>Fast play</h2><p>Approve the session in your wallet…</p>`);
    let tx = await chain.fresh(chain.base, p.pubkey, [chain.createSessionIx(p.pubkey, signer.publicKey, validUntil, 0.01 * LAMPORTS_PER_SOL)]);
    tx.partialSign(signer);
    tx = await p.sign(tx);
    await chain.send(chain.base, tx);
    openSheet(`<h2>Fast play</h2><p>Now allow the arena to take stakes from your rollup balance…</p>`);
    const allowance = Math.max(balanceOnRollup, 1_000_000_000);
    const approve = await p.sign(await chain.fresh(chain.er, p.pubkey, [chain.approveIx(p.pubkey, allowance)]));
    await chain.send(chain.er, approve);
    session = { signer, validUntil };
    saveSession(p.pubkey, session);
    closeSheet();
    toast("Fast play on");
  } catch (e) {
    openSheet(`<h2>Fast play is still off</h2><p>${errText(e)}</p>`);
  }
}

/** Rollup → wallet, in one base-layer transaction. */
async function moveToWallet() {
  if (!player || !bal) return;
  const p = player;
  const amount = bal.rollup;
  try {
    openSheet(`<h2>Moving to your wallet</h2><p>Withdrawing ${usd(amount)} from the rollup to your wallet on Solana…</p>`);
    const tx = await p.sign(await chain.fresh(chain.base, p.pubkey, await chain.toWalletIxs(p.pubkey, BigInt(amount))));
    await chain.send(chain.base, tx);
    for (let i = 0; i < 15; i++) {
      await pollBalance();
      if (bal && bal.wallet > 0) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    closeSheet();
    toast(`${usd(amount)} is on its way to your wallet`);
  } catch (e) {
    openSheet(`<h2>Move stopped</h2><p>${errText(e)}</p>`);
  }
}

/** Wallet → rollup, in one base-layer transaction. */
async function moveToRollup() {
  if (!player || !bal) return;
  const p = player;
  const amount = bal.wallet;
  try {
    openSheet(`<h2>Moving onto the rollup</h2><p>Depositing ${usd(amount)} from your wallet…</p>`);
    const tx = await p.sign(await chain.fresh(chain.base, p.pubkey, await chain.toRollupIxs(p.pubkey, BigInt(amount))));
    await chain.send(chain.base, tx);
    await pollBalance();
    closeSheet();
    toast("On the rollup. Drop a gate");
  } catch (e) {
    openSheet(`<h2>Move stopped</h2><p>${errText(e)}</p>`);
  }
}

/** Who signs a move: the session key, the guest key, or the wallet (popup). */
async function signMove(ixs: Awaited<ReturnType<Chain["placeIx"]>>[]): Promise<Transaction> {
  const p = player!;
  if (session) {
    const tx = await chain.fresh(chain.er, session.signer.publicKey, ixs);
    tx.partialSign(session.signer);
    return tx;
  }
  return p.sign(await chain.fresh(chain.er, p.pubkey, ixs));
}

const signerKey = () => (session ? session.signer.publicKey : player!.pubkey);
const sessionPda = () => (session ? chain.session(session.signer.publicKey, player!.pubkey) : null);

async function place(d: Draft) {
  if (!player || !joined) return;
  const pending = { roundId: d.roundId, tick: d.tick, lo: d.lo, hi: d.hi, chance: d.chance, at: board.now() };
  board.pending.push(pending);
  try {
    const ix = await chain.placeIx(player.pubkey, signerKey(), sessionPda(), d.roundId, d.tick, d.lo, d.hi, stake);
    await chain.send(chain.er, await signMove([ix]));
    const pct = d.chance / 100;
    toast(d.chance <= cfg.rules.queenMaxBps ? `Queen gate placed · ${pct.toFixed(1)}%` : `Gate placed · ${Math.round(pct)}% chance`, "quiet");
  } catch (e) {
    board.pending = board.pending.filter((x) => x !== pending);
    toast(errText(e), "bad");
  }
}

async function pull(roundId: number, index: number) {
  if (!player) return;
  try {
    const ix = await chain.pullIx(player.pubkey, signerKey(), sessionPda(), roundId, index);
    await chain.send(chain.er, await signMove([ix]));
    toast("Pulled out: 90% back to your winnings", "quiet");
  } catch (e) {
    toast(errText(e), "bad");
  }
}

/** Smallest winnings worth a collect transaction: $0.01. */
const COLLECT_MIN = 10_000;
let collecting = false;
let autoCollectAfter = 0;

/**
 * Guest and fast-play players never press Collect: winnings move to their
 * balance as soon as they land. The claim is signed in this browser by the
 * player's own key (guest) or their session key, never by the keeper.
 * Wallet players without fast play still collect by hand, since each claim
 * would open a wallet popup.
 */
const collectsItself = () => !!player && joined && (player.kind === "guest" || (!!session && session.validUntil > Date.now() / 1000 + 30));

function autoCollect(credit: number) {
  if (!collectsItself() || collecting || credit < COLLECT_MIN || Date.now() < autoCollectAfter) return;
  void collect(credit);
}

/** Moves winnings to the balance. `auto` is the credit being collected without a press. */
async function collect(auto?: number) {
  if (!player || collecting) return;
  collecting = true;
  const b = $<HTMLButtonElement>("collect");
  b.disabled = true;
  try {
    await chain.send(chain.er, await signMove([await chain.claimIx(player.pubkey, signerKey(), sessionPda())]));
    toast(auto ? `${usd(auto)} collected to your balance` : "Collected to your balance", "quiet");
    void pollBalance();
  } catch (e) {
    if (auto) autoCollectAfter = Date.now() + 15_000; // try again later, quietly
    else toast(errText(e), "bad");
  } finally {
    collecting = false;
    b.disabled = false;
  }
}

function errText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/User rejected|rejected the request|cancel/i.test(m)) return "Cancelled in the wallet";
  if (/insufficient funds|0x1\b/.test(m)) return "Not enough balance on the rollup for that stake";
  if (/isn't approved to spend/.test(m)) return "Fast play needs approving again: turn it off and on in your account";
  return m.length > 160 ? `${m.slice(0, 157)}…` : m;
}

// ---- live state -----------------------------------------------------------------

let phoenixHolding = false;
/** Phoenix's SOL-PERP price next to the oracle's, and a warning when the keeper holds rounds over a gap. */
function showPhoenix(s: State) {
  const p = s.phoenix;
  const chip = $<HTMLAnchorElement>("phx");
  chip.hidden = !p || p.mark === null;
  if (!p || p.mark === null) return;
  chip.href = p.trade;
  $("phxPrice").textContent = `$${p.mark.toFixed(2)}`;
  $("phxGap").textContent = p.gapBps === null ? "" : `${(p.gapBps / 100).toFixed(2)}% apart`;
  chip.classList.toggle("off", p.holding);
  if (p.holding && !phoenixHolding) toast(`Phoenix and the oracle are over ${p.limitBps / 100}% apart: live rounds void and refund until they agree`, "bad");
  phoenixHolding = p.holding;
}

function render() {
  const who = $("who");
  who.innerHTML = !player
    ? "Connect"
    : xProfile
      ? `${xProfile.avatar ? `<img class="who-av" src="${esc(xProfile.avatar)}" alt="" />` : ""}<span class="who-name">@${esc(xProfile.username)}</span>`
      : `${player.kind === "guest" ? '<span class="who-kind">Guest </span>' : ""}${short(player.pubkey.toBase58())}`;
  who.classList.toggle("ghost", !!player);
  const s = state;
  if (s) {
    $("price").textContent = s.price ? `$${(s.price / 1e8).toFixed(2)}` : "…";
    showPhoenix(s);
    money("jackpot", s.jackpot);
    const me = s.me;
    money("credit", me ? me.credit : null);
    const auto = collectsItself();
    if (me) autoCollect(me.credit);
    const ready = !!me && me.credit >= COLLECT_MIN && !auto;
    $<HTMLButtonElement>("collect").hidden = !ready;
    $("winCard").classList.toggle("ready", ready);
    // the whole card collects
    $("winLabel").textContent = ready ? "Collect" : auto ? "Winnings · auto-collect" : "Winnings";
    $("winCard").title = auto ? "Winnings move to your balance on their own as soon as a round pays" : "";
    $("streak").textContent = me ? String(me.streak) : "0";
    document.querySelectorAll("#pips i").forEach((p, i) => p.classList.toggle("on", !!me && i < me.streak));
    $("rank").hidden = !me;
    if (me) {
      const r = rankOf(me.record);
      $("rankName").textContent = r.name;
      $("rankNext").textContent = r.next ? `${r.hi - r.xp} XP to ${r.next}` : `${r.xp} XP`;
      $("rankBar").style.width = `${r.next ? ((r.xp - r.lo) / (r.hi - r.lo)) * 100 : 100}%`;
    }
    const next = s.rounds.find((r) => r.phase === "open" && r.rush && r.start > s.now);
    const rushIn = next ? Math.ceil(next.start - s.now) : 0;
    $("jackLabel").textContent = next ? (phone.matches ? `Rush in ${rushIn}s` : `Jackpot · rush in ${rushIn}s`) : "Jackpot";
    $("jackLabel").parentElement?.classList.toggle("rush", !!next);
  }
  money("balance", player && joined ? balanceOnRollup : null);
  $("welcome").hidden = !restored || !!player || watching;
  if (!$("hint").dataset.busy) restingHint();
}

// one request at a time: on a slow link a 400 ms timer would stack requests
// up and their answers could land out of order
let stateBusy = false;
async function pollState() {
  if (stateBusy) return;
  stateBusy = true;
  try {
    state = await api.state(player?.pubkey, !board.hasPast);
    board.push(state);
    const me = state.me;
    if (me) {
      if (lastWon >= 0 && me.record.won > lastWon) {
        const won = me.record.won - lastWon;
        toast(`+${usd(won)} · threaded${me.streak > 1 ? ` · streak ${me.streak}` : ""}`);
        sfx.coins(won / 1e6);
        board.payout(won / 1e6);
        $("winCard").classList.add("pop");
        setTimeout(() => $("winCard").classList.remove("pop"), 500);
        setTimeout(() => void offerShare(), 1500);
      }
      lastWon = me.record.won;
      if (lastStreak >= 0 && me.streak > lastStreak && me.streak >= 2) {
        const n = me.streak;
        setTimeout(() => {
          sfx.streak(n);
          board.banner(`Streak ${n}`, n >= 5 ? "Max streak · +50% share on your gates" : `+${n * 10}% share on your next gates`, "#e8a400");
        }, 1300);
      }
      lastStreak = me.streak;
      const rank = rankOf(me.record);
      if (lastRank >= 0 && rank.i > lastRank) {
        setTimeout(() => {
          sfx.fanfare();
          board.banner(rank.name, `Rank up · level ${rank.i + 1}`, "#7a2ee6");
        }, 2600);
      }
      lastRank = rank.i;
      // drop optimistic gates once the rollup shows them
      board.pending = board.pending.filter(
        (p) => !me.hands.some((h) => h.roundId === p.roundId && h.gates.some((g) => g.tick === p.tick && g.lo === p.lo && g.hi === p.hi)),
      );
    } else lastWon = lastStreak = lastRank = -1;
    render();
  } catch {
    /* the next poll will try again */
  } finally {
    stateBusy = false;
  }
}

type RoundResult = { roundId: number; gates: number; threaded: number; winnersPool: number; queensPool: number; closing: number; void: boolean };
/** On short windows the feed card shrinks: show only the rows that fit whole. */
function fitFeed() {
  const card = document.querySelector<HTMLElement>(".card.feed");
  if (!card) return;
  const rows = Array.from(card.querySelectorAll<HTMLElement>("#feed li"));
  rows.forEach((li) => li.classList.remove("cut"));
  const bottom = card.getBoundingClientRect().bottom - 10;
  rows.forEach((li, i) => i > 0 && li.getBoundingClientRect().bottom > bottom && li.classList.add("cut"));
}
addEventListener("resize", fitFeed);

async function pollFeed() {
  try {
    const s = (await api.stats()) as { recentRounds?: RoundResult[] };
    const list = (s.recentRounds ?? []).slice(0, 6);
    if (!list.length) return;
    const top = list[0].roundId;
    $("feed").innerHTML = list
      .map((r) => {
        const paid = r.winnersPool + r.queensPool;
        const what = r.void ? "Void, refunded" : r.gates ? `${r.threaded} of ${r.gates} threaded` : "No gates";
        const sol = r.closing && !r.void ? ` · SOL $${(r.closing / 1e8).toFixed(2)}` : "";
        return `<li class="${feedTop >= 0 && r.roundId > feedTop ? "new" : ""}"><span class="id">#${String(r.roundId).slice(-3)}</span><span>${what}${sol}</span><span class="paid${paid ? "" : " none"}">${paid ? usd(paid) : "–"}</span></li>`;
      })
      .join("");
    feedTop = top;
    fitFeed();
  } catch {
    /* next time */
  }
}

async function pollBalance() {
  if (!player || !joined) return;
  try {
    bal = await api.balance(player.pubkey);
    balanceOnRollup = bal.rollup;
    render();
  } catch {
    /* try later */
  }
}

async function restore() {
  const last = lastWallet();
  if (last === "guest" && cfg.network === "devnet") return useplayer(guest());
  if (!last) return;
  const tryConnect = async () => {
    const w = walletsAvailable().find((x) => x.name === last);
    if (!w || player) return false;
    try {
      await useplayer(await connectWallet(w, cfg.network, true));
    } catch {
      /* the wallet wants a click first */
    }
    return true;
  };
  if (!(await tryConnect())) {
    const stop = onWalletsChange(() => void tryConnect().then((done) => done && stop()));
  }
}

async function main() {
  cfg = await api.config();
  chain = new Chain(cfg);
  $("net").innerHTML = `<i></i>${cfg.network}`;
  $<HTMLAnchorElement>("programLink").href = `https://explorer.solana.com/address/${cfg.programId}${cfg.network === "devnet" ? "?cluster=devnet" : ""}`;
  $("net").classList.toggle("main", cfg.network === "mainnet");
  board = new Board($<HTMLCanvasElement>("board"), cfg);
  board.onPlace = (d) => {
    sfx.place(d.chance, d.chance <= cfg.rules.queenMaxBps);
    void place(d);
  };
  board.onPull = (r, i) => {
    sfx.pull();
    void pull(r, i);
  };
  let crowdAt = 0;
  board.onEvent = (e) => {
    if (e.kind === "thread") {
      sfx.thread(e.queen, e.combo);
      if (e.queen) setTimeout(() => sfx.fanfare(), 380);
    } else if (e.kind === "crowd") {
      if (performance.now() - crowdAt > 150) sfx.crowd();
      crowdAt = performance.now();
    } else if (e.kind === "miss") (e.near ? sfx.nearMiss : sfx.miss)();
    else if (e.kind === "beat") sfx.beat(e.left);
    else if (e.kind === "lock") sfx.lock();
    else if (e.kind === "rush") sfx.rush();
  };
  // sound starts on the first touch or key, as browsers require; phones only
  // count the end of a touch, so listen for every kind
  for (const ev of ["pointerdown", "pointerup", "touchend", "click", "keydown"]) addEventListener(ev, unlock, { capture: true, passive: true });
  // coming back to the tab: iOS leaves the context suspended until the next touch
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && unlock());
  const muteBtn = $<HTMLButtonElement>("mute");
  const showMute = () => {
    muteBtn.classList.toggle("muted", isMuted());
    muteBtn.setAttribute("aria-pressed", String(isMuted()));
    muteBtn.setAttribute("aria-label", isMuted() ? "Sound off" : "Sound on");
    muteBtn.title = isMuted() ? "Sound off (M)" : "Sound on (M)";
  };
  showMute();
  muteBtn.addEventListener("click", () => {
    setMuted(!isMuted());
    showMute();
    sfx.click();
  });
  board.onHint = hint;

  $("who").addEventListener("click", () => (player ? showAccount() : showConnect()));
  $("how").addEventListener("click", showHow);
  $<HTMLButtonElement>("playGuest").hidden = !cfg.faucet;
  if (cfg.x && cfg.faucet) {
    // X first: one click makes and funds a game wallet and puts the name on the leaderboard
    $("playX").hidden = false;
    $("welcome").classList.add("with-x");
    $("welcomeFine").textContent = "We make you a wallet with $100 test money";
    $("playGuest").textContent = "Play as guest";
    $("playX").addEventListener("click", (e) => playWithX(e.currentTarget as HTMLButtonElement));
  }
  $("playGuest").addEventListener("click", () => {
    rememberGuest();
    void useplayer(guest());
  });
  $("playWallet").addEventListener("click", showConnect);
  $("justWatch").addEventListener("click", () => {
    watching = true;
    render();
  });
  // 1–4 pick the stake, M mutes
  addEventListener("keydown", (e) => {
    if (sheet().open || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key.toLowerCase() === "m") return $("mute").click();
    document.querySelectorAll<HTMLButtonElement>(".chip[data-stake]")[Number(e.key) - 1]?.click();
  });
  $("collect").addEventListener("click", (e) => {
    e.stopPropagation();
    void collect();
  });
  $("winCard").addEventListener("click", () => $("winCard").classList.contains("ready") && void collect());
  document.querySelectorAll<HTMLButtonElement>(".chip[data-stake]").forEach((c) =>
    c.addEventListener("click", () => {
      stake = Number(c.dataset.stake);
      sfx.click();
      document.querySelectorAll(".chip[data-stake]").forEach((x) => x.classList.toggle("on", x === c));
    }),
  );

  restingHint();
  await pollState();
  setInterval(() => void pollState(), 400);
  setInterval(() => void pollBalance(), 3000);
  void pollFeed();
  setInterval(() => void pollFeed(), 4000);
  await restore();
  restored = true;
  render();
  await xReturn();
  void pollBalance();
}

void main();
