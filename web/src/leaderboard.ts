// /leaderboard: people ranked by profit from their on-chain record, with the X
// name and picture they linked (keeper/src/api.ts leaderboard()).
import { rankOf } from "./ranks.js";

type Row = {
  rank: number;
  user: string;
  x: { username: string; name: string; avatar: string } | null;
  profit: number;
  gates: number;
  threaded: number;
  staked: number;
  won: number;
  bestStreak: number;
};
type Board = { network: string; x: boolean; at: number; people: number; linked: number; players: Row[] };
type Key = "profit" | "won" | "threaded" | "bestStreak";

const $ = (id: string) => document.getElementById(id)!;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;
const usd = (n: number) => `$${Math.abs(n / 1e6).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (n: number) => `<span class="${n > 0 ? "up" : n < 0 ? "down" : ""}">${n > 0 ? "+" : n < 0 ? "−" : ""}${usd(n)}</span>`;
const me = (() => {
  try {
    return localStorage.getItem("swarm.me") ?? "";
  } catch {
    return "";
  }
})();

let data: Board | null = null;
let key: Key = "profit";

/** Players without X get a hexagon cell in a colour drawn from their address. */
function cell(user: string, cls = "av") {
  let h = 0;
  for (const c of user) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  return `<svg class="${cls}" viewBox="0 0 40 40" aria-hidden="true"><path d="M20 2l15.6 9v18L20 38 4.4 29V11z" fill="hsl(${hue} 70% 92%)" stroke="hsl(${hue} 55% 55%)" stroke-width="1.5"/><text x="20" y="24.5" text-anchor="middle" font-family="Geist Mono, monospace" font-size="11" font-weight="500" fill="hsl(${hue} 55% 32%)">${esc(user.slice(0, 2))}</text></svg>`;
}
const face = (r: Row, cls = "av") => (r.x?.avatar ? `<img class="${cls}" src="${esc(r.x.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : cell(r.user, cls));
const name = (r: Row) => (r.x ? esc(r.x.name || r.x.username) : `Guest ${esc(r.user.slice(0, 4))}`);
const handle = (r: Row) => (r.x ? `@${esc(r.x.username)}` : esc(short(r.user)));
const link = (r: Row) => (r.x ? `https://x.com/${encodeURIComponent(r.x.username)}` : `https://explorer.solana.com/address/${r.user}${data?.network === "devnet" ? "?cluster=devnet" : ""}`);
const value = (r: Row) => (key === "profit" ? signed(r.profit) : key === "won" ? usd(r.won) : key === "threaded" ? `${r.threaded.toLocaleString()}` : `${r.bestStreak}`);
const LABEL: Record<Key, string> = { profit: "Profit", won: "Won", threaded: "Threaded", bestStreak: "Best streak" };

function sorted(list: Row[]): Row[] {
  return [...list].sort((a, b) => b[key] - a[key] || b.profit - a.profit || b.won - a.won);
}

function render() {
  if (!data) return;
  const d = data;
  $("net").innerHTML = `<i></i>${esc(d.network)}`;
  $("count").innerHTML = `<b>${d.people}</b> ${d.people === 1 ? "player" : "players"} · <b>${d.linked}</b> on X`;
  const mine = d.players.find((r) => r.user === me);
  $("connect").hidden = !d.x || !!mine?.x;
  $("hMain").textContent = LABEL[key];
  const list = sorted(d.players);
  if (!list.length) {
    $("podium").innerHTML = "";
    $("rows").innerHTML = `<tr><td colspan="6" class="empty">Nobody has played yet. <a href="/">Be first</a></td></tr>`;
    return;
  }
  // podium: second, first, third
  const order = [1, 0, 2].filter((i) => list[i]);
  $("podium").innerHTML = order
    .map((i) => {
      const r = list[i];
      return `<a class="step p${i + 1}${r.user === me ? " mine" : ""}" href="${link(r)}" target="_blank" rel="noopener" style="text-decoration:none;color:inherit">
        <span class="place">${i + 1}</span>${face(r, "av")}
        <span class="nm">${name(r)}</span>
        <span class="val">${value(r)}</span>
        <span class="meta">${handle(r)} · ${rankOf(r).name}</span></a>`;
    })
    .join("");
  const row = (r: Row, pos: number) =>
    `<tr class="${r.user === me ? "mine" : ""}"><td class="pos">${pos}</td>
      <td class="pl"><div class="who">${face(r)}<a href="${link(r)}" target="_blank" rel="noopener"><b>${name(r)}</b><small>${handle(r)}</small></a><span class="rk">${rankOf(r).name}</span>${r.user === me ? '<span class="me">You</span>' : ""}</div></td>
      <td class="n">${value(r)}</td><td class="n hide-sm">${usd(r.won)}</td><td class="n hide-sm">${r.threaded} / ${r.gates}</td><td class="n hide-sm">${r.bestStreak}</td></tr>`;
  const shown = list.slice(0, 50);
  let html = shown.map((r, i) => row(r, i + 1)).join("");
  const at = list.findIndex((r) => r.user === me);
  if (at >= shown.length) html += `<tr class="gap"><td colspan="6">⋯</td></tr>${row(list[at], at + 1)}`;
  $("rows").innerHTML = html;
  $("note").textContent = `Profit is won minus staked, from each player's record on the MagicBlock rollup; pulling a gate out keeps 10%, which isn't counted here. ${
    d.x ? "Names and pictures come from players who connected X in the game. " : ""
  }Updated ${new Date(d.at || Date.now()).toLocaleTimeString()}.`;
}

async function refresh() {
  data = await (await fetch("/api/leaderboard", { cache: "no-store" })).json();
  render();
}

document.querySelectorAll<HTMLButtonElement>("[data-sort]").forEach((b) =>
  b.addEventListener("click", () => {
    key = b.dataset.sort as Key;
    document.querySelectorAll("[data-sort]").forEach((x) => x.classList.toggle("on", x === b));
    render();
  }),
);
void refresh();
setInterval(() => void refresh().catch(() => undefined), 10_000);
