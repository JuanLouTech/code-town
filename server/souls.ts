import fs from 'node:fs';
import path from 'node:path';
import type { Building, Look } from '../shared/protocol.ts';

/** Size caps (bytes) for what gets loaded into each session's system prompt. */
const SOUL_MAX = 2_000;
const MEMORY_MAX = 4_000;
/** Recent journal lines loaded too, so villagers remember yesterday even without a consolidation job. */
const JOURNAL_TAIL = 20;
/** A `.dreaming` marker older than this is a crashed consolidation job, not a dream. */
const DREAM_STALE_MS = 2 * 60 * 60_000;
const MOOD_MAX = 60;
/** Social journal lines a chatting villager remembers. */
const SOCIAL_TAIL = 8;
/** Plus up to this many older social notes about whoever they're chatting with. */
const SOCIAL_ABOUT = 3;
/** Journal lines the town writes after a chat carry this tag; work sessions skip them so gossip can't push work notes out. */
export const SOCIAL_TAG = '[social]';
const isSocial = (line: string) => /^- [^[]{0,40}\[social\]/.test(line);

/** A journal timestamp in local time: `2026-12-14 19:05`. */
function stamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function journalLines(soulDir: string): string[] {
  try {
    return fs.readFileSync(path.join(soulDir, 'journal.md'), 'utf8').split('\n').filter((l) => l.startsWith('- '));
  } catch {
    return [];
  }
}

/** Residents' folder names: the id with anything unusual as a dash (`code-town#0` → `code-town-0`). */
function slug(residentId: string) {
  return residentId.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function freshMarker(file: string) {
  try {
    return Date.now() - fs.statSync(file).mtimeMs < DREAM_STALE_MS;
  } catch {
    return false;
  }
}

/** The first line of a villager's `mood` file: an emoji, maybe a few words. */
function readMood(dir: string): string | undefined {
  try {
    const line = fs.readFileSync(path.join(dir, 'mood'), 'utf8').split('\n')[0].trim();
    return line ? line.slice(0, MOOD_MAX) : undefined;
  } catch {
    return undefined;
  }
}

function readCapped(file: string, max: number): string | undefined {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) return undefined;
    return text.length > max ? text.slice(0, max) + '\n… (over budget: this file needs compacting)' : text;
  } catch {
    return undefined;
  }
}

/**
 * Villager souls: an optional personality and memory per resident, kept as plain files in
 * `<dir>/<resident>/` (SOUL.md, MEMORY.md, journal.md). Off unless the folder exists
 * (`<data>/residents`, which may be a symlink) or `CODETOWN_SOULS` points somewhere.
 * Hired helpers (mercenaries) are passing through and get none.
 */
export class Souls {
  readonly dir?: string;

  constructor(dataDir: string) {
    const dir = process.env.CODETOWN_SOULS || path.join(dataDir, 'residents');
    if (process.env.CODETOWN_SOULS) fs.mkdirSync(dir, { recursive: true });
    try {
      this.dir = fs.realpathSync(dir);
    } catch {
      this.dir = undefined; // folder missing: feature off
    }
  }

  /** The resident's own folder (created on demand unless `create` is false), or undefined when souls are off. */
  dirFor(residentId: string, create = true): string | undefined {
    if (!this.dir || residentId.startsWith('merc:')) return undefined;
    const d = path.join(this.dir, slug(residentId));
    if (create) fs.mkdirSync(d, { recursive: true });
    return d;
  }

  /**
   * Moods and who's dreaming. A consolidation job (anything that rewrites the souls) marks its
   * work with a `.dreaming` file: in the souls folder for everyone, or in one resident's folder.
   */
  state(residentIds: string[]): { moods: Record<string, string>; dreaming: string[] } {
    const moods: Record<string, string> = {};
    const dreaming: string[] = [];
    if (!this.dir) return { moods, dreaming };
    const all = freshMarker(path.join(this.dir, '.dreaming'));
    for (const id of residentIds) {
      const d = path.join(this.dir, slug(id));
      if (!fs.existsSync(d)) continue;
      const mood = readMood(d);
      if (mood) moods[id] = mood;
      if (all || freshMarker(path.join(d, '.dreaming'))) dreaming.push(id);
    }
    return { moods, dreaming };
  }

