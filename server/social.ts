import fs from 'node:fs';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Building, ConvoInfo, Resident, SessionSummary } from '../shared/protocol.ts';
import {
  DEFAULT_STATS, ENERGY_LOW, STAT_KEYS, WAKE_START_SHARE, WAKE_VISIT_SHARE,
  affinityAt, clampStat, declineChance, energyAt, freshChance, nextTie, partnerWeight, pruneTies, rippleChance, tankFor, wakeDelayMs,
  type EnergyMark, type Felt, type Friend, type SocialStats, type Tie, type TownSocial, type VillagerSocial,
} from '../shared/social.ts';
import type { Convos } from './convos.ts';
import type { SessionManager } from './sessions.ts';
import type { Souls } from './souls.ts';
import { isolatedOptions, type TownBudget } from './town.ts';
import type { World } from './world.ts';

/** The cheap model that reads a soul once to set its starting stats. */
const ROLL_MODEL = process.env.CODETOWN_SOCIAL_MODEL || 'claude-haiku-5-5';
/** A stats roll that failed (offline, budget) isn't tried again for this long. */
const ROLL_RETRY_MS = 10 * 60_000;
const SOUL_MAX = 2_000;
const TICK_MS = 30_000;
/** A wakeup that couldn't go ahead (budget, a chat already going) looks again after this long. */
const RETRY_MS = 5 * 60_000;
/** The same two villagers don't get nudged together again for this long. */
const PAIR_COOLDOWN_MS = 3 * 60 * 60_000;
/** A job in these states is open but quiet: the villager could chat, unless they're focused. */
const OPEN_JOB: SessionSummary['status'][] = ['done', 'idle', 'error'];

const STATS_SCHEMA = {
  type: 'object',
  properties: {
    ...Object.fromEntries(STAT_KEYS.map((k) => [k, { type: 'integer', enum: [0, 1, 2, 3, 4, 5] }])),
    why: { type: 'string', description: 'One short sentence: why these numbers fit them.' },
  },
  required: [...STAT_KEYS, 'why'],
  additionalProperties: false,
};

/** What `stats.json` holds. `dice` lists the stats the soul said nothing about (rolled at random). */
interface StatsFile extends SocialStats {
  why?: string;
  dice?: string[];
  at?: string;
}

interface Saved {
  energy: Record<string, EnergyMark>;
  pairs: Record<string, number>;
  last?: { at: number; text: string };
}

/** Picks one item with chance proportional to its weight (`r` in [0, 1)). */
export function pickWeighted<T>(items: { item: T; w: number }[], r: number): T | undefined {
  const total = items.reduce((a, x) => a + Math.max(0, x.w), 0);
  if (!(total > 0)) return undefined;
  let left = r * total;
  for (const x of items) {
    left -= Math.max(0, x.w);
    if (left < 0) return x.item;
  }
  return items.findLast((x) => x.w > 0)?.item;
}

const pairKey = (a: string, b: string) => [a, b].sort().join('|');

/** A chat the town started on its own (a wakeup or a ripple), as opposed to one the player asked for. */
export const isAuto = (c: Pick<ConvoInfo, 'origin'>) => c.origin === 'wakeup' || c.origin === 'ripple';

/** A chat that ended with everyone saying goodbye, and who'd like to pass something on from it. */
export interface ChatEnded {
  info: ConvoInfo;
  /** Villagers with news to share (their `pass_on`), in speaking order. */
  tellers: { id: string; news: string }[];
}

/** Ripples start this long after the chat that set them off (a moment to say bye and turn around). */
const RIPPLE_DELAY_MS = 6_000;

/**
 * Villagers' social side: stats (`stats.json` next to SOUL.md, rolled once from the soul) and
 * social energy (talking drains it, time refills it). Plain numbers the harness acts on.
 */
export class Social {
  private file: string;
  private energy: Record<string, EnergyMark> = {};
  private pairs: Record<string, number> = {};
  last?: { at: number; text: string };
  private cache = new Map<string, { mtime: number; data?: StatsFile }>();
  private rolling = new Map<string, Promise<void>>();
  private rollFailed = new Map<string, number>();
  private tieCache = new Map<string, { mtime: number; data: Record<string, Tie> }>();
  onChange?: () => void;

