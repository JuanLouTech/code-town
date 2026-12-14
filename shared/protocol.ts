// Wire protocol shared by the island server and the browser client.

import type { Board, RunInfo, TaskDraft } from './tasks.ts';
import type { TrackDef, TrackRun } from './tracks.ts';
import type { TownSocial } from './social.ts';

export type Species =
  | 'cat' | 'dog' | 'bear' | 'rabbit' | 'frog' | 'duck' | 'mouse' | 'fox'
  | 'pig' | 'sheep' | 'koala' | 'penguin' | 'human' | 'gnome';

export interface Look {
  species: Species;
  fur: string;      // main body / head colour
  shirt: string;
  accent: string;   // ears inner, snout, trims
  hatColor?: string; // cap / bow colour (defaults to accent)
  hat?: 'straw' | 'cap' | 'cone' | 'hardhat' | 'bow' | 'none';
}

export interface Resident {
  id: string;
  name: string;
  look: Look;
  seat: number;     // which chill spot of the building they own
}

export type BuildingRole = 'single' | 'main' | 'child';

export interface Building {
  id: string;           // path relative to the island root, e.g. "my-workspace/my-repo"
  name: string;
  path: string;         // absolute path
  isRepo: boolean;
  role: BuildingRole;
  propertyId: string;
  slot: number;         // lot index inside the property block (row-major, rows grow towards +z)
  style: number;        // visual variant seed
  residents: Resident[];
}

export interface Property {
  id: string;
  name: string;
  path: string;
  isRepo: boolean;
  kind: 'single' | 'town';
  gx: number;           // top-left lot cell of the block
  gz: number;
  cols: number;
  rows: number;
  buildings: Building[];
}

export interface Block { gx: number; gz: number; cols: number; rows: number }

export interface WorldState {
  root: string;
  version: number;
  plaza: Block;
  /** The fun fair's and the kart circuit's reserved blocks. They take part in the layout like properties. */
  fair?: Block;
  circuit?: Block;
  properties: Property[];
}

/** Keys of the fun fair and the kart circuit in the layout (dot-folders are never scanned, so they can't clash). */
export const FAIR_ID = '.fair';
export const CIRCUIT_ID = '.circuit';
/** Their sizes, in lots. */
export const RESERVED_SIZES: Record<string, { cols: number; rows: number }> = {
  [FAIR_ID]: { cols: 2, rows: 2 },
  [CIRCUIT_ID]: { cols: 8, rows: 5 },
};

export type SessionStatus =
  | 'starting'   // process launching
  | 'working'    // a turn is running
  | 'waiting'    // blocked on a permission prompt / question from the player
  | 'done'       // turn finished, reply not read yet
  | 'idle'       // turn finished and read
  | 'error'      // last turn failed
  | 'closed';    // process ended

export type WorkMode = 'read' | 'write' | 'think';

export interface AgentInfo {
  id: string;            // Agent tool_use id (falls back to task id)
  description: string;
  subagentType?: string;
  status: 'running' | 'done' | 'failed';
  mode: 'read' | 'write';
  buildingId: string;    // where the gnome is actually working
  lastTool?: string;
  background?: boolean;
  toolCount: number;
  startedAt: number;
  endedAt?: number;
}

export interface QuestionOption { label: string; description?: string }
export interface PendingQuestion {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: QuestionOption[];
}

export interface PendingRequest {
  id: string;
  kind: 'permission' | 'question' | 'plan';
  toolName: string;
  title: string;         // one-line human description
  detail?: string;       // markdown: command, diff preview, plan...
  questions?: PendingQuestion[];
  canAlwaysAllow: boolean;
  fromAgent?: string;    // description of the subagent asking, if any
}

export interface Mercenary { name: string; look: Look }

export interface SessionSummary {
  id: string;
  /** Context window in use after the latest turn (tokens). */
  context?: { used: number; max: number };
  claudeSessionId?: string;
  buildingId: string;
  characterId: string;
  mercenary?: Mercenary;
  title: string;
  status: SessionStatus;
  unread: boolean;
  cwd: string;
  worktree?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  startedAt: number;
  updatedAt: number;
  activity?: { tool: string; label: string; mode: WorkMode };
  lastText?: string;
  pending?: PendingRequest;
  pendingCount: number;
  agents: AgentInfo[];
  costUsd: number;
  turns: number;
  toolCount: number;
  error?: string;
  aside?: { question: string; answer?: string; ts: number }; // latest /btw side question
  /** Started by a scheduled card (a town nudge), not by the player. */
  run?: { buildingId: string; taskId: string; title: string; late?: boolean };
}

export interface CommandInfo {
  name: string;
  description?: string;
  hint?: string;
}

/** Opens every town nudge, so the villager (and a reloaded transcript) can tell it isn't the player talking. */
export const NUDGE_PREFIX = '[Town nudge]';

