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
  body: string;        // markdown description (without the comments)
  comments: TaskComment[];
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
