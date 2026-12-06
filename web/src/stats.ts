// /stats: the arena's on-chain totals, recent rounds and top winners.
type Stats = {
  network: string;
  arena: string;
  programId: string;
  totals: { gates: number; staked: number; paid: number; rounds: number; voided: number; biggestWin: number } | null;
  jackpot: number;
  fees: number;
  players: { all: number; people: number; houseBots: number };
  byPeople: { gates: number; staked: number; won: number };
  byHouseBots: { gates: number; staked: number; won: number };
  leaders: { user: string; bot: boolean; gates: number; threaded: number; won: number }[];
  recentRounds: { roundId: number; pot: number; gates: number; threaded: number; winnersPool: number; queensPool: number; closing: number; void: boolean; reason?: string }[];
  since: string;
};

const $ = (id: string) => document.getElementById(id)!;
const usd = (n: number) => `$${(n / 1e6).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function explorer(address: string, network: string) {
  return `https://explorer.solana.com/address/${address}${network === "devnet" ? "?cluster=devnet" : ""}`;
}

async function refresh() {
  const s: Stats = await (await fetch("/api/stats", { cache: "no-store" })).json();
  $("net").innerHTML = `<i></i>${s.network}`;
  const t = s.totals;
  if (t) {
    $("gates").textContent = t.gates.toLocaleString();
    $("staked").textContent = usd(t.staked);
    $("paid").textContent = usd(t.paid);
    $("rounds").textContent = t.rounds.toLocaleString();
    $("voided").textContent = t.voided.toLocaleString();
    $("biggest").textContent = usd(t.biggestWin);
  }
  $("jackpot").textContent = usd(s.jackpot);
  $("players").textContent = `${s.players.people}${s.players.houseBots ? ` + ${s.players.houseBots} bots` : ""}`;
  const row = (who: string, n: number, x: { gates: number; staked: number; won: number }) =>
    `<tr><td>${who}</td><td class="n">${n}</td><td class="n">${x.gates.toLocaleString()}</td><td class="n">${usd(x.staked)}</td><td class="n">${usd(x.won)}</td></tr>`;
  $("split").innerHTML = row("People", s.players.people, s.byPeople) + (s.players.houseBots ? row("House bots (devnet only)", s.players.houseBots, s.byHouseBots) : "");
  $("recent").innerHTML =
    s.recentRounds
      .slice(0, 15)
      .map(
        (r) => `<tr><td>${r.roundId}${r.void ? ` <span class="pill void" title="${r.reason === "price check" ? "Phoenix and the oracle disagreed, so the keeper stopped recording it" : "A second was recorded late"}">void${r.reason === "price check" ? " · prices disagreed" : ""}</span>` : ""}</td><td class="n">${usd(r.pot)}</td><td class="n">${r.gates}</td><td class="n">${r.threaded}</td><td class="n">${usd(r.winnersPool + r.queensPool)}</td><td class="n">${r.closing ? `$${(r.closing / 1e8).toFixed(2)}` : "–"}</td></tr>`,
      )
      .join("") || `<tr><td colspan="6">No rounds settled yet</td></tr>`;
  $("leaders").innerHTML =
    s.leaders
      .map(
        (p) => `<tr><td><a href="${explorer(p.user, s.network)}" target="_blank" rel="noopener">${esc(short(p.user))}</a>${p.bot ? ' <span class="pill bot">house bot</span>' : ""}</td><td class="n">${p.gates}</td><td class="n">${p.threaded}</td><td class="n">${usd(p.won)}</td></tr>`,
      )
      .join("") || `<tr><td colspan="4">No players yet</td></tr>`;
  $("proof").innerHTML = `
    <span>Program <a href="${explorer(s.programId, s.network)}" target="_blank" rel="noopener"><code>${s.programId}</code></a></span>
    <span>Arena <a href="${explorer(s.arena, s.network)}" target="_blank" rel="noopener"><code>${s.arena}</code></a> · since ${new Date(s.since).toUTCString()}</span>
    ${s.players.houseBots ? `<span>House bots are devnet-only wallets run by the keeper so the board is never empty. They place gates through the same program with the same rules, and are marked in the player counts and the winners table here.</span>` : ""}`;
}

void refresh();
setInterval(() => void refresh().catch(() => undefined), 5000);