/** `nudge`: the town waking a villager for a scheduled card (never the player speaking). */
export type EntryKind = 'user' | 'assistant' | 'tool' | 'result' | 'system' | 'error' | 'aside' | 'nudge';

export interface TranscriptEntry {
  id: string;
  ts: number;            // ms since epoch; 0 when unknown (old history)
  kind: EntryKind;
  text: string;          // markdown for user/assistant, one-line label for tools
  /** Participant id of who said it. Missing on old entries: see `defaultAuthor`. Harness lines (system/result/error) have none. */
  author?: string;
  tool?: string;
  detail?: string;
  agentId?: string;      // produced inside a subagent (gnome)
  isError?: boolean;
}

/** Participant ids that aren't villagers (villagers use their character id). */
export const PLAYER_ID = 'player';
export const TOWN_ID = 'town';

/** Someone who can speak in a thread: the player, a villager, or the town itself (scheduled nudges). */
export interface Participant {
  id: string;
  kind: 'player' | 'villager' | 'town';
  name: string;
  color?: string;
  icon?: string;
}

/**
 * A conversation as people see it. A direct thread is a villager's session (player + that villager)
 * and shares the session's id; group threads (several villagers) arrive with the conversation engine.
 */
export interface ThreadInfo {
  id: string;
  kind: 'direct' | 'group';
  participants: Participant[];
}

/** Who said an entry when it doesn't say: implied by its kind, in a thread with one villager. */
export function defaultAuthor(kind: EntryKind, villagerId: string | undefined): string | undefined {
  if (kind === 'user') return PLAYER_ID;
  if (kind === 'nudge') return TOWN_ID;
  if (kind === 'assistant' || kind === 'aside' || kind === 'tool') return villagerId;
  return undefined;
}

/**
 * A conversation between villagers (stage 2 of the agentic villagers epic). The moderator on the
 * server runs it: every line is a real model call. Its entries travel like a session's (`entries`
 * keyed by the convo id, `{t:'transcript', id}` fetches them all), always with an explicit author.
 * Villager lines are `assistant`, the player's are `user`, harness lines (joins, pauses, endings) `system`.
 */
export type ConvoStatus =
  | 'gathering'  // walking over to the meeting spot
  | 'talking'
  | 'wrapping'   // everyone is saying a last line
  | 'paused'     // the town's usage budget ran out: resumes after `pausedUntil`
  | 'ended';     // over; removed from the island shortly after

export interface ConvoInfo {
  id: string;              // `convo:<uuid>`
  kind: 'social';
  /**
   * Who started it: the player ("Go chat with…"), the town clock (a wakeup) or another chat (a
   * ripple: someone went to tell a neighbour about it). Missing = the player.
   */
  origin?: 'player' | 'wakeup' | 'ripple';
  /** Ripple generation: 1 for news from a chat, 2 for news of news… Missing = 0. */
  gen?: number;
  topic?: string;
  /** Where they meet: in front of this building (the invitee's house). */
  buildingId: string;
  /** Resident ids still in the circle, in speaking order (the one who started it first). */
  villagers: string[];
  /** Villagers who left early (they walk off). */
  gone: string[];
  /** The player stepped into the circle. */
  player: boolean;
  playerTyping: boolean;
  status: ConvoStatus;
  /** The villager thinking up their line right now (a "…" bubble). */
  speaking?: string;
  lines: number;
  maxLines: number;
  startedAt: number;
  updatedAt: number;
  pausedUntil?: number;
  /** One line for the UI: why it's paused, or how it ended. */
  note?: string;
  costUsd: number;
}

/** One plan usage window, as a percentage of the limit. */
export interface PlanWindow { used: number; resetsAt?: number }

/** The town's budget: what the plan has left and what the villagers' chatter has spent. */
export interface TownState {
  fiveHour?: PlanWindow;
  sevenDay?: PlanWindow;
  limitStatus?: 'allowed' | 'allowed_warning' | 'rejected';
  /** Extra (paid) usage is switched on for the plan: going over the limits would cost money. */
  extraUsage?: boolean;
  /** When plan usage was last read (ms). Missing = unknown so far. */
  checkedAt?: number;
  /** The town's own spend (social chatter) in the current 5-hour window. */
  spentUsd: number;
  tokens: number;
  /** Why villagers can't chat right now. Missing = they can. */
  blocked?: string;
  resumesAt?: number;
  /** Wakeups, energy and stats. */
  social?: TownSocial;
}

