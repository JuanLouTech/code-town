import { EFFORT_CHOICES, MODEL_CHOICES, type Building } from '../../../shared/protocol.ts';
import {
  EVERY_CHOICES, PRIORITIES, SCHEDULE_DEFAULTS, SCHEDULE_SWITCH_KEY, columnId, isArmed, localIso, scheduleProblem,
  type Board, type BoardColumn, type Priority, type RunInfo, type Task, type TaskComment, type TaskSchedule, type Trigger,
} from '../../../shared/tasks.ts';
import type { Net, Store } from '../net.ts';
import type { Saves } from '../save.ts';
import { mdElement } from './markdown.ts';
import { h, type Panel } from './panel.ts';

const COLOR = '#c08a4e';
const UNSORTED = '__unsorted';
type Sort = 'manual' | 'priority' | 'updated' | 'created' | 'title';
const SORTS: { value: Sort; label: string }[] = [
  { value: 'manual', label: 'My order' },
  { value: 'priority', label: 'Priority' },
  { value: 'updated', label: 'Last updated' },
  { value: 'created', label: 'Newest' },
  { value: 'title', label: 'Title' },
];
const PRIO_RANK: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };
const PRIO_ICON: Record<Priority, string> = { urgent: '🔥', high: '🔴', medium: '🟠', low: '🔵', none: '' };

/** Per-browser view settings for one board: what's hidden and how cards are sorted. */
interface ViewPrefs { hidden: string[]; sort: Sort; prio: Priority | '' }

function loadPrefs(key: string): ViewPrefs {
  try {
    const p = JSON.parse(localStorage.getItem(`codetown.board.${key}`) ?? '{}');
    return { hidden: Array.isArray(p.hidden) ? p.hidden : [], sort: SORTS.some((s) => s.value === p.sort) ? p.sort : 'manual', prio: p.prio ?? '' };
  } catch {
    return { hidden: [], sort: 'manual', prio: '' };
  }
}

function savePrefs(key: string, p: ViewPrefs) {
  localStorage.setItem(`codetown.board.${key}`, JSON.stringify(p));
}

function ago(iso: string) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

const EVERY_LABEL: Record<string, string> = {
  '15m': 'every 15 min', '30m': 'every 30 min', '1h': 'every hour', '6h': 'every 6 hours', '1d': 'every day', '1w': 'every week',
};
const everyLabel = (every: string) => EVERY_LABEL[every] ?? `every ${every}`;
const RUN_ICON: Record<string, string> = { done: '✅', failed: '❌', stopped: '⏹️', skipped: '⏭️', reminder: '🔔' };

/** Short local form, like "Mon 15 Dec 09:00". */
function when(iso: string) {
  const d = new Date(iso);
  return `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

/** What a `datetime-local` input wants: the local time, to the minute. */
function inputTime(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

const nextFullHour = () => {
  const d = new Date();
  d.setHours(d.getHours() + 1, 0, 0, 0);
  return d;
};

const num = (t: Task) => {
  const n = parseInt(t.id, 10);
  return Number.isFinite(n) ? `#${n}` : '';
};

/** Plain words match title, text and id; `#label` and `@assignee` narrow it down. */
function matcher(q: string) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return () => true;
  return (t: Task) => words.every((w) => {
    if (w.startsWith('#') && w.length > 1) return t.labels.some((l) => l.toLowerCase().includes(w.slice(1)));
    if (w.startsWith('@') && w.length > 1) return (t.assignee ?? '').toLowerCase().includes(w.slice(1));
    return t.title.toLowerCase().includes(w) || t.body.toLowerCase().includes(w) || t.id.toLowerCase().includes(w) || num(t) === w
      || (t.comments ?? []).some((c) => c.text.toLowerCase().includes(w) || c.author.toLowerCase().includes(w));
  });
}

function sorter(sort: Sort) {
  switch (sort) {
    case 'priority': return (a: Task, b: Task) => PRIO_RANK[a.priority] - PRIO_RANK[b.priority] || a.order - b.order;
    case 'updated': return (a: Task, b: Task) => b.updated.localeCompare(a.updated);
    case 'created': return (a: Task, b: Task) => b.created.localeCompare(a.created);
    case 'title': return (a: Task, b: Task) => a.title.localeCompare(b.title);
    default: return (a: Task, b: Task) => a.order - b.order || a.id.localeCompare(b.id);
  }
}

type View =
  | { kind: 'board'; buildingId: string }
  | { kind: 'edit'; buildingId: string; task?: Task; status?: string }
  | { kind: 'columns'; buildingId: string }
  | { kind: 'town' };

/**
 * Kanban boards: one per house (its folder's `.codetown/`), plus the town square's notice
 * board, which looks across every project. Everything is saved through the server, which
 * writes the same markdown files villagers read and edit.
 */
export class Boards {
  private view?: View;
  private q = '';
  private townQ = '';
  /** Opened from the town board: show a way back. */
  private fromTown = false;
  onToast?: (text: string, level?: 'info' | 'error') => void;
  /** Redraws the open editor's comment thread (set while a task is open). */
  private liveComments?: (buildingId: string) => void;

  /** Opens a card's past run (its Claude session) so it can be read and continued. */
  onOpenRun?: (b: Building, sessionId: string, title: string) => void;

  constructor(private panel: Panel, private store: Store, private net: Net, private saves: Saves) {}

  get isOpen() {
    return this.panel.isOpen && this.panel.kind === 'board';
  }

  openBoard(b: Building, fromTown = false) {
    this.fromTown = fromTown;
    this.q = '';
    this.show({ kind: 'board', buildingId: b.id });
  }

