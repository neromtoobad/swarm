// The keeper's HTTP side: read-only state for the app and /stats, the devnet
// join (faucet), and the static web app. Nothing here can move a player's
// funds: every play, claim and withdrawal is signed by the player.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as zlib from "node:zlib";
import type { Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { decodeEphemeralAta } from "@magicblock-labs/ephemeral-rollups-sdk";
import { ata, NETWORK, playerPda, ROOT, type ArenaFile } from "./chain.js";
import { DELEGATION_PROGRAM_ID, ephemeralAta } from "./custody.js";
import { genericCard, pct, png, short, usd, winCard } from "./card.js";
import type { Crank } from "./crank.js";
import type { Phoenix } from "./phoenix.js";
import { checkReturnedJoin, DEVNET_FAUCET_LAMPORTS, DEVNET_FAUCET_TOKENS, joinTx } from "./join.js";
import * as pricing from "./pricing.js";
import { SocialError, type Social } from "./social.js";
import type { Snapshot } from "./snapshot.js";
import type { Vol } from "./vol.js";
import type { Wins } from "./wins.js";

const WEB = path.join(ROOT, "web");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".map": "application/json",
  ".woff2": "font/woff2",
};
const JOINS_PER_HOUR = Number(process.env.SWARM_JOINS_PER_HOUR || 60);
/** Many phones share one public IP (mobile networks, campus wifi), so this stays configurable. */
const JOINS_PER_IP_HOUR = Number(process.env.SWARM_JOINS_PER_IP_HOUR || 3);
/** Blink joins arrive through the Blink client's proxy, so they share one hourly budget instead of a per-IP one. */
const BLINK_JOINS_PER_HOUR = Number(process.env.SWARM_BLINK_JOINS_PER_HOUR || 20);
const DEVNET_CHAIN = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const ACTION_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Action-Version, X-Blockchain-Ids",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids",
  "x-action-version": "2.4",
  "x-blockchain-ids": DEVNET_CHAIN,
};

export type ApiDeps = {
  arenaFile: ArenaFile;
  base: Connection;
  er: Connection;
  program: Program;
  admin: Keypair | null; // devnet faucet only
  keeper: Keypair;
  snap: Snapshot;
  crank: Crank;
  wins: Wins;
  social: Social;
  vol: Vol;
  phoenix: Phoenix;
  botKeys: () => Set<string>;
  roundSecs: number;
  lockSecs: number;
  startedAt: number;
  log: (...a: unknown[]) => void;
};

