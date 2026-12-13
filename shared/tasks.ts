// Task boards: one per building, kept as plain files inside the building's folder.
//
//   <folder>/.codetown/board.json        the columns, in order: { "columns": [{ "id": "todo", "name": "To do" }, …] }
//   <folder>/.codetown/tasks/<id>.md     one task per file: a small YAML-ish header, then the description
//
// The folder is added to `.git/info/exclude` when Code Town creates it, so boards stay local
// (and private) unless someone deliberately removes that line to share them.

export interface BoardColumn {
  id: string;
  name: string;
}

export type Priority = 'none' | 'low' | 'medium' | 'high' | 'urgent';
export const PRIORITIES: Priority[] = ['none', 'low', 'medium', 'high', 'urgent'];

/** A note on a task, from the player or a villager. Kept at the end of the task's file. */
export interface TaskComment {
  author: string;
  at: string;          // ISO timestamp
  text: string;        // markdown
  /** Set on the comments the scheduler writes for each run, so old ones can be pruned. */
  run?: RunOutcome;
  /** The run's Claude session, so it can be opened again. */
  session?: string;
}

export interface Task {
  id: string;          // the file name without `.md`, e.g. "0007-kart-drift-sfx"
  title: string;
  status: string;      // a column id (unknown ids land in the "unsorted" column)
  priority: Priority;
  labels: string[];
  assignee?: string;
  order: number;       // manual position inside its column (smaller = higher up)
  created: string;     // ISO timestamps
  updated: string;
  body: string;        // markdown description (without the wakeup instructions and the comments)
  comments: TaskComment[];
  /** Once / Repeat cards: when they fire (plain cards have none). */
  schedule?: TaskSchedule;
  /** What the villager should do when the card fires (the `<!-- wakeup -->` block). */
  wakeup?: string;
}

export interface Board {
  buildingId: string;
  /** Absolute path of the `.codetown` folder (so villagers can be pointed at it). */
  dir: string;
  columns: BoardColumn[];
  tasks: Task[];
}

export const DEFAULT_COLUMNS: BoardColumn[] = [
  { id: 'draft', name: 'Draft' },
  { id: 'backlog', name: 'Backlog' },
  { id: 'todo', name: 'To do' },
  { id: 'doing', name: 'Doing' },
  { id: 'done', name: 'Done' },
  { id: 'deployed', name: 'Deployed' },
];

/** What the client sends to create (no id) or update (with id) a task. */
export type TaskDraft = Partial<Omit<Task, 'created' | 'updated' | 'comments'>> & { title: string };

export const COLUMN_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const TASK_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/;

export function columnId(name: string) {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'column';
}

export function sanitizeColumns(raw: unknown): BoardColumn[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: BoardColumn[] = [];
  for (const c of raw.slice(0, 30)) {
    const id = typeof c?.id === 'string' ? c.id : '';
    const name = typeof c?.name === 'string' ? c.name.trim().slice(0, 40) : '';
    if (!COLUMN_ID.test(id) || !name || out.some((o) => o.id === id)) continue;
    out.push({ id, name });
  }
  return out.length ? out : undefined;
}

export function sanitizeLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const l of raw) {
    const s = typeof l === 'string' ? l.trim().replace(/^#/, '').slice(0, 40) : '';
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 20) break;
  }
  return out;
}

export function priorityOf(raw: unknown): Priority {
  return PRIORITIES.includes(raw as Priority) ? (raw as Priority) : 'none';
}

// ── Scheduled cards ──────────────────────────────────────────────────────────────────────────
//
// A card can wake its villager on its own: once at a set time, or repeatedly at an interval.
// The schedule lives in the card's header (`trigger`, `at`, `every`, `enabled`, `model`, `effort`);
// what to do when it fires lives in a `<!-- wakeup -->` block between the description and the comments.

/** A plain card, a one-time wakeup, or a repeating heartbeat. */
export type Trigger = 'todo' | 'once' | 'repeat';
export const TRIGGERS: Trigger[] = ['todo', 'once', 'repeat'];

export interface TaskSchedule {
  trigger: Trigger;
  /** Next time it fires, as an ISO time with the local offset. Missing: it needs a time. */
  at?: string;
  /** Repeat only: `15m`, `2h`, `1d`, `1w`… (at least 15 minutes). */
  every?: string;
  /** The card's own switch. Off keeps everything but never fires. */
  enabled: boolean;
  model: string;
  effort: string;
}

