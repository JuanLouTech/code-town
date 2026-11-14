import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { Building, ServerMsg, TermInfo } from '../../../shared/protocol.ts';
import type { Net, Store } from '../net.ts';
import { h } from './panel.ts';

const PAPER_THEME = {
  background: '#fffaf0',
  foreground: '#4a3a2c',
  cursor: '#19b89c',
  cursorAccent: '#fffaf0',
  selectionBackground: '#ffe16999',
  black: '#4a3a2c', red: '#d9483b', green: '#3f8f4a', yellow: '#b88410',
  blue: '#3d6fb6', magenta: '#9b59b6', cyan: '#11927b', white: '#a89a88',
  brightBlack: '#8b7560', brightRed: '#e8645c', brightGreen: '#4fa83a', brightYellow: '#d9a441',
  brightBlue: '#5b8fd9', brightMagenta: '#b07cd1', brightCyan: '#19b89c', brightWhite: '#6b5a45',
};

/** One terminal (PTY) inside a letter: a tab with its own body and xterm. */
interface Tab {
  id: string;
  stack: Stack;
  n: number;              // per-stack number, the label until the server tells us the foreground process
  fg?: string;
  el: HTMLElement;
  label: HTMLElement;
  body: HTMLElement;
  term: Terminal;
  fit: FitAddon;
  opened: boolean;        // xterm attached to the DOM (done lazily, the first time the tab is shown)
  exited: boolean;
  seen: boolean;          // showed up in a server `terms` list at least once
  run?: string;           // command to type once the shell has printed its first output
}

/** All the letters for one folder of a house: a single window with tabs. */
interface Stack {
  key: string;
  building: Building;
  cwd?: string;
  name: string;
  where: string;
  win: HTMLElement;
  tabsEl: HTMLElement;
  newBtn: HTMLElement;
  chip: HTMLElement;
  tabs: Tab[];
  active?: Tab;
  minimized: boolean;
  seq: number;
}

let zTop = 20;

/**
 * Mailbox terminals: real shells in a house's folder, styled as letters.
 * They float above everything, so you can keep one open while chatting with
 * a villager (handy for sudo and interactive commands Claude can't run).
 * Letters for the same folder stack into one window with tabs, and since the
 * server keeps the shells alive, they come back (folded) after a reload.
 */
export class Mailboxes {
  private stacks = new Map<string, Stack>();
  private tabs = new Map<string, Tab>();
  private dock = h('div', { class: 'letter-dock' });
  onChange?: (openBuildings: Set<string>) => void;
  onToast?: (text: string) => void;

  constructor(private root: HTMLElement, private net: Net, private store: Store) {
    root.append(this.dock);
    store.on((msg: ServerMsg) => {
      if (msg.t === 'term.data') {
        const t = this.tabs.get(msg.termId);
        if (!t) return;
        t.term.write(msg.data);
        if (t.run) {
          const run = t.run;
          t.run = undefined;
          setTimeout(() => {
            if (!t.exited) this.net.send({ t: 'term.input', termId: t.id, data: run + '\r' });
          }, 400);
        }
      } else if (msg.t === 'term.attached') {
        const t = this.tabs.get(msg.termId);
        if (!t) return;
        t.term.reset();
        t.term.write(msg.data);
      } else if (msg.t === 'term.exit') {
        const t = this.tabs.get(msg.termId);
        if (!t) return;
        if (msg.closed) {
          t.exited = true;
          this.removeTab(t);
        } else this.exited(t, `✉️ ${msg.error ?? `The shell finished (exit ${msg.code}). Close the letter or open a new one from the mailbox.`}`);
      } else if (msg.t === 'term.busy') {
        const t = this.tabs.get(msg.termId);
        if (t) {
          this.minimize(t.stack);
          this.returnFocus();
          this.onToast?.(`📮 \`${msg.process}\` is still running in ${t.stack.name}: folded the letter into the dock instead of closing it.`);
        }
      } else if (msg.t === 'term.detached') {
        const t = this.tabs.get(msg.termId);
        if (!t) return;
        t.exited = true; // don't close it: it lives on in the other window
        this.removeTab(t);
        this.onToast?.(`📮 A letter from ${t.stack.name} was opened in another window.`);
      } else if (msg.t === 'hello') this.reattach(msg.terms ?? []);
      else if (msg.t === 'terms') this.sync(msg.terms);
    });
  }