export function serve(port: number, d: ApiDeps): http.Server {
  const arena = new PublicKey(d.arenaFile.arena);
  const mint = new PublicKey(d.arenaFile.mint);
  const validator = new PublicKey(d.arenaFile.validator);
  const pendingJoins = new Map<string, { message: Buffer; at: number }>();
  const joins: { ip: string; at: number }[] = [];

  const config = () => ({
    network: NETWORK,
    programId: d.arenaFile.programId,
    base: d.arenaFile.base,
    er: d.arenaFile.er,
    validator: d.arenaFile.validator,
    arena: d.arenaFile.arena,
    ledger: d.arenaFile.ledger,
    vault: d.arenaFile.vault,
    mint: d.arenaFile.mint,
    decimals: d.arenaFile.decimals,
    feed: d.arenaFile.feed,
    roundSecs: d.roundSecs,
    lockSecs: d.lockSecs,
    faucet: NETWORK === "devnet" && !!d.admin,
    x: d.social.enabled,
    rules: {
      tooSafeBps: pricing.TOO_SAFE_BPS,
      handSafeBps: pricing.HAND_SAFE_BPS,
      queenMaxBps: pricing.QUEEN_MAX_BPS,
      reachBps: pricing.GATE_REACH_BPS,
      gatesPerPlayer: pricing.MAX_GATES_PER_ROUND,
      pullOutRefundBps: 9_000,
      rushEvery: 5,
    },
  });

  const state = (me: PublicKey | null, withTrail = false) => {
    const s = d.snap;
    const bots = d.botKeys();
    const rounds = s.rounds
      .map((r) => {
        const crowd = s.players
          .filter((p) => p.hands[r.slot]?.roundId === r.roundId && p.hands[r.slot].stage !== "empty")
          .flatMap((p) =>
            p.hands[r.slot].gates.map((g) => ({ ...g, user: p.user.toBase58(), bot: bots.has(p.user.toBase58()) })),
          );
        return {
          roundId: r.roundId,
          slot: r.slot,
          phase: r.phase,
          start: r.roundId * d.roundSecs,
          pot: r.pot,
          players: r.players,
          gates: r.gates,
          threaded: r.threaded,
          winnersPool: r.winnersPool,
          queensPool: r.queensPool,
          rush: pricing.isRush(r.roundId),
          // the keeper stopped recording it because Phoenix and the oracle disagree
          held: d.crank.held.has(r.roundId),
          prices: r.prices.slice(0, d.roundSecs + 1).map((p, k) => (k > 0 && r.recorded & (1 << k) ? p : null)),
          crowd,
        };
      })
      .sort((a, b) => a.roundId - b.roundId);
    const mine = me ? s.player(me) : undefined;
    return {
      now: s.now(),
      price: s.price,
      phoenix: d.phoenix.view(),
      volBps: s.ledger?.volBps ?? 0,
      jackpot: s.ledger?.jackpot ?? 0,
      paused: s.ledger?.settings.paused ?? false,
      minStake: s.ledger?.settings.minStake ?? 0,
      maxStake: s.ledger?.settings.maxStake ?? 0,
      rounds,
      // ?trail=1: the last two minutes of prices, for the first load only
      ...(withTrail ? { trail: s.trail.map((x) => ({ t: Math.round(x.t * 10) / 10, p: x.p })) } : {}),
      me: mine
        ? {
            player: mine.key.toBase58(),
            streak: mine.streak,
            credit: mine.credit,
            record: mine.record,
            hands: mine.hands.map((h, slot) => ({ slot, ...h })),
          }
        : null,
    };
  };

  const stats = () => {
    const s = d.snap;
    const bots = d.botKeys();
    const people = s.players.filter((p) => !bots.has(p.user.toBase58()));
    const sum = (list: typeof s.players) =>
      list.reduce((t, p) => ({ gates: t.gates + p.record.gates, staked: t.staked + p.record.staked, won: t.won + p.record.won }), { gates: 0, staked: 0, won: 0 });
    return {
      network: NETWORK,
      arena: d.arenaFile.arena,
      programId: d.arenaFile.programId,
      totals: s.ledger?.totals ?? null,
      jackpot: s.ledger?.jackpot ?? 0,
      fees: s.ledger?.fees ?? 0,
      players: { all: s.players.length, people: people.length, houseBots: s.players.length - people.length },
      // the same totals, from each player's on-chain record, split by who played
      byPeople: sum(people),
      byHouseBots: sum(s.players.filter((p) => bots.has(p.user.toBase58()))),
      leaders: [...s.players]
        .sort((a, b) => b.record.won - a.record.won)
        .slice(0, 10)
        .map((p) => ({ user: p.user.toBase58(), bot: bots.has(p.user.toBase58()), ...p.record })),
      recentRounds: d.crank.history.slice(0, 30),
      since: d.arenaFile.createdAt,
    };
  };

  /**
   * The public leaderboard: people only (house bots don't rank), every number
   * read from each player's on-chain record, with the X profile they linked.
   * Ranked by profit: what the program paid them minus what they staked.
   */
  const leaderboard = () => {
    const bots = d.botKeys();
    const rows = d.snap.players
      .filter((p) => p.record.gates > 0 && !bots.has(p.user.toBase58()))
      .map((p) => {
        const user = p.user.toBase58();
        const x = d.social.profile(user);
        return {
          user,
          x: x ? { username: x.username, name: x.name, avatar: x.avatar } : null,
          profit: p.record.won - p.record.staked,
          ...p.record,
        };
      })
      .sort((a, b) => b.profit - a.profit || b.won - a.won || b.threaded - a.threaded);
    return {
      network: NETWORK,
      x: d.social.enabled,
      at: d.snap.playersAt,
      people: rows.length,
      linked: rows.filter((r) => r.x).length,
      players: rows.slice(0, 200).map((r, i) => ({ rank: i + 1, ...r })),
    };
  };

  const health = async () => ({
    ok: Date.now() - d.snap.at < 5_000,
    network: NETWORK,
    uptimeSecs: Math.round((Date.now() - d.startedAt) / 1000),
    snapshotAgeMs: Date.now() - d.snap.at,
    lastRecordAgeMs: d.crank.lastRecordAt ? Date.now() - d.crank.lastRecordAt : null,
    volBps: d.vol.lastPosted,
    phoenix: d.phoenix.view(),
    crankErrors: d.crank.errors,
    keeperSol: (await d.base.getBalance(d.keeper.publicKey)) / 1e9,
  });

  async function startJoin(user: PublicKey, ip: string, perIp = JOINS_PER_IP_HOUR) {
    if (!d.admin) throw new HttpError(404, "joining through the keeper is devnet only");
    if (await d.base.getAccountInfo(playerPda(arena, user))) return { joined: true };
    const hourAgo = Date.now() - 3_600_000;
    while (joins.length && joins[0].at < hourAgo) joins.shift();
    if (joins.length >= JOINS_PER_HOUR) throw new HttpError(429, "Lots of people joining right now. Try again in a few minutes");
    if (joins.filter((j) => j.ip === ip).length >= perIp) throw new HttpError(429, "This network joined a few times already. Try again later");
    const tx = await joinTx(d.program, arena, mint, validator, {
      user,
      payer: d.admin.publicKey,
      faucet: { mintAuthority: d.admin.publicKey, amount: DEVNET_FAUCET_TOKENS, lamports: DEVNET_FAUCET_LAMPORTS },
      deposit: DEVNET_FAUCET_TOKENS,
    });
    tx.recentBlockhash = (await d.base.getLatestBlockhash("confirmed")).blockhash;
    const message = tx.serializeMessage();
    pendingJoins.set(user.toBase58(), { message, at: Date.now() });
    joins.push({ ip, at: Date.now() });
    return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), built: tx };
  }

  /**
   * The Join Blink: the same devnet join transaction, already signed by the
   * faucet (it pays the fees and mints the test USDC), so the player's wallet
   * adds its signature and sends it. The message is fixed by the faucet's
   * signature, so the wallet can't change what it does.
   */
  async function blinkJoin(user: PublicKey, origin: string, cardId: string) {
    if (!PublicKey.isOnCurve(user.toBytes())) throw new HttpError(400, "That account can't sign: use a wallet address");
    const r = await startJoin(user, "blink", BLINK_JOINS_PER_HOUR);
    const tx = "built" in r ? r.built : undefined;
    if (!tx) throw new HttpError(422, "This wallet already plays SWARM. Open the board to play");
    tx.partialSign(d.admin!);
    pendingJoins.delete(user.toBase58());
    return {
      type: "transaction",
      transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
      message: "Joining SWARM: your player account opens and 100 test USDC moves onto the rollup for you to stake",
      links: {
        next: {
          type: "inline",
          action: {
            type: "action",
            icon: `${origin}${cardId ? `/card/${cardId}.png?sq=1` : "/card.png?sq=1"}`,
            title: "You're in",
            description: "Your player account is open with 100 test USDC on the rollup. Open the board with this wallet to place gates.",
            label: "Play now",
            links: { actions: [{ type: "external-link", label: "Play now", href: `${origin}/?intro=0` }] },
          },
        },
      },
    };
  }

  function blinkCard(origin: string, cardId: string) {
    const w = cardId ? d.wins.open(cardId) : null;
    return {
      type: "action",
      icon: `${origin}${w ? `/card/${cardId}.png?sq=1` : "/card.png?sq=1"}`,
      title: w ? `${short(w.user)} won ${usd(w.amount)} on a ${pct(w.chanceBps)} gate` : "SWARM: thread the SOL price",
      description:
        "20-second SOL price rounds where players split the pot, on a MagicBlock rollup. One signature opens your player account and moves 100 test USDC (devnet) onto the rollup. No SOL needed.",
      label: "Join SWARM",
      links: { actions: [{ type: "transaction", label: "Join SWARM", href: `/api/actions/join${cardId ? `/${cardId}` : ""}` }] },
    };
  }

  function sharePage(origin: string, cardId: string): string {
    const w = d.wins.open(cardId);
    const img = `${origin}${w ? `/card/${cardId}.png` : "/card.png"}`;
    const title = w ? `${short(w.user)} won ${usd(w.amount)} threading a ${pct(w.chanceBps)} gate on SWARM` : "SWARM: thread the SOL price";
    const desc = w
      ? `Round ${w.roundId}: the SOL price passed through their gate at second ${w.tick}. Players split the pot, paid on Solana.`
      : "Drop a gate ahead of the live SOL price. If the price passes through it, you split the round's pot.";
    const blink = `https://dial.to/?action=${encodeURIComponent(`solana-action:${origin}/api/actions/join${w ? `/${cardId}` : ""}`)}&cluster=devnet`;
    const er = encodeURIComponent(d.arenaFile.er);
    const verify = w?.sig
      ? `https://explorer.solana.com/tx/${w.sig}?cluster=custom&customUrl=${er}`
      : w
        ? `https://explorer.solana.com/address/${playerPda(arena, new PublicKey(w.user)).toBase58()}?cluster=custom&customUrl=${er}`
        : "";
    const e = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(title)}</title><meta name="description" content="${e(desc)}">
