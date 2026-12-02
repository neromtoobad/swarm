// The keeper's HTTP side: read-only state for the app and /stats, the devnet
// join (faucet), and the static web app. Nothing here can move a player's
// funds: every play, claim and withdrawal is signed by the player.
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import type { Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { decodeEphemeralAta } from "@magicblock-labs/ephemeral-rollups-sdk";
import { ata, NETWORK, playerPda, ROOT, type ArenaFile } from "./chain.js";
import { DELEGATION_PROGRAM_ID, ephemeralAta } from "./custody.js";
import type { Crank } from "./crank.js";
import { checkReturnedJoin, DEVNET_FAUCET_LAMPORTS, DEVNET_FAUCET_TOKENS, joinTx } from "./join.js";
import * as pricing from "./pricing.js";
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
const JOINS_PER_IP_HOUR = 3;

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
  vol: Vol;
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
    rules: {
      tooSafeBps: pricing.TOO_SAFE_BPS,
      queenMaxBps: pricing.QUEEN_MAX_BPS,
      reachBps: pricing.GATE_REACH_BPS,
      gatesPerPlayer: 3,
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
          prices: r.prices.slice(0, d.roundSecs + 1).map((p, k) => (k > 0 && r.recorded & (1 << k) ? p : null)),
          crowd,
        };
      })
      .sort((a, b) => a.roundId - b.roundId);
    const mine = me ? s.player(me) : undefined;
    return {
      now: s.now(),
      price: s.price,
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

  const health = async () => ({
    ok: Date.now() - d.snap.at < 5_000,
    network: NETWORK,
    uptimeSecs: Math.round((Date.now() - d.startedAt) / 1000),
    snapshotAgeMs: Date.now() - d.snap.at,
    lastRecordAgeMs: d.crank.lastRecordAt ? Date.now() - d.crank.lastRecordAt : null,
    volBps: d.vol.lastPosted,
    crankErrors: d.crank.errors,
    keeperSol: (await d.base.getBalance(d.keeper.publicKey)) / 1e9,
  });

  async function startJoin(user: PublicKey, ip: string) {
    if (!d.admin) throw new HttpError(404, "joining through the keeper is devnet only");
    if (await d.base.getAccountInfo(playerPda(arena, user))) return { joined: true };
    const hourAgo = Date.now() - 3_600_000;
    while (joins.length && joins[0].at < hourAgo) joins.shift();
    if (joins.length >= JOINS_PER_HOUR) throw new HttpError(429, "Lots of people joining right now. Try again in a few minutes");
    if (joins.filter((j) => j.ip === ip).length >= JOINS_PER_IP_HOUR) throw new HttpError(429, "This network joined a few times already. Try again later");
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
    return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64") };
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
    try {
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
        return json(res, 200, body.signed ? await finishJoin(user, body.signed) : await startJoin(user, ip));
      }
      if (url.pathname === "/api/wins") {
        // a player's recent paid wins, each with a sealed card id for sharing
        const me = new PublicKey(url.searchParams.get("player") ?? "").toBase58();
        return json(res, 200, { wins: d.wins.forUser(me) });
      }
      if (url.pathname.startsWith("/api/")) return json(res, 404, { error: "no such endpoint" });
      return file(res, url.pathname);
    } catch (e) {
      if (e instanceof HttpError) return json(res, e.status, { error: e.message });
      d.log("api", url.pathname, String(e).slice(0, 200));
      return json(res, 400, { error: String(e instanceof Error ? e.message : e).slice(0, 200) });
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

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage): Promise<{ user: string; signed?: string }> {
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

function file(res: http.ServerResponse, pathname: string) {
  // pretty routes for the two pages
  const route = pathname === "/" ? "/index.html" : pathname === "/stats" ? "/stats.html" : pathname;
  const target = path.normalize(path.join(WEB, decodeURIComponent(route)));
  if (!target.startsWith(WEB + path.sep) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("not found");
  }
  res.writeHead(200, { "content-type": TYPES[path.extname(target)] ?? "application/octet-stream", "cache-control": "no-cache" });
  fs.createReadStream(target).pipe(res);
}
