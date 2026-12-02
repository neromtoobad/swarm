// Share card images (1200×630 PNG), drawn on the server from a sealed win
// record (wins.ts). Layout with satori, raster with resvg, fonts bundled from
// npm so the slim Docker image needs no system fonts.
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import { QUEEN_MAX_BPS } from "./pricing.js";
import type { Win } from "./wins.js";

const require = createRequire(import.meta.url);
const font = (pkg: string, file: string) => fs.readFileSync(require.resolve(`${pkg}/files/${file}`));
const FONTS = [
  { name: "Unbounded", data: font("@fontsource/unbounded", "unbounded-latin-800-normal.woff"), weight: 800 as const, style: "normal" as const },
  { name: "Geist", data: font("@fontsource/geist-sans", "geist-sans-latin-400-normal.woff"), weight: 400 as const, style: "normal" as const },
  { name: "Geist", data: font("@fontsource/geist-sans", "geist-sans-latin-600-normal.woff"), weight: 600 as const, style: "normal" as const },
  { name: "Geist Mono", data: font("@fontsource/geist-mono", "geist-mono-latin-500-normal.woff"), weight: 500 as const, style: "normal" as const },
];

const C = { bg: "#f6f6f9", card: "#ffffff", ink: "#14121a", muted: "#6b6878", faint: "#a5a2b3", line: "#e7e5ee", accent: "#9945ff", mint: "#14f195", win: "#0f9d63", gold: "#e8a400" };

type Node = { type: string; props: Record<string, unknown> };
const h = (type: string, style: Record<string, unknown>, ...children: (Node | string)[]): Node => ({
  type,
  props: { style: { display: "flex", ...style }, children },
});

export const usd = (base: number) => `$${(base / 1e6).toFixed(2)}`;
export const pct = (bps: number) => (bps < 1000 ? (bps / 100).toFixed(1) : String(Math.round(bps / 100))) + "%";
export const short = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`;

/** The gate the price went through: a purple bar with a gap and the price line threading it. */
function gateArt(queen: boolean): Node {
  const g = queen ? C.gold : C.accent;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="380" height="380" viewBox="0 0 420 420">
  <defs><linearGradient id="l" x1="0" x2="1"><stop offset="0" stop-color="${C.faint}"/><stop offset="0.55" stop-color="${C.ink}"/></linearGradient></defs>
  ${Array.from({ length: 8 }, (_, i) => `<line x1="0" x2="420" y1="${30 + i * 52}" y2="${30 + i * 52}" stroke="${C.line}" stroke-width="2"/>`).join("")}
  <rect x="236" y="18" width="34" height="150" rx="10" fill="${g}"/>
  <rect x="236" y="262" width="34" height="140" rx="10" fill="${g}"/>
  <rect x="228" y="168" width="50" height="94" rx="8" fill="${C.mint}" opacity="0.18"/>
  <polyline points="10,300 52,268 88,284 124,236 160,252 196,214 253,215 300,186 340,204 380,160 410,176" fill="none" stroke="url(#l)" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"/>
  <circle cx="253" cy="215" r="26" fill="${C.mint}" opacity="0.35"/>
  <circle cx="253" cy="215" r="13" fill="${C.win}" stroke="#fff" stroke-width="4"/>
</svg>`;
  return { type: "img", props: { src: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`, width: 380, height: 380 } };
}

function logo(): Node {
  return h(
    "div",
    { alignItems: "center", gap: 14 },
    h("div", { width: 34, height: 34, borderRadius: 10, backgroundImage: `linear-gradient(135deg, ${C.accent}, ${C.mint})` }),
    h("div", { fontFamily: "Unbounded", fontSize: 30, color: C.ink, letterSpacing: -0.5 }, "SWARM"),
  );
}

/** Wide (1200×630) for link previews, or square (1080×1080) for Blink clients, which crop to a square. */
function frame(left: Node, foot: string, art: Node, sq: boolean): Node {
  const footer = h("div", { fontSize: 22, color: C.muted }, foot);
  return h(
    "div",
    { width: sq ? 1080 : 1200, height: sq ? 1080 : 630, backgroundColor: C.bg, alignItems: "center", justifyContent: "center", fontFamily: "Geist" },
    h(
      "div",
      {
        width: sq ? 920 : 1040,
        height: sq ? 932 : 482,
        backgroundColor: C.card,
        borderRadius: 28,
        border: `2px solid ${C.line}`,
        padding: "44px 52px",
        justifyContent: "space-between",
        flexDirection: sq ? "column" : "row",
        overflow: "hidden",
      },
      ...(sq
        ? [left, h("div", { justifyContent: "center" }, art), footer]
        : [h("div", { flexDirection: "column", justifyContent: "space-between", width: 640 }, left, footer), h("div", { alignItems: "center", justifyContent: "center" }, art)]),
    ),
  );
}

export function winCard(w: Win, sq = false): Node {
  const queen = w.chanceBps <= QUEEN_MAX_BPS;
  const price = `$${(w.price / 1e8).toFixed(2)}`;
  return frame(
    h(
      "div",
      { flexDirection: "column" },
      logo(),
      h("div", { fontFamily: "Unbounded", fontSize: 120, color: C.win, marginTop: 40, letterSpacing: -4, lineHeight: 1 }, `+${usd(w.amount)}`),
      h(
        "div",
        { fontSize: 46, fontWeight: 600, color: C.ink, marginTop: 22, alignItems: "center", gap: 14 },
        queen ? h("div", { backgroundColor: C.gold, color: "#fff", fontSize: 26, padding: "6px 14px", borderRadius: 999 }, "Queen") : "",
        `Threaded a ${pct(w.chanceBps)} gate`,
      ),
      h(
        "div",
        { fontFamily: "Geist Mono", fontWeight: 500, fontSize: 22, color: C.muted, marginTop: 18 },
        `SOL ${price} at second ${w.tick} · ${usd(w.stake)} stake`,
      ),
    ),
    `${short(w.user)} · round ${w.roundId}${w.threaded > 1 ? ` · ${w.threaded} gates threaded` : ""} · paid on chain`,
    gateArt(queen),
    sq,
  );
}

export function genericCard(sq = false): Node {
  return frame(
    h(
      "div",
      { flexDirection: "column" },
      logo(),
      h("div", { fontFamily: "Unbounded", fontSize: 76, color: C.ink, marginTop: 44, letterSpacing: -2, lineHeight: 1.05 }, "Thread the SOL price"),
      h(
        "div",
        { fontSize: 32, color: C.muted, marginTop: 24, lineHeight: 1.35 },
        "Drop a gate ahead of the live price. If the price passes through it, you split the round's pot.",
      ),
    ),
    "20-second rounds · players against players · Solana",
    gateArt(false),
    sq,
  );
}

const cache = new Map<string, Buffer>();

export async function png(key: string, node: () => Node): Promise<Buffer> {
  const hit = cache.get(key);
  if (hit) return hit;
  const tree = node();
  const style = (tree.props.style ?? {}) as { width: number; height: number };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svg = await satori(tree as any, { width: style.width, height: style.height, fonts: FONTS });
  const out = new Resvg(svg, { fitTo: { mode: "width", value: style.width } }).render().asPng();
  cache.set(key, out);
  if (cache.size > 300) cache.delete(cache.keys().next().value!);
  return out;
}