  constructor(
    private world: World,
    private souls: Souls,
    private budget: TownBudget,
    dataDir: string,
    private room: string,
    private claudeBin?: string,
  ) {
    this.file = path.join(dataDir, 'convos', 'social.json');
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Saved>;
      this.energy = raw.energy && typeof raw.energy === 'object' ? raw.energy : {};
      this.pairs = raw.pairs && typeof raw.pairs === 'object' ? raw.pairs : {};
      this.last = raw.last;
    } catch {
      // nobody has talked yet
    }
  }

  /** Everyone who lives on the island (hired helpers don't). */
  residents(): { r: Resident; b: Building }[] {
    return this.world.buildings().flatMap((b) => b.residents.map((r) => ({ r, b })));
  }

  // ── Stats ─────────────────────────────────────────────────────────────

  private statsFile(id: string): StatsFile | undefined {
    const d = this.souls.dirFor(id, false);
    if (!d) return undefined;
    const f = path.join(d, 'stats.json');
    let mtime: number;
    try {
      mtime = fs.statSync(f).mtimeMs;
    } catch {
      this.cache.delete(id);
      return undefined;
    }
    const hit = this.cache.get(id);
    if (hit?.mtime === mtime) return hit.data;
    let data: StatsFile | undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      const s = Object.fromEntries(STAT_KEYS.map((k) => [k, clampStat(raw?.[k]) ?? DEFAULT_STATS[k]])) as unknown as SocialStats;
      data = { ...s, why: typeof raw?.why === 'string' ? raw.why.slice(0, 200) : undefined };
    } catch {
      data = undefined; // half-written or hand-broken: defaults until it's fixed
    }
    this.cache.set(id, { mtime, data });
    return data;
  }

  /** A villager's stats; the middle of the road until they're rolled. */
  statsOf(id: string): SocialStats {
    const f = this.statsFile(id);
    return f ? { sociable: f.sociable, chatty: f.chatty, curious: f.curious, focused: f.focused } : DEFAULT_STATS;
  }

  /**
   * Whether a villager has come alive: a SOUL.md written in their first session. Only they wander
   * off on their own; the rest join the town's social life once they have one.
   */
  hasSoul(id: string): boolean {
    const d = this.souls.dirFor(id, false);
    try {
      return Boolean(d && fs.statSync(path.join(d, 'SOUL.md')).size > 0);
    } catch {
      return false;
    }
  }

  /** Rolls a villager's stats from their soul if they have none yet (once; the player can edit the file after). */
  ensureStats(id: string): Promise<void> {
    if (!this.hasSoul(id) || this.statsFile(id)) return Promise.resolve();
    if (Date.now() - (this.rollFailed.get(id) ?? 0) < ROLL_RETRY_MS) return Promise.resolve();
    let p = this.rolling.get(id);
    if (!p) {
      p = this.roll(id).finally(() => this.rolling.delete(id));
      this.rolling.set(id, p);
    }
    return p;
  }

  private async roll(id: string) {
    const d = this.souls.dirFor(id, false);
    const who = this.residents().find((x) => x.r.id === id)?.r;
    let soul = '';
    try {
      soul = d ? fs.readFileSync(path.join(d, 'SOUL.md'), 'utf8').trim().slice(0, SOUL_MAX) : '';
    } catch {
      // gone since we looked
    }
    if (!d || !soul || this.budget.quick().blocked) return;
    const read = await this.ask(soul, who);
    if (!read) {
      this.rollFailed.set(id, Date.now());
      return;
    }
    const dice: string[] = [];
    const stats = Object.fromEntries(STAT_KEYS.map((k) => {
      const v = clampStat(read[k]);
      if (v) return [k, v];
      dice.push(k);
      return [k, 1 + Math.floor(Math.random() * 5)];
    })) as unknown as SocialStats;
    const why = typeof read.why === 'string' && read.why.trim() ? read.why.replace(/\s+/g, ' ').trim().slice(0, 200) : 'The soul didn’t say much: the dice decided.';
    const file: StatsFile = { ...stats, why, ...(dice.length ? { dice } : {}), at: new Date().toISOString() };
    try {
      fs.writeFileSync(path.join(d, 'stats.json'), JSON.stringify(file, null, 2) + '\n');
      this.rollFailed.delete(id);
      console.log(`🏘️  ${who?.name ?? id}'s stats: ${STAT_KEYS.map((k) => `${k} ${stats[k]}`).join(', ')}${dice.length ? ` (dice: ${dice.join(', ')})` : ''}`);
    } catch (err) {
      console.warn(`🏘️  Couldn't write ${who?.name ?? id}'s stats: ${(err as Error).message}`);
    }
    this.changed();
  }

  /** One isolated Haiku call: the soul in, four numbers out (0 = the soul doesn't say). Swappable in tests. */
  ask = (soul: string, who?: Resident) => this.askModel(soul, who);

  private async askModel(soul: string, who?: Resident): Promise<Record<string, unknown> | undefined> {
    const system = [
      'You set the starting social stats of a villager in Code Town, a cozy island town whose villagers are characters played by Claude.',
      'Read their personality and score each stat from 1 to 5 (3 is average). Use 0 for a stat the personality gives no hint about: the town rolls dice for those.',
      '- sociable: how much they seek out company (1 keeps to themselves, 5 is out visiting everyone).',
      '- chatty: how long they like to talk once they start (1 short and sweet, 5 could go on for ages).',
      '- curious: how often they bring up new topics and questions (1 sticks to the familiar, 5 always wondering).',
      '- focused: how hard it is to pull them away from work (1 drops anything for a chat, 5 heads-down until it\'s done).',
      'Base it on the personality, not on the species or name.',
    ].join('\n');
    const user = `${who ? `${who.name}, a ${who.look.species}.\n\n` : ''}Their personality (SOUL.md):\n\n${soul}`;
    try {
      const options = {
        ...isolatedOptions(this.room, this.claudeBin),
        model: ROLL_MODEL,
        systemPrompt: system,
        outputFormat: { type: 'json_schema' as const, schema: STATS_SCHEMA },
        maxTurns: 3,
        thinking: { type: 'disabled' as const },
      };
      let out: Record<string, unknown> | undefined;
      for await (const m of query({ prompt: user, options })) {
        if (m.type === 'rate_limit_event') this.budget.noteRateLimit(m.rate_limit_info);
        else if (m.type === 'result') {
          const r = m as unknown as { subtype: string; total_cost_usd?: number; usage?: Record<string, unknown>; structured_output?: unknown };
          const u = r.usage ?? {};
          const n = (k: string) => (typeof u[k] === 'number' ? u[k] as number : 0);
          this.budget.spend(r.total_cost_usd ?? 0, n('input_tokens') + n('output_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens'));
          if (r.subtype === 'success' && r.structured_output && typeof r.structured_output === 'object') out = r.structured_output as Record<string, unknown>;
        }
      }
      return out;
    } catch (err) {
      console.warn(`🏘️  Couldn't roll ${who?.name ?? 'a villager'}'s stats: ${(err as Error).message}`);
      return undefined;
    }
  }

  // ── Energy ────────────────────────────────────────────────────────────

  /** Energy right now and the size of the tank. */
  energyOf(id: string, now = Date.now()): { value: number; tank: number } {
    const tank = tankFor(this.statsOf(id));
    return { value: energyAt(this.energy[id], tank, now), tank };
  }

  share(id: string, now = Date.now()): number {
    const { value, tank } = this.energyOf(id, now);
    return value / tank;
  }

  /** Getting tired: a chatting villager hears about it in their prompt. */
  low(id: string): boolean {
    return this.energyOf(id).value <= ENERGY_LOW;
  }

  /** Spends energy; returns what's left (read it from here: a moment later it has already refilled a hair). */
  drain(id: string, n: number): number {
    const now = Date.now();
    const { value } = this.energyOf(id, now);
    const left = Math.max(0, value - n);
    this.energy[id] = { value: left, at: now };
    this.save();
    this.changed();
    return left;
  }

  // ── Relationships ─────────────────────────────────────────────────────

  /** What a villager thinks of everyone they've chatted with (`relationships.json`; faded ties dropped). */
  tiesOf(id: string, now = Date.now()): Record<string, Tie> {
    const d = this.souls.dirFor(id, false);
    if (!d) return {};
    const f = path.join(d, 'relationships.json');
    let mtime: number;
    try {
      mtime = fs.statSync(f).mtimeMs;
    } catch {
      this.tieCache.delete(id);
      return {};
    }
    let data = this.tieCache.get(id)?.mtime === mtime ? this.tieCache.get(id)!.data : undefined;
    if (!data) {
      data = {};
      try {
        const raw = JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, Partial<Tie>>;
        for (const [k, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
          if (!v || typeof v.affinity !== 'number' || typeof v.last !== 'string') continue;
          data[k] = {
            name: typeof v.name === 'string' ? v.name : k,
            affinity: v.affinity,
            talks: typeof v.talks === 'number' ? v.talks : 1,
            last: v.last,
            facts: Array.isArray(v.facts) ? v.facts.filter((x): x is string => typeof x === 'string').slice(0, 2) : [],
          };
        }
      } catch {
        // half-written or hand-broken: no ties until it's fixed
      }
      this.tieCache.set(id, { mtime, data });
    }
    return pruneTies(data, now);
  }

  /** How much `a` likes `b` right now (0 = strangers). */
  affinity(a: string, b: string, now = Date.now()): number {
    return affinityAt(this.tiesOf(a, now)[b], now);
  }

  /** After a chat: the villager's ties to everyone else in it move (only villagers with a soul folder keep them). */
  recordChat(id: string, others: { id: string; name: string; felt?: Felt; fact?: string }[]) {
    const d = this.souls.dirFor(id, false);
    if (!d || !others.length || !fs.existsSync(d)) return;
    const now = Date.now();
    const ties = { ...this.tiesOf(id, now) };
    for (const o of others) if (o.id !== id) ties[o.id] = nextTie(ties[o.id], o, now);
    const f = path.join(d, 'relationships.json');
    const out = pruneTies(ties, now);
    try {
      fs.writeFileSync(`${f}.tmp`, JSON.stringify(out, null, 2) + '\n');
      fs.renameSync(`${f}.tmp`, f);
      // Cache what we wrote: two writes within the same millisecond share an mtime.
      this.tieCache.set(id, { mtime: fs.statSync(f).mtimeMs, data: out });
    } catch (err) {
      console.warn(`🏘️  Couldn't save ${id}'s relationships: ${(err as Error).message}`);
    }
    this.changed();
  }

  /** Their closest ties, strongest first. */
  friends(id: string, n = 3, now = Date.now()): Friend[] {
    return Object.entries(this.tiesOf(id, now))
      .map(([fid, t]) => ({ id: fid, name: t.name, affinity: Math.round(affinityAt(t, now) * 10) / 10 }))
      .slice(0, n);
  }

  // ── The town clock's memory ───────────────────────────────────────────

  pairCooling(a: string, b: string, now = Date.now()): boolean {
    return now - (this.pairs[pairKey(a, b)] ?? 0) < PAIR_COOLDOWN_MS;
  }

  pairChatted(a: string, b: string) {
    this.pairs[pairKey(a, b)] = Date.now();
    this.save();
  }

  note(text: string) {
    this.last = { at: Date.now(), text };
    this.save();
    this.changed();
  }

  // ── State ─────────────────────────────────────────────────────────────

  state(wakeups: boolean, nextAt?: number): TownSocial {
    const villagers: Record<string, VillagerSocial> = {};
    for (const { r } of this.residents()) {
      const f = this.statsFile(r.id);
      const stats = f ? this.statsOf(r.id) : undefined;
      const tank = tankFor(stats ?? DEFAULT_STATS);
      // No mark = full; `at: 0` keeps it stable (the client works out the refill itself).
      const mark = this.energy[r.id] ?? { value: tank, at: 0 };
      const friends = this.friends(r.id);
      villagers[r.id] = { value: mark.value, at: mark.at, tank, ...(stats ? { stats, why: f?.why } : {}), ...(friends.length ? { friends } : {}) };
    }
    return { wakeups, nextAt: wakeups ? nextAt : undefined, last: this.last, villagers };
  }

  changed() {
    this.onChange?.();
  }

  private save() {
    const now = Date.now();
    // Full tanks and old pairs are the same as no entry: drop them so the file never grows.
    for (const [id, m] of Object.entries(this.energy)) {
      if (energyAt(m, tankFor(this.statsOf(id)), now) >= tankFor(this.statsOf(id))) delete this.energy[id];
    }
    for (const [k, at] of Object.entries(this.pairs)) if (now - at >= PAIR_COOLDOWN_MS) delete this.pairs[k];
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ energy: this.energy, pairs: this.pairs, last: this.last } satisfies Saved));
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (err) {
      console.warn(`🏘️  Couldn't save social state: ${(err as Error).message}`);
    }
  }
}

