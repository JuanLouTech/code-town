import {
  defaultAuthor, NUDGE_PREFIX, PLAYER_ID, TOWN_ID, type Participant, type ThreadInfo, type TranscriptEntry,
} from '../../../shared/protocol.ts';
import { mdElement } from './markdown.ts';
import { h } from './panel.ts';

const TOOL_ICON: Record<string, string> = {
  Read: '📖', Edit: '✏️', MultiEdit: '✏️', Write: '📝', Bash: '💻', Grep: '🔎', Glob: '🗂️', WebFetch: '🌐', WebSearch: '🌐',
  Agent: '🧙', Task: '🧙', TodoWrite: '✅', Skill: '🎒', AskUserQuestion: '❓', ExitPlanMode: '🗺️',
};

export const PLAYER: Participant = { id: PLAYER_ID, kind: 'player', name: 'You' };
export const TOWN: Participant = { id: TOWN_ID, kind: 'town', name: 'The town', icon: '📯', color: '#a66f10' };

/** The player and one villager (plus the town, which may nudge them). Old history passes just a name. */
export function directThread(id: string, villager: Omit<Participant, 'kind' | 'id'> & { id?: string }): ThreadInfo {
  return { id, kind: 'direct', participants: [PLAYER, { ...villager, id: villager.id ?? 'villager', kind: 'villager' }, TOWN] };
}

const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function dayLabel(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const days = Math.round((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days > 1 && days < 7) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

/**
 * Renders a thread like a chat app: your messages on the right, everyone else's on the left with
 * their name on the first of a run, a time on each bubble and a separator when the day changes.
 * Runs of tool calls fold into collapsible "steps"; harness lines (system/result/error) sit centred.
 */
export class TranscriptView {
  el = h('div', { class: 'transcript' });
  private steps?: { details: HTMLDetailsElement; list: HTMLUListElement; count: number; summary: HTMLElement };
  private lastAuthor?: string;
  private lastDay?: string;
  private byId: Map<string, Participant>;
  private villager?: Participant;

  constructor(readonly thread: ThreadInfo, private scroller?: () => HTMLElement | null) {
    this.byId = new Map(thread.participants.map((p) => [p.id, p]));
    const villagers = thread.participants.filter((p) => p.kind === 'villager');
    if (villagers.length === 1) this.villager = villagers[0];
  }

  set(entries: TranscriptEntry[]) {
    this.el.innerHTML = '';
    this.steps = undefined;
    this.lastAuthor = undefined;
    this.lastDay = undefined;
    this.append(entries);
  }

  append(entries: TranscriptEntry[]) {
    const sc = this.scroller?.();
    const atBottom = !sc || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
    for (const e of entries) this.add(e);
    if (sc && atBottom) requestAnimationFrame(() => (sc.scrollTop = sc.scrollHeight));
  }

  /** Who said it: the entry's own author if we know them, else whoever its kind implies. */
  private authorOf(e: TranscriptEntry): Participant | undefined {
    return (e.author && this.byId.get(e.author)) || this.byId.get(defaultAuthor(e.kind, this.villager?.id) ?? '');
  }

  private dayBreak(ts: number) {
    if (!ts) return;
    const day = new Date(ts).toDateString();
    if (day === this.lastDay) return;
    this.lastDay = day;
    this.steps = undefined;
    this.lastAuthor = undefined;
    this.el.append(h('div', { class: 'day' }, dayLabel(ts)));
  }

  private who(p: Participant, label = p.name) {
    const el = h('div', { class: 'who' }, `${p.icon ? p.icon + ' ' : ''}${label}`);
    if (p.color) el.style.setProperty('--c', p.color);
    return el;
  }

  private stamp(m: HTMLElement, ts: number) {
    if (ts) m.append(h('div', { class: 'time' }, time(ts)));
  }

  private add(e: TranscriptEntry) {
    this.dayBreak(e.ts);
    if (e.kind === 'tool') {
      if (!this.steps) {
        const details = h('details', { class: 'steps' }) as HTMLDetailsElement;
        const summary = h('summary');
        const list = h('ul');
        details.append(summary, list);
        this.el.append(details);
        this.steps = { details, list, count: 0, summary };
      }
      const s = this.steps;
      s.count++;
      const icon = e.agentId ? '🧙' : TOOL_ICON[e.tool ?? ''] ?? '🔧';
      const li = h('li', { class: (e.isError ? 'err ' : '') + (e.agentId ? 'gnome' : '') }, `${e.agentId ? '' : icon + ' '}${e.text}`);
      if (e.detail) li.title = e.detail;
      s.list.append(li);
      s.summary.textContent = `🔧 ${s.count} step${s.count === 1 ? '' : 's'} · ${icon} ${e.text}`;
      return; // tool steps don't break a run of bubbles from the same author
    }
    this.steps = undefined;
    const p = this.authorOf(e);
    switch (e.kind) {
      case 'user':
      case 'assistant': {
        const mine = p?.kind === 'player';
        const cont = !!p && p.id === this.lastAuthor;
        const m = h('div', { class: `msg ${mine ? 'user' : 'assistant'}${cont ? ' cont' : ''}` });
        if (p && !mine && !cont) m.append(this.who(p));
        m.append(mdElement(e.text));
        this.stamp(m, e.ts);
        this.el.append(m);
        this.lastAuthor = p?.id;
        return;
      }
      case 'aside': {
        const m = h('div', { class: 'msg aside' });
        if (p) m.append(this.who(p, `💭 ${p.name}, on the side`));
        m.append(mdElement(e.text));
        this.stamp(m, e.ts);
        this.el.append(m);
        break;
      }
      case 'nudge': {
        // The town waking the villager for a scheduled card: first line always shown, the rest folds away.
        // Its opening line only tells the villager this isn't the player; the headline is the next one.
        const lines = e.text.trim().split('\n');
        if (lines[0].startsWith(NUDGE_PREFIX)) lines.shift();
        while (lines.length && !lines[0].trim()) lines.shift();
        const [first = '⏰', ...rest] = lines;
        const town = p ?? TOWN;
        const summary = h('summary', {}, h('span', { class: 'who' }, `${town.icon ?? ''} ${town.name}`.trim()), ` ${first.replace(/^#+\s*/, '')}`);
        if (e.ts) summary.prepend(h('span', { class: 'time' }, time(e.ts))); // in the summary, so it shows while folded
        const m = h('details', { class: 'msg nudge' }, summary);
        if (rest.join('').trim()) m.append(mdElement(rest.join('\n')));
        else m.classList.add('flat');
        this.el.append(m);
        break;
      }
      case 'result':
        this.el.append(h('div', { class: 'msg result' }, `✔ ${e.text}`));
        break;
      case 'error': {
        const m = h('div', { class: 'msg error' });
        m.append(mdElement(e.text));
        this.el.append(m);
        break;
      }
      default:
        this.el.append(h('div', { class: 'msg system' }, e.text));
    }
    this.lastAuthor = undefined;
  }
}
