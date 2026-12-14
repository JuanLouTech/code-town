import * as THREE from 'three';
import { PLAYER_ID, type ConvoInfo, type ServerMsg } from '../../../shared/protocol.ts';
import { curvedProject } from '../game/engine.ts';
import type { Island } from '../game/island.ts';
import type { Store } from '../net.ts';
import { h } from './panel.ts';

const SHOW_MS = 8000;
const NEAR = 14;       // beyond this (world units) a bubble shrinks to a little 💬
const MAX_CHARS = 160;

interface Line { text: string; until: number }
interface Bubble { el: HTMLElement; key: string }

const cut = (s: string) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > MAX_CHARS ? `${t.slice(0, MAX_CHARS - 1).trimEnd()}…` : t;
};

/**
 * Speech bubbles over the villagers in a conversation (and over the player, for what they said).
 * DOM elements projected like the name tags; one per speaker, created once and reused, and only
 * touched when their text or state changes.
 */
export class Bubbles {
  private layer = h('div', { style: 'position:fixed;inset:0;pointer-events:none' });
  private lines = new Map<string, Line>();       // speaker id -> their latest line
  private bubbles = new Map<string, Bubble>();   // speaker id -> its element
  private v = new THREE.Vector3();

  constructor(root: HTMLElement, private store: Store, private island: Island) {
    root.append(this.layer);
    store.on((msg: ServerMsg) => {
      // Only live batches: a `reset` is old history being loaded for the thread view.
      if (msg.t !== 'entries' || msg.reset || !msg.id.startsWith('convo:')) return;
      for (const e of msg.entries) {
        if (e.kind !== 'assistant' && e.kind !== 'user') continue;
        const who = e.kind === 'user' ? PLAYER_ID : e.author;
        if (who && e.text.trim()) this.lines.set(who, { text: cut(e.text), until: performance.now() + SHOW_MS });
      }
    });
  }

  private bubbleFor(id: string): Bubble {
    let b = this.bubbles.get(id);
    if (!b) {
      b = { el: h('div', { class: 'bubble' }), key: '' };
      this.bubbles.set(id, b);
      this.layer.append(b.el);
    }
    return b;
  }

  /** What `id` should show right now: the dots, their latest line, or nothing. */
  private contentOf(id: string, c: ConvoInfo | undefined, now: number): { kind: 'dots' } | { kind: 'text'; text: string } | undefined {
    if (id === PLAYER_ID ? c?.playerTyping : c?.speaking === id) return { kind: 'dots' };
    const l = this.lines.get(id);
    if (l && now < l.until) return { kind: 'text', text: l.text };
    return undefined;
  }

  update(camera: THREE.Camera) {
    const now = performance.now();
    const W = window.innerWidth, H = window.innerHeight;
    const player = this.island.player.pos;
    const seen = new Set<string>();
    const place = (id: string, pos: THREE.Vector3, height: number, c: ConvoInfo | undefined) => {
      const content = this.contentOf(id, c, now);
      if (!content) return;
      const far = pos.distanceTo(player) > NEAR;
      this.v.set(pos.x, pos.y + height, pos.z);
      curvedProject(this.v, camera, this.v);
      if (this.v.z > 1) return;
      const x = (this.v.x * 0.5 + 0.5) * W;
      const y = (-this.v.y * 0.5 + 0.5) * H;
      if (x < -50 || x > W + 50 || y < -20 || y > H + 20) return;
      const b = this.bubbleFor(id);
      seen.add(id);
      const key = `${content.kind}:${far ? 'far' : content.kind === 'text' ? content.text : ''}`;
      if (key !== b.key) {
        b.key = key;
        b.el.className = `bubble${far ? ' far' : ''}${id === PLAYER_ID ? ' mine' : ''}`;
        b.el.innerHTML = '';
        if (far) b.el.textContent = '💬';
        else if (content.kind === 'dots') b.el.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>';
        else b.el.textContent = content.text;
      }
      b.el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`;
      b.el.style.display = 'block';
    };

    for (const c of this.store.convos.values()) {
      for (const id of c.villagers) {
        const a = this.island.director.actors.get(id);
        if (a?.char.root.visible) place(id, a.pos, 2.75, c);
      }
      if (c.player || c.playerTyping) place(PLAYER_ID, player, 2.75, c);
    }
    // The player's own words stay up for a few seconds even if the conversation ended meanwhile.
    if (!seen.has(PLAYER_ID)) place(PLAYER_ID, player, 2.75, undefined);
    for (const [id, b] of this.bubbles) if (!seen.has(id)) b.el.style.display = 'none';
  }
}
