import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_COLUMNS, type TaskComment, TASK_ID, priorityOf, sanitizeColumns, sanitizeLabels,
  type Board, type BoardColumn, type Task, type TaskDraft,
  type RunOutcome, type TaskSchedule, RUN_COMMENTS_KEPT, RUN_OUTCOMES, localIso, nextSlot, parseEvery, sanitizeSchedule, scheduleProblem,
} from '../shared/tasks.ts';
import type { World } from './world.ts';

const DIR = '.codetown';
const SCHEDULE_FIELDS = ['trigger', 'at', 'every', 'enabled', 'model', 'effort'];
const KNOWN = new Set(['title', 'status', 'priority', 'labels', 'assignee', 'order', 'created', 'updated', ...SCHEDULE_FIELDS]);
const WAKEUP_MARK = '<!-- wakeup -->';

interface Parsed { task: Task; extra: [string, string][] }

/** Reads the small header we write (`key: value`, `[a, b]` lists, JSON-quoted strings). */
function parseValue(raw: string): unknown {
  const v = raw.trim();
  if (!v) return '';
  if (v.startsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return (inner.match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^,]+/g) ?? []).map((s) => parseValue(s)).map(String);
  }
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

/**
 * Marker lines split a task's body: an optional `<!-- wakeup -->` block after the description, then
 * one `<!-- comment … -->` line per comment. Markers inside fenced code don't count (a card can show
 * an example of one).
 */
