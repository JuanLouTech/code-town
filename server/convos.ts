import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { PLAYER_ID, type Building, type ConvoInfo, type Resident, type SessionSummary, type TranscriptEntry } from '../shared/protocol.ts';
import type { SessionManager } from './sessions.ts';
import type { Souls } from './souls.ts';
import { ENERGY_PER_CHAT, ENERGY_PER_LINE, chattyWindow } from '../shared/social.ts';
import type { Social } from './social.ts';
import { isolatedOptions, type TownBudget } from './town.ts';
import type { World } from './world.ts';

/** Social chatter always runs on Haiku (the `haiku` alias still points at an older one). */
export const SOCIAL_MODEL = process.env.CODETOWN_SOCIAL_MODEL || 'claude-haiku-5-5';
const MAX_CONVOS = 2;
/** Shortest wait for everyone to walk over; farther houses get longer (see `gatherMs`). */
const GATHER_MS = 8_000;
const GATHER_MAX_MS = 45_000;
/** The client's lot spacing (`PITCH` in client/src/game/layout.ts) and a villager's walk to a chat (villagers.ts). */
const LOT_PITCH = 20;
const WALK_SPEED = 4.4;
const TICK_MS = 500;
/** A typing signal holds the circle this long unless renewed… */
const TYPING_GRACE_MS = 6_000;
/** …and never longer than this in one go. */
const TYPING_MAX_MS = 60_000;
/** Paused longer than this (budget, restart): the town closes it with a goodbye. */
const STALE_MS = 6 * 60 * 60_000;
const REMOVE_ENDED_MS = 20_000;
const ARCHIVE_KEEP_MS = 30 * 24 * 60 * 60_000;
const HISTORY_LINES = 16;
const MAX_ERRORS = 2;
const BUSY: SessionSummary['status'][] = ['starting', 'working', 'waiting'];

const TURN_SCHEMA = {
  type: 'object',
  properties: {
    say: { type: 'string', description: 'Your spoken line: one or two short sentences, at most 25 words.' },
    intent: { type: 'string', enum: ['continue', 'wrap_up', 'leave'] },
  },
  required: ['say', 'intent'],
  additionalProperties: false,
};

const FINAL_SCHEMA = {
  type: 'object',
  properties: {
    say: { type: 'string', description: 'Your goodbye: a few words.' },
    remember: { type: 'string', description: 'One short note worth keeping from this chat, or empty.' },
  },
  required: ['say', 'remember'],
  additionalProperties: false,
};

interface Convo {
  info: ConvoInfo;
  entries: TranscriptEntry[];
  /** Who said the latest villager line (the next one in the circle speaks after them). */
  lastSpeaker?: string;
  /** Villagers who'd like to wrap up; when it's all of them, everyone says goodbye. */
  wrapWish: Set<string>;
  /** Wrapping: who still owes a last line. */
  finals: string[];
  remember: Record<string, string>;
  /** Villagers who said at least one line (they journal the chat). */
  spoke: Set<string>;
  playerJoined: boolean;
  errors: number;
  gatherUntil: number;
  nextAt: number;
  typingSince: number;
  typingUntil: number;
  /** A step is running (a turn call, or the budget check before it). */
  busy: boolean;
  inflight?: { who: string; abort: AbortController };
  /** When it last had something happen; a pause is "stale" counted from here. */
  pausedAt?: number;
  saveTimer?: NodeJS.Timeout;
  /** A wakeup's opener: bring up something new, or catch up. */
  opener?: 'fresh' | 'catch-up';
  /** Villagers who ran out of energy: their goodbye says they're heading home. */
  tired: Set<string>;
}

interface Saved {
  info: ConvoInfo;
  entries: TranscriptEntry[];
  lastSpeaker?: string;
  wrapWish: string[];
  finals: string[];
  remember: Record<string, string>;
  spoke: string[];
  playerJoined: boolean;
  opener?: 'fresh' | 'catch-up';
  tired?: string[];
}

const UUID_FILE = /^[0-9a-f-]{36}\.json$/;