  openTown() {
    this.fromTown = false;
    this.show({ kind: 'town' });
  }

  /** A board changed on the server: redraw unless someone is mid-edit. */
  refresh(buildingId?: string) {
    if (this.isOpen && this.view?.kind === 'edit') this.liveComments?.(buildingId ?? this.view.buildingId);
    if (!this.isOpen || !this.view || this.view.kind === 'edit' || this.view.kind === 'columns') return;
    if (this.view.kind === 'board' && buildingId && this.view.buildingId !== buildingId) return;
    this.show(this.view, true);
  }

  close() {
    this.panel.close();
  }

  private building(id: string): Building | undefined {
    return this.store.world?.properties.flatMap((p) => p.buildings).find((b) => b.id === id);
  }

  private board(id: string): Board {
    return this.store.boards?.get(id) ?? { buildingId: id, dir: '', columns: [], tasks: [] };
  }

  private columnsOf(board: Board) {
    if (board.columns.length) return board.columns;
    // A folder without a board yet: what the server will create on the first save.
    return [
      { id: 'draft', name: 'Draft' }, { id: 'backlog', name: 'Backlog' }, { id: 'todo', name: 'To do' },
      { id: 'doing', name: 'Doing' }, { id: 'done', name: 'Done' }, { id: 'deployed', name: 'Deployed' },
    ];
  }

  private show(view: View, keepScroll = false) {
    const prevBody = this.panel.bodyEl();
    const scroll = keepScroll ? { top: prevBody?.scrollTop ?? 0, lanes: (prevBody?.querySelector('.kb-lanes') as HTMLElement | null)?.scrollLeft ?? 0 } : undefined;
    const active = document.activeElement as HTMLInputElement | null;
    const refocus = keepScroll && active?.classList.contains('kb-search') ? { start: active.selectionStart, end: active.selectionEnd } : undefined;
    this.view = view;
    this.liveComments = undefined;
    const { title, subtitle, body, headButtons } = this.render(view);
    const el = this.panel.open({
      title, subtitle, body, headButtons, color: COLOR, kind: 'board', wide: true,
      onClose: () => {
        if (this.view === view) this.view = undefined;
      },
    });
    if (scroll) {
      el.scrollTop = scroll.top;
      const lanes = el.querySelector('.kb-lanes') as HTMLElement | null;
      if (lanes) lanes.scrollLeft = scroll.lanes;
    }
    const search = el.querySelector('.kb-search') as HTMLInputElement | null;
    if (refocus && search) {
      search.focus();
      search.setSelectionRange(refocus.start, refocus.end);
    }
    if (view.kind === 'edit') (el.querySelector('.kb-title-input') as HTMLInputElement | null)?.focus();
  }

  private render(view: View): { title: string; subtitle?: string; body: HTMLElement; headButtons?: HTMLElement[] } {
    if (!this.store.boards) {
      return {
        title: '📋 Task boards',
        body: h('div', { class: 'kb-empty' },
          h('p', {}, 'The island server is older than the task boards.'),
          h('p', {}, 'Restart it (Ctrl+C, then npm start) to turn them on. That stops the running villager sessions, so pick your moment.')),
      };
    }
    if (view.kind === 'town') return this.renderTown();
    const b = this.building(view.buildingId);
    const name = b?.name.split('/').pop() ?? view.buildingId;
    if (view.kind === 'edit') return { title: view.task ? `📝 ${name} ${num(view.task)}` : `✨ New task · ${name}`, body: this.renderEditor(view) };
    if (view.kind === 'columns') return { title: `🧱 Columns · ${name}`, body: this.renderColumns(view.buildingId) };
    return this.renderBoard(view.buildingId, name);
  }

  // --- one house's board ---------------------------------------------------------------

