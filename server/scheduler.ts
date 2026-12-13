import path from 'node:path';
import { type Building, NUDGE_PREFIX, type Resident, type SessionSummary } from '../shared/protocol.ts';
import {
  type Board, type RunInfo, type RunOutcome, type Task, SCHEDULE_SWITCH_KEY, addEvery, isArmed, localIso, nextSlot, parseEvery,
} from '../shared/tasks.ts';
import type { PlayerStore } from './player.ts';
import type { SessionManager } from './sessions.ts';
import type { TaskStore } from './tasks.ts';
import type { World } from './world.ts';

const TICK_MS = 30_000;
/** Fired more than this after its time: the run is marked late. */
const LATE_AFTER_MS = 2 * 60_000;
/** Runs going at once, town-wide (more wait in the queue). */
const MAX_RUNNING = 2;
/** Agentic turns per run before the SDK stops it. */
const MAX_TURNS = 40;
const DESCRIPTION_MAX = 6_000;
const RESULT_MAX = 8_000;

interface Live {
  info: RunInfo;
  title: string;
  name: string;
  dueAt: string;
  late: boolean;
  /** Slots that went by without a run (busy villager, closed island, overlapping runs). */
  missed: number;
}

const keyOf = (buildingId: string, taskId: string) => `${buildingId}\0${taskId}`;

function fmt(iso: string) {
  return localIso(new Date(iso)).slice(0, 16).replace('T', ' ');
}

function duration(ms: number) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function cap(text: string, max: number) {
  return text.length > max ? text.slice(0, max) + '\n… (cut)' : text;
}

/** Slots of a repeat's rhythm that passed after `at`, up to `now` (capped: it's only for a note). */
function slotsBetween(task: Task, now: Date): number {
  const e = parseEvery(task.schedule?.every);
  if (task.schedule?.trigger !== 'repeat' || !e || !task.schedule.at) return 0;
  let n = 0;
  for (let d = addEvery(new Date(task.schedule.at), e); d <= now && n < 1000; d = addEvery(d, e)) n++;
  return n;
}

/**
 * Scheduled cards. Every tick it looks for Once / Repeat cards whose time has come and wakes the
 * assigned villager in a fresh session (a "town nudge"); cards without a villager just remind the
 * player. The task files are the source of truth: `at` is moved on as each run starts, so hand
 * edits just work and a crash can't fire the same slot twice.
 *
 * Runs only while the town-wide switch is on and the island is open in a browser. Slots missed while
 * it was closed (or the villager was busy) collapse into one late run; slots missed while the switch
 * was off are dropped.
 */
export class Scheduler {
  private live = new Map<string, Live>();
  private bySession = new Map<string, string>();
  /** Slots skipped because the card's previous run was still going, noted on its next run. */
  private skipped = new Map<string, number>();
  private wasOn: boolean;
  private timer?: NodeJS.Timeout;
  private soon?: NodeJS.Timeout;
  onRuns?: (runs: RunInfo[]) => void;
  onToast?: (text: string) => void;

  constructor(
    private world: World,
    private tasks: TaskStore,
    private sessions: SessionManager,
    private player: PlayerStore,
    private isOpen: () => boolean,
  ) {
    this.wasOn = this.switchOn();
    sessions.on('session', (s: SessionSummary) => this.onSession(s));
  }