  /**
   * Opens (or brings back) the mailbox letter for a house, optionally in a session's worktree.
   * With `run`, always opens a new tab and types that command once the shell is up.
   */
  open(building: Building, cwd?: string, opts?: { run?: string }) {
    const s = this.stacks.get(this.keyOf(building, cwd));
    const live = s?.tabs.find((t) => !t.exited);
    if (s && live && !opts?.run) {
      if (s.active?.exited) this.activate(live, false);
      this.restore(s);
      return;
    }
    this.newShell(s ?? this.createStack(building, cwd), opts?.run);
  }

  /** Adds a tab with a fresh shell to a letter and shows it. */
  private newShell(stack: Stack, run?: string) {
    const tab = this.createTab(stack, run);
    if (stack.minimized) {
      stack.minimized = false;
      stack.win.style.display = 'flex';
      stack.chip.remove();
    }
    this.raise(stack);
    this.activate(tab, false);
    requestAnimationFrame(() => {
      tab.fit.fit();
      this.net.send({ t: 'term.open', termId: tab.id, buildingId: stack.building.id, cwd: stack.cwd, cols: tab.term.cols, rows: tab.term.rows });
      if (stack.active === tab && !stack.minimized) tab.term.focus();
    });
    this.changed();
  }

  /** A letter's folder, with the house's own folder spelled as "no folder" so both open paths agree. */
  private keyOf(building: Building, cwd?: string) {
    return building.id + '\0' + (cwd && cwd !== building.path ? cwd : '');
  }

  private building(id: string) {
    return this.store.world?.properties.flatMap((p) => p.buildings).find((b) => b.id === id);
  }

  /** After (re)connecting: pick the server's live shells back up (folded), and drop the ones it lost. */
  private reattach(terms: TermInfo[]) {
    this.sync(terms);
    for (const t of this.tabs.values()) {
      if (t.exited || !terms.some((x) => x.termId === t.id)) continue;
      this.net.send({ t: 'term.attach', termId: t.id, cols: t.term.cols, rows: t.term.rows });
    }
    for (const info of terms) {
      if (this.tabs.has(info.termId)) continue;
      const b = this.building(info.buildingId);
      if (!b) continue;
      const cwd = info.cwd && info.cwd !== b.path ? info.cwd : undefined;
      const stack = this.stacks.get(this.keyOf(b, cwd)) ?? this.createStack(b, cwd, true);
      const tab = this.createTab(stack, undefined, info.termId);
      tab.seen = true;
      tab.fg = info.fg;
      this.label(tab);
      if (!stack.active) this.activate(tab, false);
      this.net.send({ t: 'term.attach', termId: tab.id, cols: tab.term.cols, rows: tab.term.rows });
    }
    this.changed();
  }

  /** Keeps tab labels in step with the server's list; a shell that vanished from it is gone. */
  private sync(terms: TermInfo[]) {
    const byId = new Map(terms.map((x) => [x.termId, x]));
    for (const t of this.tabs.values()) {
      const info = byId.get(t.id);
      if (info) {
        t.seen = true;
        if (t.fg !== info.fg) {
          t.fg = info.fg;
          this.label(t);
        }
      } else if (!t.exited && t.seen) {
        this.exited(t, '✉️ This shell is gone.');
      }
    }
  }

