import type {
  ClientMsg, CommandInfo, ConvoInfo, HistoryItem, McpServerInfo, ServerMsg, SessionSummary, SoulsState, StartOptions, TermInfo, TownState, TranscriptEntry, VisitorInfo, WorktreeDetail,
  WorktreeInfo, WorldState,
} from '../../shared/protocol.ts';
import type { Board, BoardColumn, RunInfo, TaskDraft } from '../../shared/tasks.ts';

type Listener = (msg: ServerMsg) => void;

/** Client-side mirror of the island: world, sessions and transcripts. */
export class Store {
  world?: WorldState;
  sessions = new Map<string, SessionSummary>();
  entries = new Map<string, TranscriptEntry[]>();
  /** Sessions whose whole transcript we hold (it came with `reset`). Live batches alone miss whatever came
   *  before we were listening, e.g. the history a resumed conversation starts with. */
  complete = new Set<string>();
  commands = new Map<string, CommandInfo[]>();
  claudeVersion?: string;
  worktrees: WorktreeInfo[] = [];
  visitors: VisitorInfo[] = [];
  terms: TermInfo[] = [];
  souls: SoulsState = { moods: {}, dreaming: [] };
  /** Task boards by building id (undefined until a server that has them says hello). */
  boards?: Map<string, Board>;
  /** Scheduled cards that are due or being worked on right now. */
  runs: RunInfo[] = [];
  /** Villager conversations by id (`convo:<uuid>`), ended ones included until the server removes them. */
  convos = new Map<string, ConvoInfo>();
  /** The town's budget; undefined until a server that has conversations says hello. */
  town?: TownState;
  private listeners = new Set<Listener>();

  on(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  apply(msg: ServerMsg) {
    switch (msg.t) {
      case 'hello':
        this.complete.clear(); // we may have missed batches while disconnected
        this.world = msg.world;
        this.sessions = new Map(msg.sessions.map((s) => [s.id, s]));
        this.commands = new Map(Object.entries(msg.commands ?? {}));
        this.claudeVersion = msg.claudeVersion;
        this.worktrees = msg.worktrees ?? [];
        this.visitors = msg.visitors ?? [];
        this.terms = msg.terms ?? [];
        this.souls = msg.souls ?? { moods: {}, dreaming: [] };
        this.boards = msg.boards ? new Map(msg.boards.map((b) => [b.buildingId, b])) : undefined;
        this.runs = msg.runs ?? [];
        // Whatever we held is stale after a reconnect: the hello is the whole truth.
        this.convos = new Map((msg.convos ?? []).map((c) => [c.id, c]));
        this.town = msg.town;
        break;
      case 'convo':
        this.convos.set(msg.convo.id, msg.convo);
        break;
      case 'convoRemoved':
        this.convos.delete(msg.id);
        this.entries.delete(msg.id);
        this.complete.delete(msg.id);
        break;
      case 'town':
        this.town = msg.town;
        break;
      case 'board':
        (this.boards ??= new Map()).set(msg.board.buildingId, msg.board);
        break;
      case 'runs':
        this.runs = msg.runs;
        break;
      case 'souls':
        this.souls = msg.souls;
        break;
      case 'terms':
        this.terms = msg.terms;
        break;
      case 'worktrees':
        this.worktrees = msg.worktrees;
        this.visitors = msg.visitors;
        break;
      case 'commands':
        this.commands.set(msg.id, msg.commands);
        break;
      case 'world':
        this.world = msg.world;
        break;
      case 'session':
        this.sessions.set(msg.session.id, msg.session);
        break;
      case 'started':
        if (msg.session && !this.sessions.has(msg.session.id)) this.sessions.set(msg.session.id, msg.session);
        break;
      case 'sessionRemoved':
        this.sessions.delete(msg.id);
        this.entries.delete(msg.id);
        this.commands.delete(msg.id);
        break;
      case 'entries': {
        if (msg.reset) this.complete.add(msg.id);
        const cur = msg.reset ? [] : this.entries.get(msg.id) ?? [];
        const seen = new Set(cur.map((e) => e.id));
        for (const e of msg.entries) if (!seen.has(e.id)) cur.push(e);
        this.entries.set(msg.id, cur);
        break;
      }
      default:
        break;
    }
    for (const fn of this.listeners) fn(msg);
  }

  live(): SessionSummary[] {
    return [...this.sessions.values()].filter((s) => s.status !== 'closed');
  }
}

export class Net {
  private ws?: WebSocket;
  private queue: string[] = [];
  private waiting = new Map<string, { resolve: (msg: ServerMsg) => void; reject: (err: Error) => void }>();
  private retry = 500;
  connected = false;
  onStatus?: (connected: boolean) => void;