const MARKER = /^<!-- (comment|wakeup)\b(.*?)-->[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

interface Marker { kind: 'comment' | 'wakeup'; start: number; end: number; attrs: Record<string, string> }

/** Walks the lines of `text`; calls `fn` for each line outside fenced code. Returns the fence still open at the end. */
function walkLines(text: string, fn: (line: string, start: number) => void): string | undefined {
  let fence: string | undefined;
  let pos = 0;
  for (const raw of text.split('\n')) {
    const start = pos;
    pos += raw.length + 1;
    const line = raw.replace(/\r$/, '');
    const f = FENCE.exec(line);
    if (f && !fence) fence = f[1];
    else if (f && fence && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = undefined;
    else if (!fence) fn(line, start);
  }
  return fence;
}

function markers(text: string): Marker[] {
  const out: Marker[] = [];
  walkLines(text, (line, start) => {
    const m = MARKER.exec(line);
    if (!m) return;
    const attrs: Record<string, string> = {};
    for (const a of m[2].matchAll(/(\w+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    out.push({ kind: m[1] as Marker['kind'], start, end: start + line.length, attrs });
  });
  return out;
}

function splitBody(body: string): { body: string; wakeup?: string; comments: TaskComment[] } {
  const marks = markers(body);
  const firstComment = marks.findIndex((m) => m.kind === 'comment');
  const wake = marks.find((m, i) => m.kind === 'wakeup' && (firstComment < 0 || i < firstComment));
  const cms = marks.filter((m) => m.kind === 'comment');
  const tail = cms[0]?.start ?? body.length;
  const comments: TaskComment[] = cms.map((m, i) => {
    const run = RUN_OUTCOMES.find((o) => o === m.attrs.run);
    const session = /^[\w-]{1,80}$/.test(m.attrs.session ?? '') ? m.attrs.session : undefined;
    return {
      author: m.attrs.author?.trim() || 'someone',
      at: m.attrs.at || '',
      text: body.slice(m.end, cms[i + 1]?.start ?? body.length).trim(),
      ...(run ? { run } : {}),
      ...(session ? { session } : {}),
    };
  });
  return {
    body: body.slice(0, wake?.start ?? tail).trimEnd(),
    wakeup: wake ? body.slice(wake.end, tail).trim() || undefined : undefined,
    comments,
  };
}

/** Text that goes below a marker: it can't start a marker of its own, and it can't leave a code fence open. */
function safeText(text: string) {
  const t = text.trim().replace(/^<!-- (comment|wakeup)/gm, '&lt;!-- $1');
  const open = walkLines(t, () => {});
  return open ? `${t}\n${open}` : t;
}

function commentBlock(c: TaskComment) {
  const author = c.author.replace(/["\n\r]/g, '').trim().slice(0, 60) || 'someone';
  const extra = (c.run ? ` run="${c.run}"` : '') + (c.session ? ` session="${c.session}"` : '');
  return `\n<!-- comment author="${author}" at="${c.at}"${extra} -->\n${safeText(c.text)}\n`;
}

function quote(s: string) {
  return /^[\w][\w .\-/()@+]*$/.test(s) && !/^(true|false|null|yes|no|-?\d)/i.test(s) && s === s.trim() ? s : JSON.stringify(s);
}

export function parseTask(id: string, text: string, mtime: number): Parsed {
  let header = '';
  let body = text;
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (m) {
    header = m[1];
    body = text.slice(m[0].length);
  }
  const fields: Record<string, unknown> = {};
  const extra: [string, string][] = [];
  for (const line of header.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s?(.*)$/.exec(line);
    if (!kv) continue;
    if (KNOWN.has(kv[1])) fields[kv[1]] = parseValue(kv[2]);
    else extra.push([kv[1], kv[2]]);
  }
  // No header and no title: use the first markdown heading (handy for hand-written files).
  let title = typeof fields.title === 'string' ? fields.title : '';
  if (!title) {
    const h = /^#\s+(.+)$/m.exec(body);
    title = h ? h[1].trim() : id;
  }
  const iso = new Date(mtime).toISOString();
  const split = splitBody(body.replace(/^\n+/, ''));
  const order = Number(fields.order);
  const sched = SCHEDULE_FIELDS.some((k) => k in fields)
    ? sanitizeSchedule({ ...fields, trigger: String(fields.trigger ?? 'todo').toLowerCase(), every: fields.every === undefined ? undefined : String(fields.every) })
    : undefined;
  return {
    task: {
      id,
      title: title.slice(0, 200),
      status: typeof fields.status === 'string' && fields.status ? fields.status.toLowerCase() : 'backlog',
      priority: priorityOf(fields.priority),
      labels: sanitizeLabels(Array.isArray(fields.labels) ? fields.labels : typeof fields.labels === 'string' && fields.labels ? fields.labels.split(',') : []),
      assignee: typeof fields.assignee === 'string' && fields.assignee.trim() ? fields.assignee.trim().slice(0, 60) : undefined,
      order: Number.isFinite(order) ? order : 0,
      created: typeof fields.created === 'string' ? fields.created : iso,
      updated: typeof fields.updated === 'string' ? fields.updated : iso,
      body: split.body,
      comments: split.comments,
      ...(sched ? { schedule: sched } : {}),
      ...(split.wakeup ? { wakeup: split.wakeup } : {}),
    },
    extra,
  };
}

export function serializeTask(t: Task, extra: [string, string][] = []) {
  const lines = ['---', `title: ${quote(t.title)}`, `status: ${t.status}`, `priority: ${t.priority}`];
  if (t.labels.length) lines.push(`labels: [${t.labels.map(quote).join(', ')}]`);
  if (t.assignee) lines.push(`assignee: ${quote(t.assignee)}`);
  lines.push(`order: ${t.order}`, `created: ${t.created}`, `updated: ${t.updated}`);
  const s = t.schedule;
  if (s) {
    lines.push(`trigger: ${s.trigger}`);
    if (s.at) lines.push(`at: ${s.at}`);
    if (s.every) lines.push(`every: ${s.every}`);
    lines.push(`enabled: ${s.enabled}`, `model: ${s.model}`, `effort: ${s.effort}`);
  }
  for (const [k, v] of extra) lines.push(`${k}: ${v}`);
  lines.push('---', '');
  const body = t.body.trim();
  const wakeup = t.wakeup?.trim() ? `\n${WAKEUP_MARK}\n${safeText(t.wakeup)}\n` : '';
  return lines.join('\n') + (body ? body + '\n' : '') + wakeup + t.comments.map(commentBlock).join('');
}

function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function slug(s: string) {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
}

/**
 * Task boards for every building on the island, read from (and written to) each folder's
 * `.codetown/`. Villagers edit the same files directly, so the folders are polled for changes.
 */
export class TaskStore {
  private cache = new Map<string, { mtime: number; size: number; parsed: Parsed }>();
  private last = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private excluded = new Set<string>();
  onChange?: (board: Board) => void;

  constructor(private world: World) {}

  private dirOf(buildingId: string) {
    const b = this.world.getBuilding(buildingId);
    if (!b) throw new Error('That building isn’t on the island any more.');
    return path.join(b.path, DIR);
  }

  /** The `.codetown` folder of a building, as villagers should be told about it. */
  pathFor(buildingPath: string) {
    return path.join(buildingPath, DIR);
  }

  read(buildingId: string): Board {
    const dir = this.dirOf(buildingId);
    let columns: BoardColumn[] = DEFAULT_COLUMNS;
    try {
      columns = sanitizeColumns(JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8')).columns) ?? DEFAULT_COLUMNS;
    } catch {
      // no board.json yet: the default columns
    }
    const tasks: Task[] = [];
    const tdir = path.join(dir, 'tasks');
    let files: string[] = [];
    try {
      files = fs.readdirSync(tdir).filter((f) => f.endsWith('.md'));
    } catch {
      // no tasks yet
    }
    for (const f of files) {
      const id = f.slice(0, -3);
      if (!TASK_ID.test(id)) continue;
      const file = path.join(tdir, f);
      try {
        const st = fs.statSync(file);
        let c = this.cache.get(file);
        if (!c || c.mtime !== st.mtimeMs || c.size !== st.size) {
          c = { mtime: st.mtimeMs, size: st.size, parsed: parseTask(id, fs.readFileSync(file, 'utf8'), st.mtimeMs) };
          this.cache.set(file, c);
        }
        tasks.push(c.parsed.task);
      } catch {
        // vanished mid-read
      }
    }
    tasks.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    return { buildingId, dir, columns, tasks };
  }

  all(): Board[] {
    const out: Board[] = [];
    for (const b of this.world.buildings()) {
      try {
        const board = this.read(b.id);
        this.last.set(b.id, JSON.stringify(board));
        out.push(board);
      } catch {
        // unreadable folder: skip it
      }
    }
    return out;
  }

  /** Polls every folder; calls onChange for boards that changed on disk (villagers, editors, git). */
  watch(intervalMs = 3000) {
    this.all(); // prime, so only real changes are reported
    this.timer = setInterval(() => this.poll(), intervalMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  private poll() {
    for (const b of this.world.buildings()) {
      let board: Board;
      try {
        board = this.read(b.id);
      } catch {
        continue;
      }
      const sig = JSON.stringify(board);
      if (this.last.get(b.id) === sig) continue;
      this.last.set(b.id, sig);
      this.onChange?.(board);
    }
  }

  private changed(buildingId: string) {
    const board = this.read(buildingId);
    this.last.set(buildingId, JSON.stringify(board));
    this.onChange?.(board);
    return board;
  }

  /** Creates the folder the first time, and keeps it out of git (locally, via info/exclude). */
  private ensure(buildingId: string) {
    const dir = this.dirOf(buildingId);
    const fresh = !fs.existsSync(dir);
    fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
    // Checked once per folder per run, so boards started by hand (or by a villager) stay private too.
    if (!this.excluded.has(dir)) {
      this.excluded.add(dir);
      excludeFromGit(path.dirname(dir));
    }
    if (fresh || !fs.existsSync(path.join(dir, 'README.md'))) fs.writeFileSync(path.join(dir, 'README.md'), README);
    if (!fs.existsSync(path.join(dir, 'board.json'))) this.writeColumns(dir, DEFAULT_COLUMNS);
    return dir;
  }

  private writeColumns(dir: string, columns: BoardColumn[]) {
    writeAtomic(path.join(dir, 'board.json'), JSON.stringify({ columns }, null, 2) + '\n');
  }

  private load(dir: string, id: string): Parsed | undefined {
    if (!TASK_ID.test(id)) return undefined;
    const file = path.join(dir, 'tasks', `${id}.md`);
    try {
      return parseTask(id, fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs);
    } catch {
      return undefined;
    }
  }

  /** Creates (no id) or updates a task; returns its id. */
  save(buildingId: string, draft: TaskDraft): string {
    const dir = this.ensure(buildingId);
    const title = typeof draft.title === 'string' ? draft.title.trim().slice(0, 200) : '';
    if (!title) throw new Error('A task needs a title.');
    const now = new Date().toISOString();
    const prev = draft.id ? this.load(dir, draft.id) : undefined;
    if (draft.id && !prev) throw new Error('That task is gone (deleted or renamed on disk).');
    const board = this.read(buildingId);
    let id = prev?.task.id;
    if (!id) {
      const n = Math.max(0, ...board.tasks.map((t) => parseInt(t.id, 10)).filter(Number.isFinite)) + 1;
      id = `${String(n).padStart(4, '0')}-${slug(title)}`;
    }
    const base = prev?.task;
    const status = typeof draft.status === 'string' && draft.status ? draft.status : base?.status ?? board.columns[0]?.id ?? 'backlog';
    const order = Number.isFinite(draft.order) ? Number(draft.order)
      : base ? base.order
      : Math.max(0, ...board.tasks.filter((t) => t.status === status).map((t) => t.order)) + 1;
    const task: Task = {
      id,
      title,
      status,
      priority: draft.priority !== undefined ? priorityOf(draft.priority) : base?.priority ?? 'none',
      labels: draft.labels !== undefined ? sanitizeLabels(draft.labels) : base?.labels ?? [],
      assignee: draft.assignee !== undefined ? (typeof draft.assignee === 'string' && draft.assignee.trim() ? draft.assignee.trim().slice(0, 60) : undefined) : base?.assignee,
      order,
      created: base?.created ?? now,
      updated: now,
      body: typeof draft.body === 'string' ? splitBody(draft.body.slice(0, 50_000)).body : base?.body ?? '',
      comments: base?.comments ?? [],
    };
    const schedule = draft.schedule !== undefined ? armSchedule(sanitizeSchedule(draft.schedule), base?.schedule) : base?.schedule;
    if (schedule) task.schedule = schedule;
    const wakeup = typeof draft.wakeup === 'string' ? draft.wakeup.trim().slice(0, 20_000) : base?.wakeup;
    if (wakeup) task.wakeup = wakeup;
    writeAtomic(path.join(dir, 'tasks', `${id}.md`), serializeTask(task, prev?.extra));
    this.changed(buildingId);
    return id;
  }

  /** Appends a comment to a task (and bumps its `updated`). */
  comment(buildingId: string, id: string, author: string, text: string) {
    const body = typeof text === 'string' ? text.trim().slice(0, 20_000) : '';
    if (!body) throw new Error('Write something first.');
    const dir = this.ensure(buildingId);
    const p = this.load(dir, id);
    if (!p) throw new Error('That task is gone (deleted or renamed on disk).');
    const now = new Date().toISOString();
    const who = typeof author === 'string' && author.trim() ? author.trim().slice(0, 60) : 'someone';
    const task = { ...p.task, updated: now, comments: [...p.task.comments, { author: who, at: now, text: body }] };
    writeAtomic(path.join(dir, 'tasks', `${id}.md`), serializeTask(task, p.extra));
    this.changed(buildingId);
  }

  /** Rewrites one task through `fn` (how the scheduler changes cards). Undefined when the task is gone. */
  update(buildingId: string, id: string, fn: (t: Task) => Task): Task | undefined {
    const dir = this.dirOf(buildingId);
    const p = this.load(dir, id);
    if (!p) return undefined;
    const task = fn({ ...p.task });
    writeAtomic(path.join(dir, 'tasks', `${id}.md`), serializeTask(task, p.extra));
    this.changed(buildingId);
    return task;
  }

  /** Adds a scheduled run's comment and keeps only the latest run comments (people's comments stay). */
  addRunComment(buildingId: string, id: string, author: string, run: RunOutcome, text: string, session?: string) {
    const now = new Date().toISOString();
    return this.update(buildingId, id, (t) => {
      const all = [...t.comments, { author: author.slice(0, 60) || 'Town', at: now, text: text.slice(0, 20_000) || '(no message)', run, ...(session ? { session } : {}) }];
      const runs = all.filter((c) => c.run);
      const drop = new Set(runs.slice(0, Math.max(0, runs.length - RUN_COMMENTS_KEPT)));
      return { ...t, updated: now, comments: all.filter((c) => !drop.has(c)) };
    });
  }

  /** Removes one comment, matched by position and timestamp (so a stale click can't hit another one). */
  uncomment(buildingId: string, id: string, index: number, at: string) {
    const dir = this.dirOf(buildingId);
    const p = this.load(dir, id);
    if (!p || p.task.comments[index]?.at !== at) return;
    const comments = p.task.comments.filter((_, i) => i !== index);
    writeAtomic(path.join(dir, 'tasks', `${id}.md`), serializeTask({ ...p.task, comments }, p.extra));
    this.changed(buildingId);
  }

  delete(buildingId: string, id: string) {
    if (!TASK_ID.test(id)) return;
    fs.rmSync(path.join(this.dirOf(buildingId), 'tasks', `${id}.md`), { force: true });
    this.changed(buildingId);
  }

  /** Replaces the columns. `moves` sends the tasks of removed (or merged) columns elsewhere. */
  setColumns(buildingId: string, raw: unknown, moves: Record<string, string> = {}) {
    const columns = sanitizeColumns(raw);
    if (!columns) throw new Error('A board needs at least one column.');
    const dir = this.ensure(buildingId);
    this.writeColumns(dir, columns);
    const ids = new Set(columns.map((c) => c.id));
    for (const t of this.read(buildingId).tasks) {
      const to = moves[t.status];
      if (!to || !ids.has(to) || to === t.status) continue;
      const p = this.load(dir, t.id);
      if (!p) continue;
      writeAtomic(path.join(dir, 'tasks', `${t.id}.md`), serializeTask({ ...p.task, status: to, updated: new Date().toISOString() }, p.extra));
    }
    this.changed(buildingId);
  }
}

/**
 * A schedule coming from the editor. Times are written back in local time. When the card is being
 * switched on (or its time, interval or kind changed), it must be able to fire: a repeat whose time
 * has passed jumps to its next slot (never replaying what it missed); a one-time card needs a future time.
 */
function armSchedule(next: TaskSchedule | undefined, prev: TaskSchedule | undefined): TaskSchedule | undefined {
  if (!next) return undefined;
  if (next.at) {
    const d = new Date(next.at);
    if (Number.isNaN(d.getTime())) throw new Error('That time isn’t readable.');
    next.at = localIso(d);
  }
  if (next.every && !parseEvery(next.every)) throw new Error('Repeat every…: use minutes, hours, days or weeks, like 30m or 1d.');
  if (next.trigger === 'todo' || !next.enabled) return next;
  const time = (s?: TaskSchedule) => (s?.at ? new Date(s.at).getTime() : NaN);
  const same = prev && prev.enabled && prev.trigger === next.trigger && prev.every === next.every && time(prev) === time(next);
  if (same) return next;
  const problem = scheduleProblem(next);
  if (problem) throw new Error(`This card ${problem}.`);
  const now = new Date();
  const at = new Date(next.at!);
  if (at <= now) {
    if (next.trigger === 'once') throw new Error('Pick a time in the future.');
    next.at = localIso(nextSlot(at, parseEvery(next.every)!, now));
  }
  return next;
}

/** Adds `/.codetown/` to the repository's local exclude file (never committed, unlike .gitignore). */
function excludeFromGit(folder: string) {
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const file = path.resolve(folder, git('rev-parse', '--git-path', 'info/exclude'));
    const prefix = git('rev-parse', '--show-prefix');
    const line = `/${prefix}${DIR}/`;
    const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (now.split('\n').some((l) => l.trim() === line)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${now && !now.endsWith('\n') ? '\n' : ''}# Code Town task board (local only; remove this line to commit it)\n${line}\n`);
  } catch {
    // not a git folder: nothing to hide from
  }
}

const README = `# Code Town task board

Managed by Code Town, and fine to edit by hand (or by a villager).

- \`board.json\`: the columns, in order. A task's \`status\` is a column id.
- \`tasks/<id>.md\`: one task per file. Header fields: \`title\`, \`status\`, \`priority\`
  (none, low, medium, high, urgent), \`labels: [a, b]\`, \`assignee\`, \`order\` (position in the
  column, smaller is higher), \`created\`, \`updated\` (ISO times). The description goes below the header.
- Comments go at the end of the file, after the description. Each one starts with a marker line, then its
  markdown text: \`<!-- comment author="Name" at="2026-01-31T12:00:00Z" -->\`. Append new ones at the bottom.
- New tasks: \`tasks/NNNN-short-slug.md\`, numbered after the highest existing one.
- Scheduled cards wake their villager on their own. Header fields: \`trigger\` (todo, once, repeat), \`at\`
  (next time it fires, ISO), \`every\` (repeat only: 15m, 1h, 1d, 1w…), \`enabled\` (true/false), \`model\`
  (haiku, sonnet, opus), \`effort\` (low … max). What to do when it fires goes in a block between the
  description and the comments, starting with a \`<!-- wakeup -->\` line.

This folder is listed in \`.git/info/exclude\`, so it is never committed. Remove that line to share the board.
`;