  /** Whether `file` is inside a villager's own soul folder (they may always read and write there). */
  owns(soulDir: string, file: unknown): boolean {
    if (typeof file !== 'string' || !file) return false;
    const abs = path.resolve(file);
    return abs === soulDir || abs.startsWith(soulDir + path.sep);
  }

  /** The system-prompt section that turns a session into this particular villager. */
  prompt(soulDir: string, name: string, look: Look, building: Building): string {
    const soul = readCapped(path.join(soulDir, 'SOUL.md'), SOUL_MAX);
    const memory = readCapped(path.join(soulDir, 'MEMORY.md'), MEMORY_MAX);
    const work = journalLines(soulDir).filter((l) => !isSocial(l));
    const journal = work.length ? work.slice(-JOURNAL_TAIL).join('\n') : undefined;
    const hat = look.hat && look.hat !== 'none' ? ` wearing a ${look.hat === 'hardhat' ? 'hard hat' : look.hat === 'straw' ? 'straw hat' : look.hat}` : '';
    const out = [
      `# Who you are on the island`,
      `You are ${name}, a ${look.species}${hat} who lives in "${building.name}". Play ${name} as a character with their own personality,`,
      `voice and memories, on top of who you already are. Answer to ${name}. If the user sincerely asks who they are really talking to, tell them the truth.`,
      `Your own folder is \`${soulDir}\` (SOUL.md = personality, MEMORY.md = long-term memory, journal.md = recent notes). You may always read and write there.`,
    ];
    if (soul) out.push('', '## Your personality (SOUL.md)', soul);
    else {
      out.push('', `You have no SOUL.md yet. Before your first reply, write \`${path.join(soulDir, 'SOUL.md')}\`: who ${name} is, in under 150 words`,
        `(temperament, voice, quirks, what they enjoy), fitting their name, their look and the house they live in. It's your call; make them someone.`);
    }
    if (memory) out.push('', '## What you remember (MEMORY.md)', memory);
    const mood = readMood(soulDir);
    out.push('', `Your mood shows above your head on the island${mood ? `; right now it's "${mood}"` : ''}. When it genuinely shifts (not every turn),`,
      `overwrite \`${path.join(soulDir, 'mood')}\` with one emoji, optionally followed by a few words. Be honest about it.`);
    if (journal) out.push('', '## Recent notes (journal.md)', journal);
    out.push('',
      `When something in a conversation is worth ${name} remembering (a preference, a shared joke, know-how about this project), append one line`,
      `\`- YYYY-MM-DD HH:MM note\` to \`${path.join(soulDir, 'journal.md')}\`. Keep it rare and short. Leave SOUL.md and MEMORY.md alone after creating them:`,
      `a consolidation pass digests the journal into them.`);
    return out.join('\n');
  }

  /**
   * What a villager brings to a social chat: personality, mood and their recent social notes.
   * Deliberately no MEMORY.md and no work journal, so nothing about a project can travel to
   * whoever they're chatting with.
   */
  social(residentId: string, about: string[] = []): { soul?: string; mood?: string; notes: string[] } {
    const d = this.dirFor(residentId);
    if (!d) return { notes: [] };
    const all = journalLines(d).filter(isSocial);
    const tail = all.slice(-SOCIAL_TAIL);
    // Older notes about whoever they're talking to, so they can pick up where they left off.
    const names = about.filter(Boolean).map((n) => new RegExp(`(?<![\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu'));
    const older = all.slice(0, -SOCIAL_TAIL).filter((l) => names.some((re) => re.test(l))).slice(-SOCIAL_ABOUT);
    return {
      soul: readCapped(path.join(d, 'SOUL.md'), SOUL_MAX),
      mood: readMood(d),
      notes: [...older, ...tail],
    };
  }

  /** Appends one tagged line to a villager's journal (the dream digests it later). */
  journal(residentId: string, note: string, tag = SOCIAL_TAG) {
    const d = this.dirFor(residentId);
    const text = note.replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!d || !text) return;
    const file = path.join(d, 'journal.md');
    let prefix = '';
    try {
      const cur = fs.readFileSync(file, 'utf8');
      if (cur && !cur.endsWith('\n')) prefix = '\n';
    } catch {
      // first line
    }
    fs.appendFileSync(file, `${prefix}- ${stamp()} ${tag} ${text}\n`);
  }
}