<meta property="og:type" content="website"><meta property="og:title" content="${e(title)}"><meta property="og:description" content="${e(desc)}">
<meta property="og:image" content="${e(img)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${e(title)}"><meta name="twitter:description" content="${e(desc)}"><meta name="twitter:image" content="${e(img)}">
<link rel="icon" href="/logo.svg"><link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;600&display=swap" rel="stylesheet"><link rel="stylesheet" href="/share.css"></head>
<body><main><img class="card" src="${e(img)}" alt="${e(title)}" width="1200" height="630">
<h1>${e(w ? `${usd(w.amount)} on a ${pct(w.chanceBps)} gate` : "Thread the SOL price")}</h1><p>${e(desc)}</p>
<div class="acts"><a class="btn" href="/?intro=0">Play SWARM</a><a class="btn ghost" href="${e(blink)}" target="_blank" rel="noopener">Join with a wallet (Blink)</a></div>
${verify ? `<p class="small"><a href="${e(verify)}" target="_blank" rel="noopener">${w?.sig ? "See the pay transaction" : "See the player account"} on the explorer</a> · devnet test USDC</p>` : ""}
</main></body></html>`;
  }

  async function finishJoin(user: PublicKey, signed: string) {
    if (!d.admin) throw new HttpError(404, "joining through the keeper is devnet only");
    const pending = pendingJoins.get(user.toBase58());
    if (!pending || Date.now() - pending.at > 90_000) throw new HttpError(410, "That join expired. Start again");
    const tx = checkReturnedJoin(Transaction.from(Buffer.from(signed, "base64")), pending.message, d.admin);
    pendingJoins.delete(user.toBase58());
    const sig = await d.base.sendRawTransaction(tx.serialize(), { skipPreflight: false });
    for (let i = 0; i < 120; i++) {
      const st = (await d.base.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new HttpError(400, `join failed on chain: ${JSON.stringify(st.err)}`);
      if (st && st.confirmationStatus !== "processed" && st.confirmationStatus) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    d.log("player joined", user.toBase58(), sig);
    return { joined: true, signature: sig };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim();
    const proto = String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0].trim();
    const origin = `${proto}://${req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost"}`;
    const action = url.pathname === "/actions.json" || url.pathname.startsWith("/api/actions/");
    try {
      if (action && req.method === "OPTIONS") {
        res.writeHead(204, ACTION_HEADERS);
        return res.end();
      }
      if (url.pathname === "/actions.json") {
        return json(res, 200, { rules: [{ pathPattern: "/w/*", apiPath: "/api/actions/join/*" }, { pathPattern: "/", apiPath: "/api/actions/join" }] }, ACTION_HEADERS);
      }
      const am = url.pathname.match(/^\/api\/actions\/join(?:\/([A-Za-z0-9_-]+))?$/);
      if (am) {
        const cardId = am[1] ?? "";
        if (req.method === "POST") {
          const body = await readJson(req);
          return json(res, 200, await blinkJoin(new PublicKey(body.account ?? ""), origin, cardId), ACTION_HEADERS);
        }
        return json(res, 200, blinkCard(origin, cardId), ACTION_HEADERS);
      }
      const cm = url.pathname.match(/^\/card(?:\/([A-Za-z0-9_-]+))?\.png$/);
      if (cm) {
        const w = cm[1] ? d.wins.open(cm[1]) : null;
        const sq = url.searchParams.get("sq") === "1";
        const img = await png(`${w ? cm[1] : "generic"}${sq ? ":sq" : ""}`, () => (w ? winCard(w, sq) : genericCard(sq)));
        res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400", "access-control-allow-origin": "*" });
        return res.end(img);
      }
      const wm = url.pathname.match(/^\/w\/([A-Za-z0-9_-]+)$/);
      if (wm) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" });
        return res.end(sharePage(origin, wm[1]));
      }
      if (url.pathname === "/api/config") return json(res, 200, config());
      if (url.pathname === "/api/state") {
        const me = url.searchParams.get("me");
        return json(res, 200, state(me ? new PublicKey(me) : null, url.searchParams.get("trail") === "1"));
      }
      if (url.pathname === "/api/stats") return json(res, 200, stats());
      if (url.pathname === "/api/health") return json(res, 200, await health());
      if (url.pathname === "/api/balance") {
        // wallet: the player's own token account on the base layer
        // rollup: what they can stake now (their ephemeral account, delegated)
        // parked: tokens in their ephemeral account while it's back on the base layer, ready to withdraw or re-delegate
        const me = new PublicKey(url.searchParams.get("me") ?? "");
        const [wallet, eata, sol] = await Promise.all([
          tokenAmount(d.base, ata(mint, me)),
          d.base.getAccountInfo(ephemeralAta(me, mint)),
          d.base.getBalance(me),
        ]);
        const delegated = !!eata?.owner.equals(DELEGATION_PROGRAM_ID);
        const rollup = delegated ? await tokenAmount(d.er, ata(mint, me)) : 0;
        const parked = eata && !delegated ? Number(decodeEphemeralAta(eata).amount) : 0;
        return json(res, 200, { wallet, rollup, parked, delegated, sol: sol / 1e9 });
      }
      if (url.pathname === "/api/join" && req.method === "POST") {
        const body = await readJson(req);
        const user = new PublicKey(body.user);
        if (body.signed) return json(res, 200, await finishJoin(user, body.signed));
        const r = await startJoin(user, ip);
        return json(res, 200, "tx" in r ? { tx: r.tx } : r);
      }
      if (url.pathname === "/api/leaderboard") return json(res, 200, leaderboard());
      if (url.pathname === "/api/x/profile") {
        const user = new PublicKey(url.searchParams.get("user") ?? "").toBase58();
        return json(res, 200, { profile: d.social.profile(user) ?? null });
      }
      if (url.pathname === "/api/x/start" && req.method === "POST") {
        // the wallet signed linkMessage; send the player to X to approve
        const body = await readJson(req);
        const redirect = process.env.X_CALLBACK_URL || `${origin}/api/x/callback`;
        return json(res, 200, { url: d.social.start(new PublicKey(body.user).toBase58(), Number(body.ts), String(body.sig ?? ""), redirect) });
      }
      if (url.pathname === "/api/x/callback") {
        // X sends the player back here: finish, then back to the game either way
        const back = (q: string) => {
          res.writeHead(302, { location: `/?${q}`, "cache-control": "no-store" });
          res.end();
        };
        const state = url.searchParams.get("state") ?? "";
        const code = url.searchParams.get("code");
        if (!code) return back("x=cancelled");
        try {
          await d.social.finish(state, code);
          return back("x=linked");
        } catch (e) {
          return back(`x=error&why=${encodeURIComponent(e instanceof SocialError ? e.message : "Something went wrong with X. Try again")}`);
        }
      }
      if (url.pathname === "/api/x/unlink" && req.method === "POST") {
        const body = await readJson(req);
        d.social.unlink(new PublicKey(body.user).toBase58(), Number(body.ts), String(body.sig ?? ""));
        return json(res, 200, { unlinked: true });
      }
      if (url.pathname === "/api/wins") {
        // a player's recent paid wins, each with a sealed card id for sharing
        const me = new PublicKey(url.searchParams.get("player") ?? "").toBase58();
        return json(res, 200, { wins: d.wins.forUser(me) });
      }
      if (url.pathname.startsWith("/api/")) return json(res, 404, { error: "no such endpoint" });
      return file(req, res, url);
    } catch (e) {
      const message = String(e instanceof Error ? e.message : e).slice(0, 200);
      const known = e instanceof HttpError || e instanceof SocialError;
      if (!known) d.log("api", url.pathname, String(e).slice(0, 200));
      const status = known ? e.status : 400;
      // Blink clients show `message`; the app reads `error`
      return action ? json(res, status, { message }, ACTION_HEADERS) : json(res, status, { error: message });
    }
  });
  server.listen(port, () => d.log(`listening on :${port}`));
  return server;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function tokenAmount(c: Connection, account: PublicKey): Promise<number> {
  const info = await c.getAccountInfo(account);
  return info && info.data.length >= 72 ? Number(info.data.readBigUInt64LE(64)) : 0;
}