  private createStack(building: Building, cwd: string | undefined, folded = false): Stack {
    const name = building.name.split('/').pop()!;
    const where = cwd && cwd !== building.path ? cwd.replace(building.path, '…') : building.path;
    const title = h('div', { class: 'letter-title' },
      h('div', { class: 'letter-to' }, `📮 To: ${name}`),
      h('div', { class: 'letter-where' }, where));
    const newBtn = h('button', { class: 'letter-tab-new', title: 'New letter in this folder' }, '+');
    const tabsEl = h('div', { class: 'letter-tabs' }, newBtn);
    const min = h('button', { class: 'letter-btn', title: 'Fold the letter (minimize)' }, '–');
    const close = h('button', { class: 'letter-btn', title: 'Close (ends the shells)' }, '✕');
    const stamp = h('div', { class: 'letter-stamp' }, '🏝️');
    const head = h('div', { class: 'letter-head' }, stamp, title, tabsEl, min, close);
    const win = h('div', { class: 'letter' }, head);
    const n = this.stacks.size;
    win.style.left = `${Math.max(16, window.innerWidth - 720 - 40 * n)}px`;
    win.style.top = `${90 + 36 * n}px`;
    const chip = h('button', { class: 'letter-chip', title: where });
    const stack: Stack = {
      key: this.keyOf(building, cwd), building, cwd, name, where, win, tabsEl, newBtn, chip,
      tabs: [], minimized: folded, seq: 0,
    };
    this.stacks.set(stack.key, stack);
    if (folded) {
      win.style.display = 'none';
      this.dock.append(chip);
    }
    this.root.append(win);

    let resizeTimer = 0;
    new ResizeObserver(() => {
      if (stack.minimized) return;
      clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => this.fitActive(stack), 60);
    }).observe(win);

