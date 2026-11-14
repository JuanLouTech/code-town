import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { projectDir, type Worktrees } from './worktrees.ts';

/** Runs a command (no shell) and returns its stdout; any failure or timeout just means "nothing found". */
function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (_err, stdout) => resolve(stdout ?? ''));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An interactive Claude Code CLI (`claude …`, `node …/claude`, `…/claude.js`), not a headless SDK run. */
function isInteractiveClaude(command: string) {
  const words = command.trim().split(/\s+/);
  const name = (w?: string) => (w ? path.basename(w) : '');
  const cli = (w?: string) => name(w) === 'claude' || name(w) === 'claude.js';
  const isCli = cli(words[0]) || (/^(node|bun)\d*$/.test(name(words[0])) && cli(words[1]));
  if (!isCli) return false;
  const padded = ` ${command} `;
  return !['--output-format', '--input-format', 'stream-json', ' -p ', '--print'].some((f) => padded.includes(f));
}

function sameDir(a: string, b: string) {
  a = path.resolve(a);
  b = path.resolve(b);
  if (a === b) return true;
  // macOS: /tmp, /var… are really under /private.
  const strip = (d: string) => d.replace(/^\/private(?=\/)/, '');
  if (strip(a) === strip(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

async function cwdOf(pid: number): Promise<string | undefined> {
  const out = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
  return out.split('\n').find((l) => l.startsWith('n'))?.slice(1) || undefined;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * "Send them home": stops the outside `claude` process behind a visitor. Visitors are only known
 * from their transcripts, so the process is found by its working folder (and, if several share
 * it, by which one has the transcript open). Returns an error to show, or undefined on success.
 */
export async function stopVisitor(worktrees: Worktrees, sessionId: string): Promise<string | undefined> {
  const v = worktrees.visitors.find((x) => x.sessionId === sessionId);
  if (!v) return 'They already left.';

  const rows = (await run('ps', ['-axo', 'pid=,ppid=,command='])).split('\n').map((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] } : undefined;
  });
  const candidates = rows.filter((r): r is NonNullable<typeof r> =>
    Boolean(r && r.pid !== process.pid && r.ppid !== process.pid && isInteractiveClaude(r.command)));

  const cwds = await Promise.all(candidates.map((c) => cwdOf(c.pid)));
  let matches = candidates.filter((_, i) => cwds[i] && sameDir(cwds[i]!, v.cwd)).map((c) => c.pid);

  if (matches.length > 1) {
    const holders = new Set((await run('lsof', ['-t', path.join(projectDir(v.cwd), `${sessionId}.jsonl`)]))
      .split('\n').map(Number).filter(Boolean));
    const narrowed = matches.filter((pid) => holders.has(pid));
    if (narrowed.length === 1) matches = narrowed;
  }
  if (matches.length === 0) return 'I can’t find their process. It may have closed already, or be running somewhere I can’t see.';
  if (matches.length > 1) {
    return `I found ${matches.length} terminals running Claude in that folder and can’t tell which one is them. Close it from its own terminal.`;
  }

  const pid = matches[0];
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already gone
  }
  const start = Date.now();
  let killed = false;
  while (alive(pid)) {
    const waited = Date.now() - start;
    if (waited >= 4000) return 'They won’t leave; try closing the terminal.';
    if (waited >= 3000 && !killed) {
      killed = true;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
    await sleep(250);
  }

  worktrees.dismiss(sessionId);
  void worktrees.refresh();
  return undefined;
}