export const SCHEDULE_DEFAULTS = { model: 'sonnet', effort: 'medium' } as const;
export const EVERY_CHOICES = ['15m', '30m', '1h', '6h', '1d', '1w'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const MIN_EVERY_MS = 15 * 60_000;

/** How a scheduled run ended, kept on its comment (`run="done"`). Only these comments get pruned. */
export type RunOutcome = 'done' | 'failed' | 'stopped' | 'skipped' | 'reminder';
export const RUN_OUTCOMES: RunOutcome[] = ['done', 'failed', 'stopped', 'skipped', 'reminder'];
/** Run comments kept per card; older ones are dropped (people's comments never are). */
export const RUN_COMMENTS_KEPT = 10;

/** A scheduled card that is due or being worked on right now (live state, never written to disk). */
export interface RunInfo {
  buildingId: string;
  taskId: string;
  state: 'queued' | 'running' | 'waiting';
  characterId?: string;
  sessionId?: string;
  /** Queued: what it waits for. */
  why?: string;
  since: number;
}

type Every = { n: number; unit: 'm' | 'h' | 'd' | 'w' };
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

export function parseEvery(raw: unknown): Every | undefined {
  const m = typeof raw === 'string' ? /^(\d{1,4})\s*(m|h|d|w)$/i.exec(raw.trim()) : null;
  if (!m || !Number(m[1])) return undefined;
  return { n: Number(m[1]), unit: m[2].toLowerCase() as Every['unit'] };
}

/** One step later. Days and weeks follow the local calendar, so 09:00 stays 09:00 across DST changes. */
export function addEvery(d: Date, e: Every): Date {
  const out = new Date(d);
  if (e.unit === 'd' || e.unit === 'w') out.setDate(out.getDate() + e.n * (e.unit === 'w' ? 7 : 1));
  else out.setTime(out.getTime() + e.n * UNIT_MS[e.unit]);
  return out;
}

/** The first slot of `at`'s rhythm strictly after `now` (`at` itself when it's still ahead). */
export function nextSlot(at: Date, e: Every, now: Date): Date {
  if (at > now) return at;
  if (e.unit === 'm' || e.unit === 'h') {
    const step = e.n * UNIT_MS[e.unit];
    return new Date(at.getTime() + (Math.floor((now.getTime() - at.getTime()) / step) + 1) * step);
  }
  // Calendar steps: jump close first (whole steps by elapsed time), then walk.
  const approx = Math.max(0, Math.floor((now.getTime() - at.getTime()) / (e.n * UNIT_MS[e.unit])) - 1);
  let d = new Date(at);
  if (approx) d.setDate(d.getDate() + approx * e.n * (e.unit === 'w' ? 7 : 1));
  while (d <= now) d = addEvery(d, e);
  return d;
}

/** Why a schedule can't fire as written (undefined when it's fine, or a plain card). */
export function scheduleProblem(s: TaskSchedule | undefined): string | undefined {
  if (!s || s.trigger === 'todo') return undefined;
  if (!s.at) return 'needs a time';
  if (Number.isNaN(new Date(s.at).getTime())) return 'the time isn’t readable';
  if (s.trigger === 'repeat') {
    const e = parseEvery(s.every);
    if (!e) return 'needs an interval (like 30m, 1h, 1d)';
    if (e.n * UNIT_MS[e.unit] < MIN_EVERY_MS) return 'repeats at most every 15 minutes';
  }
  return undefined;
}

/** Whether this card's schedule is on and would fire when its time comes. */
export function isArmed(s: TaskSchedule | undefined): s is TaskSchedule & { at: string } {
  return !!s && s.trigger !== 'todo' && s.enabled && !scheduleProblem(s);
}

/** `2026-12-15T09:00:00+01:00`: an ISO time in the local timezone, readable by hand. */
export function localIso(d: Date): string {
  const p = (n: number) => String(Math.abs(n)).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    + `${off >= 0 ? '+' : '-'}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}

/** Cleans a schedule from a header or the editor. Undefined when there's nothing worth keeping. */
export function sanitizeSchedule(raw: unknown): TaskSchedule | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const trigger = TRIGGERS.includes(r.trigger as Trigger) ? (r.trigger as Trigger) : 'todo';
  const at = typeof r.at === 'string' && r.at.trim() ? r.at.trim().slice(0, 40) : undefined;
  const every = typeof r.every === 'string' && r.every.trim() ? r.every.trim().slice(0, 10) : undefined;
  const model = typeof r.model === 'string' && /^[a-z0-9][\w.\-[\]]{0,60}$/i.test(r.model.trim()) ? r.model.trim() : SCHEDULE_DEFAULTS.model;
  const effort = typeof r.effort === 'string' && EFFORTS.includes(r.effort.trim()) ? r.effort.trim() : SCHEDULE_DEFAULTS.effort;
  const enabled = !(r.enabled === false || (typeof r.enabled === 'string' && /^(false|off|no|0)$/i.test(r.enabled.trim())));
  const s: TaskSchedule = { trigger, at, every, enabled, model, effort };
  const plain = trigger === 'todo' && !at && !every && model === SCHEDULE_DEFAULTS.model && effort === SCHEDULE_DEFAULTS.effort;
  return plain ? undefined : s;
}

/** Player setting (saved like the rest of the player's things) for the town-wide switch. Off by default. */
export const SCHEDULE_SWITCH_KEY = 'scheduledRuns';
