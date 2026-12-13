import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getSessionMessages, listSessions } from '@anthropic-ai/claude-agent-sdk';
import { type HistoryItem, NUDGE_PREFIX, type TranscriptEntry } from '../shared/protocol.ts';
import { describeTool } from './tools.ts';

const MAX_ENTRIES = 600;
const PROJECTS = path.join(os.homedir(), '.claude', 'projects');

/** Claude Code's transcript file for a session: under the folder named after its cwd, or wherever it turns up. */
async function transcriptFile(sessionId: string, dirs: string[]): Promise<string | undefined> {
  const name = `${sessionId}.jsonl`;
  for (const d of dirs) {
    const f = path.join(PROJECTS, d.replace(/[^a-zA-Z0-9]/g, '-'), name);
    if (await fs.access(f).then(() => true, () => false)) return f;
  }
  for (const d of await fs.readdir(PROJECTS).catch(() => [] as string[])) {
    const f = path.join(PROJECTS, d, name);
    if (await fs.access(f).then(() => true, () => false)) return f;
  }
  return undefined;
}

/** uuid → time (ms) for each line of a session transcript. The SDK's message list leaves times out. */
async function messageTimes(sessionId: string, dirs: string[]): Promise<Map<string, number>> {
  const times = new Map<string, number>();
  const file = await transcriptFile(sessionId, dirs);
  if (!file) return times;
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  for (const line of text.split('\n')) {
    if (!line.includes('"timestamp"')) continue;
    try {
      const { uuid, timestamp } = JSON.parse(line) as { uuid?: string; timestamp?: string };
      const ms = timestamp ? Date.parse(timestamp) : NaN;
      if (uuid && !Number.isNaN(ms)) times.set(uuid, ms);
    } catch {
      // a torn last line while the session is still writing
    }
  }
  return times;
}

export async function listHistory(dir: string, limit = 40): Promise<HistoryItem[]> {
  const list = await listSessions({ dir, limit, includeProgrammatic: true });
  return list
    .filter((s) => s.firstPrompt || s.summary || s.customTitle)
    .map((s) => ({
      sessionId: s.sessionId,
      title: s.customTitle || s.summary || s.firstPrompt || 'Untitled conversation',
      firstPrompt: s.firstPrompt,
      lastModified: s.lastModified,
      gitBranch: s.gitBranch,
      cwd: s.cwd,
    }));
}

type Block = { type: string; text?: string; name?: string; input?: Record<string, unknown> };

function userText(content: unknown): string | null {
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? (content as Block[]).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n')
      : '';
  if (!text.trim()) return null;
  if (text.includes('<bash-input>')) {
    // `!` commands (bash mode): show the command, not its output.
    const shown = text
      .replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, (_, c: string) => '`! ' + c.trim() + '`')
      .replace(/<bash-(stdout|stderr)>[\s\S]*?<\/bash-\1>/g, '')
      .trim();
    return shown || null;
  }
  const cmd = text.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) return `\`${cmd[1].trim()}\``;
  if (/^\s*<(local-command|system-reminder|command-|task-notification)/.test(text) || text.startsWith('Caveat:')) return null;
  return text;
}

export async function loadTranscript(sessionId: string, dir: string, cwd = dir): Promise<TranscriptEntry[]> {
  const [msgs, times] = await Promise.all([getSessionMessages(sessionId, { dir }), messageTimes(sessionId, [cwd, dir])]);
  const out: TranscriptEntry[] = [];
  for (const m of msgs) {
    if (m.parent_tool_use_id) continue;
    const ts = times.get(m.uuid) ?? 0;
    const content = (m.message as { content?: unknown } | undefined)?.content;
    if (m.type === 'user') {
      const text = userText(content);
      if (text) out.push({ id: randomUUID(), ts, kind: text.startsWith(NUDGE_PREFIX) ? 'nudge' : 'user', text });
    } else if (m.type === 'assistant' && Array.isArray(content)) {
      for (const b of content as Block[]) {
        if (b.type === 'text' && b.text?.trim()) {
          out.push({ id: randomUUID(), ts, kind: 'assistant', text: b.text });
        } else if (b.type === 'tool_use' && b.name) {
          out.push({ id: randomUUID(), ts, kind: 'tool', tool: b.name, text: describeTool(b.name, b.input ?? {}, cwd) });
        }
      }
    }
  }
  return out.slice(-MAX_ENTRIES);
}
