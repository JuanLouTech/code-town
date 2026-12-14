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
/** Curious: the chance a chat they start brings up something new (also the chance they may call someone over). */
export const freshChance = (curious: number) => 0.18 * curious;
/** Focused: the chance they say "not now" to a wakeup while a job of theirs is open. */
export const declineChance = (focused: number) => 0.18 * focused;

/** The next wakeup: the interval give or take half of it. */
export const wakeDelayMs = (everyMin: number, rand: number) => everyMin * 60_000 * (0.5 + rand);

// ── Relationships (stage 3b) ─────────────────────────────────────────────

/**
 * What one villager thinks of another, kept in `relationships.json` next to their SOUL.md (keyed
 * by the other's resident id). Code owns it: every chat updates it, and friendships cool off with
 * time on their own (worked out when read, like energy), so nothing has to tend it.
 */
export interface Tie {
  name: string;
  /** 0–10, as it stood at `last` (it cools from there). */
  affinity: number;
  talks: number;
  /** When they last chatted (ISO time). */
  last: string;
  /** Up to two short things they've noticed about each other, newest first. */
  facts: string[];
}

export type Felt = 'warmer' | 'same' | 'cooler';

export const AFFINITY_MAX = 10;
/** Friendships cool by one point for every six days without a chat (so they need keeping up). */
export const TIE_COOL_MS = 6 * 24 * 60 * 60_000;
/** A villager keeps at most this many ties (the faintest goes first). */
export const TIES_MAX = 15;
export const TIE_FACTS = 2;

/** Affinity right now: the stored value, cooled by the time since they last talked. */
export function affinityAt(tie: Pick<Tie, 'affinity' | 'last'> | undefined, now = Date.now()): number {
  if (!tie) return 0;
  const since = Math.max(0, now - (Date.parse(tie.last) || 0));
  return Math.max(0, Math.min(AFFINITY_MAX, tie.affinity - since / TIE_COOL_MS));
}

/**
 * How much one chat moves affinity. Gains shrink with the room left below the top, so closeness
 * takes many good chats and 10 is only ever approached; a chat that leaves things the same is a
 * small nudge of familiarity, and feeling cooler costs a full point.
 */
export function feltDelta(felt: Felt | undefined, affinity: number): number {
  if (felt === 'cooler') return -1;
  const room = Math.max(0, 1 - affinity / AFFINITY_MAX);
  return (felt === 'warmer' ? 1.5 : 0.4) * room;
}

/** The tie after one more chat. */
export function nextTie(tie: Tie | undefined, chat: { name: string; felt?: Felt; fact?: string }, now = Date.now()): Tie {
  const fact = chat.fact?.replace(/\s+/g, ' ').trim().slice(0, 120);
  const facts = [...(fact ? [fact] : []), ...(tie?.facts ?? []).filter((f) => f !== fact)].slice(0, TIE_FACTS);
  const was = affinityAt(tie, now);
  return {
    name: chat.name,
    affinity: Math.round(Math.max(0, Math.min(AFFINITY_MAX, was + feltDelta(chat.felt, was))) * 100) / 100,
    talks: (tie?.talks ?? 0) + 1,
    last: new Date(now).toISOString(),
    facts,
  };
}

/** Drops faded ties and keeps the strongest `TIES_MAX`. */
export function pruneTies(ties: Record<string, Tie>, now = Date.now()): Record<string, Tie> {
  const live = Object.entries(ties).filter(([, t]) => affinityAt(t, now) > 0);
  live.sort((a, b) => affinityAt(b[1], now) - affinityAt(a[1], now));
  return Object.fromEntries(live.slice(0, TIES_MAX));
}

/** How a villager sees someone, in words (for their chat prompt). */
export function bondLabel(affinity: number): string {
  return affinity >= 7 ? 'close friends' : affinity >= 4 ? 'good friends' : affinity >= 2 ? 'friendly' : 'acquaintances';
}

/** Friends visit friends: a neighbour's weight on the wakeup and ripple dice (1 for a stranger, 3 at most). */
export const partnerWeight = (affinity: number) => 1 + affinity / 5;

// ── Invites and ripples (stage 3b) ───────────────────────────────────────

/** Most villagers a circle holds (an invite can't go past it). */
export const CIRCLE_MAX = 4;
/** An invite adds this many lines to the chat's cap (room for the newcomer's hello and a little more). */
export const INVITE_LINES = 3;
/** Ripples stop after this many generations. */
export const RIPPLE_MAX_GEN = 3;
/**
 * Gossip spreads, then dies out: the chance a chat sets off another one. The most curious go
 * 100% → 50% → 25%, the least 20% → 10% → 5%. `gen` is the ending chat's (0 = not a ripple).
 */
export const rippleChance = (curious: number, gen: number) => (gen >= RIPPLE_MAX_GEN ? 0 : (curious / 5) * 0.5 ** gen);

/** A friend, as the villager dialog shows them. */
export interface Friend { id: string; name: string; affinity: number }

/** What the town sends about a villager's social side. */
export interface VillagerSocial extends EnergyMark {
  tank: number;
  /** Missing until rolled from their soul. */
  stats?: SocialStats;
  /** One line from the roll: why the numbers fit them. */
  why?: string;
  /** Their closest ties right now, strongest first (at most 3). */
  friends?: Friend[];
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