/** Town switches, stored with the player's settings under `TOWN_SETTINGS_KEY`. */
export interface TownSettings {
  /** The town only chats while the 5-hour window is under this percentage. */
  fiveHourCeiling: number;
  /** …and the weekly window under this one. */
  weekCeiling: number;
  /** Lines in a conversation before everyone says goodbye. */
  maxLines: number;
  /** What villagers call the player. Empty = "the player". */
  playerName: string;
  /** Villagers wander over to chat on their own (the town clock). */
  wakeups: boolean;
  /** About how often the town clock nudges someone, in minutes (give or take half). */
  wakeEveryMin: number;
}
export const TOWN_SETTINGS_KEY = 'town';
export const TOWN_DEFAULTS: TownSettings = { fiveHourCeiling: 70, weekCeiling: 80, maxLines: 8, playerName: '', wakeups: false, wakeEveryMin: 30 };

export interface HistoryItem {
  sessionId: string;
  title: string;
  firstPrompt?: string;
  lastModified: number;
  gitBranch?: string;
  cwd?: string;
  liveSessionId?: string;  // already running on the island
}

/** A git worktree of one of the island's repos (a pumpkin in its farm patch). */
export interface WorktreeInfo {
  path: string;
  buildingId: string;
  branch?: string;       // undefined when detached
  base?: string;         // what ahead/behind compare against, e.g. origin/main
  ahead: number;         // commits not on the base branch
  behind: number;
  dirty: number;         // uncommitted files
  mine: boolean;         // created by the island (a `codetown-…` worktree)
  lastCommit?: string;
  lastCommitAt?: number;
}

/** A Claude Code session running outside the island (in a terminal), seen through its transcript. */
export interface VisitorInfo {
  sessionId: string;
  buildingId: string;
  cwd: string;
  at: number;            // last transcript write (ms)
  title?: string;
}

/** A live mailbox terminal (PTY) on the server. They outlive the browser tab and can be re-attached. */
export interface TermInfo {
  termId: string;
  buildingId: string;
  cwd: string;
  startedAt: number;
  fg: string;            // foreground process name ("zsh", "claude", "vim"…)
  attached: boolean;     // a browser is currently showing it
}

/** Villager souls: each resident's mood line (emoji first) and who is dreaming (being consolidated). */
export interface SoulsState {
  moods: Record<string, string>;
  dreaming: string[];
}

/** One MCP server of a session, after a reconnect round. */
export interface McpServerInfo {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  error?: string;        // why its reconnect failed
}

export interface WorktreeDetail {
  path: string;
  status: string[];      // `git status --short`
  ignored: string[];     // ignored files and folders (`git worktree remove` deletes them too)
  log: string[];         // `git log base..HEAD --oneline`
  error?: string;
}

export interface StartOptions {
  model?: string;
  effort?: string;
  permissionMode?: string;
  worktree?: boolean;
}

export type ClientMsg =
  | { t: 'start'; reqId: string; buildingId: string; characterId?: string; hire?: boolean; prompt: string; opts: StartOptions; resume?: string; resumeCwd?: string; cwd?: string }
  | { t: 'send'; id: string; text: string }
  | { t: 'interrupt'; id: string }
  | { t: 'close'; id: string }
  | { t: 'read'; id: string }
  | { t: 'respond'; id: string; requestId: string; decision: 'allow' | 'always' | 'deny'; message?: string; answers?: Record<string, string> }
  | { t: 'setMode'; id: string; mode: string }
  | { t: 'transcript'; id: string }
  | { t: 'history'; buildingId: string; cwd?: string }
  | { t: 'historyLoad'; buildingId: string; sessionId: string; cwd?: string }
  | { t: 'worktree.inspect'; path: string }
  | { t: 'worktree.remove'; path: string; force: boolean }
  | { t: 'build'; parentId: string | null; name: string; git: boolean }
  | { t: 'exit' }
  | { t: 'rescan' }
  | { t: 'arrange'; blocks?: Record<string, { gx: number; gz: number }>; slots?: Record<string, Record<string, number>> }
  | { t: 'save'; key: string; value: unknown }
  | { t: 'track.save'; reqId: string; track: Omit<TrackDef, 'id' | 'created' | 'times'> }
  | { t: 'track.delete'; id: string }
  | { t: 'track.time'; id: string; run: TrackRun }
  | { t: 'task.save'; reqId: string; buildingId: string; task: TaskDraft }
  | { t: 'task.delete'; buildingId: string; id: string }
  | { t: 'task.comment'; reqId: string; buildingId: string; id: string; author: string; text: string }
  | { t: 'task.uncomment'; buildingId: string; id: string; index: number; at: string }
  | { t: 'board.columns'; reqId: string; buildingId: string; columns: Board['columns']; moves?: Record<string, string> }
  | { t: 'term.open'; termId: string; buildingId: string; cwd?: string; cols: number; rows: number }
  | { t: 'term.input'; termId: string; data: string }
  | { t: 'term.resize'; termId: string; cols: number; rows: number }
  | { t: 'term.close'; termId: string }
  | { t: 'term.escape'; termId: string }
  | { t: 'term.attach'; termId: string; cols: number; rows: number }
  | { t: 'visitor.stop'; sessionId: string }
  | { t: 'mcp.reconnect'; id: string }
  | { t: 'convo.start'; reqId: string; from: string; to: string; topic?: string }
  | { t: 'convo.join'; id: string }                       // the player steps into the circle
  | { t: 'convo.say'; id: string; text: string }          // empty text = pass (let them carry on)
  | { t: 'convo.typing'; id: string; typing: boolean }    // they wait while the player types
  | { t: 'convo.leave'; id: string }                      // the player steps out
  | { t: 'convo.end'; id: string }                        // the player breaks it up
  | { t: 'town.home' }                                    // kill switch: every conversation ends, everyone goes home
  | { t: 'town.nudge' };                                  // the town clock nudges someone now (same rules as a wakeup)

