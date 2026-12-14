import fs from 'node:fs';
import path from 'node:path';
import { query, type Options, type SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import { TOWN_DEFAULTS, TOWN_SETTINGS_KEY, type PlanWindow, type TownSettings, type TownState } from '../shared/protocol.ts';
import type { TownSocial } from '../shared/social.ts';
import type { PlayerStore } from './player.ts';

const WINDOW_MS = 5 * 60 * 60_000;
/** Plan usage older than this is read again before the town spends more. */
const STALE_MS = 4 * 60_000;
const PROBE_TIMEOUT_MS = 25_000;
/** When the plan won't say when a window resets, look again after this long. */
const RETRY_MS = 10 * 60_000;
/** Automatic chats only run on a plan usage read at most this old (manual ones don't need it). */
const KNOWN_MS = 15 * 60_000;

/**
 * Environment for the town's own Claude processes: never an API key, so chatter can only ever
 * use the plan (and its limits), never bill the API.
 */
export function townEnv(): Record<string, string | undefined> {
  const { ANTHROPIC_API_KEY: _k, ANTHROPIC_AUTH_TOKEN: _t, ...env } = process.env;
  return { ...env, CODETOWN: '1' };
}

/** Options for a Claude process cut off from everything: no tools, settings, hooks, plugins, MCP or saved transcript. */
export function isolatedOptions(cwd: string, claudeBin?: string): Options {
  return {
    cwd,
    pathToClaudeCodeExecutable: claudeBin,
    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    plugins: [],
    persistSession: false,
    env: townEnv(),
  };
}

const ms = (t: number | string | null | undefined): number | undefined => {
  if (t == null) return undefined;
  if (typeof t === 'string') {
    const v = Date.parse(t);
    return Number.isFinite(v) ? v : undefined;
  }
  return t < 1e12 ? t * 1000 : t; // rate-limit events count seconds
};

const pct = (v: number) => Math.round(v * 10) / 10;

/**
 * The town's budget. It reads the plan's real usage (rate-limit events from every Claude process
 * on the island, plus a periodic usage read) and keeps a rolling 5-hour tally of what the town's
 * own chatter spent. Villagers only chat while both plan windows are under the player's ceilings,
 * so the player always keeps the rest of their limits.
 */
export class TownBudget {
  private plan: { fiveHour?: PlanWindow; sevenDay?: PlanWindow; limitStatus?: TownState['limitStatus']; limitResetsAt?: number; extraUsage?: boolean; checkedAt?: number } = {};
  private spends: { at: number; usd: number; tokens: number }[] = [];
  private file: string;
  private probing?: Promise<void>;
  /** Last usage read attempt (whether or not the plan answered), so an unknown plan isn't asked before every line. */
  private probedAt = 0;
  private last = '';
  onChange?: (state: TownState) => void;
  /** Wakeups, energy and stats, sent along with the budget. */
  social?: () => TownSocial;

  constructor(dir: string, private player: PlayerStore, private cwd: string, private claudeBin?: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'spend.json');
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw)) this.spends = raw.filter((x) => x && typeof x.at === 'number' && typeof x.usd === 'number');
    } catch {
      // nothing spent yet
    }
  }

  settings(): TownSettings {
    const raw = this.player.all()[TOWN_SETTINGS_KEY];
    const s = { ...TOWN_DEFAULTS, ...(raw && typeof raw === 'object' ? raw as Partial<TownSettings> : {}) };
    const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
    return {
      fiveHourCeiling: clamp(s.fiveHourCeiling, 5, 95, TOWN_DEFAULTS.fiveHourCeiling),
      weekCeiling: clamp(s.weekCeiling, 5, 95, TOWN_DEFAULTS.weekCeiling),
      maxLines: Math.round(clamp(s.maxLines, 2, 20, TOWN_DEFAULTS.maxLines)),
      playerName: typeof s.playerName === 'string' ? s.playerName.trim().slice(0, 40) : '',
      wakeups: s.wakeups === true,
      wakeEveryMin: Math.round(clamp(s.wakeEveryMin, 10, 180, TOWN_DEFAULTS.wakeEveryMin)),
    };
  }

  state(): TownState {
    const now = Date.now();
    this.spends = this.spends.filter((x) => now - x.at < WINDOW_MS);
    const { blocked, resumesAt } = this.verdict();
    return {
      fiveHour: this.plan.fiveHour,
      sevenDay: this.plan.sevenDay,
      limitStatus: this.plan.limitStatus,
      extraUsage: this.plan.extraUsage,
      checkedAt: this.plan.checkedAt,
      spentUsd: Math.round(this.spends.reduce((a, x) => a + x.usd, 0) * 10_000) / 10_000,
      tokens: this.spends.reduce((a, x) => a + x.tokens, 0),
      blocked,
      resumesAt,
      social: this.social?.(),
    };
  }

  /** Plan usage was read recently enough to trust: automatic chats refuse to run without it. */
  known(): boolean {
    return Boolean(this.plan.checkedAt && Date.now() - this.plan.checkedAt < KNOWN_MS);
  }

  /** Why the town can't chat right now (and until when), from the latest snapshot and the ceilings. */
  private verdict(): { blocked?: string; resumesAt?: number } {
    const now = Date.now();
    const { fiveHourCeiling, weekCeiling } = this.settings();
    const later = (t?: number) => (t && t > now ? t : now + RETRY_MS);
    if (this.plan.limitStatus === 'rejected' || this.plan.limitStatus === 'allowed_warning') {
      if (!this.plan.limitResetsAt || this.plan.limitResetsAt > now) {
        return {
          blocked: this.plan.limitStatus === 'rejected' ? 'The plan’s usage limit is reached.' : 'The plan is close to a usage limit.',
          resumesAt: later(this.plan.limitResetsAt),
        };
      }
    }
    const w = this.plan.sevenDay;
    if (w && w.used >= weekCeiling && (!w.resetsAt || w.resetsAt > now)) {
      return { blocked: `The week is ${Math.round(w.used)}% used (the town stops at ${weekCeiling}%).`, resumesAt: later(w.resetsAt) };
    }
    const f = this.plan.fiveHour;
    if (f && f.used >= fiveHourCeiling && (!f.resetsAt || f.resetsAt > now)) {
      return { blocked: `The 5-hour window is ${Math.round(f.used)}% used (the town stops at ${fiveHourCeiling}%).`, resumesAt: later(f.resetsAt) };
    }
    return {};
  }

  /** Reads plan usage again if the snapshot is old, then says why the town can't chat (undefined = it can). */
  async check(): Promise<{ blocked?: string; resumesAt?: number }> {
    const fresh = Math.max(this.plan.checkedAt ?? 0, this.probedAt);
    if (Date.now() - fresh > STALE_MS) await this.probe();
    return this.verdict();
  }

  /** The verdict from what's known now, without reading usage again. */
  quick() {
    return this.verdict();
  }

  /** A rate-limit event from any Claude process on the island (work sessions included). */
  noteRateLimit(info: SDKRateLimitInfo) {
    const unified = (info as SDKRateLimitInfo & { unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }> }).unifiedWindows;
    const read = (w?: { utilization?: number; resetsAt?: number }): PlanWindow | undefined =>
      w && typeof w.utilization === 'number' ? { used: pct(w.utilization <= 1 ? w.utilization * 100 : w.utilization), resetsAt: ms(w.resetsAt) } : undefined;
    const five = read(unified?.five_hour) ?? (info.rateLimitType === 'five_hour' ? read({ utilization: info.utilization, resetsAt: info.resetsAt }) : undefined);
    const week = read(unified?.seven_day) ?? (info.rateLimitType === 'seven_day' ? read({ utilization: info.utilization, resetsAt: info.resetsAt }) : undefined);
    if (five) this.plan.fiveHour = five;
    if (week) this.plan.sevenDay = week;
    this.plan.limitStatus = info.status;
    this.plan.limitResetsAt = ms(info.resetsAt);
    if (info.overageStatus) this.plan.extraUsage = info.overageStatus !== 'rejected' || Boolean(info.isUsingOverage);
    if (five || week) this.plan.checkedAt = Date.now();
    this.changed();
  }

  /** Counts what one of the town's calls cost. */
  spend(usd: number, tokens: number) {
    this.spends.push({ at: Date.now(), usd, tokens });
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.spends));
    } catch {
      // the tally is a nicety
    }
    this.changed();
  }

  /** Settings changed (or time passed): tell the browsers if the picture changed. */
  changed() {
    const s = this.state();
    const key = JSON.stringify({ ...s, checkedAt: undefined });
    if (key === this.last) return;
    this.last = key;
    this.onChange?.(s);
  }

  /** Reads the plan's usage windows through a Claude process that never talks to the model. */
  probe(): Promise<void> {
    this.probing ??= this.readUsage().finally(() => {
      this.probing = undefined;
    });
    return this.probing;
  }

  private async readUsage() {
    this.probedAt = Date.now();
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    const q = query({ prompt: (async function* () { await done; })(), options: isolatedOptions(this.cwd, this.claudeBin) });
    try {
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), PROBE_TIMEOUT_MS).unref());
      const u = await Promise.race([q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), timeout]);
      const rl = u?.rate_limits;
      const read = (w?: { utilization: number | null; resets_at: string | null } | null): PlanWindow | undefined =>
        w && typeof w.utilization === 'number' ? { used: pct((w as { utilization_precise?: number }).utilization_precise ?? w.utilization), resetsAt: ms(w.resets_at) } : undefined;
      if (u?.rate_limits_available && rl) {
        this.plan.fiveHour = read(rl.five_hour) ?? this.plan.fiveHour;
        this.plan.sevenDay = read(rl.seven_day) ?? this.plan.sevenDay;
        if (rl.extra_usage) this.plan.extraUsage = rl.extra_usage.is_enabled;
        // A fresh read clears an old warning once its window has turned over.
        if (this.plan.limitResetsAt && this.plan.limitResetsAt < Date.now()) this.plan.limitStatus = 'allowed';
        this.plan.checkedAt = Date.now();
      }
    } catch (err) {
      console.warn(`🏘️  Couldn't read plan usage: ${(err as Error).message}`);
    } finally {
      release();
      q.close();
    }
    this.changed();
  }
}
