import { PLAYER_ID, TOWN_ID, type Participant, type ThreadInfo, type TranscriptEntry, type WorldState } from '../../../shared/protocol.ts';
import { SPECIES_EMOJI, colorFor } from './hud.ts';
import { h, type Panel } from './panel.ts';
import { PLAYER, TOWN, TranscriptView } from './transcript.ts';

/**
 * Dev-only (`?demo=thread`): a group thread full of made-up messages, for tuning how group chats
 * look before the conversation engine makes them real. Nothing here touches a session or the server.
 */
export function openDemoThread(panel: Panel, world: WorldState) {
  const residents = world.properties.flatMap((p) => p.buildings.flatMap((b) => b.residents));
  const pick = (i: number, name: string, species: 'dog' | 'cat'): Participant => {
    const r = residents[i];
    const sp = r?.look.species ?? species;
    return { id: r?.id ?? `demo-${i}`, kind: 'villager', name: r?.name ?? name, color: colorFor(sp), icon: SPECIES_EMOJI[sp] };
  };
  const a = pick(0, 'Pip', 'dog');
  const b = pick(1, 'Mochi', 'cat');
  const thread: ThreadInfo = { id: 'demo', kind: 'group', participants: [PLAYER, a, b, TOWN] };

  const now = Date.now();
  const yesterday = now - 86_400_000;
  let n = 0;
  const at = (base: number, minAgo: number) => base - minAgo * 60_000;
  const msg = (author: string | undefined, kind: TranscriptEntry['kind'], text: string, ts: number, extra: Partial<TranscriptEntry> = {}): TranscriptEntry =>
    ({ id: `demo-${n++}`, ts, kind, text, author, ...extra });
  const entries: TranscriptEntry[] = [
    msg(TOWN_ID, 'nudge', '[Town nudge]\n☀️ Morning stroll: say hi to someone and find a small thing to chat about.', at(yesterday, 95)),
    msg(a.id, 'assistant', `Morning, ${b.name}! Have you seen the kart track? The cones moved again.`, at(yesterday, 94)),
    msg(b.id, 'assistant', 'Wasn’t me. I was napping on the porch.', at(yesterday, 93)),
    msg(b.id, 'assistant', 'Okay, maybe a *little bit* me.', at(yesterday, 93)),
    msg(PLAYER_ID, 'user', 'Ha! Put them back before the race, you two.', at(yesterday, 90)),
    msg(undefined, 'system', '🌙 The conversation wrapped up', at(yesterday, 88)),
    msg(a.id, 'assistant', 'Back at it. I think the plaza bench overlaps a fence post. Let me sniff around.', at(now, 12)),
    msg(a.id, 'tool', 'Reading `client/src/game/props.ts`', at(now, 12), { tool: 'Read' }),
    msg(a.id, 'tool', 'Searching for `bench`', at(now, 11), { tool: 'Grep' }),
    msg(a.id, 'assistant', 'Found it: the bench sits **half a tile** into the fence.', at(now, 10)),
    msg(b.id, 'assistant', 'Half a tile! Unacceptable. Shall we ask the gardener before we move anything?', at(now, 9)),
    msg(PLAYER_ID, 'user', 'Good catch, both of you.', at(now, 5)),
    msg(PLAYER_ID, 'user', 'Leave a comment on the card and we’ll fix it tomorrow.', at(now, 5)),
  ];

  const view = new TranscriptView(thread, () => panel.bodyEl());
  view.set(entries);
  const text = h('textarea', { class: 'big', rows: '2', placeholder: 'Type to see your own bubbles (stays in this window)…' }) as HTMLTextAreaElement;
  const send = h('button', { class: 'btn primary' }, '✉️ Send');
  const doSend = () => {
    const v = text.value.trim();
    if (!v) return;
    view.append([msg(PLAYER_ID, 'user', v, Date.now())]);
    text.value = '';
  };
  send.addEventListener('click', doSend);
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      doSend();
    }
  });
  const who = thread.participants.filter((p) => p.kind === 'villager').map((p) => `${p.icon} ${p.name}`).join(' · ');
  const body = panel.open({
    title: '🧪 Demo group thread',
    subtitle: `${who} · you · made-up messages, nothing is sent`,
    color: '#9b6fd1',
    body: view.el,
    foot: h('div', { class: 'composer' }, text, h('div', { class: 'row end' }, send)),
  });
  requestAnimationFrame(() => (body.scrollTop = body.scrollHeight));
  setTimeout(() => text.focus(), 50);
}