  private renderBoard(buildingId: string, name: string) {
    const board = this.board(buildingId);
    const prefs = loadPrefs(buildingId);
    const columns = this.columnsOf(board);
    const known = new Set(columns.map((c) => c.id));
    const match = matcher(this.q);
    const visible = board.tasks.filter((t) => match(t) && (!prefs.prio || t.priority === prefs.prio));
    const lanes: (BoardColumn & { unsorted?: boolean })[] = [...columns];
    if (board.tasks.some((t) => !known.has(t.status))) lanes.push({ id: UNSORTED, name: 'Unsorted', unsorted: true });
    const laneOf = (t: Task) => (known.has(t.status) ? t.status : UNSORTED);

    const rerender = () => this.show({ kind: 'board', buildingId }, true);
    const setPrefs = (p: Partial<ViewPrefs>) => {
      savePrefs(buildingId, { ...prefs, ...p });
      rerender();
    };

    const search = h('input', { class: 'kb-search', type: 'search', placeholder: 'Search…  #label  @who', value: this.q }) as HTMLInputElement;
    search.addEventListener('input', () => {
      this.q = search.value;
      rerender();
    });
    const sort = h('select', { class: 'kb-select', title: 'Sort cards' }, ...SORTS.map((s) => h('option', { value: s.value }, `↕ ${s.label}`))) as HTMLSelectElement;
    sort.value = prefs.sort;
    sort.addEventListener('change', () => setPrefs({ sort: sort.value as Sort }));
    const prio = h('select', { class: 'kb-select', title: 'Only this priority' },
      h('option', { value: '' }, 'Any priority'), ...PRIORITIES.map((p) => h('option', { value: p }, `${PRIO_ICON[p]} ${p}`.trim()))) as HTMLSelectElement;
    prio.value = prefs.prio;
    prio.addEventListener('change', () => setPrefs({ prio: prio.value as Priority | '' }));
    const filtered = this.q.trim() || prefs.prio ? h('span', { class: 'kb-count' }, `${visible.length} of ${board.tasks.length}`) : null;
    const toolbar = h('div', { class: 'kb-toolbar' }, search, sort, prio, filtered, h('div', { class: 'spacer' }),
      h('span', { class: 'kb-where', title: board.dir || 'Created on the first save' }, '🔒 local only'));

    const lanesEl = h('div', { class: 'kb-lanes ui-scroll' });
    for (const col of lanes) {
      const all = board.tasks.filter((t) => laneOf(t) === col.id);
      const cards = visible.filter((t) => laneOf(t) === col.id).sort(sorter(prefs.sort));
      if (prefs.hidden.includes(col.id)) {
        const strip = h('button', { class: 'kb-strip', title: `Show ${col.name}` }, h('span', { class: 'n' }, String(all.length)), h('span', { class: 'name' }, col.name));
        strip.addEventListener('click', () => setPrefs({ hidden: prefs.hidden.filter((x) => x !== col.id) }));
        this.dropTarget(strip, buildingId, col.id, () => [], prefs.sort);
        lanesEl.append(strip);
        continue;
      }
      const hide = h('button', { class: 'kb-icon', title: 'Hide this column (just for you)' }, '👁');
      hide.addEventListener('click', () => setPrefs({ hidden: [...prefs.hidden, col.id] }));
      const add = h('button', { class: 'kb-icon', title: 'New task here' }, '＋');
      add.addEventListener('click', () => this.show({ kind: 'edit', buildingId, status: col.id }));
      const list = h('div', { class: 'kb-cards' });
      for (const t of cards) list.append(this.card(buildingId, t));
      if (!cards.length) list.append(h('div', { class: 'kb-none' }, all.length ? 'Nothing matches' : col.unsorted ? '' : 'Drop cards here'));
      const lane = h('div', { class: 'kb-lane' + (col.unsorted ? ' unsorted' : '') },
        h('div', { class: 'kb-lane-head' }, h('span', { class: 'name' }, col.name), h('span', { class: 'n' }, String(all.length)), h('div', { class: 'spacer' }),
          col.unsorted ? null : add, hide),
        col.unsorted ? h('div', { class: 'kb-note' }, 'Their status isn’t a column. Drag them somewhere.') : null,
        list);
      if (!col.unsorted) this.dropTarget(lane, buildingId, col.id, () => cards, prefs.sort);
      lanesEl.append(lane);
    }

    const body = h('div', { class: 'kb' }, toolbar, lanesEl);
    const btns: HTMLElement[] = [];
    if (this.fromTown) {
      const back = h('button', { class: 'head-btn', title: 'All projects' }, '← Town board');
      back.addEventListener('click', () => this.openTown());
      btns.push(back);
    }
    const cols = h('button', { class: 'head-btn', title: 'Add, rename, reorder or remove columns' }, '🧱 Columns');
    cols.addEventListener('click', () => this.show({ kind: 'columns', buildingId }));
    const add = h('button', { class: 'head-btn', title: 'New task' }, '＋ New task');
    add.addEventListener('click', () => this.show({ kind: 'edit', buildingId, status: columns[0]?.id }));
    btns.push(cols, add);
    const open = board.tasks.filter((t) => !['done', 'deployed'].includes(t.status)).length;
    return { title: `📋 ${name}`, subtitle: board.tasks.length ? `${board.tasks.length} tasks · ${open} open` : 'No tasks yet', body, headButtons: btns };
  }