    newBtn.addEventListener('click', () => this.newShell(stack));
    min.addEventListener('click', () => this.minimize(stack));
    close.addEventListener('click', () => {
      for (const t of [...stack.tabs]) this.closeTab(t);
    });
    chip.addEventListener('click', () => this.restore(stack));
    win.addEventListener('mousedown', () => this.raise(stack));
    this.drag(head, win);
    if (!folded) this.raise(stack);
    return stack;
  }

  /** A tab for a new shell (random id) or, with `id`, for one of the server's live shells. */
  private createTab(stack: Stack, run?: string, id = Math.random().toString(36).slice(2)): Tab {
    const label = h('span', { class: 'letter-tab-label' });
    const x = h('button', { class: 'letter-tab-x', title: 'Close this letter (ends the shell)' }, '×');
    const el = h('div', { class: 'letter-tab' }, label, x);
    const body = h('div', { class: 'letter-body' });
    body.style.display = 'none';
    stack.tabsEl.insertBefore(el, stack.newBtn);
    stack.win.append(body);

    const term = new Terminal({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      theme: PAPER_THEME,
      allowProposedApi: true,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const tab: Tab = {
      id, stack, n: ++stack.seq, el, label, body, term, fit,
      opened: false, exited: false, seen: false, run: run || undefined,
    };
    stack.tabs.push(tab);
    this.tabs.set(id, tab);
    this.label(tab);
    this.updateChip(stack);

    term.onData((data) => {
      if (!tab.exited) this.net.send({ t: 'term.input', termId: id, data });
    });
    term.attachCustomKeyEventHandler((e) => {
      // Ctrl+Shift+←/→ flips between the letters of the stack.
      if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        if (e.type === 'keydown') this.cycle(stack, e.key === 'ArrowLeft' ? -1 : 1);
        return false;
      }
      // Esc closes the letter from a plain prompt. Full-screen programs (vim, less,
      // htop…) run on the alternate screen and keep getting their Esc.
      if (e.key !== 'Escape' || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return true;
      if (term.buffer.active.type === 'alternate') return true;
      if (e.type === 'keydown') this.closeTab(tab);
      return false;
    });
    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.letter-tab-x')) return;
      this.activate(tab, true);
    });
    x.addEventListener('click', () => this.closeTab(tab));
    return tab;
  }

  private label(t: Tab) {
    t.label.textContent = t.fg || `#${t.n}`;
    t.el.title = t.fg ? `${t.fg} · #${t.n}` : `#${t.n}`;
  }

  private updateChip(s: Stack) {
    s.chip.replaceChildren(`📮 ${s.name}`);
    if (s.tabs.length > 1) s.chip.append(h('span', { class: 'letter-count' }, String(s.tabs.length)));
  }

  /** Puts the xterm on the page the first time its tab is shown (it can't measure itself while hidden). */
  private ensureOpen(t: Tab) {
    if (t.opened) return;
    t.opened = true;
    t.term.open(t.body);
  }

  private activate(t: Tab, focus: boolean) {
    const s = t.stack;
    s.active = t;
    for (const x of s.tabs) {
      x.el.classList.toggle('active', x === t);
      x.body.style.display = x === t ? '' : 'none';
    }
    if (s.minimized) return;
    this.ensureOpen(t);
    if (focus) {
      requestAnimationFrame(() => {
        this.fitActive(s);
        t.term.focus();
      });
    }
  }

  private cycle(s: Stack, dir: number) {
    if (!s.active || s.tabs.length < 2) return;
    const i = s.tabs.indexOf(s.active);
    this.activate(s.tabs[(i + dir + s.tabs.length) % s.tabs.length], true);
  }

  private fitActive(s: Stack) {
    const t = s.active;
    if (!t || s.minimized) return;
    this.ensureOpen(t);
    t.fit.fit();
    if (!t.exited) this.net.send({ t: 'term.resize', termId: t.id, cols: t.term.cols, rows: t.term.rows });
  }

  private drag(handle: HTMLElement, win: HTMLElement) {
    handle.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button, .letter-tab')) return;
      const sx = e.clientX, sy = e.clientY;
      const ox = win.offsetLeft, oy = win.offsetTop;
      const move = (ev: PointerEvent) => {
        win.style.left = `${Math.min(window.innerWidth - 80, Math.max(-200, ox + ev.clientX - sx))}px`;
        win.style.top = `${Math.min(window.innerHeight - 40, Math.max(0, oy + ev.clientY - sy))}px`;
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  }

  /** Hands the keyboard back to the island after a letter goes away. */
  private returnFocus() {
    (document.activeElement as HTMLElement | null)?.blur?.();
  }

  private raise(s: Stack) {
    s.win.style.zIndex = String(++zTop);
  }

  private minimize(s: Stack) {
    s.minimized = true;
    s.win.style.display = 'none';
    this.dock.append(s.chip);
    s.active?.term.blur();
  }

  private restore(s: Stack) {
    s.minimized = false;
    s.win.style.display = 'flex';
    s.chip.remove();
    this.raise(s);
    if (s.active) this.ensureOpen(s.active);
    requestAnimationFrame(() => {
      this.fitActive(s);
      s.active?.term.focus();
    });
  }

  /** Tab ×, Esc or the window's ✕: ask the server to close a live shell (it refuses busy ones), drop a finished one. */
  private closeTab(t: Tab) {
    if (t.exited) this.removeTab(t);
    else this.net.send({ t: 'term.escape', termId: t.id });
  }

  private removeTab(t: Tab) {
    const s = t.stack;
    if (!t.exited) this.net.send({ t: 'term.close', termId: t.id });
    t.term.dispose();
    t.el.remove();
    t.body.remove();
    this.tabs.delete(t.id);
    const i = s.tabs.indexOf(t);
    s.tabs.splice(i, 1);
    if (!s.tabs.length) {
      s.win.remove();
      s.chip.remove();
      this.stacks.delete(s.key);
      this.returnFocus();
    } else {
      this.updateChip(s);
      if (s.active === t) this.activate(s.tabs[Math.min(i, s.tabs.length - 1)], !s.minimized);
    }
    this.changed();
  }

  private exited(t: Tab, note: string) {
    t.exited = true;
    t.term.write(`\r\n\x1b[90m${note}\x1b[0m\r\n`);
    this.changed();
  }

  private changed() {
    const open = new Set<string>();
    for (const t of this.tabs.values()) if (!t.exited) open.add(t.stack.building.id);
    this.onChange?.(open);
  }

  /** True while a terminal has keyboard focus (so game keys stay out of the way). */
  focused() {
    return Boolean(document.activeElement?.closest('.letter'));
  }

  closeAll() {
    for (const t of [...this.tabs.values()]) this.removeTab(t);
  }
}