function json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*", ...headers });
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage): Promise<{ user: string; signed?: string; account?: string; ts?: number; sig?: string }> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 16_384) reject(new HttpError(413, "too large"));
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        reject(new HttpError(400, "bad json"));
      }
    });
  });
}

// Static files are read once, compressed once (brotli and gzip) and kept in
// memory. Pages point at their script and stylesheet with ?v=<hash>, so a
// browser keeps those for a year and only fetches them again after a deploy;
// pages themselves are revalidated with an ETag (a 304 is a few bytes).
type Cached = { body: Buffer; br?: Buffer; gz?: Buffer; etag: string; type: string; mtime: number };
const cache = new Map<string, Cached>();
const COMPRESS = new Set([".html", ".js", ".css", ".svg", ".json", ".map", ".txt"]);

function load(target: string): Cached {
  const mtime = fs.statSync(target).mtimeMs;
  const hit = cache.get(target);
  if (hit && hit.mtime === mtime) return hit;
  let body = fs.readFileSync(target);
  const ext = path.extname(target);
  // point pages at the current build of their script and stylesheet
  if (ext === ".html")
    body = Buffer.from(
      body.toString().replace(/(["'])(\/(?:js\/[\w.-]+\.js|[\w.-]+\.css))\1/g, (all, q: string, ref: string) => {
        const dep = path.join(WEB, ref);
        return dep.startsWith(WEB + path.sep) && fs.existsSync(dep) ? `${q}${ref}?v=${load(dep).etag.slice(1, 11)}${q}` : all;
      }),
    );
  const small = !COMPRESS.has(ext) || body.length < 1024;
  const entry: Cached = {
    body,
    br: small ? undefined : zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }),
    gz: small ? undefined : zlib.gzipSync(body, { level: 9 }),
    etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`,
    type: TYPES[ext] ?? "application/octet-stream",
    mtime,
  };
  cache.set(target, entry);
  return entry;
}

function file(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  // pretty routes for the pages
  const pages: Record<string, string> = { "/": "/index.html", "/stats": "/stats.html", "/leaderboard": "/leaderboard.html" };
  const route = pages[url.pathname] ?? url.pathname;
  let target: string;
  try {
    target = path.normalize(path.join(WEB, decodeURIComponent(route)));
  } catch {
    target = "";
  }
  if (!target.startsWith(WEB + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("not found");
  }
  const f = load(target);
  const cacheControl = url.searchParams.has("v") ? "public, max-age=31536000, immutable" : f.type.startsWith("text/html") ? "no-cache" : "public, max-age=3600";
  const headers: Record<string, string> = { "content-type": f.type, "cache-control": cacheControl, etag: f.etag, vary: "accept-encoding" };
  if (req.headers["if-none-match"] === f.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const accept = String(req.headers["accept-encoding"] ?? "");
  let body = f.body;
  if (f.br && /\bbr\b/.test(accept)) [body, headers["content-encoding"]] = [f.br, "br"];
  else if (f.gz && /\bgzip\b/.test(accept)) [body, headers["content-encoding"]] = [f.gz, "gzip"];
  headers["content-length"] = String(body.length);
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
}
