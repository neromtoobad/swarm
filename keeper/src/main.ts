// SWARM keeper: keeps rounds moving on the rollup, posts volatility, serves
// the app. Start with `npm run keeper` after `npm run arena`.
//
// Env: SWARM_NETWORK (devnet|mainnet), SWARM_KEEPER_KEY / SWARM_ADMIN_KEY
// (JSON byte arrays; default ~/.swarm-v2/*.json), SWARM_BOTS (devnet house
// bots, default 4), PORT (default 8787), SWARM_WEB_ONLY=1 (serve the app and
// read state, but crank nothing: for a local preview while another keeper runs).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import anchor from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";
import { serve } from "./api.js";
import { Bots } from "./bots.js";
import { clients, loadArenaFile, loadKey, NETWORK, PROGRAM_ID, ROOT, sleep } from "./chain.js";
import { Crank } from "./crank.js";
import { Phoenix } from "./phoenix.js";
import { Snapshot } from "./snapshot.js";
import { Social } from "./social.js";
import { Vol } from "./vol.js";
import { Wins } from "./wins.js";

const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function loop(name: string, everyMs: number, job: () => Promise<unknown> | unknown) {
  for (;;) {
    const t0 = Date.now();
    try {
      await job();
    } catch (e) {
      log(name, String(e).slice(0, 200));
    }
    await sleep(Math.max(50, everyMs - (Date.now() - t0)));
  }
}

async function main() {
  const file = loadArenaFile();
  if (file.programId !== PROGRAM_ID.toBase58()) throw new Error(`arena.${NETWORK}.json is for another program`);
  const keyDir = path.join(os.homedir(), ".swarm-v2");
  const keeper = loadKey("SWARM_KEEPER_KEY", path.join(keyDir, "keeper.json"));
  const adminPath = path.join(keyDir, "admin.json");
  // the admin key is only needed for the devnet faucet; mainnet keepers never hold it
  const admin: Keypair | null =
    NETWORK === "devnet" && (process.env.SWARM_ADMIN_KEY || fs.existsSync(adminPath)) ? loadKey("SWARM_ADMIN_KEY", adminPath) : null;

  const { base, er, program, erProgram } = clients(process.env.SWARM_BASE_RPC || file.base, process.env.SWARM_ER_RPC || file.er, keeper);
  const arena = new PublicKey(file.arena);
  const ledger = new PublicKey(file.ledger);
  const feed = new PublicKey(file.feed);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const arenaAccount: any = await (program.account as any).arena.fetch(arena);
  const roundSecs: number = arenaAccount.roundSecs;
  const lockSecs: number = arenaAccount.lockSecs;
  log(`SWARM keeper on ${NETWORK}: arena ${arena.toBase58()}, keeper ${keeper.publicKey.toBase58()}, rounds ${roundSecs}s, lock ${lockSecs}s`);

  const snap = new Snapshot(er, erProgram, arena, ledger, feed);
  await snap.syncClock();
  await snap.refresh();
  await snap.refreshPlayers();
  if (snap.ledger && !snap.ledger.settings.keeper.equals(keeper.publicKey)) {
    throw new Error(`this key isn't the arena's keeper (${snap.ledger.settings.keeper.toBase58()})`);
  }

  const webOnly = process.env.SWARM_WEB_ONLY === "1";
  if (webOnly) log("web-only mode: serving the app and reading state; not cranking, posting volatility or running bots");

  const crank = new Crank(er, erProgram, keeper, arena, ledger, feed, roundSecs, lockSecs, snap, log);
  const social = new Social(process.env.SWARM_DATA_DIR || path.join(ROOT, "data"), log);
  if (social.enabled) log("sign in with X: on");
  const wins = new Wins(keeper.secretKey, er, erProgram as unknown as anchor.Program, log);
  crank.onPaid = (sig, r, players) => wins.fromPay(sig, r, players);
  // Phoenix's SOL-PERP mark as a second opinion on the oracle price
  const phoenix = new Phoenix(() => snap.price, log);
  phoenix.start();
  crank.guard = () => phoenix.disagrees();
  const vol = new Vol(er, erProgram, keeper, arena, ledger, snap);

  const botCount = NETWORK === "devnet" && !webOnly ? Number(process.env.SWARM_BOTS || 4) : 0;
  let bots: Bots | null = null;
  if (botCount > 0 && admin) {
    bots = new Bots(base, er, program, erProgram, admin, arena, ledger, new PublicKey(file.mint), new PublicKey(file.vault), feed, new PublicKey(file.validator), roundSecs, lockSecs, snap, log);
    await bots.start(botCount).catch((e) => log("bots", String(e).slice(0, 200)));
  }

  serve(Number(process.env.PORT || 8787), {
    arenaFile: file,
    base,
    er,
    program: program as unknown as anchor.Program,
    admin,
    keeper,
    snap,
    crank,
    wins,
    social,
    vol,
    phoenix,
    botKeys: () => bots?.keys() ?? new Set(),
    roundSecs,
    lockSecs,
    startedAt: Date.now(),
    log,
  });

  void loop("clock", 10_000, () => snap.syncClock());
  void loop("players", 1_500, () => snap.refreshPlayers());
  if (webOnly) {
    void loop("state", 250, () => snap.refresh());
    return;
  }
  void loop("vol", 20_000, () => vol.post());
  void loop("crank", 250, async () => {
    await snap.refresh();
    vol.sample();
    crank.tick();
  });
  if (bots) {
    const b = bots;
    void loop("bots", 1_000, () => b.play());
    void loop("bot claims", 30_000, () => b.claim());
    void loop("bot refills", 60_000, () => b.refill());
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
