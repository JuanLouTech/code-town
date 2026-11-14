import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pty, { type IPty } from 'node-pty';
import type { WebSocket } from 'ws';
import type { ServerMsg, TermInfo } from '../shared/protocol.ts';
import type { World } from './world.ts';

/** How much raw output each terminal keeps for replaying when a browser (re)attaches. */
const SCROLLBACK_BYTES = 200 * 1024;
/** How often the foreground process ("claude", "vim"…) is re-checked for the letter labels. */
const POLL_MS = 4000;

interface Term {
  p: IPty;
  shell: string;
  ws?: WebSocket;        // the browser showing it; undefined while detached
  buildingId: string;
  cwd: string;
  startedAt: number;
  buf: string[];
  bytes: number;
}

/**
 * Ends a letter's shell and everything running in it. Under zsh job control a foreground job
 * (`claude`, `sleep`…) has its own process group, so the shell's group isn't enough: everything
 * on the PTY's device is signalled too (`pkill -t`), which also catches jobs that ignore SIGHUP.
 */
function killTree(p: IPty) {
  const pid = p.pid;
  const tty = ((p as unknown as { ptsName?: string }).ptsName ?? '').replace(/^\/dev\//, '');
  const signal = (sig: 'HUP' | 'KILL') => {
    try {
      process.kill(-pid, `SIG${sig}`);
    } catch {
      try {
        if (sig === 'HUP') p.kill();
      } catch {
        // already gone
      }
    }
    if (tty) execFile('pkill', [`-${sig}`, '-t', tty], () => {});
  };
  signal('HUP');
  setTimeout(() => signal('KILL'), 1500).unref();
}

/**
 * Real shells (PTYs) behind each house's mailbox, for commands that need a human (sudo, prompts…).
 * They outlive the browser tab: a reload detaches them, and the page re-attaches by termId.
 */
export class Terminals {
  private terms = new Map<string, Term>();
  private signature = '';

  /** Fired when a terminal opens, closes, exits, (de)attaches or changes foreground process. */
  onChange?: () => void;

  constructor(private world: World, private send: (ws: WebSocket, msg: ServerMsg) => void) {
    setInterval(() => {
      if (this.terms.size || this.signature) this.changed(false);
    }, POLL_MS).unref();
  }

  /** Extra folders a building's terminal may open in: its git worktrees, wherever they live. */
  worktreesOf: (buildingId: string) => string[] = () => [];

  open(ws: WebSocket, termId: string, buildingId: string, cwd: string | undefined, cols: number, rows: number) {
    this.close(termId);
    const b = this.world.getBuilding(buildingId);
    if (!b) {
      this.send(ws, { t: 'term.exit', termId, code: 1, error: 'That house no longer exists.' });
      return;
    }
    // Only folders on the island: the house itself, a folder inside it, or one of its worktrees.
    let dir = b.path;
    if (cwd) {
      const resolved = path.resolve(cwd);
      const inside = resolved === b.path || resolved.startsWith(b.path + path.sep) || this.worktreesOf(buildingId).includes(resolved);
      if (inside && fs.existsSync(resolved)) dir = resolved;
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      // Don't let the terminal think it's running inside a Claude Code session.
      if (v !== undefined && !k.startsWith('CLAUDE_CODE') && k !== 'CLAUDECODE') env[k] = v;
    }
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';
    const shell = process.env.SHELL || '/bin/zsh';
    let p: IPty;
    try {
      p = pty.spawn(shell, ['-l'], { name: 'xterm-256color', cols: Math.max(20, cols), rows: Math.max(5, rows), cwd: dir, env });
    } catch (err) {
      this.send(ws, { t: 'term.exit', termId, code: 1, error: (err as Error).message });
      return;
    }
    const t: Term = { p, ws, shell: path.basename(shell), buildingId, cwd: dir, startedAt: Date.now(), buf: [], bytes: 0 };
    this.terms.set(termId, t);
    p.onData((data) => {
      t.buf.push(data);
      t.bytes += Buffer.byteLength(data);
      while (t.bytes > SCROLLBACK_BYTES && t.buf.length > 1) t.bytes -= Buffer.byteLength(t.buf.shift()!);
      if (t.ws) this.send(t.ws, { t: 'term.data', termId, data });
    });
    p.onExit(({ exitCode }) => {
      const mine = this.terms.get(termId)?.p === p;
      if (mine) this.terms.delete(termId);
      if (t.ws) this.send(t.ws, { t: 'term.exit', termId, code: exitCode });
      if (mine) this.changed();
    });
    this.changed();
  }

  /** A browser (a reloaded tab, or another one) takes a running terminal over and gets its scrollback. */
  attach(ws: WebSocket, termId: string, cols: number, rows: number) {
    const t = this.terms.get(termId);
    if (!t) {
      this.send(ws, { t: 'term.exit', termId, code: 1, error: 'That letter is gone.' });
      return;
    }
    if (t.ws && t.ws !== ws && t.ws.readyState === t.ws.OPEN) this.send(t.ws, { t: 'term.detached', termId });
    t.ws = ws;
    this.resize(termId, cols, rows);
    this.send(ws, { t: 'term.attached', termId, data: t.buf.join('') });
    this.changed();
  }

  /** The browser went away (reload, closed tab): its terminals keep running, unwatched. */
  detachFor(ws: WebSocket) {
    let any = false;
    for (const t of this.terms.values()) {
      if (t.ws === ws) {
        t.ws = undefined;
        any = true;
      }
    }
    if (any) this.changed();
  }

  list(): TermInfo[] {
    return [...this.terms].map(([termId, t]) => ({
      termId,
      buildingId: t.buildingId,
      cwd: t.cwd,
      startedAt: t.startedAt,
      fg: this.foreground(t),
      attached: Boolean(t.ws && t.ws.readyState === t.ws.OPEN),
    }));
  }

  /** The process in the foreground of the shell ("claude", "vim"…), or the shell's own name when idle. */
  private foreground(t: Term) {
    let fg = '';
    try {
      fg = path.basename(t.p.process ?? '').replace(/^-/, '');
    } catch {
      fg = t.shell;
    }
    return !fg || fg === 'login' ? t.shell : fg;
  }

  /** Tells the listener, unless `force` is off and nothing it would show has changed. */
  private changed(force = true) {
    const signature = JSON.stringify(this.list().map((i) => [i.termId, i.fg, i.attached]));
    if (!force && signature === this.signature) return;
    this.signature = signature;
    this.onChange?.();
  }

  /**
   * Esc on a letter: close it if the shell is just sitting at its prompt;
   * if something is still running (sudo waiting for a password, a build…)
   * say so instead, and the client folds the letter away without killing it.
   */
  escape(termId: string) {
    const t = this.terms.get(termId);
    if (!t) return;
    const fg = this.foreground(t);
    if (fg === t.shell) {
      this.terms.delete(termId);
      killTree(t.p);
      if (t.ws) this.send(t.ws, { t: 'term.exit', termId, code: 0, closed: true });
      this.changed();
    } else if (t.ws) {
      this.send(t.ws, { t: 'term.busy', termId, process: fg });
    }
  }

  input(termId: string, data: string) {
    this.terms.get(termId)?.p.write(data);
  }

  resize(termId: string, cols: number, rows: number) {
    try {
      this.terms.get(termId)?.p.resize(Math.max(20, cols), Math.max(5, rows));
    } catch {
      // the process may have just exited
    }
  }

  close(termId: string) {
    const t = this.terms.get(termId);
    if (!t) return;
    this.terms.delete(termId);
    killTree(t.p);
    this.changed();
  }

  closeAll(): number {
    const n = this.terms.size;
    for (const t of this.terms.values()) killTree(t.p);
    this.terms.clear();
    if (n) this.changed();
    return n;
  }
}