  start() {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
    this.poke();
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.soon);
  }

  runs(): RunInfo[] {
    return [...this.live.values()].map((l) => l.info);
  }

  /** Look again soon (a villager got free, the switch moved, a browser connected). */
  poke() {
    clearTimeout(this.soon);
    this.soon = setTimeout(() => this.tick(), 1500);
    this.soon.unref();
  }

  private switchOn() {
    return this.player.all()[SCHEDULE_SWITCH_KEY] === true;
  }

  tick(now = new Date()) {
    const on = this.switchOn();
    if (on && !this.wasOn) this.rollForward(now);
    this.wasOn = on;
    if (!on) {
      this.dropQueued(new Set());
      return;
    }
    if (!this.isOpen()) return;
    const seen = new Set<string>();
    for (const b of this.world.buildings()) {
      let board: Board;
      try {
        board = this.tasks.read(b.id);
      } catch {
        continue;
      }
      for (const t of board.tasks) {
        if (!isArmed(t.schedule) || new Date(t.schedule.at) > now) continue;
        seen.add(keyOf(b.id, t.id));
        this.due(b, board, t, now);
      }
    }
    this.dropQueued(seen);
  }

  /** Queued runs whose card isn't due any more (edited, switched off, deleted) leave the queue. */
  private dropQueued(seen: Set<string>) {
    let changed = false;
    for (const [k, l] of this.live) {
      if (l.info.state === 'queued' && !seen.has(k)) {
        this.live.delete(k);
        changed = true;
      }
    }
    if (changed) this.emitRuns();
  }

  private due(b: Building, board: Board, t: Task, now: Date) {
    const key = keyOf(b.id, t.id);
    const cur = this.live.get(key);
    const resident = this.residentFor(b, t.assignee);
    if (!resident) {
      this.remind(b, board, t, now);
      return;
    }
    const open = this.sessions.list().find((s) => s.characterId === resident.id && s.status !== 'closed');
    const ownRun = open?.run?.buildingId === b.id && open.run.taskId === t.id;
    if ((cur && cur.info.state !== 'queued') || ownRun) {
      // Its previous run is still going (or still open): skip this slot, and say so on the next run.
      this.skipped.set(key, (this.skipped.get(key) ?? 0) + 1 + slotsBetween(t, now));
      this.advance(b.id, t, now);
      return;
    }
    if (open) {
      this.queue(key, b, t, resident, `waiting for ${resident.name} to be free`);
      return;
    }
    if (this.runsGoing() >= MAX_RUNNING) {
      this.queue(key, b, t, resident, `${MAX_RUNNING} runs are already going`);
      return;
    }
    void this.fire(b, board, t, resident, now);
  }

  private queue(key: string, b: Building, t: Task, r: Resident, why: string) {
    const cur = this.live.get(key);
    if (cur?.info.why === why) return;
    this.live.set(key, {
      info: { buildingId: b.id, taskId: t.id, state: 'queued', characterId: r.id, why, since: cur?.info.since ?? Date.now() },
      title: t.title, name: r.name, dueAt: t.schedule!.at!, late: true, missed: 0,
    });
    this.emitRuns();
  }

  private runsGoing() {
    return [...this.live.values()].filter((l) => l.info.state !== 'queued').length;
  }

  /** The villager of this house the card is assigned to (by name), if any. */
  private residentFor(b: Building, assignee?: string): Resident | undefined {
    const who = assignee?.trim().toLowerCase();
    return who ? b.residents.find((r) => r.name.trim().toLowerCase() === who) : undefined;
  }

  /** Moves a card's schedule past `now`: a repeat to its next slot, a one-time card back to a plain todo. */
  private advance(buildingId: string, t: Task, now: Date, also: Partial<Task> = {}) {
    this.tasks.update(buildingId, t.id, (task) => {
      const s = task.schedule;
      if (!s) return { ...task, ...also };
      if (s.trigger === 'once') return { ...task, ...also, schedule: { ...s, trigger: 'todo', at: undefined } };
      const e = parseEvery(s.every);
      return e && s.at ? { ...task, ...also, schedule: { ...s, at: localIso(nextSlot(new Date(s.at), e, now)) } } : { ...task, ...also };
    });
  }

  /** The switch was turned back on: never replay what it missed. Repeats jump ahead, one-time cards ask for a new time. */
  private rollForward(now: Date) {
    for (const b of this.world.buildings()) {
      let board: Board;
      try {
        board = this.tasks.read(b.id);
      } catch {
        continue;
      }
      for (const t of board.tasks) {
        if (!isArmed(t.schedule) || new Date(t.schedule.at) > now) continue;
        if (t.schedule.trigger === 'repeat') {
          this.advance(b.id, t, now);
        } else {
          this.tasks.update(b.id, t.id, (task) => ({ ...task, schedule: task.schedule && { ...task.schedule, at: undefined } }));
          this.tasks.addRunComment(b.id, t.id, 'Town', 'skipped', `Missed while scheduled runs were off (was due ${fmt(t.schedule.at)}). Pick a new time to run it.`);
        }
      }
    }
  }

  /** Not a villager's job: a reminder for the player. No model call, so it costs nothing. */
  private remind(b: Building, board: Board, t: Task, now: Date) {
    const late = now.getTime() - new Date(t.schedule!.at!).getTime() > LATE_AFTER_MS;
    const todo = board.columns.some((c) => c.id === 'todo') ? { status: 'todo' } : {};
    this.advance(b.id, t, now, todo);
    const when = late ? ` (was due ${fmt(t.schedule!.at!)})` : '';
    this.tasks.addRunComment(b.id, t.id, 'Town', 'reminder', `🔔 Reminder${when}.${t.wakeup ? `\n\n${t.wakeup}` : ''}`);
    this.onToast?.(`🔔 Reminder: ${t.title}`);
  }

  private async fire(b: Building, board: Board, t: Task, r: Resident, now: Date) {
    const key = keyOf(b.id, t.id);
    const s = t.schedule!;
    const dueAt = s.at!;
    const late = now.getTime() - new Date(dueAt).getTime() > LATE_AFTER_MS;
    const missed = slotsBetween(t, now) + (this.skipped.get(key) ?? 0);
    this.skipped.delete(key);
    const live: Live = {
      info: { buildingId: b.id, taskId: t.id, state: 'running', characterId: r.id, since: Date.now() },
      title: t.title, name: r.name, dueAt, late, missed,
    };
    this.live.set(key, live);
    // Move the schedule on before anything else, so this slot can't fire twice.
    this.advance(b.id, t, now);
    this.emitRuns();
    try {
      const id = await this.sessions.start(
        { t: 'start', reqId: '', buildingId: b.id, characterId: r.id, prompt: this.nudge(board, t, late), opts: { model: s.model, effort: s.effort } },
        [],
        { run: { buildingId: b.id, taskId: t.id, title: t.title, late }, maxTurns: MAX_TURNS, title: `⏰ ${t.title}` },
      );
      live.info.sessionId = id;
      this.bySession.set(id, key);
      this.emitRuns();
    } catch (err) {
      this.live.delete(key);
      this.emitRuns();
      this.tasks.addRunComment(b.id, t.id, 'Town', 'failed', `Couldn’t wake ${r.name}: ${(err as Error).message}`);
    }
  }

  /** What the villager reads when the card fires. Never dressed up as the user. */
  private nudge(board: Board, t: Task, late: boolean) {
    const s = t.schedule!;
    const runs = t.comments.filter((c) => c.run).slice(-3);
    return [
      `${NUDGE_PREFIX} This message comes from Code Town's scheduler, not from the user.`,
      '',
      `⏰ Your scheduled card “${t.title}” just fired${late ? ` (it was due ${fmt(s.at!)}, so this run is late)` : ''}.`,
      `Card file: \`${path.join(board.dir, 'tasks', `${t.id}.md`)}\` · column: ${t.status}${s.trigger === 'repeat' ? ` · repeats every ${s.every}` : ''}`,
      '',
      '## Wakeup instructions (from the user)',
      t.wakeup?.trim() || '(none: go by the card description)',
      '',
      '## Card description',
      cap(t.body.trim(), DESCRIPTION_MAX) || '(empty)',
      ...(runs.length ? ['', '## Your last runs of this card', ...runs.map((c) => `- ${c.at} (${c.run}): ${cap(c.text.replace(/\s+/g, ' '), 600)}`)] : []),
      '',
      'Do the job now, on your own. If you need a decision from the user, say so in your final message rather than waiting for an answer.',
      'Your final message is posted on the card as this run’s comment, so make it the result: outcome first, short. Don’t add a run comment to the card file yourself.',
    ].join('\n');
  }

  private onSession(s: SessionSummary) {
    const key = this.bySession.get(s.id);
    if (!key) {
      // Someone else's session ended: a queued run may be able to go now.
      if (s.status === 'closed' && [...this.live.values()].some((l) => l.info.state === 'queued')) this.poke();
      return;
    }
    const live = this.live.get(key);
    if (!live) return;
    const state = s.status === 'waiting' ? 'waiting' : s.status === 'starting' || s.status === 'working' ? 'running' : undefined;
    if (state) {
      if (live.info.state !== state) {
        live.info.state = state;
        this.emitRuns();
      }
      return;
    }
    this.finish(key, live, s);
  }

  /** The run's turn ended (or its session closed): post the result on the card. Clean runs close their session. */
  private finish(key: string, live: Live, s: SessionSummary) {
    this.live.delete(key);
    this.bySession.delete(s.id);
    this.emitRuns();
    const outcome: RunOutcome = s.status === 'done' || s.status === 'idle' ? 'done' : s.status === 'closed' ? 'stopped' : 'failed';
    const meta = [
      `⏰ Run due ${fmt(live.dueAt)}${live.late ? ' (ran late)' : ''}`,
      live.missed ? `${live.missed} earlier slot${live.missed === 1 ? '' : 's'} skipped` : '',
      duration(Date.now() - live.info.since),
      `$${s.costUsd.toFixed(2)}`,
    ].filter(Boolean).join(' · ');
    const said = s.lastText?.trim() ? cap(s.lastText.trim(), RESULT_MAX) : '';
    const text = outcome === 'done' ? said || '(no final message)'
      : outcome === 'failed' ? [`The run hit a snag: ${s.error ?? 'unknown error'}`, said].filter(Boolean).join('\n\n')
      : ['Stopped before finishing.', said].filter(Boolean).join('\n\n');
    this.tasks.addRunComment(live.info.buildingId, live.info.taskId, live.name, outcome, `_${meta}_\n\n${text}`, s.claudeSessionId);
    if (outcome === 'done') this.sessions.close(s.id);
    const verb = outcome === 'done' ? 'finished' : outcome === 'failed' ? 'got stuck on' : 'stopped';
    this.onToast?.(`⏰ ${live.name} ${verb} “${live.title}”`);
  }

  private emitRuns() {
    this.onRuns?.(this.runs());
  }
}
