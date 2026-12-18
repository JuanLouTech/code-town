import { TOWN_DEFAULTS, TOWN_SETTINGS_KEY, type PlanWindow, type ServerMsg, type TownSettings } from '../../../shared/protocol.ts';
import { SCHEDULE_SWITCH_KEY } from '../../../shared/tasks.ts';
import type { Net, Store } from '../net.ts';
import type { Saves } from '../save.ts';
import { field, h } from './panel.ts';

/** The player's town switches over the defaults. */
export function townSettings(saves: Saves): TownSettings {
  return { ...TOWN_DEFAULTS, ...(saves.local<Partial<TownSettings>>(TOWN_SETTINGS_KEY) ?? {}) };
}

const pct = (w?: PlanWindow) => (w ? `${Math.round(w.used)}%` : '?');
/** A time, with the weekday when it isn't today (weekly windows reset days away). */
const clock = (ms: number) => {
  const d = new Date(ms);
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { weekday: 'short' })} ${t}`;
};
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));

/** One usage bar with the town's ceiling marked on it. */
function usageBar(label: string, w: PlanWindow | undefined, ceiling: number) {
  const used = w ? Math.min(100, Math.max(0, w.used)) : 0;
  const bar = h('div', { class: 'town-bar' },
    h('div', { class: `fill${w && used >= ceiling ? ' over' : ''}`, style: `width:${used}%` }),
    h('div', { class: 'ceil', style: `left:${ceiling}%`, title: `The town stops chatting at ${ceiling}%` }));
  const reset = w?.resetsAt ? ` · resets ${clock(w.resetsAt)}` : '';
  return h('div', { class: 'town-usage' }, h('div', { class: 'town-usage-label' }, `${label}: ${w ? `${Math.round(w.used)}% used` : 'unknown'} (ceiling ${ceiling}%)${reset}`), bar);
}

/** The HUD chip (chats running, plan usage, kill switch) and the "Town chatter" options section. */
export class TownMeter {
  private chip = h('div', { class: 'town-chip' });

  constructor(root: HTMLElement, private store: Store, private net: Net, private saves: Saves) {
    this.chip.style.display = 'none';
    root.append(this.chip);
    store.on((msg: ServerMsg) => {
      if (msg.t === 'convo' || msg.t === 'convoRemoved' || msg.t === 'town' || msg.t === 'hello') this.render();
    });
  }

  /** Redraws the chip (also when the ceilings changed). */
  render() {
    const chats = [...this.store.convos.values()].filter((c) => c.status !== 'ended').length;
    const t = this.store.town;
    const wakeups = t?.social?.wakeups;
    if (!chats && !t?.blocked && !wakeups) {
      this.chip.style.display = 'none';
      return;
    }
    const cfg = townSettings(this.saves);
    const row = (...kids: (Node | string)[]) => h('div', { class: 'row' }, ...kids);
    this.chip.innerHTML = '';
    this.chip.append(row(h('b', {}, `💬 ${chats} chat${chats === 1 ? '' : 's'}`)));
    if (t?.checkedAt) {
      this.chip.append(row(`5h ${pct(t.fiveHour)} / ${cfg.fiveHourCeiling}% · 7d ${pct(t.sevenDay)} / ${cfg.weekCeiling}%`));
    } else this.chip.append(row('plan usage unknown'));
    if (t?.extraUsage) {
      this.chip.append(h('span', { class: 'warn', title: 'Extra (paid) usage is on for your plan: going over the limits would cost real money.' }, '⚠'));
    }
    if (t?.blocked) this.chip.append(row(h('span', { class: 'blocked' }, `⛔ ${t.blocked}${t.resumesAt ? ` (until ${clock(t.resumesAt)})` : ''}`)));
    if (wakeups) {
      const last = t?.social?.last;
      const text = last ? `🎲 wakeups on · last ${clock(last.at)} ${last.text}` : '🎲 wakeups on';
      this.chip.append(row(h('span', { class: 'wake', title: text }, text)));
    }
    const home = h('button', { class: 'btn small danger', title: 'End every conversation and send everyone home' }, '🏠 Everyone home');
    home.addEventListener('click', () => this.net.send({ t: 'town.home' }));
    this.chip.append(row(home));
    this.chip.style.display = '';
  }

  /** The options section: ceilings, line limit, the player's name, and read-only usage. */
  settingsSection(): HTMLElement {
    const root = h('div', { class: 'town-settings' }, h('div', { class: 'town-settings-title' }, '💬 Town chatter'));
    const usage = h('div');
    const paint = () => {
      const cfg = townSettings(this.saves);
      const t = this.store.town;
      usage.innerHTML = '';
      usage.append(
        usageBar('5-hour window', t?.fiveHour, cfg.fiveHourCeiling),
        usageBar('Weekly window', t?.sevenDay, cfg.weekCeiling),
        h('div', { class: 'note' }, t
          ? `Town spend this 5-hour window: $${t.spentUsd.toFixed(2)} · ${t.tokens.toLocaleString()} tokens${t.checkedAt ? '' : ' · plan usage not read yet'}`
          : 'No town numbers yet.'));
    };
    const wake = h('div', { class: 'note' });
    const paintWake = () => {
      const s = this.store.town?.social;
      const parts: string[] = [];
      if (s?.wakeups && s.nextAt) parts.push(`Next nudge around ${clock(s.nextAt)}`);
      if (s?.last) parts.push(`Last: ${clock(s.last.at)} · ${s.last.text}`);
      wake.textContent = parts.join(' — ');
    };
    const unsub = this.store.on((msg) => {
      // The options notebook was closed (its body is gone from the page): stop listening.
      if (!root.isConnected) unsub();
      else if (msg.t === 'town') {
        paint();
        paintWake();
      }
    });
    paint();
    paintWake();

    const cfg = townSettings(this.saves);
    const save = (patch: Partial<TownSettings>) => {
      this.saves.set(TOWN_SETTINGS_KEY, { ...townSettings(this.saves), ...patch });
      paint();
      this.render();
    };
    const num = (key: 'fiveHourCeiling' | 'weekCeiling' | 'maxLines' | 'wakeEveryMin', lo: number, hi: number) => {
      const input = h('input', { class: 'big town-num', type: 'number', min: String(lo), max: String(hi), step: '1', 'data-field': '' }) as HTMLInputElement;
      input.value = String(cfg[key]);
      input.addEventListener('input', () => {
        if (input.value.trim() && Number.isFinite(input.valueAsNumber)) save({ [key]: clamp(input.valueAsNumber, lo, hi) });
      });
      input.addEventListener('blur', () => (input.value = String(townSettings(this.saves)[key])));
      return input;
    };
    const name = h('input', { class: 'big', type: 'text', placeholder: 'the player', maxlength: '40', 'data-field': '' }) as HTMLInputElement;
    name.value = cfg.playerName;
    name.addEventListener('input', () => save({ playerName: name.value.trim() }));

    const sw = h('button', { class: 'kb-switch town-switch', title: 'The town clock sends one villager to chat with another on its own' });
    const paintSwitch = () => {
      const on = townSettings(this.saves).wakeups;
      sw.classList.toggle('on', on);
      sw.textContent = `🎲 Villagers chat on their own: ${on ? 'on' : 'off'}`;
    };
    paintSwitch();
    sw.addEventListener('click', () => {
      save({ wakeups: !townSettings(this.saves).wakeups });
      paintSwitch();
    });
    const nudge = h('button', { class: 'btn small' }, '🎲 Nudge now');
    nudge.addEventListener('click', () => this.net.send({ t: 'town.nudge' }));

    root.append(
      usage,
      field('5-hour ceiling (%)', num('fiveHourCeiling', 10, 95), 'Villagers only chat while the 5-hour plan window is under this. 10–95.'),
      field('Weekly ceiling (%)', num('weekCeiling', 10, 95), 'Same for the weekly window. 10–95.'),
      field('Max lines per chat', num('maxLines', 4, 16), 'How many lines before everyone says goodbye. 4–16.'),
      sw,
      field('About every (minutes)', num('wakeEveryMin', 10, 180), 'The town clock nudges one villager about this often, give or take half. 10–180.'),
      field('Wake someone now', h('div', { class: 'town-nudge-row' }, nudge), 'Wake someone now, with the same rules: budget, energy, who’s free.'),
      wake,
      field('What villagers call you', name, 'Empty means “the player”.'));
    return h('div', {}, root, this.scheduleSection());
  }

  /** The master switch for scheduled cards, the same one at the top of the town's notice board. */
  private scheduleSection(): HTMLElement {
    const sw = h('button', { class: 'kb-switch town-switch', title: 'Cards fire on their own only while this is on' });
    const paint = () => {
      const on = this.saves.local<boolean>(SCHEDULE_SWITCH_KEY) === true;
      sw.classList.toggle('on', on);
      sw.textContent = `⏰ Scheduled runs: ${on ? 'on' : 'off'}`;
    };
    paint();
    sw.addEventListener('click', () => {
      this.saves.set(SCHEDULE_SWITCH_KEY, this.saves.local<boolean>(SCHEDULE_SWITCH_KEY) !== true);
      paint();
    });
    return h('div', { class: 'town-settings' }, h('div', { class: 'town-settings-title' }, '⏰ Scheduled cards'), sw,
      h('div', { class: 'note' }, 'Cards with a time fire on their own only while this is on. Turning it back on never replays what was missed. Also on the town square’s notice board (B away from any yard).'));
  }
}
