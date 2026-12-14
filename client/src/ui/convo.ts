import { TIRED_SHARE, energyAt } from '../../../shared/social.ts';
import type * as THREE from 'three';
import type { ConvoInfo, Participant, ServerMsg, ThreadInfo } from '../../../shared/protocol.ts';
import type { Island } from '../game/island.ts';
import type { Actor } from '../game/villagers.ts';
import type { Net, Store } from '../net.ts';
import { SPECIES_EMOJI, colorFor, type Hud } from './hud.ts';
import { h, type Panel } from './panel.ts';
import { PLAYER, TOWN, TranscriptView } from './transcript.ts';

/** Within this distance of a meeting spot the player can listen in and join. */
export const JOIN_RANGE = 4;
/** Walking farther than this from an open chat steps you out of it. */
const WALK_AWAY = 8;
const TYPING_EVERY = 2000;
const TYPING_IDLE = 4000;

const live = (c: ConvoInfo) => c.status !== 'ended';
const houseName = (a: Actor) => a.building?.name.split('/').pop() ?? '';
/** A time, with the weekday when it isn't today (weekly windows reset days away). */
const clock = (ms: number) => {
  const d = new Date(ms);
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { weekday: 'short' })} ${t}`;
};

/** Starting a chat from a villager's dialog, and listening in / joining one on the island. */
export class Convos {
  /** The conversation whose panel is open, if any. */
  private open?: string;

  constructor(private panel: Panel, private store: Store, private net: Net, private island: Island, private hud: Hud) {}

  // --- who can chat ------------------------------------------------------------------

  /** Why this villager can't start or join a chat right now (undefined = free). */
  whyBusy(a: Actor): string | undefined {
    if ([...this.store.convos.values()].some((c) => live(c) && c.villagers.includes(a.id))) return 'already chatting';
    const s = this.island.director.sessionOf(a);
    if (s && (s.status === 'starting' || s.status === 'working' || s.status === 'waiting')) return 'on a job';
    return undefined;
  }

  /** Why nobody can start a chat now (the town's budget), if so. */
  get blocked(): string | undefined {
    return this.store.town?.blocked;
  }

  // --- the picker --------------------------------------------------------------------

  /** "Go chat with…": pick a neighbour and an optional topic. Resolves true once the chat is under way. */
  pickPartner(from: Actor): Promise<boolean> {
    const { panel } = this;
    const others = [...this.island.director.actors.values()].filter((a) => a.kind === 'resident' && a !== from);
    others.sort((a, b) => a.name.localeCompare(b.name));
    let chosen: Actor | undefined;
    const go = h('button', { class: 'btn primary', 'data-field': '' }, '💬 Go') as HTMLButtonElement;
    go.disabled = true;
    const topic = h('input', { class: 'big', type: 'text', placeholder: 'What about? (optional)', maxlength: '200' }) as HTMLInputElement;
    const rows = new Map<Actor, HTMLElement>();
    const list = h('div', { class: 'convo-picker' });
    if (!others.length) list.append(h('div', { class: 'empty' }, 'There is nobody else on the island to chat with yet.'));
    for (const a of others) {
      const why = this.whyBusy(a);
      const v = this.store.town?.social?.villagers[a.id];
      const tired = v && v.tank > 0 && energyAt(v, v.tank) / v.tank < TIRED_SHARE;
      const row = h('button', { class: 'list-item convo-pick' + (why ? ' off' : ''), type: 'button' },
        h('span', { class: 'face' }, SPECIES_EMOJI[a.look.species]),
        h('span', { class: 't' }, a.name),
        h('span', { class: 'who' }, `🏡 ${houseName(a)}`),
        why ? h('span', { class: 'why' }, why) : tired ? h('span', { class: 'why', title: 'Low on social energy: they may not manage much of a chat' }, '💤 worn out') : null);
      if (why) row.setAttribute('aria-disabled', 'true');
      else row.addEventListener('click', () => {
        chosen = a;
        for (const [x, el] of rows) el.classList.toggle('sel', x === a);
        go.disabled = false;
        topic.focus();
      });
      rows.set(a, row);
      list.append(row);
    }
    const cancel = h('button', { class: 'btn' }, 'Never mind');
    const blocked = this.blocked;
    const foot = h('div', { class: 'row end' }, cancel, go);
    return new Promise<boolean>((resolve) => {
      let started = false;
      const doGo = async () => {
        if (!chosen || go.disabled) return;
        go.disabled = true;
        try {
          await this.net.startConvo(from.id, chosen.id, topic.value.trim());
          started = true;
          panel.close();
        } catch (err) {
          this.hud.toast(`💬 ${(err as Error).message}`, 'error');
          go.disabled = false;
        }
      };
      go.addEventListener('click', () => void doGo());
      topic.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void doGo();
        }
      });
      cancel.addEventListener('click', () => panel.close());
      panel.open({
        title: `💬 ${from.name} goes to chat with…`,
        color: colorFor(from.look.species),
        body: h('div', {}, blocked ? h('div', { class: 'convo-blocked' }, `⛔ ${blocked}`) : null, list, topic),
        foot,
        form: true,
        kind: 'chat',
        onClose: () => resolve(started),
      });
      if (blocked) {
        go.disabled = true;
        go.title = blocked;
      }
    });
  }

  // --- listening in and joining ------------------------------------------------------

  /** The live conversation the player is close enough to join, if any. */
  nearby(pos: THREE.Vector3): ConvoInfo | undefined {
    let best: ConvoInfo | undefined;
    let bestD = JOIN_RANGE;
    for (const c of this.store.convos.values()) {
      if (c.status === 'ended') continue;
      const spot = this.island.director.meetingSpot(c.buildingId);
      const d = spot ? Math.hypot(spot.x - pos.x, spot.z - pos.z) : Infinity;
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    return best;
  }

  private participants(c: ConvoInfo): Participant[] {
    const ids = [...new Set([...c.villagers, ...c.gone])];
    const vs = ids.map((id): Participant => {
      const a = this.island.director.actors.get(id);
      const sp = a?.look.species;
      return { id, kind: 'villager', name: a?.name ?? 'A villager', color: colorFor(sp), icon: sp ? SPECIES_EMOJI[sp] : '🐾' };
    });
    return [PLAYER, ...vs, TOWN];
  }

  private statusLine(c: ConvoInfo): string {
    switch (c.status) {
      case 'gathering': return 'gathering…';
      case 'talking': return `talking · line ${c.lines}/${c.maxLines}`;
      case 'wrapping': return 'wrapping up';
      case 'paused': return `⏸ paused${c.pausedUntil ? ` until ${clock(c.pausedUntil)}` : ''}${c.note ? `: ${c.note}` : ''}`;
      default: return `ended${c.note ? `: ${c.note}` : ''}`;
    }
  }

  /** Called every frame: stepping far away from the open chat steps you out of it. */
  update(pos: THREE.Vector3) {
    if (!this.open || this.panel.kind !== 'convo') return;
    const c = this.store.convos.get(this.open);
    const spot = c && this.island.director.meetingSpot(c.buildingId);
    if (spot && Math.hypot(spot.x - pos.x, spot.z - pos.z) > WALK_AWAY) this.panel.close();
  }

  /** Steps into the circle: a group thread with a composer. Closing it (any way) steps back out. */
  join(id: string) {
    const { panel, store, net } = this;
    const c0 = store.convos.get(id);
    if (!c0) return;
    const thread: ThreadInfo = { id, kind: 'group', participants: this.participants(c0) };
    const view = new TranscriptView(thread, () => panel.bodyEl());
    view.set(store.entries.get(id) ?? []);
    if (!store.complete.has(id)) net.send({ t: 'transcript', id }); // what we hold may be only the live tail

    const meta = h('div', { class: 'meta' });
    const text = h('textarea', { class: 'big', rows: '2', placeholder: 'Say something… (Enter to send, Shift+Enter for a new line)' }) as HTMLTextAreaElement;
    const send = h('button', { class: 'btn primary' }, '✉️ Say it') as HTMLButtonElement;
    const pass = h('button', { class: 'btn', title: 'Let them carry on without you' }, '🤐 Pass') as HTMLButtonElement;
    const leave = h('button', { class: 'btn' }, '🚶 Leave') as HTMLButtonElement;
    const end = h('button', { class: 'btn small danger', title: 'Break up the chat for everyone' }, 'End chat') as HTMLButtonElement;

    // They wait while we type, so say so (at most every 2 s) and say when we stopped.
    let typingOn = false, lastSent = 0, idle = 0;
    const setTyping = (on: boolean) => {
      clearTimeout(idle);
      if (on) idle = window.setTimeout(() => setTyping(false), TYPING_IDLE);
      const now = Date.now();
      if (on ? typingOn && now - lastSent < TYPING_EVERY : !typingOn) return;
      typingOn = on;
      lastSent = now;
      net.send({ t: 'convo.typing', id, typing: on });
    };
    text.addEventListener('input', () => setTyping(text.value.length > 0));
    const doSend = () => {
      const v = text.value.trim();
      if (!v) return;
      text.value = '';
      setTyping(false);
      net.send({ t: 'convo.say', id, text: v });
    };
    send.addEventListener('click', doSend);
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        doSend();
      }
    });
    pass.addEventListener('click', () => {
      setTyping(false);
      net.send({ t: 'convo.say', id, text: '' });
    });
    leave.addEventListener('click', () => panel.close()); // onClose below sends convo.leave
    end.addEventListener('click', () => net.send({ t: 'convo.end', id }));

    let ended = false;
    const refresh = () => {
      const c = store.convos.get(id);
      if (!c) return;
      const here = c.villagers.map((v) => thread.participants.find((p) => p.id === v)).filter((p): p is Participant => !!p);
      meta.innerHTML = '';
      meta.append(h('span', {}, [...here.map((p) => `${p.icon} ${p.name}`), c.player ? 'you' : ''].filter(Boolean).join(' · ')));
      if (c.gone.length) meta.append(h('span', {}, `🚶 left: ${c.gone.map((v) => thread.participants.find((p) => p.id === v)?.name ?? '?').join(', ')}`));
      meta.append(h('span', {}, this.statusLine(c)));
      if (c.topic) meta.append(h('span', { class: 'meta-title', title: c.topic }, `📝 ${c.topic}`));
      ended = c.status === 'ended';
      for (const el of [text, send, pass, end]) el.disabled = ended;
      if (ended) text.placeholder = 'This chat is over.';
    };

    const unsub = store.on((msg: ServerMsg) => {
      if (msg.t === 'entries' && msg.id === id) {
        if (msg.reset) view.set(store.entries.get(id) ?? []);
        else view.append(msg.entries);
      } else if (msg.t === 'convo' && msg.convo.id === id) refresh();
      else if (msg.t === 'convoRemoved' && msg.id === id) {
        ended = true; // the server dropped it: nothing to leave any more
        panel.close();
      }
    });

    this.open = id;
    net.send({ t: 'convo.join', id });
    const body = panel.open({
      title: `💬 Chat${c0.topic ? ` · ${c0.topic}` : ''}`,
      subtitle: meta,
      color: '#5b8fd9',
      kind: 'convo',
      body: view.el,
      foot: h('div', {},
        h('div', { class: 'composer' }, text, h('div', { class: 'row' }, send)),
        h('div', { class: 'row conv-actions' }, pass, leave, h('div', { class: 'spacer' }), end)),
      onClose: () => {
        unsub();
        setTyping(false);
        if (!ended) net.send({ t: 'convo.leave', id });
        if (this.open === id) this.open = undefined;
      },
    });
    refresh();
    requestAnimationFrame(() => (body.scrollTop = body.scrollHeight));
    setTimeout(() => text.focus(), 60);
  }
}
