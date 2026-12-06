// Ranks: read from the player's record on chain, nothing kept in the browser.
// Shared by the game and the leaderboard.
export const RANKS: [number, string][] = [
  [0, "Larva"], [100, "Worker"], [300, "Forager"], [600, "Scout"], [1000, "Guard"],
  [1600, "Builder"], [2500, "Drone"], [4000, "Royal"], [6000, "Swarm Lord"],
];
export type PlayerRecord = { gates: number; threaded: number; bestStreak: number };
export function rankOf(r: PlayerRecord) {
  const xp = r.gates * 10 + r.threaded * 40 + r.bestStreak * 30;
  let i = 0;
  while (i + 1 < RANKS.length && xp >= RANKS[i + 1][0]) i++;
  const lo = RANKS[i][0];
  const next = RANKS[i + 1];
  return { i, name: RANKS[i][1], xp, lo, hi: next?.[0] ?? lo, next: next?.[1] ?? "" };
}
