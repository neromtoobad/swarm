// The gate maths from crates/swarm-math, for previews in the app and for the
// devnet bots' own checks. The program's numbers are the ones that count.

export const BPS = 10_000;
export const SECS_PER_YEAR = 31_536_000;
export const CHANCE_FLOOR_BPS = 200;
export const CHANCE_CEIL_BPS = 9_900;
export const TOO_SAFE_BPS = 5_000;
/** One player's gates in a round add up to at most this (program: HAND_SAFE_BPS). */
export const HAND_SAFE_BPS = 6_500;
/** Gates one player can drop in one round (the program's MAX_GATES_PER_ROUND). */
export const MAX_GATES_PER_ROUND = 2;
export const QUEEN_MAX_BPS = 1_000;
export const STREAK_BONUS_BPS = 1_000;
export const STREAK_CAP = 5;
export const GATE_REACH_BPS = 500;
export const VOL_FLOOR_BPS = 600;
export const VOL_CEIL_BPS = 25_000;

/** erf, Abramowitz & Stegun 7.1.26 (error below 1.5e-7). */
function erf(x: number): number {
  const s = Math.sign(x);
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return s * y;
}

export const normalCdf = (z: number) => 0.5 * (1 + erf(z / Math.SQRT2));

/** Chance in basis points that the price is inside [lo, hi] `secsAhead` from now. */
export function chanceBps(price: number, lo: number, hi: number, secsAhead: number, volBps: number): number {
  const sigma = price * (volBps / BPS) * Math.sqrt(Math.max(1, secsAhead) / SECS_PER_YEAR);
  const p = sigma > 0 ? normalCdf((hi - price) / sigma) - normalCdf((lo - price) / sigma) : lo <= price && price <= hi ? 1 : 0;
  return Math.min(CHANCE_CEIL_BPS, Math.max(CHANCE_FLOOR_BPS, Math.round(p * BPS)));
}

/** One standard deviation of the price move over `secs`, in price units. */
export const sigmaOver = (price: number, secs: number, volBps: number) => price * (volBps / BPS) * Math.sqrt(Math.max(1, secs) / SECS_PER_YEAR);

export const isQueen = (chance: number) => chance <= QUEEN_MAX_BPS;
export const isRush = (roundId: number) => roundId % 5 === 0;

/** Share weight of a gate: stake ÷ chance, plus 10% per streak round (cap 5). */
export const gateWeight = (stake: number, chance: number, streak: number) =>
  Math.floor((((stake * BPS) / Math.max(1, chance)) * (BPS + Math.min(streak, STREAK_CAP) * STREAK_BONUS_BPS)) / BPS);
