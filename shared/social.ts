/**
 * Social life (stage 3a of the agentic villagers epic): stats, social energy and the town's
 * wakeup clock. Pure numbers shared by the server (which decides) and the client (which shows).
 * Every stat moves a number the harness uses; the soul explains why, the numbers decide how much.
 */

/** Each from 1 to 5. Kept in `stats.json` next to the villager's SOUL.md. */
export interface SocialStats {
  /** Wakeup pick weight, and the size of their energy tank. */
  sociable: number;
  /** How many lines before their wish to wrap up counts (and when it's assumed). */
  chatty: number;
  /** Chance a chat they start brings up something new instead of catching up. */
  curious: number;
  /** Chance they say "not now" to a wakeup while a job of theirs is open. */
  focused: number;
}

export const STAT_KEYS = ['sociable', 'chatty', 'curious', 'focused'] as const;
export const DEFAULT_STATS: SocialStats = { sociable: 3, chatty: 3, curious: 3, focused: 3 };

/** A full tank refills in this long, whatever its size. */
export const ENERGY_REFILL_MS = 4 * 60 * 60_000;
/** Joining a chat costs this much, and so does every line (goodbyes are free). */
export const ENERGY_PER_CHAT = 1;
export const ENERGY_PER_LINE = 1;
/** At or below this, a chatting villager is told they're getting tired. */
export const ENERGY_LOW = 2;
/** Share of the tank a villager needs to start a chat on their own, or to be visited by one. */
export const WAKE_START_SHARE = 0.6;
export const WAKE_VISIT_SHARE = 0.4;
/** Under this share a villager looks worn out (💤 on the island, "worn out" in the chat picker). */
export const TIRED_SHARE = 0.25;

export const clampStat = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.min(5, Math.round(v)) : undefined;

/** Energy tank size: 6 for the shyest, 14 for the most sociable. */
export const tankFor = (s: SocialStats) => 4 + 2 * s.sociable;

/** A villager's energy as stored: the value at `at` (it refills with time from there). */
export interface EnergyMark { value: number; at: number }

/** Energy right now: the stored value plus what time has refilled since, up to a full tank. */
export function energyAt(mark: EnergyMark | undefined, tank: number, now = Date.now()): number {
  if (!mark) return tank;
  const refilled = (Math.max(0, now - mark.at) / ENERGY_REFILL_MS) * tank;
  return Math.max(0, Math.min(tank, mark.value + refilled));
}

/**
 * Chatty decides how long a villager stays: their wish to wrap up is ignored until they've said
 * `min` lines, and assumed once they've said `auto`.
 */
export const chattyWindow = (chatty: number) => ({ min: chatty, auto: chatty + 2 });
/** Curious: the chance a chat they start brings up something new. */
export const freshChance = (curious: number) => 0.18 * curious;
/** Focused: the chance they say "not now" to a wakeup while a job of theirs is open. */
export const declineChance = (focused: number) => 0.18 * focused;

/** The next wakeup: the interval give or take half of it. */
export const wakeDelayMs = (everyMin: number, rand: number) => everyMin * 60_000 * (0.5 + rand);

/** What the town sends about a villager's social side. */
export interface VillagerSocial extends EnergyMark {
  tank: number;
  /** Missing until rolled from their soul. */
  stats?: SocialStats;
  /** One line from the roll: why the numbers fit them. */
  why?: string;
}

/** The town's social state, sent along with its budget (`TownState.social`). */
export interface TownSocial {
  /** Villagers wander over to each other on their own (the Options switch). */
  wakeups: boolean;
  /** When the town clock next nudges someone (while wakeups are on). */
  nextAt?: number;
  /** The latest wakeup and how it went. */
  last?: { at: number; text: string };
  villagers: Record<string, VillagerSocial>;
}
