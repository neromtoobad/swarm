// Checks the README's claims against the live deployment and prints PASS/FAIL
// for each, with explorer links to fresh transactions. Read only: it needs no
// keys and sends nothing.
//
//   npx tsx tools/check-live.ts [keeper-url] [--save]
//
// --save also writes the results to evidence/check-live-<time>.json.
import fs from "node:fs";
import path from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { clients, DEFAULTS, FEED_PRICE_OFFSET, ledgerPda, loadArenaFile, PROGRAM_ID, ROOT, roundPda, RING, sleep } from "../keeper/src/chain.js";
import { DELEGATION_PROGRAM_ID } from "../keeper/src/custody.js";

const args = process.argv.slice(2);
const SAVE = args.includes("--save");
const KEEPER = args.find((a) => a.startsWith("http")) ?? "https://keeper-production-5d1aa693.up.railway.app";
const file = loadArenaFile("devnet");
const { base, er, erProgram } = clients(file.base ?? DEFAULTS.devnet.base, file.er ?? DEFAULTS.devnet.er, Keypair.generate());
const arena = new PublicKey(file.arena);
const erTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent(file.er)}`;
const baseAddr = (a: PublicKey | string) => `https://explorer.solana.com/address/${a.toString()}?cluster=devnet`;

let failed = 0;
const results: { claim: string; pass: boolean; detail: string }[] = [];
function check(ok: boolean, claim: string, detail = "") {
  if (!ok) failed++;
  results.push({ claim, pass: ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${claim}${detail ? `\n      ${detail}` : ""}`);
}

async function main() {
  // 1. the program is deployed and runs the arena
  const prog = await base.getAccountInfo(PROGRAM_ID);
  check(!!prog?.executable, "Program is deployed on Solana devnet", baseAddr(PROGRAM_ID));
  const arenaInfo = await base.getAccountInfo(arena);
  check(!!arenaInfo?.owner.equals(PROGRAM_ID), "Arena account is owned by the program", baseAddr(arena));

  // 2. rounds and ledger live on the MagicBlock rollup (delegated on the base layer)
  const delegated = await base.getMultipleAccountsInfo([ledgerPda(arena), ...Array.from({ length: RING }, (_, i) => roundPda(arena, i))]);
  check(
    delegated.every((a) => a?.owner.equals(DELEGATION_PROGRAM_ID)),
    `Ledger and the ${RING} round accounts are delegated to the MagicBlock rollup`,
  );

  // 3. the oracle price moves on the rollup
  const priceAt = async () => (await er.getAccountInfo(new PublicKey(file.feed)))!.data.readBigInt64LE(FEED_PRICE_OFFSET);
  const p1 = await priceAt();
  let moved = false;
  for (let i = 0; i < 10 && !moved; i++) {
    await sleep(500);
    moved = (await priceAt()) !== p1;
  }
  check(moved, "SOL/USD oracle price updates on the rollup within 5 s", `now $${(Number(await priceAt()) / 1e8).toFixed(4)}`);

  // 4. money: the vault holds at least the jackpot, the fees and every unclaimed credit
  const ledger: any = await (erProgram.account as any).ledger.fetch(ledgerPda(arena));
  const players: any[] = await (erProgram.account as any).player.all([{ memcmp: { offset: 8, bytes: arena.toBase58() } }]);
  const credits = players.reduce((s, p) => s + Number(p.account.credit), 0);
  const vault = Number((await er.getTokenAccountBalance(new PublicKey(file.vault))).value.amount);
  const owed = Number(ledger.jackpot) + Number(ledger.fees) + credits;
  check(vault >= owed, "Vault covers the jackpot + fees + all unclaimed winnings", `vault ${vault / 1e6} ≥ owed ${owed / 1e6}`);
  check(ledger.settings.rakeBps <= 1000 && ledger.settings.feeBps <= ledger.settings.rakeBps, "Rake is within the program's 10% cap", `rake ${ledger.settings.rakeBps / 100}%, fee ${ledger.settings.feeBps / 100}%`);
  check(Number(ledger.totals.rounds) > 0 && Number(ledger.totals.paid) > 0, "Rounds have been played and paid on chain", `${ledger.totals.rounds} rounds, ${Number(ledger.totals.paid) / 1e6} paid, ${ledger.totals.voided} voided, ${players.length} players`);

  // 5. the keeper is recording every second
  const health = await fetch(`${KEEPER}/api/health`).then((r) => r.json()).catch(() => null);
  check(!!health?.ok && health.lastRecordAgeMs !== null && health.lastRecordAgeMs < 3000, "Keeper is live and recorded a price in the last 3 s", `${KEEPER}/api/health`);

  // 6. fresh transactions for each step of a round
  const want = ["Record", "PlaceGate", "Score", "Pay", "Claim", "PostVol"];
  const found: Record<string, string> = {};
  let before: string | undefined;
  for (let page = 0; page < 5 && Object.keys(found).length < want.length; page++) {
    const sigs = await er.getSignaturesForAddress(arena, { limit: 200, before });
    if (!sigs.length) break;
    before = sigs.at(-1)!.signature;
    for (const s of sigs) {
      if (s.err || Object.keys(found).length === want.length) continue;
      const missing = want.filter((w) => !found[w]);
      const tx = await er.getTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
      const logs = tx?.meta?.logMessages?.join("\n") ?? "";
      for (const w of missing) if (logs.includes(`Instruction: ${w}`)) found[w] = s.signature;
    }
  }
  for (const w of want) check(!!found[w], `Recent rollup transaction: ${w}`, found[w] ? erTx(found[w]) : "none in the last 1,000");

  if (SAVE) {
    const at = new Date().toISOString();
    const out = path.join(ROOT, "evidence", `check-live-${at.replace(/[:.]/g, "-")}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ at, keeper: KEEPER, program: PROGRAM_ID.toBase58(), arena: file.arena, results }, null, 2) + "\n");
    console.log(`\nSaved ${path.relative(ROOT, out)}`);
  }
  console.log(`\n${failed === 0 ? "All checks passed" : `${failed} check(s) failed`}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