  private card(buildingId: string, t: Task) {
    const labels = t.labels.length ? h('div', { class: 'kb-labels' }, ...t.labels.map((l) => {
      const chip = h('span', { class: 'kb-label', title: `Show #${l}` }, l);
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        this.q = `#${l}`;
        this.show({ kind: 'board', buildingId }, true);
      });
      return chip;
    })) : null;
    const el = h('div', { class: `kb-card prio-${t.priority}`, draggable: 'true', title: 'Click to open · drag to move' },
      h('div', { class: 'kb-card-title' }, PRIO_ICON[t.priority] ? h('span', { class: 'prio', title: t.priority }, PRIO_ICON[t.priority]) : null, t.title),
      this.scheduleBadges(buildingId, t),
      labels,
      h('div', { class: 'kb-card-foot' }, h('span', {}, num(t)), t.assignee ? h('span', { class: 'who' }, `@${t.assignee}`) : null, h('div', { class: 'spacer' }),
        t.comments?.length ? h('span', { title: `${t.comments.length} comment${t.comments.length === 1 ? '' : 's'}` }, `💬 ${t.comments.length}`) : null,
        h('span', {}, ago(t.updated))));
    el.dataset.id = t.id;
    el.addEventListener('click', () => this.show({ kind: 'edit', buildingId, task: t }));
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer?.setData('text/x-codetown-task', t.id);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => el.classList.remove('dragging'));
    return el;
  }

  /** The live state of a scheduled card, if it is due or being worked on right now. */
  private runOf(buildingId: string, taskId: string): RunInfo | undefined {
    return this.store.runs.find((r) => r.buildingId === buildingId && r.taskId === taskId);
  }

  private runText(r: RunInfo) {
    return r.state === 'queued' ? `⏳ ${r.why ?? 'waiting its turn'}` : r.state === 'running' ? '🏃 running' : '✋ waiting for you';
  }

  /** ⏰ next run (or what's wrong with the schedule), plus where a run stands right now. */
  private scheduleBadges(buildingId: string, t: Task) {
    const s = t.schedule;
    if (!s || s.trigger === 'todo') return null;
    const problem = scheduleProblem(s);
    const run = this.runOf(buildingId, t.id);
    const badge = problem
      ? h('span', { class: 'kb-sched warn', title: 'This schedule can’t fire yet' }, `⚠️ ${problem}`)
      : h('span', { class: 'kb-sched' + (s.enabled ? '' : ' off'), title: s.enabled ? 'Next run' : 'Switched off' },
        `⏰ ${when(s.at!)}${s.trigger === 'repeat' && s.every ? ` · ${everyLabel(s.every)}` : ''}`);
    return h('div', { class: 'kb-sched-row' }, badge, run ? h('span', { class: 'kb-sched live' }, this.runText(run)) : null);
  }

  /** Dropping a card on a lane moves it there; in "my order" the drop position sets its order. */
  private dropTarget(el: HTMLElement, buildingId: string, status: string, shown: () => Task[], sort: Sort) {
    let marker: HTMLElement | undefined;
    const clear = () => {
      el.classList.remove('drop');
      marker?.remove();
      marker = undefined;
    };
    const indexAt = (y: number) => {
      const cards = [...el.querySelectorAll<HTMLElement>('.kb-card:not(.dragging)')];
      const i = cards.findIndex((c) => {
        const r = c.getBoundingClientRect();
        return y < r.top + r.height / 2;
      });
      return { cards, i: i < 0 ? cards.length : i };
    };
    el.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes('text/x-codetown-task')) return;
      e.preventDefault();
      el.classList.add('drop');
      if (sort !== 'manual') return;
      const { cards, i } = indexAt(e.clientY);
      marker ??= h('div', { class: 'kb-marker' });
      const list = el.querySelector('.kb-cards');
      if (!list) return;
      if (i < cards.length) cards[i].before(marker);
      else list.append(marker);
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget as Node)) clear();
    });
    el.addEventListener('drop', (e) => {
      const id = e.dataTransfer?.getData('text/x-codetown-task');
      const y = e.clientY;
      const at = indexAt(y);
      clear();
      if (!id) return;
      e.preventDefault();
      const board = this.board(buildingId);
      const task = board.tasks.find((t) => t.id === id);
      if (!task) return;
      let order = task.order;
      if (sort === 'manual') {
        const others = shown().filter((t) => t.id !== id);
        const ids = at.cards.map((c) => c.dataset.id);
        const before = others.find((t) => t.id === ids[at.i - 1]);
        const after = others.find((t) => t.id === ids[at.i]);
        order = before && after ? (before.order + after.order) / 2 : before ? before.order + 1 : after ? after.order - 1 : 1;
        order = Math.round(order * 1000) / 1000;
      }
      if (task.status === status && order === task.order) return;
      // Move it right away; the server's copy follows a moment later.
      Object.assign(task, { status, order });
      this.show({ kind: 'board', buildingId }, true);
      this.net.saveTask(buildingId, { id, title: task.title, status, order }).catch((err) => this.onToast?.(`📋 ${(err as Error).message}`, 'error'));
    });
  }

  // --- editing a task -----------------------------------------------------------------

  private renderEditor(view: Extract<View, { kind: 'edit' }>) {
    const { buildingId, task } = view;
    const board = this.board(buildingId);
    const columns = this.columnsOf(board);
    const back = () => this.show({ kind: 'board', buildingId }, true);

    const title = h('input', { class: 'kb-title-input', placeholder: 'What needs doing?', value: task?.title ?? '' }) as HTMLInputElement;
    const status = h('select', { class: 'kb-select' }, ...columns.map((c) => h('option', { value: c.id }, c.name))) as HTMLSelectElement;
    if (task && !columns.some((c) => c.id === task.status)) status.prepend(h('option', { value: task.status }, `${task.status} (not a column)`));
    status.value = task?.status ?? view.status ?? columns[0]?.id ?? '';
    const prio = h('select', { class: 'kb-select' }, ...PRIORITIES.map((p) => h('option', { value: p }, `${PRIO_ICON[p]} ${p}`.trim()))) as HTMLSelectElement;
    prio.value = task?.priority ?? 'none';
    const labels = h('input', { placeholder: 'ui, kart, bug', value: task?.labels.join(', ') ?? '' }) as HTMLInputElement;
    const who = h('input', { placeholder: 'Anyone', value: task?.assignee ?? '', list: 'kb-people' }) as HTMLInputElement;
    const people = new Set<string>(['me']);
    for (const p of this.store.world?.properties ?? []) for (const b of p.buildings) for (const r of b.residents) people.add(r.name);
    for (const b of this.store.boards?.values() ?? []) for (const t of b.tasks) if (t.assignee) people.add(t.assignee);
    const datalist = h('datalist', { id: 'kb-people' }, ...[...people].map((n) => h('option', { value: n })));
    const desc = h('textarea', { class: 'kb-desc', placeholder: 'Details, links, acceptance criteria… (markdown)', rows: '12' }) as HTMLTextAreaElement;
    desc.value = task?.body ?? '';
    const preview = h('div', { class: 'kb-preview md' });
    const tabs = h('div', { class: 'row' });
    const write = h('button', { class: 'chip on', type: 'button' }, 'Write');
    const look = h('button', { class: 'chip', type: 'button' }, 'Preview');
    write.addEventListener('click', () => {
      write.classList.add('on');
      look.classList.remove('on');
      desc.style.display = '';
      preview.style.display = 'none';
    });
    look.addEventListener('click', () => {
      look.classList.add('on');
      write.classList.remove('on');
      preview.innerHTML = '';
      preview.append(mdElement(desc.value || '_Nothing written yet._'));
      desc.style.display = 'none';
      preview.style.display = '';
    });
    preview.style.display = 'none';
    tabs.append(write, look);

    const sched = this.scheduleFields(buildingId, task, who);

    const save = h('button', { class: 'btn primary' }, task ? 'Save' : 'Create task');
    const cancel = h('button', { class: 'btn' }, 'Cancel');
    cancel.addEventListener('click', back);
    const submit = async () => {
      if (!title.value.trim()) {
        title.focus();
        return;
      }
      const plan = sched.get();
      if (plan.error) {
        this.onToast?.(`📋 ${plan.error}`, 'error');
        return;
      }
      save.setAttribute('disabled', '');
      try {
        await this.net.saveTask(buildingId, {
          id: task?.id, title: title.value, status: status.value, priority: prio.value as Priority,
          labels: labels.value.split(',').map((s) => s.trim()).filter(Boolean), assignee: who.value.trim(), body: desc.value,
          ...plan.fields,
        });
        back();
      } catch (err) {
        save.removeAttribute('disabled');
        this.onToast?.(`📋 ${(err as Error).message}`, 'error');
      }
    };
    save.addEventListener('click', () => void submit());
    title.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void submit();
    });
    desc.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void submit();
    });
    const foot = h('div', { class: 'row end' });
    if (task) {
      let armed = false;
      const del = h('button', { class: 'btn danger' }, '🗑 Delete');
      del.addEventListener('click', () => {
        if (!armed) {
          armed = true;
          del.textContent = 'Really delete?';
          return;
        }
        this.net.send({ t: 'task.delete', buildingId, id: task.id });
        back();
      });
      foot.append(del, h('div', { class: 'spacer' }));
    }
    foot.append(cancel, save);
    const meta = task ? h('div', { class: 'kb-meta' }, `${task.id}.md · created ${ago(task.created)} · updated ${ago(task.updated)}`) : null;
    const labelled = (label: string, el: HTMLElement) => h('label', { class: 'kb-field' }, h('span', {}, label), el);
    return h('div', { class: 'kb-editor' },
      title,
      h('div', { class: 'kb-fields' }, labelled('Column', status), labelled('Priority', prio), labelled('Labels', labels), labelled('Assignee', who), datalist),
      tabs, desc, preview, sched.el, meta, foot,
      task ? this.renderComments(buildingId, task.id) : null);
  }

  /**
   * The Todo / Once / Repeat picker and, for the last two, the schedule's settings. `get()` says what to
   * add to the save: the schedule and wakeup text, or an error to show instead.
   */
  private scheduleFields(buildingId: string, task: Task | undefined, who: HTMLInputElement) {
    const old = task?.schedule;
    let kind: Trigger = old?.trigger ?? 'todo';
    const kinds: { value: Trigger; label: string }[] = [{ value: 'todo', label: '📋 Todo' }, { value: 'once', label: '⏰ Once' }, { value: 'repeat', label: '🔁 Repeat' }];
    const chips = kinds.map((k) => {
      const chip = h('button', { class: 'chip' + (k.value === kind ? ' on' : ''), type: 'button' }, k.label);
      chip.addEventListener('click', () => {
        kind = k.value;
        chips.forEach((c, i) => c.classList.toggle('on', kinds[i].value === kind));
        sync();
      });
      return chip;
    });

    const on = h('input', { type: 'checkbox' }) as HTMLInputElement;
    on.checked = old?.enabled ?? true;
    const at = h('input', { type: 'datetime-local' }) as HTMLInputElement;
    const oldAt = old?.at ? new Date(old.at) : undefined;
    at.value = inputTime(oldAt && !Number.isNaN(oldAt.getTime()) ? oldAt : nextFullHour());
    const every = h('select', { class: 'kb-select' }) as HTMLSelectElement;
    const everyChoices = old?.every && !EVERY_CHOICES.includes(old.every) ? [...EVERY_CHOICES, old.every] : EVERY_CHOICES;
    for (const e of everyChoices) every.append(h('option', { value: e }, everyLabel(e)));
    every.value = old?.every ?? '1d';
    const choice = (list: { value: string; label: string }[], cur: string) => {
      const sel = h('select', { class: 'kb-select' }) as HTMLSelectElement;
      const opts = list.filter((o) => o.value);
      if (!opts.some((o) => o.value === cur)) opts.push({ value: cur, label: cur });
      for (const o of opts) sel.append(h('option', { value: o.value }, o.label));
      sel.value = cur;
      return sel;
    };
    const model = choice(MODEL_CHOICES, old?.model ?? SCHEDULE_DEFAULTS.model);
    const effort = choice(EFFORT_CHOICES, old?.effort ?? SCHEDULE_DEFAULTS.effort);
    const wake = h('textarea', { class: 'kb-desc kb-wakeup', placeholder: 'What should they do when it fires?', rows: '4' }) as HTMLTextAreaElement;
    wake.value = task?.wakeup ?? '';

    const labelled = (label: string, el: HTMLElement, cls = 'kb-field') => h('label', { class: cls }, h('span', {}, label), el);
    const everyField = labelled('How often', every);
    const hint = h('div', { class: 'kb-note' });
    const residents = new Set((this.building(buildingId)?.residents ?? []).map((r) => r.name.toLowerCase()));
    const sync = () => {
      box.style.display = kind === 'todo' ? 'none' : '';
      everyField.style.display = kind === 'repeat' ? '' : 'none';
      const name = who.value.trim();
      hint.textContent = residents.has(name.toLowerCase())
        ? `🌅 ${name} wakes up in a fresh session and does this, then leaves the result as a comment.`
        : '🔔 Only a reminder for you: no villager of this house is assigned, so nobody wakes up.';
    };
    who.addEventListener('input', sync);

    const box = h('div', { class: 'kb-sched-box' },
      h('div', { class: 'kb-fields' },
        labelled('Switch', h('span', { class: 'kb-show' }, on, 'On'), 'kb-field'),
        labelled('Date and time', at), everyField, labelled('Model', model), labelled('Effort', effort)),
      h('div', { class: 'kb-note' }, 'Levels a model doesn’t support are lowered automatically.'),
      labelled('Wakeup instructions', wake),
      hint);
    const el = h('div', { class: 'kb-sched-edit' }, h('div', { class: 'row' }, h('span', { class: 'kb-count' }, 'When'), ...chips), box);
    sync();

    const get = (): { fields?: { schedule?: TaskSchedule; wakeup?: string }; error?: string } => {
      if (kind === 'todo') return { fields: old ? { schedule: { ...old, trigger: 'todo' } } : {} };
      const time = new Date(at.value);
      if (on.checked && (!at.value || Number.isNaN(time.getTime()))) return { error: 'Pick a date and time for this card, or switch it off.' };
      const schedule: TaskSchedule = {
        trigger: kind, enabled: on.checked, model: model.value, effort: effort.value,
        at: at.value && !Number.isNaN(time.getTime()) ? localIso(time) : undefined,
        every: kind === 'repeat' ? every.value : undefined,
      };
      return { fields: { schedule, wakeup: wake.value } };
    };
    return { el, get };
  }

  /** The comment thread under a task: everyone's notes, oldest first, plus a box to add one. */
  private renderComments(buildingId: string, taskId: string) {
    const list = h('div', { class: 'kb-comments' });
    const heading = h('div', { class: 'kb-comments-head' });
    let shown = '';
    const draw = (force = false) => {
      const task = this.board(buildingId).tasks.find((t) => t.id === taskId);
      const comments = task?.comments ?? [];
      const sig = JSON.stringify(comments);
      if (!force && sig === shown) return;
      shown = sig;
      heading.textContent = `💬 Comments${comments.length ? ` (${comments.length})` : ''}`;
      list.innerHTML = '';
      if (!comments.length) list.append(h('div', { class: 'kb-note' }, 'No comments yet. Leave notes and progress updates here; villagers can read and add them too.'));
      comments.forEach((c, i) => {
        let armed = false;
        const del = h('button', { class: 'kb-icon', title: 'Delete this comment' }, '🗑');
        del.addEventListener('click', () => {
          if (!armed) {
            armed = true;
            del.textContent = 'Delete?';
            return;
          }
          this.net.send({ t: 'task.uncomment', buildingId, id: taskId, index: i, at: c.at });
        });
        if (c.run) {
          list.append(this.runComment(buildingId, task?.title ?? '', c, del));
          return;
        }
        list.append(h('div', { class: 'kb-comment' },
          h('div', { class: 'kb-comment-head' }, h('span', { class: 'who' }, c.author), h('span', { class: 'when', title: c.at }, ago(c.at)), h('div', { class: 'spacer' }), del),
          mdElement(c.text)));
      });
    };
    this.liveComments = (id) => {
      if (id === buildingId) draw();
    };
    draw(true);

    const me = h('input', { class: 'kb-me', placeholder: 'Your name', value: localStorage.getItem('codetown.board.me') ?? 'me', maxlength: '60', title: 'Shown as the author' }) as HTMLInputElement;
    me.addEventListener('change', () => localStorage.setItem('codetown.board.me', me.value.trim() || 'me'));
    const text = h('textarea', { class: 'kb-desc kb-comment-box', placeholder: 'Add a comment… (markdown, Ctrl+Enter to send)', rows: '3' }) as HTMLTextAreaElement;
    const send = h('button', { class: 'btn small primary' }, 'Comment');
    const post = async () => {
      if (!text.value.trim()) {
        text.focus();
        return;
      }
      send.setAttribute('disabled', '');
      try {
        await this.net.commentTask(buildingId, taskId, me.value.trim() || 'me', text.value);
        text.value = '';
        draw();
      } catch (err) {
        this.onToast?.(`📋 ${(err as Error).message}`, 'error');
      } finally {
        send.removeAttribute('disabled');
      }
    };
    send.addEventListener('click', () => void post());
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void post();
      }
    });
    return h('div', { class: 'kb-thread' }, heading, list, text, h('div', { class: 'row' }, h('span', { class: 'kb-count' }, 'as'), me, h('div', { class: 'spacer' }), send));
  }

  /** A scheduled run's comment: outcome icon, a few lines of the result, and the run's conversation. */
  private runComment(buildingId: string, taskTitle: string, c: TaskComment, del: HTMLElement) {
    const body = h('div', { class: 'kb-run-body clamped' }, mdElement(c.text));
    const long = c.text.length > 240 || c.text.split('\n').length > 4;
    const more = h('button', { class: 'kb-link' }, 'Show more');
    more.addEventListener('click', () => {
      const open = body.classList.toggle('clamped') === false;
      more.textContent = open ? 'Show less' : 'Show more';
    });
    const b = this.building(buildingId);
    const session = c.session;
    const openRun = session && b ? h('button', { class: 'btn small', title: 'Read this run’s conversation, and carry on with it if you like' }, '💬 open this run') : null;
    openRun?.addEventListener('click', () => this.onOpenRun?.(b!, session!, `${taskTitle} · ${ago(c.at)}`));
    return h('div', { class: `kb-comment kb-run ${c.run}` },
      h('div', { class: 'kb-comment-head' }, h('span', { title: c.run }, RUN_ICON[c.run!] ?? '⏰'), h('span', { class: 'who' }, c.author),
        h('span', { class: 'when', title: c.at }, ago(c.at)), h('div', { class: 'spacer' }), openRun, del),
      body, long ? more : null);
  }

  // --- managing columns ---------------------------------------------------------------

  private renderColumns(buildingId: string) {
    const board = this.board(buildingId);
    const prefs = loadPrefs(buildingId);
    const rows = this.columnsOf(board).map((c) => ({ ...c, isNew: false, removed: false, moveTo: '' }));
    const hidden = new Set(prefs.hidden);
    const count = (id: string) => board.tasks.filter((t) => t.status === id).length;
    const list = h('div', { class: 'kb-cols' });
    const draw = () => {
      list.innerHTML = '';
      const live = rows.filter((r) => !r.removed);
      rows.forEach((r, i) => {
        if (r.removed && r.isNew) return;
        const name = h('input', { value: r.name, maxlength: '40' }) as HTMLInputElement;
        name.addEventListener('input', () => (r.name = name.value));
        const up = h('button', { class: 'kb-icon', title: 'Move left' }, '◀');
        const down = h('button', { class: 'kb-icon', title: 'Move right' }, '▶');
        up.addEventListener('click', () => {
          if (i > 0) [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]];
          draw();
        });
        down.addEventListener('click', () => {
          if (i < rows.length - 1) [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]];
          draw();
        });
        const show = h('input', { type: 'checkbox', title: 'Shown on your board' }) as HTMLInputElement;
        show.checked = !hidden.has(r.id);
        show.addEventListener('change', () => (show.checked ? hidden.delete(r.id) : hidden.add(r.id)));
        const del = h('button', { class: 'kb-icon', title: r.removed ? 'Keep this column' : 'Remove this column' }, r.removed ? '↩' : '🗑');
        del.addEventListener('click', () => {
          r.removed = !r.removed;
          draw();
        });
        const n = count(r.id);
        const row = h('div', { class: 'kb-col-row' + (r.removed ? ' removed' : '') }, up, down, name,
          h('span', { class: 'kb-count' }, `${n} task${n === 1 ? '' : 's'}`),
          h('label', { class: 'kb-show' }, show, 'show'), del);
        if (r.removed) {
          name.disabled = true;
          if (n) {
            const to = h('select', { class: 'kb-select' }, ...live.map((o) => h('option', { value: o.id }, `Move them to ${o.name}`))) as HTMLSelectElement;
            if (!live.some((o) => o.id === r.moveTo)) r.moveTo = live[0]?.id ?? '';
            to.value = r.moveTo;
            to.addEventListener('change', () => (r.moveTo = to.value));
            row.append(to);
          }
        }
        list.append(row);
      });
    };
    draw();
    const newName = h('input', { placeholder: 'New column name', maxlength: '40' }) as HTMLInputElement;
    const addBtn = h('button', { class: 'btn small' }, '＋ Add column');
    const addCol = () => {
      const name = newName.value.trim();
      if (!name) return;
      let id = columnId(name);
      for (let k = 2; rows.some((r) => r.id === id); k++) id = `${columnId(name).slice(0, 36)}-${k}`;
      rows.push({ id, name, isNew: true, removed: false, moveTo: '' });
      newName.value = '';
      draw();
      newName.focus();
    };
    addBtn.addEventListener('click', addCol);
    newName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addCol();
    });
    const save = h('button', { class: 'btn primary' }, 'Save columns');
    const cancel = h('button', { class: 'btn' }, 'Cancel');
    cancel.addEventListener('click', () => this.show({ kind: 'board', buildingId }, true));
    save.addEventListener('click', async () => {
      const keep = rows.filter((r) => !r.removed && r.name.trim());
      if (!keep.length) {
        this.onToast?.('📋 A board needs at least one column.', 'error');
        return;
      }
      const moves: Record<string, string> = {};
      for (const r of rows) if (r.removed && !r.isNew && r.moveTo) moves[r.id] = r.moveTo;
      save.setAttribute('disabled', '');
      try {
        await this.net.setColumns(buildingId, keep.map((r) => ({ id: r.id, name: r.name.trim() })), moves);
        savePrefs(buildingId, { ...prefs, hidden: [...hidden].filter((id) => keep.some((r) => r.id === id)) });
        this.show({ kind: 'board', buildingId }, true);
      } catch (err) {
        save.removeAttribute('disabled');
        this.onToast?.(`📋 ${(err as Error).message}`, 'error');
      }
    });
    return h('div', { class: 'kb-editor' },
      h('p', { class: 'kb-note' }, 'Columns are shared with everyone who works on this folder (they live in board.json). Hiding a column only affects your own view.'),
      list,
      h('div', { class: 'row' }, newName, addBtn),
      h('div', { class: 'row end' }, cancel, save));
  }

  // --- the town square's notice board --------------------------------------------------

  /** The master switch for scheduled cards, then what's running now and the next few to fire. */
  private comingUp(rows: { board: Board; b: Building }[]) {
    const on = this.saves.local<boolean>(SCHEDULE_SWITCH_KEY) === true;
    const sw = h('button', { class: 'kb-switch' + (on ? ' on' : ''), title: 'Cards fire on their own only while this is on' }, `⏰ Scheduled runs: ${on ? 'on' : 'off'}`);
    sw.addEventListener('click', () => {
      this.saves.set(SCHEDULE_SWITCH_KEY, !on);
      this.show({ kind: 'town' }, true);
    });
    const open = (b: Building, t: Task) => {
      this.fromTown = true;
      this.show({ kind: 'edit', buildingId: b.id, task: t });
    };
    const item = (b: Building, t: Task, lead: string, extra?: string) => {
      const row = h('button', { class: 'kb-town-task' }, h('span', { class: 'kb-pill' }, lead), h('span', { class: 't' }, t.title),
        h('span', { class: 'who' }, `🏡 ${b.name.split('/').pop()}`), t.assignee ? h('span', { class: 'who' }, `@${t.assignee}`) : null, extra ? h('span', {}, extra) : null);
      row.addEventListener('click', () => open(b, t));
      return row;
    };
    const find = (buildingId: string, taskId: string) => {
      const r = rows.find((x) => x.b.id === buildingId);
      const t = r?.board.tasks.find((x) => x.id === taskId);
      return r && t ? { b: r.b, t } : undefined;
    };
    const items: HTMLElement[] = [];
    for (const r of this.store.runs) {
      const f = find(r.buildingId, r.taskId);
      if (f) items.push(item(f.b, f.t, this.runText(r)));
    }
    const upcoming = rows
      .flatMap(({ board, b }) => board.tasks.filter((t) => isArmed(t.schedule)).map((t) => ({ b, t, at: new Date(t.schedule!.at!) })))
      .filter((u) => !this.runOf(u.b.id, u.t.id))
      .sort((x, y) => x.at.getTime() - y.at.getTime())
      .slice(0, 5);
    for (const u of upcoming) items.push(item(u.b, u.t, `⏰ ${when(u.t.schedule!.at!)}`));
    return h('div', { class: 'kb-town-row' }, h('div', { class: 'row' }, h('span', { class: 'kb-town-head' }, h('span', { class: 'name' }, 'Coming up')), h('div', { class: 'spacer' }), sw),
      on ? null : h('div', { class: 'kb-note' }, 'Switched off: no card will wake anyone or remind you until you turn it on.'),
      items.length ? h('div', { class: 'kb-town-tasks' }, ...items) : h('div', { class: 'kb-note' }, 'Nothing is scheduled. Open a card and pick Once or Repeat.'));
  }

  private renderTown() {
    const all = [...(this.store.boards?.values() ?? [])];
    const rows = all
      .map((board) => ({ board, b: this.building(board.buildingId) }))
      .filter((r): r is { board: Board; b: Building } => Boolean(r.b))
      .sort((x, y) => x.b.id.localeCompare(y.b.id));
    const search = h('input', { class: 'kb-search', type: 'search', placeholder: 'Search every project…  #label  @who', value: this.townQ }) as HTMLInputElement;
    search.addEventListener('input', () => {
      this.townQ = search.value;
      this.show({ kind: 'town' }, true);
    });
    const body = h('div', { class: 'kb' }, h('div', { class: 'kb-toolbar' }, search));
    const list = h('div', { class: 'kb-town ui-scroll' });
    body.append(list);
    if (!this.townQ.trim()) {
      const soon = this.comingUp(rows);
      if (soon) list.append(soon);
    }
    const match = matcher(this.townQ);
    const searching = Boolean(this.townQ.trim());
    let total = 0;
    let empty = 0;
    for (const { board, b } of rows) {
      const tasks = board.tasks.filter(match);
      if (!board.tasks.length) {
        empty++;
        continue;
      }
      if (searching && !tasks.length) continue;
      total += tasks.length;
      const cols = this.columnsOf(board);
      const known = new Set(cols.map((c) => c.id));
      const counts = h('div', { class: 'kb-counts' }, ...cols.map((c) => {
        const n = tasks.filter((t) => t.status === c.id).length;
        return h('span', { class: 'kb-pill' + (n ? '' : ' zero') }, `${c.name} ${n}`);
      }));
      const odd = tasks.filter((t) => !known.has(t.status)).length;
      if (odd) counts.append(h('span', { class: 'kb-pill' }, `Unsorted ${odd}`));
      // Searching shows the matches; otherwise what's in progress right now.
      const doing = cols.find((c) => c.id === 'doing')?.id;
      const show = (searching ? tasks : tasks.filter((t) => t.status === doing)).sort(sorter('priority')).slice(0, searching ? 30 : 6);
      const items = h('div', { class: 'kb-town-tasks' }, ...show.map((t) => {
        const col = cols.find((c) => c.id === t.status)?.name ?? t.status;
        const row = h('button', { class: 'kb-town-task' },
          h('span', { class: 'kb-pill' }, col), PRIO_ICON[t.priority] ? h('span', {}, PRIO_ICON[t.priority]) : null,
          h('span', { class: 't' }, t.title), t.assignee ? h('span', { class: 'who' }, `@${t.assignee}`) : null);
        row.addEventListener('click', () => {
          this.fromTown = true;
          this.show({ kind: 'edit', buildingId: b.id, task: t });
        });
        return row;
      }));
      const head = h('button', { class: 'kb-town-head', title: 'Open this board' }, h('span', { class: 'name' }, `🏡 ${b.name}`), h('div', { class: 'spacer' }), h('span', { class: 'kb-count' }, 'open board →'));
      head.addEventListener('click', () => this.openBoard(b, true));
      list.append(h('div', { class: 'kb-town-row' }, head, counts, show.length ? items : null));
    }
    if (!list.childElementCount) {
      list.append(h('div', { class: 'kb-empty' }, searching ? 'Nothing on any board matches that.'
        : 'No project has tasks yet. Walk up to the corkboard in any yard (or press B there) to start one.'));
    }
    if (empty && !searching) list.append(h('div', { class: 'kb-note' }, `${empty} other house${empty === 1 ? ' has an empty board' : 's have empty boards'}.`));
    const n = rows.reduce((s, r) => s + r.board.tasks.length, 0);
    return { title: '📋 Town notice board', subtitle: searching ? `${total} matching tasks` : `${n} tasks across ${rows.length - empty} projects`, body };
  }
}