/**
 * The town clock: every so often (the interval give or take half) it nudges one villager to
 * wander over and chat with a neighbour. Dice weighted by stats and energy pick who; the budget,
 * plan usage and who's free decide whether it happens at all. One clock for the whole town, so
 * a bigger town isn't a chattier one and nobody gets crowded.
 */
export class Wakeups {
  private timer?: NodeJS.Timeout;
  nextAt?: number;
  /** The interval `nextAt` was rolled with (a new setting rolls again). */
  private every?: number;
  private running = false;
  onToast?: (text: string) => void;

  constructor(
    private social: Social,
    private convos: Convos,
    private budget: TownBudget,
    private sessions: SessionManager,
    private isOpen: () => boolean,
    private rand: () => number = Math.random,
  ) {}

  start() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    this.poke();
  }

  stop() {
    clearInterval(this.timer);
  }

  /** Settings changed: start, stop or re-roll the clock. */
  poke() {
    const cfg = this.budget.settings();
    if (!cfg.wakeups) {
      this.nextAt = this.every = undefined;
    } else if (!this.nextAt || this.every !== cfg.wakeEveryMin) {
      this.schedule();
    }
    this.social.changed();
  }

  private schedule(ms?: number) {
    const cfg = this.budget.settings();
    this.every = cfg.wakeEveryMin;
    this.nextAt = Date.now() + (ms ?? wakeDelayMs(cfg.wakeEveryMin, this.rand()));
    this.social.changed();
  }

  private async tick() {
    const cfg = this.budget.settings();
    if (!cfg.wakeups) {
      if (this.nextAt) this.poke();
      return;
    }
    if (!this.nextAt || this.every !== cfg.wakeEveryMin) return this.poke();
    if (!this.isOpen()) return;
    // Everyone gets their stats as soon as the town is awake (one small call each, once).
    void this.rollMissing();
    if (Date.now() < this.nextAt || this.running) return;
    const out = await this.fire();
    this.schedule(out.retry ? RETRY_MS : undefined);
  }

  private async rollMissing() {
    for (const { r } of this.social.residents()) await this.social.ensureStats(r.id);
  }

  /** "🎲 Nudge now": a wakeup right away, same rules, without moving the clock. */
  async nudge(): Promise<{ started: boolean; text: string }> {
    return this.fire();
  }

  private async fire(): Promise<{ started: boolean; text: string; retry?: boolean }> {
    if (this.running) return { started: false, text: 'The town is already nudging someone.' };
    this.running = true;
    try {
      const out = await this.attempt();
      this.social.note(out.text);
      if (out.started) this.onToast?.(`💬 ${out.toast}`);
      return out;
    } finally {
      this.running = false;
    }
  }

  private async attempt(): Promise<{ started: boolean; text: string; toast?: string; retry?: boolean }> {
    const skip = (text: string, retry = true) => ({ started: false, text, retry });
    if (this.convos.list().some((c) => isAuto(c) && c.status !== 'ended')) return skip('Skipped: a wandering chat is still going.');
    if (this.convos.full()) return skip('Skipped: two chats are already going.');
    const verdict = await this.budget.check();
    if (verdict.blocked) return skip(`Skipped: ${verdict.blocked}`);
    if (!this.budget.known()) return skip('Skipped: plan usage is unknown, so nobody wanders off.');

    const free = this.social.residents().filter(({ r }) => this.social.hasSoul(r.id) && !this.convos.whyBusy(r.id));
    for (const { r } of free) await this.social.ensureStats(r.id);
    const now = Date.now();
    const weight = (id: string) => this.social.statsOf(id).sociable * this.social.share(id, now);

    const a = pickWeighted(free.filter(({ r }) => this.social.share(r.id, now) >= WAKE_START_SHARE).map((x) => ({ item: x.r, w: weight(x.r.id) })), this.rand());
    if (!a) return skip(free.length ? 'Nobody felt like a chat.' : 'Nobody with a soul is free to wander.', false);
    if (this.focusedAway(a.id)) return skip(`${a.name} stayed in, focused on work.`, false);

    // Friends visit friends (strangers still get picked now and then).
    const b = pickWeighted(free
      .filter(({ r }) => r.id !== a.id && this.social.share(r.id, now) >= WAKE_VISIT_SHARE && !this.social.pairCooling(a.id, r.id, now))
      .map((x) => ({ item: x.r, w: weight(x.r.id) * partnerWeight(this.social.affinity(a.id, x.r.id, now)) })), this.rand());
    if (!b) return skip(`${a.name} looked around, but nobody was free to visit.`, false);
    if (this.focusedAway(b.id)) return skip(`${b.name} was too focused on work to chat with ${a.name}.`, false);

    const fresh = this.rand() < freshChance(this.social.statsOf(a.id).curious);
    try {
      await this.convos.begin(a.id, b.id, { origin: 'wakeup', opener: fresh ? 'fresh' : 'catch-up' });
    } catch (err) {
      return skip(`Skipped: ${(err as Error).message}`);
    }
    this.social.pairChatted(a.id, b.id);
    return { started: true, text: `${a.name} → ${b.name}`, toast: `${a.name} wandered over to ${b.name}'s for a chat.` };
  }

  /**
   * Gossip: a chat that ended well may send someone off to tell a neighbour about it. One roll per
   * chat (the most curious teller's chance, halving each generation), the same gates as a wakeup,
   * and it borrows the next wakeup: the clock starts its countdown again, so the town doesn't get
   * chattier, gossip just takes the place of a random visit.
   */
  ripple(ended: ChatEnded) {
    if (!this.budget.settings().wakeups || !ended.tellers.length) return;
    const gen = ended.info.gen ?? 0;
    const tellers = ended.tellers.filter((t) => this.social.hasSoul(t.id));
    const curious = Math.max(0, ...tellers.map((t) => this.social.statsOf(t.id).curious));
    const chance = rippleChance(curious, gen);
    if (!tellers.length || !(this.rand() < chance)) return;
    const timer = setTimeout(() => void this.spread(ended, tellers, gen + 1), this.rippleDelayMs);
    timer.unref?.();
  }

  /** Swappable in tests. */
  rippleDelayMs = RIPPLE_DELAY_MS;

  private async spread(ended: ChatEnded, tellers: ChatEnded['tellers'], gen: number) {
    if (this.running || !this.budget.settings().wakeups || !this.isOpen()) return;
    this.running = true;
    try {
      const out = await this.tryRipple(ended, tellers, gen);
      if (!out) return;
      this.social.note(out.text);
      if (out.started) {
        this.onToast?.(`💬 ${out.toast}`);
        this.schedule(); // borrows the next wakeup
      }
    } finally {
      this.running = false;
    }
  }

  private async tryRipple(ended: ChatEnded, tellers: ChatEnded['tellers'], gen: number): Promise<{ started: boolean; text: string; toast?: string } | undefined> {
    if (this.convos.list().some((c) => isAuto(c) && c.status !== 'ended') || this.convos.full()) return undefined;
    const verdict = await this.budget.check();
    if (verdict.blocked || !this.budget.known()) return undefined;
    const now = Date.now();
    const were = new Set([...ended.info.villagers, ...ended.info.gone]);
    // Whoever's most curious is likeliest to go; they need the energy for another chat.
    const able = tellers.filter((t) => !this.convos.whyBusy(t.id) && this.social.share(t.id, now) >= WAKE_VISIT_SHARE);
    const teller = pickWeighted(able.map((t) => ({ item: t, w: this.social.statsOf(t.id).curious })), this.rand());
    if (!teller) return undefined;
    const name = this.social.residents().find((x) => x.r.id === teller.id)?.r.name ?? 'Someone';
    const b = pickWeighted(this.social.residents()
      .filter(({ r }) => !were.has(r.id) && this.social.hasSoul(r.id) && !this.convos.whyBusy(r.id)
        && this.social.share(r.id, now) >= WAKE_VISIT_SHARE && !this.social.pairCooling(teller.id, r.id, now))
      .map(({ r }) => ({ item: r, w: this.social.statsOf(r.id).sociable * this.social.share(r.id, now) * partnerWeight(this.social.affinity(teller.id, r.id, now)) })), this.rand());
    if (!b) return { started: false, text: `${name} had news, but nobody was free to hear it.` };
    if (this.focusedAway(b.id)) return { started: false, text: `${b.name} was too focused on work to hear ${name}'s news.` };
    try {
      await this.convos.begin(teller.id, b.id, { origin: 'ripple', topic: teller.news, gen });
    } catch {
      return undefined;
    }
    this.social.pairChatted(teller.id, b.id);
    return { started: true, text: `${name} → ${b.name} (news)`, toast: `${name} hurried over to ${b.name}'s with some news.` };
  }

  /** A villager with an open job may say "not now" (busy ones are never picked at all). */
  private focusedAway(id: string): boolean {
    const open = this.sessions.list().some((s) => s.characterId === id && !s.mercenary && OPEN_JOB.includes(s.status));
    return open && this.rand() < declineChance(this.social.statsOf(id).focused);
  }
}