export type ServerMsg =
  | { t: 'hello'; world: WorldState; sessions: SessionSummary[]; claudeVersion?: string; commands: Record<string, CommandInfo[]>; player?: Record<string, unknown>; tracks?: TrackDef[]; worktrees?: WorktreeInfo[]; visitors?: VisitorInfo[]; terms?: TermInfo[]; souls?: SoulsState; boards?: Board[]; runs?: RunInfo[]; convos?: ConvoInfo[]; town?: TownState }
  | { t: 'commands'; id: string; commands: CommandInfo[] }
  | { t: 'souls'; souls: SoulsState }
  | { t: 'term.data'; termId: string; data: string }
  | { t: 'term.exit'; termId: string; code: number; error?: string; closed?: boolean }
  | { t: 'term.busy'; termId: string; process: string }
  | { t: 'term.attached'; termId: string; data: string }   // answer to term.attach: `data` replays the scrollback
  | { t: 'term.detached'; termId: string }                 // another browser took this terminal over
  | { t: 'terms'; terms: TermInfo[] }                      // the live terminals changed (open/close/exit/attach/foreground)
  | { t: 'visitor.stopped'; sessionId: string; error?: string }
  | { t: 'mcp.reconnected'; id: string; servers: McpServerInfo[]; error?: string }
  | { t: 'world'; world: WorldState }
  | { t: 'session'; session: SessionSummary }
  | { t: 'sessionRemoved'; id: string }
  | { t: 'entries'; id: string; entries: TranscriptEntry[]; reset?: boolean }
  | { t: 'history'; buildingId: string; cwd?: string; items: HistoryItem[] }
  | { t: 'worktrees'; worktrees: WorktreeInfo[]; visitors: VisitorInfo[] }
  | { t: 'player'; key: string; value: unknown }
  | { t: 'tracks'; tracks: TrackDef[] }
  | { t: 'track.saved'; reqId: string; id?: string; error?: string }
  | { t: 'board'; board: Board }
  | { t: 'runs'; runs: RunInfo[] }                         // scheduled cards that are due or running
  | { t: 'task.saved'; reqId: string; id?: string; error?: string }
  | { t: 'worktree.detail'; detail: WorktreeDetail }
  | { t: 'worktree.removed'; path: string; error?: string }
  | { t: 'historyTranscript'; sessionId: string; entries: TranscriptEntry[] }
  | { t: 'started'; reqId: string; id?: string; error?: string; session?: SessionSummary }
  | { t: 'built'; buildingId?: string; error?: string }
  | { t: 'toast'; level: 'info' | 'error'; text: string }
  | { t: 'bye'; stopped: number }
  | { t: 'convo'; convo: ConvoInfo }
  | { t: 'convoRemoved'; id: string }
  | { t: 'convo.started'; reqId: string; id?: string; error?: string }
  | { t: 'town'; town: TownState };

export const MODEL_CHOICES: { value: string; label: string }[] = [
  { value: '', label: 'Default' },
  { value: 'fable', label: 'Fable' },
  { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' },
];

export const EFFORT_CHOICES: { value: string; label: string }[] = [
  { value: '', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'X-High' },
  { value: 'max', label: 'Max' },
];

export const PERMISSION_CHOICES: { value: string; label: string; hint: string }[] = [
  { value: '', label: 'My settings', hint: 'Use the default mode from your Claude Code settings' },
  { value: 'default', label: 'Ask me', hint: 'Ask before edits and commands' },
  { value: 'acceptEdits', label: 'Auto-edit', hint: 'Accept file edits, ask for commands' },
  { value: 'auto', label: 'Auto', hint: 'Let the auto-mode classifier decide' },
  { value: 'plan', label: 'Plan first', hint: 'Read-only until you approve a plan' },
  { value: 'bypassPermissions', label: 'No limits', hint: 'Skip every permission check (careful!)' },
];