  constructor(private store: Store) {
    this.connect();
  }

  private connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this.retry = 500;
      this.onStatus?.(true);
      for (const m of this.queue.splice(0)) ws.send(m);
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data) as ServerMsg;
      this.store.apply(msg);
      const key = this.keyOf(msg);
      if (key) {
        const cb = this.waiting.get(key);
        if (cb) {
          this.waiting.delete(key);
          cb.resolve(msg);
        }
      }
    };
    ws.onclose = () => {
      this.connected = false;
      // Nobody will answer what was asked on this connection.
      for (const w of this.waiting.values()) w.reject(new Error('Lost the connection to the island.'));
      this.waiting.clear();
      this.onStatus?.(false);
      setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 1.6, 5000);
    };
  }

  private keyOf(msg: ServerMsg): string | undefined {
    switch (msg.t) {
      case 'started': return `start:${msg.reqId}`;
      case 'history': return `history:${msg.buildingId}:${msg.cwd ?? ''}`;
      case 'historyTranscript': return `historyLoad:${msg.sessionId}`;
      case 'built': return 'build';
      case 'worktree.detail': return `wt:${msg.detail.path}`;
      case 'worktree.removed': return `wtrm:${msg.path}`;
      case 'track.saved': return `track:${msg.reqId}`;
      case 'task.saved': return `task:${msg.reqId}`;
      case 'visitor.stopped': return `visitorStop:${msg.sessionId}`;
      case 'mcp.reconnected': return `mcp:${msg.id}`;
      case 'convo.started': return `convo:${msg.reqId}`;
      default: return undefined;
    }
  }

  send(msg: ClientMsg) {
    const data = JSON.stringify(msg);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
    else this.queue.push(data);
  }

  private request<T extends ServerMsg>(key: string, msg: ClientMsg, timeoutMs = 60_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiting.get(key)?.reject !== fail) return;
        this.waiting.delete(key);
        reject(new Error('The island took too long to answer.'));
      }, timeoutMs);
      const fail = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.waiting.get(key)?.reject(new Error('Asked again before the answer came.'));
      this.waiting.set(key, { resolve: (m) => (clearTimeout(timer), resolve(m as T)), reject: fail });
      this.send(msg);
    });
  }

  /** Creates (no id) or updates a task on a building's board; resolves to its id. */
  async saveTask(buildingId: string, task: TaskDraft): Promise<string> {
    const reqId = Math.random().toString(36).slice(2);
    const res = await this.request<Extract<ServerMsg, { t: 'task.saved' }>>(`task:${reqId}`, { t: 'task.save', reqId, buildingId, task }, 15_000);
    if (!res.id) throw new Error(res.error ?? 'Couldn’t save the task.');
    return res.id;
  }

  /** Adds a comment to a task. */
  async commentTask(buildingId: string, id: string, author: string, text: string) {
    const reqId = Math.random().toString(36).slice(2);
    const res = await this.request<Extract<ServerMsg, { t: 'task.saved' }>>(`task:${reqId}`, { t: 'task.comment', reqId, buildingId, id, author, text }, 15_000);
    if (res.error) throw new Error(res.error);
  }

  /** Replaces a board's columns; `moves` sends tasks from removed columns elsewhere. */
  async setColumns(buildingId: string, columns: BoardColumn[], moves?: Record<string, string>) {
    const reqId = Math.random().toString(36).slice(2);
    const res = await this.request<Extract<ServerMsg, { t: 'task.saved' }>>(`task:${reqId}`, { t: 'board.columns', reqId, buildingId, columns, moves }, 15_000);
    if (res.error) throw new Error(res.error);
  }

  /** Saves a kart track as a new version file; resolves to its id. */
  async saveTrack(track: Extract<ClientMsg, { t: 'track.save' }>['track']): Promise<string> {
    const reqId = Math.random().toString(36).slice(2);
    const res = await this.request<Extract<ServerMsg, { t: 'track.saved' }>>(`track:${reqId}`, { t: 'track.save', reqId, track }, 15_000);
    if (!res.id) throw new Error(res.error ?? 'Couldn’t save the track.');
    return res.id;
  }

  async start(p: { buildingId: string; characterId?: string; hire?: boolean; prompt: string; opts: StartOptions; resume?: string; resumeCwd?: string; cwd?: string }) {
    const reqId = Math.random().toString(36).slice(2);
    const res = await this.request<Extract<ServerMsg, { t: 'started' }>>(`start:${reqId}`, { t: 'start', reqId, ...p });
    return res;
  }

  /** Past conversations in a building (or in `cwd`, one of its worktrees). */
  async history(buildingId: string, cwd?: string): Promise<HistoryItem[]> {
    const res = await this.request<Extract<ServerMsg, { t: 'history' }>>(`history:${buildingId}:${cwd ?? ''}`, { t: 'history', buildingId, cwd });
    return res.items;
  }

  async historyLoad(buildingId: string, sessionId: string, cwd?: string): Promise<TranscriptEntry[]> {
    const res = await this.request<Extract<ServerMsg, { t: 'historyTranscript' }>>(`historyLoad:${sessionId}`, { t: 'historyLoad', buildingId, sessionId, cwd });
    return res.entries;
  }

  async inspectWorktree(path: string): Promise<WorktreeDetail> {
    const res = await this.request<Extract<ServerMsg, { t: 'worktree.detail' }>>(`wt:${path}`, { t: 'worktree.inspect', path });
    return res.detail;
  }

  async removeWorktree(path: string, force: boolean): Promise<string | undefined> {
    const res = await this.request<Extract<ServerMsg, { t: 'worktree.removed' }>>(`wtrm:${path}`, { t: 'worktree.remove', path, force });
    return res.error;
  }

  /** Ends a visitor's Claude Code process in its terminal; resolves to an error message, if any. */
  async stopVisitor(sessionId: string): Promise<string | undefined> {
    const res = await this.request<Extract<ServerMsg, { t: 'visitor.stopped' }>>(`visitorStop:${sessionId}`, { t: 'visitor.stop', sessionId }, 15_000);
    return res.error;
  }

  /** Reconnects a session's MCP servers; resolves to their states, or throws the server's error. */
  async reconnectMcp(id: string): Promise<McpServerInfo[]> {
    const res = await this.request<Extract<ServerMsg, { t: 'mcp.reconnected' }>>(`mcp:${id}`, { t: 'mcp.reconnect', id }, 60_000);
    if (res.error) throw new Error(res.error);
    return res.servers;
  }

  /** Asks `from` to go and chat with `to`; resolves to the new conversation's id, or throws the server's reason. */
  async startConvo(from: string, to: string, topic?: string): Promise<string> {
    const reqId = Math.random().toString(36).slice(2);
    const res = await this.request<Extract<ServerMsg, { t: 'convo.started' }>>(`convo:${reqId}`, { t: 'convo.start', reqId, from, to, topic: topic || undefined }, 15_000);
    if (!res.id) throw new Error(res.error ?? 'They couldn’t get a chat going.');
    return res.id;
  }

  async build(parentId: string | null, name: string, git: boolean) {
    return this.request<Extract<ServerMsg, { t: 'built' }>>('build', { t: 'build', parentId, name, git });
  }
}