function clean(say: unknown, name: string): string {
  if (typeof say !== 'string') return '';
  let s = say.replace(/\s+/g, ' ').trim();
  const prefix = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  s = s.replace(new RegExp(`^${prefix}\\s*:\\s*`, 'i'), '');
  s = s.replace(/^["“](.*)["”]$/, '$1').trim();
  return s.slice(0, 400);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ').trim();
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/**
 * The conversation engine: villagers chatting with each other on the island, with the player
 * free to listen in and join. Plain code moderates (who speaks next, caps, pauses); every line is
 * one stateless model call, so the record on disk *is* the conversation and a restart or a
 * budget pause just picks it back up.
 *
 * Events: `convo` (ConvoInfo changed), `removed` (id), `entries` (id, new entries).
 */
export class Convos extends EventEmitter {
  private convos = new Map<string, Convo>();
  private timer?: NodeJS.Timeout;
  private dir: string;
  private archive: string;
  private room: string;
  private seq = 0;

  constructor(
    private world: World,
    private sessions: SessionManager,
    private souls: Souls,
    private social: Social,
    private budget: TownBudget,
    dataDir: string,
    private claudeBin: string | undefined,
    private isOpen: () => boolean,
  ) {
    super();
    this.dir = path.join(dataDir, 'convos');
    this.archive = path.join(this.dir, 'archive');
    this.room = path.join(this.dir, 'room');
    fs.mkdirSync(this.archive, { recursive: true });
    fs.mkdirSync(this.room, { recursive: true });
    this.load();
  }

  start() {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  /** Server shutdown: stop thinking, keep everything on disk (they pick it up after the restart). */
  stop() {
    clearInterval(this.timer);
    for (const c of this.convos.values()) {
      c.inflight?.abort.abort();
      if (c.info.status !== 'ended') this.saveNow(c);
    }
  }

  list(): ConvoInfo[] {
    return [...this.convos.values()].map((c) => c.info);
  }

  transcript(id: string): TranscriptEntry[] | undefined {
    return this.convos.get(id)?.entries;
  }

  /** No room for another chat right now. */
  full(): boolean {
    return [...this.convos.values()].filter((c) => c.info.status !== 'ended').length >= MAX_CONVOS;
  }

  // ── Starting ──────────────────────────────────────────────────────────

  /**
   * Starts a chat: `from` walks over to `to`. The player starts them by hand; the town clock
   * (`origin: 'wakeup'`) only on a plan usage read it can trust.
   */
  async begin(from: string, to: string, opts: { topic?: string; origin?: 'player' | 'wakeup'; opener?: 'fresh' | 'catch-up' } = {}): Promise<string> {
    const { topic, origin = 'player' } = opts;
    if (from === to) throw new Error('They’d be talking to themselves.');
    const a = this.resident(from);
    const b = this.resident(to);
    if (!a || !b) throw new Error('Only villagers who live on the island can chat.');
    for (const r of [a.r, b.r]) {
      const why = this.busyReason(r.id);
      if (why) throw new Error(`${r.name} ${why}.`);
    }
    if (this.full()) throw new Error(`${MAX_CONVOS} chats are already going. Let one finish first.`);
    const verdict = await this.budget.check();
    if (verdict.blocked) throw new Error(`The town is resting: ${verdict.blocked}`);
    if (origin === 'wakeup' && !this.budget.known()) throw new Error('Plan usage is unknown right now.');
    // Re-check after the await: someone may have been picked, or another chat started, meanwhile.
    for (const r of [a.r, b.r]) {
      const why = this.busyReason(r.id);
      if (why) throw new Error(`${r.name} ${why}.`);
    }
    if (this.full()) throw new Error(`${MAX_CONVOS} chats are already going. Let one finish first.`);

    const now = Date.now();
    const id = `convo:${randomUUID()}`;
    const t = topic?.replace(/\s+/g, ' ').trim().slice(0, 200) || undefined;
    const c: Convo = {
      info: {
        id, kind: 'social', origin, topic: t, buildingId: b.b.id, villagers: [a.r.id, b.r.id], gone: [], player: false, playerTyping: false,
        status: 'gathering', lines: 0, maxLines: this.budget.settings().maxLines, startedAt: now, updatedAt: now, costUsd: 0,
      },
      entries: [], wrapWish: new Set(), finals: [], remember: {}, spoke: new Set(), playerJoined: false, errors: 0,
      gatherUntil: 0, nextAt: now, typingSince: 0, typingUntil: 0, busy: false, opener: opts.opener, tired: new Set(),
    };
    c.gatherUntil = now + this.gatherMs(c);
    this.convos.set(id, c);
    this.line(c, origin === 'wakeup'
      ? `📯 The town nudged ${a.r.name} to go say hi to ${b.r.name}.`
      : `💬 ${a.r.name} went over to chat with ${b.r.name}${t ? ` about “${t}”` : ''}.`);
    // Joining a chat costs a little energy; stats get rolled in the background if they're missing.
    for (const r of [a.r, b.r]) {
      this.social.drain(r.id, ENERGY_PER_CHAT);
      void this.social.ensureStats(r.id);
    }
    this.changed(c);
    return id;
  }

  /** Time for the farthest villager to walk from home to the meeting spot (talking starts once they're all there). */
  private gatherMs(c: Convo): number {
    const host = this.world.getBuilding(c.info.buildingId);
    const cell = (b?: Building) => {
      const p = b && this.world.getProperty(b.propertyId);
      return p && b ? { x: p.gx + (b.slot % p.cols), z: p.gz + Math.floor(b.slot / p.cols) } : undefined;
    };
    const to = cell(host);
    let lots = 0;
    for (const v of c.info.villagers) {
      const from = cell(this.resident(v)?.b);
      if (from && to) lots = Math.max(lots, Math.abs(from.x - to.x) + Math.abs(from.z - to.z));
    }
    // Roads wind a little more than the straight line.
    return Math.min(GATHER_MAX_MS, Math.max(GATHER_MS, 3000 + (lots * LOT_PITCH * 1.15 / WALK_SPEED) * 1000));
  }

  /** Why a villager can't join a chat right now (undefined = free). */
  whyBusy(id: string): string | undefined {
    return this.busyReason(id);
  }

  private busyReason(id: string): string | undefined {
    if (this.sessions.list().some((s) => s.characterId === id && BUSY.includes(s.status))) return 'is busy with a job';
    if ([...this.convos.values()].some((c) => c.info.status !== 'ended' && c.info.villagers.includes(id))) return 'is already chatting';
    return undefined;
  }

  // ── The player ────────────────────────────────────────────────────────

  join(id: string) {
    const c = this.active(id);
    if (!c || c.info.player) return;
    c.info.player = true;
    c.playerJoined = true;
    this.line(c, `${this.playerName(true)} joined the chat.`);
    c.nextAt = Math.max(c.nextAt, Date.now() + 1500);
    this.changed(c);
  }

  leavePlayer(id: string) {
    const c = this.active(id);
    if (!c || !c.info.player) return;
    c.info.player = false;
    c.typingSince = c.typingUntil = 0;
    c.info.playerTyping = false;
    this.line(c, `${this.playerName(true)} stepped out.`);
    this.changed(c);
  }

  typing(id: string, typing: boolean) {
    const c = this.active(id);
    if (!c) return;
    const now = Date.now();
    if (typing) {
      if (!c.typingUntil || c.typingUntil < now) c.typingSince = now;
      c.typingUntil = now + TYPING_GRACE_MS;
    } else {
      c.typingSince = c.typingUntil = 0;
    }
    this.syncTyping(c);
  }

  /** The player says something (empty = pass: let them carry on). Their line goes next in the circle. */
  say(id: string, text: string) {
    const c = this.active(id);
    if (!c) return;
    if (!c.info.player) this.join(id);
    c.typingSince = c.typingUntil = 0;
    const t = String(text ?? '').trim().slice(0, 2000);
    if (!t) {
      c.nextAt = Date.now();
      this.syncTyping(c);
      return;
    }
    this.add(c, { kind: 'user', author: PLAYER_ID, text: t });
    // Whoever was mid-thought starts again, now hearing the player.
    if (c.inflight && c.info.status === 'talking') {
      c.inflight.abort.abort();
      c.inflight = undefined;
      c.busy = false;
      c.info.speaking = undefined;
    }
    c.wrapWish.clear();
    c.nextAt = Date.now() + 600;
    this.syncTyping(c);
    this.changed(c);
  }

  /** The player breaks it up: everyone says goodbye (or it just ends, if it was already winding down). */
  endByPlayer(id: string) {
    const c = this.active(id);
    if (!c) return;
    if (c.info.status === 'gathering' || c.info.status === 'talking') this.wrap(c);
    else this.finish(c, `${this.playerName(true)} broke up the chat.`, 'it got broken up');
  }

  /** Kill switch: every conversation ends now and everyone goes home. */
  home(): number {
    let n = 0;
    for (const c of this.convos.values()) {
      if (c.info.status === 'ended') continue;
      this.finish(c, '🏠 Everyone home: the town called it a day.', 'the town called everyone home');
      n++;
    }
    return n;
  }

  /** Work wins: a villager who's called to a job leaves their chat. */
  onSession(s: SessionSummary) {
    if (s.mercenary || !BUSY.includes(s.status)) return;
    for (const c of this.convos.values()) {
      if (c.info.status !== 'ended' && c.info.villagers.includes(s.characterId)) {
        this.villagerLeaves(c, s.characterId, `${this.name(s.characterId)} got called away to work.`);
      }
    }
  }

  // ── The moderator ─────────────────────────────────────────────────────

  private tick() {
    const now = Date.now();
    const open = this.isOpen();
    for (const c of this.convos.values()) {
      const s = c.info.status;
      if (s === 'ended') continue;
      if (s === 'paused') {
        if (now - (c.pausedAt ?? c.info.updatedAt) > STALE_MS) this.closeStale(c);
        // Back when the window resets, or sooner if the budget clears (the player raised a ceiling).
        else if (open && (now >= (c.info.pausedUntil ?? 0) || !this.blockedFor(c, this.budget.quick()))) void this.tryResume(c);
        continue;
      }
      if (!open || c.busy) continue;
      this.syncTyping(c);
      if (s === 'gathering') {
        if (now >= c.gatherUntil) {
          c.info.status = 'talking';
          c.nextAt = now;
          this.changed(c);
        }
        continue;
      }
      if (now < c.nextAt) continue;
      if (s === 'talking' && c.info.playerTyping) continue;
      void this.step(c);
    }
  }

  private async step(c: Convo) {
    c.busy = true;
    try {
      if (c.info.status === 'wrapping') {
        const who = c.finals[0];
        if (!who) return this.finish(c, 'They wrapped up the chat.');
        if (this.budget.quick().blocked && this.budget.state().limitStatus === 'rejected') {
          return this.finish(c, 'The plan’s usage limit cut the goodbyes short.', 'the usage limit cut it short');
        }
        await this.turn(c, who, true);
        return;
      }
      const verdict = await this.budget.check();
      if (c.info.status !== 'talking') return;
      const blocked = this.blockedFor(c, verdict);
      if (blocked) return this.pause(c, blocked, verdict.resumesAt);
      await this.turn(c, this.nextSpeaker(c), false);
    } finally {
      c.busy = false;
    }
  }

  /** Why this chat can't go on: the budget, or (for the town's own chats) not knowing the plan's usage. */
  private blockedFor(c: Convo, verdict: { blocked?: string }): string | undefined {
    if (verdict.blocked) return verdict.blocked;
    if (c.info.origin === 'wakeup' && !this.budget.known()) return 'Plan usage is unknown right now.';
    return undefined;
  }

  private nextSpeaker(c: Convo): string {
    const v = c.info.villagers;
    const i = c.lastSpeaker ? v.indexOf(c.lastSpeaker) : -1;
    return v[(i + 1) % v.length];
  }

  /** One villager line: a single stateless model call from the record so far. */
  private async turn(c: Convo, who: string, final: boolean) {
    const abort = new AbortController();
    c.inflight = { who, abort };
    c.info.speaking = who;
    this.changed(c);
    const { system, user } = this.prompt(c, who, final);
    let out: { say?: unknown; intent?: unknown; remember?: unknown } | undefined;
    let err: string | undefined;
    try {
      const options = {
        ...isolatedOptions(this.room, this.claudeBin),
        model: SOCIAL_MODEL,
        systemPrompt: system,
        outputFormat: { type: 'json_schema' as const, schema: final ? FINAL_SCHEMA : TURN_SCHEMA },
        maxTurns: 3,
        thinking: { type: 'disabled' as const },
        abortController: abort,
      };
      for await (const m of query({ prompt: user, options })) {
        if (m.type === 'rate_limit_event') this.budget.noteRateLimit(m.rate_limit_info);
        else if (m.type === 'result') {
          const r = m as unknown as { subtype: string; total_cost_usd?: number; usage?: Record<string, unknown>; structured_output?: unknown; errors?: string[]; result?: string };
          const u = r.usage ?? {};
          const n = (k: string) => (typeof u[k] === 'number' ? u[k] as number : 0);
          const tokens = n('input_tokens') + n('output_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens');
          this.budget.spend(r.total_cost_usd ?? 0, tokens);
          c.info.costUsd = Math.round((c.info.costUsd + (r.total_cost_usd ?? 0)) * 10_000) / 10_000;
          if (r.subtype === 'success' && r.structured_output && typeof r.structured_output === 'object') out = r.structured_output as typeof out;
          else err = r.errors?.join('; ') || r.result || r.subtype;
        }
      }
    } catch (e) {
      err = (e as Error).message;
    }
    // Superseded (the player spoke, the chat ended, the villager left): drop it.
    if (c.inflight?.abort !== abort || abort.signal.aborted) return;
    c.inflight = undefined;
    c.info.speaking = undefined;

    const name = this.name(who);
    const say = clean(out?.say, name);
    if (!say) {
      c.errors++;
      console.warn(`🏘️  ${name} couldn't find a line: ${err ?? 'empty reply'}`);
      if (this.budget.state().limitStatus === 'rejected') {
        const v = this.budget.quick();
        this.pause(c, v.blocked ?? 'The plan’s usage limit is reached.', v.resumesAt);
      } else if (c.errors >= MAX_ERRORS) {
        this.finish(c, 'The town lost its voice (Claude couldn’t be reached), so the chat ended.', 'the town lost its voice');
      } else {
        c.nextAt = Date.now() + 3000;
        this.changed(c);
      }
      return;
    }
    c.errors = 0;
    c.spoke.add(who);
    this.add(c, { kind: 'assistant', author: who, text: say });

    if (final) {
      const note = typeof out?.remember === 'string' ? out.remember.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
      if (note) c.remember[who] = note;
      c.finals = c.finals.filter((x) => x !== who);
      c.nextAt = Date.now() + this.readTime(say);
      if (!c.finals.length) this.finish(c, 'They wrapped up the chat.');
      else this.changed(c);
      return;
    }

    c.info.lines++;
    c.lastSpeaker = who;
    const energyLeft = this.social.drain(who, ENERGY_PER_LINE);
    const intent = out?.intent;
    if (intent === 'leave') {
      this.villagerLeaves(c, who, `${name} headed off.`);
      return;
    }
    // Chatty decides how long they stay: a wish to wrap up only counts after a few lines of their own,
    // and after a few more it's assumed (unless the player is in the circle to keep it going).
    const said = c.entries.filter((e) => e.kind === 'assistant' && e.author === who).length;
    const { min, auto } = chattyWindow(this.social.statsOf(who).chatty);
    if ((intent === 'wrap_up' && said >= min) || (said >= auto && !c.info.player)) c.wrapWish.add(who);
    else c.wrapWish.delete(who);
    c.nextAt = Date.now() + this.readTime(say) + (c.info.player ? 2000 : 0);
    // Out of energy (not enough left for another line): they head home, so everyone says goodbye, them first.
    if (energyLeft < ENERGY_PER_LINE) {
      c.tired.add(who);
      this.wrap(c, who);
    } else if (c.info.lines >= c.info.maxLines || c.info.villagers.every((v) => c.wrapWish.has(v)) || this.stalled(c)) this.wrap(c);
    else this.changed(c);
  }

  /** Long enough to read the bubble before the next one. */
  private readTime(say: string) {
    return Math.min(7000, Math.max(2500, 1500 + say.length * 40));
  }

  /** Nothing new is being said: the last two villager lines are tiny, or one repeats an earlier line. */
  private stalled(c: Convo): boolean {
    const lines = c.entries.filter((e) => e.kind === 'assistant').map((e) => e.text);
    if (lines.length < 3) return false;
    const [a, b] = lines.slice(-2);
    if (a.length < 15 && b.length < 15) return true;
    const last = norm(b);
    return lines.slice(0, -1).some((x) => norm(x) === last);
  }

  private wrap(c: Convo, first?: string) {
    c.info.status = 'wrapping';
    const v = c.info.villagers;
    const start = Math.max(0, v.indexOf(first ?? this.nextSpeaker(c)));
    c.finals = [...v.slice(start), ...v.slice(0, start)];
    if (c.inflight) {
      c.inflight.abort.abort();
      c.inflight = undefined;
      c.info.speaking = undefined;
    }
    this.changed(c);
  }

  private villagerLeaves(c: Convo, who: string, line: string) {
    if (!c.info.villagers.includes(who)) return;
    c.info.villagers = c.info.villagers.filter((v) => v !== who);
    c.info.gone.push(who);
    c.wrapWish.delete(who);
    c.finals = c.finals.filter((v) => v !== who);
    if (c.inflight?.who === who) {
      c.inflight.abort.abort();
      c.inflight = undefined;
      c.busy = false;
      c.info.speaking = undefined;
    }
    if (c.info.villagers.length < 2) {
      this.finish(c, line, 'someone had to go');
      return;
    }
    this.line(c, line);
    if (c.info.status === 'wrapping' && !c.finals.length) this.finish(c, 'They wrapped up the chat.');
    else this.changed(c);
  }

  private pause(c: Convo, why: string, until?: number) {
    if (c.inflight) {
      c.inflight.abort.abort();
      c.inflight = undefined;
    }
    c.info.speaking = undefined;
    c.info.status = 'paused';
    c.info.pausedUntil = until ?? Date.now() + 10 * 60_000;
    c.info.note = why;
    c.pausedAt = Date.now();
    this.line(c, `⏸️ Paused: ${why} Back after ${clock(c.info.pausedUntil)}.`);
    this.changed(c);
  }

  private async tryResume(c: Convo) {
    if (c.busy) return;
    c.busy = true;
    try {
      const v = await this.budget.check();
      if (c.info.status !== 'paused') return;
      const blocked = this.blockedFor(c, v);
      if (blocked) {
        c.info.pausedUntil = v.resumesAt ?? Date.now() + 10 * 60_000;
        c.info.note = blocked;
        this.changed(c);
        return;
      }
      c.info.status = 'gathering';
      c.info.pausedUntil = undefined;
      c.info.note = undefined;
      c.pausedAt = undefined;
      c.gatherUntil = Date.now() + this.gatherMs(c);
      this.line(c, '▶️ Picking the chat back up.');
      this.changed(c);
    } finally {
      c.busy = false;
    }
  }

  private closeStale(c: Convo) {
    this.finish(c, 'Looks like we got interrupted. Let’s pick this up another day.', 'got interrupted');
  }

  /** Ends a conversation: a closing line, a journal note for everyone who spoke, archived on disk. */
  private finish(c: Convo, line: string, how?: string) {
    if (c.info.status === 'ended') return;
    if (c.inflight) {
      c.inflight.abort.abort();
      c.inflight = undefined;
    }
    c.info.speaking = undefined;
    c.info.status = 'ended';
    c.info.note = line;
    c.info.playerTyping = false;
    this.line(c, line.startsWith('🏠') ? line : `🌙 ${line}`);
    this.journalAll(c, how);
    clearTimeout(c.saveTimer);
    try {
      fs.writeFileSync(path.join(this.archive, this.file(c)), JSON.stringify(this.saved(c)));
      fs.rmSync(path.join(this.dir, this.file(c)), { force: true });
    } catch (err) {
      console.warn(`🏘️  Couldn't archive ${c.info.id}: ${(err as Error).message}`);
    }
    this.changed(c, false);
    setTimeout(() => {
      this.convos.delete(c.info.id);
      this.emit('removed', c.info.id);
    }, REMOVE_ENDED_MS).unref();
  }

  private journalAll(c: Convo, how?: string) {
    const everyone = [...c.info.villagers, ...c.info.gone];
    for (const who of everyone) {
      if (!c.spoke.has(who)) continue;
      const others = everyone.filter((x) => x !== who).map((x) => this.name(x));
      if (c.playerJoined) others.push(this.playerName(false));
      const list = others.length > 1 ? `${others.slice(0, -1).join(', ')} and ${others.at(-1)}` : others[0] ?? 'a neighbour';
      const base = `Chatted with ${list}${c.info.topic ? ` about ${c.info.topic}` : ''}`;
      const memo = c.remember[who];
      try {
        this.souls.journal(who, memo ? `${base}: ${memo}` : how ? `${base} (${how}).` : `${base}.`);
      } catch (err) {
        console.warn(`🏘️  Couldn't write ${this.name(who)}'s journal: ${(err as Error).message}`);
      }
    }
  }

  private syncTyping(c: Convo) {
    const now = Date.now();
    const typing = c.info.player && c.typingUntil > now && now - c.typingSince < TYPING_MAX_MS;
    if (typing !== c.info.playerTyping) {
      c.info.playerTyping = typing;
      this.changed(c);
    }
  }

  // ── Prompts ───────────────────────────────────────────────────────────

  private prompt(c: Convo, me: string, final: boolean): { system: string; user: string } {
    const self = this.resident(me);
    const name = self?.r.name ?? 'a villager';
    const look = self?.r.look;
    const hat = look?.hat && look.hat !== 'none' ? ` wearing a ${look.hat === 'hardhat' ? 'hard hat' : look.hat === 'straw' ? 'straw hat' : look.hat}` : '';
    const host = this.world.getBuilding(c.info.buildingId);
    const hostName = host?.residents.find((r) => c.info.villagers.includes(r.id) || c.info.gone.includes(r.id))?.name;
    // Notes that mention who they're with come first: they check their memories of past talks.
    const withNames = [...c.info.villagers, ...c.info.gone].filter((v) => v !== me).map((v) => this.name(v));
    const { soul, mood, notes } = this.souls.social(me, withNames);
    const player = this.playerName(false);
    const chatty = this.social.statsOf(me).chatty;
    const tired = final ? c.tired.has(me) : this.social.low(me);

    const system = [
      `You are ${name}, a ${look?.species ?? 'villager'}${hat} who lives in "${self?.b.name ?? 'the island'}" in Code Town, a cozy island town whose villagers are characters played by Claude. You're one of them.`,
      `Right now you're standing outside${hostName && hostName !== name ? ` ${hostName}'s house` : ' your house'}, chatting in person with neighbours.`,
      '',
      '## Your personality',
      soul ?? `(Nothing written down yet: be a friendly ${look?.species ?? 'villager'} with a voice of your own.)`,
      ...(mood ? ['', `Your mood lately: ${mood}`] : []),
      ...(notes.length ? ['', '## What you remember from past chats', ...notes] : []),
      '',
      '## How to talk',
      '- One short spoken line per turn: one or two short sentences, at most 25 words, in your own voice. Real chat is quick back-and-forth, not speeches.',
      '- Speak, don’t narrate: no *actions*, no stage directions, no name prefix.',
      '- React to what was just said, then add or ask something small. Don’t repeat what’s been said.',
      '- This is small talk between neighbours. Never bring up code, files, repositories, projects, tasks or work details, even if you know some.',
      '- Only mention past chats you see in your notes above; don’t invent shared memories.',
      ...(chatty <= 2 ? ['- You like your chats short and sweet.'] : chatty >= 4 ? ['- You’re happy to chat a good while.'] : []),
      ...(final
        ? [
          '- This is your last line: say goodbye in a few words, in character.',
          '- Fill "remember" with one short note (under 20 words) worth keeping from this chat, written as your own note, e.g. "Mochi naps on the porch every afternoon". Leave it empty if nothing stood out.',
        ]
        : ['- intent: "continue" to keep chatting; "wrap_up" when the topic has run its course or nothing new is coming; "leave" only if you really must go now.']),
    ].join('\n');

    const others = c.info.villagers.filter((v) => v !== me).map((v) => {
      const o = this.resident(v);
      return o ? `${o.r.name} (a ${o.r.look.species} from "${o.b.name}")` : this.name(v);
    });
    if (c.info.player) {
      others.push(this.budget.settings().playerName
        ? `${player} (the human player who looks after the island)`
        : 'the player (the human who looks after the island; you don’t know their name, so don’t call them "Player")');
    }
    const history = c.entries.filter((e) => e.kind !== 'tool').slice(-HISTORY_LINES).map((e) => {
      if (e.kind === 'assistant') return `${this.name(e.author ?? '')}: ${e.text}`;
      if (e.kind === 'user') return `${player}: ${e.text}`;
      return `(${e.text.replace(/^\S+\s/, '')})`;
    });
    const lastSpoken = [...c.entries].reverse().find((e) => e.kind === 'assistant' || e.kind === 'user');
    const now = new Date();
    const cue: string[] = [];
    if (!c.spoke.size && !final) {
      const [first, second] = c.info.villagers;
      if (c.info.origin === 'wakeup') {
        if (me === first) {
          cue.push(`You felt like some company and wandered over to ${this.name(second)}'s house. Open with a greeting.`);
          cue.push(c.opener === 'fresh'
            ? 'Then bring up something new: something you’ve been wondering about or noticed lately.'
            : `Then catch up: ask how they’ve been, or pick up something from your notes about ${this.name(second)} if you have any.`);
        } else cue.push(`${this.name(first)} just wandered over to chat.`);
      } else if (me === first) cue.push(`You just walked over to ${this.name(second)}'s house to chat. Open with a greeting.`);
      else cue.push(`${this.name(first)} just came over to chat.`);
    }
    if (lastSpoken?.kind === 'user') cue.push(`${player} just spoke to the circle: answer them.`);
    const worn = [...c.tired].filter((v) => v !== me && (c.info.villagers.includes(v) || c.info.gone.includes(v))).map((v) => this.name(v));
    if (final && worn.length) cue.push(`${worn.join(' and ')} ${worn.length > 1 ? 'are' : 'is'} worn out and heading home.`);
    if (tired) cue.push(final ? 'You’re worn out: say goodbye and that you’re heading home, in your own words.' : 'You’re getting tired.');
    cue.push(final ? `Time to say goodbye, ${name}.` : `Your turn, ${name}. This is line ${c.info.lines + 1} of about ${c.info.maxLines}.`);

    const user = [
      `It's ${now.toLocaleDateString('en-GB', { weekday: 'long' })}, ${clock(now.getTime())}.`,
      `In the circle: you (${name})${others.length ? `, ${others.join(', ')}` : ''}.`,
      c.info.topic ? `Topic: ${c.info.topic}` : 'No set topic: keep it small and friendly.',
      '',
      history.length ? 'So far:' : 'Nobody has said anything yet.',
      ...history,
      '',
      ...cue,
    ].join('\n');
    return { system, user };
  }

  // ── Bookkeeping ───────────────────────────────────────────────────────

  private resident(id: string): { r: Resident; b: Building } | undefined {
    for (const b of this.world.buildings()) {
      const r = b.residents.find((x) => x.id === id);
      if (r) return { r, b };
    }
    return undefined;
  }

  private name(id: string): string {
    return this.resident(id)?.r.name ?? 'Someone';
  }

  /** The player as villagers call them (`cap` for the start of a harness line). */
  private playerName(cap: boolean): string {
    const n = this.budget.settings().playerName;
    return n || (cap ? 'The player' : 'the player');
  }

  private active(id: string): Convo | undefined {
    const c = this.convos.get(id);
    return c && c.info.status !== 'ended' ? c : undefined;
  }

  private line(c: Convo, text: string) {
    this.add(c, { kind: 'system', text });
  }

  private add(c: Convo, e: Omit<TranscriptEntry, 'id' | 'ts'>) {
    const entry: TranscriptEntry = { id: `${c.info.id}:${c.entries.length}:${this.seq++}`, ts: Date.now(), ...e };
    c.entries.push(entry);
    this.emit('entries', c.info.id, [entry]);
  }

  private changed(c: Convo, save = true) {
    c.info.updatedAt = Date.now();
    this.emit('convo', { ...c.info, villagers: [...c.info.villagers], gone: [...c.info.gone] });
    if (save) this.save(c);
  }

  private file(c: Convo) {
    return `${c.info.id.slice('convo:'.length)}.json`;
  }

  private saved(c: Convo): Saved {
    return {
      info: c.info, entries: c.entries, lastSpeaker: c.lastSpeaker, wrapWish: [...c.wrapWish], finals: c.finals,
      remember: c.remember, spoke: [...c.spoke], playerJoined: c.playerJoined, opener: c.opener, tired: [...c.tired],
    };
  }

  private save(c: Convo) {
    clearTimeout(c.saveTimer);
    c.saveTimer = setTimeout(() => this.saveNow(c), 300);
    c.saveTimer.unref();
  }

  private saveNow(c: Convo) {
    clearTimeout(c.saveTimer);
    if (c.info.status === 'ended') return;
    try {
      const f = path.join(this.dir, this.file(c));
      fs.writeFileSync(`${f}.tmp`, JSON.stringify(this.saved(c)));
      fs.renameSync(`${f}.tmp`, f);
    } catch (err) {
      console.warn(`🏘️  Couldn't save ${c.info.id}: ${(err as Error).message}`);
    }
  }

  /** Conversations left over from before a restart come back paused; they pick up once a browser is open. */
  private load() {
    const now = Date.now();
    for (const n of fs.readdirSync(this.dir)) {
      if (!UUID_FILE.test(n)) continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(this.dir, n), 'utf8')) as Saved;
        if (!s?.info?.id || s.info.status === 'ended') continue;
        const c: Convo = {
          info: { ...s.info, speaking: undefined, playerTyping: false, player: false },
          entries: s.entries ?? [], lastSpeaker: s.lastSpeaker, wrapWish: new Set(s.wrapWish ?? []), finals: s.finals ?? [],
          remember: s.remember ?? {}, spoke: new Set(s.spoke ?? []), playerJoined: Boolean(s.playerJoined), errors: 0,
          gatherUntil: 0, nextAt: 0, typingSince: 0, typingUntil: 0, busy: false, opener: s.opener, tired: new Set(s.tired ?? []),
          pausedAt: s.info.status === 'paused' ? s.info.updatedAt : now,
        };
        this.seq = Math.max(this.seq, c.entries.length);
        this.convos.set(c.info.id, c);
        if (c.info.status !== 'paused') {
          c.info.status = 'paused';
          c.info.pausedUntil = now;
          c.info.note = 'The island restarted.';
          this.line(c, '⏸️ Paused: the island restarted.');
        }
        // A pause that went on too long (stale) gets closed on the first tick.
        if (now - c.info.updatedAt > STALE_MS) c.pausedAt = c.info.updatedAt;
      } catch (err) {
        console.warn(`🏘️  Couldn't load conversation ${n}: ${(err as Error).message}`);
      }
    }
    for (const n of fs.readdirSync(this.archive)) {
      const f = path.join(this.archive, n);
      try {
        if (now - fs.statSync(f).mtimeMs > ARCHIVE_KEEP_MS) fs.rmSync(f, { force: true });
      } catch {
        // gone already
      }
    }
  }
}
