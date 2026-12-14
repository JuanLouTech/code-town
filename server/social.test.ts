// Social life: stats, energy and the town clock. Run with `npm test`. No model is ever called here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { TOWN_DEFAULTS, type ConvoInfo, type SessionSummary } from '../shared/protocol.ts';
import { ENERGY_REFILL_MS, chattyWindow, energyAt, tankFor, wakeDelayMs } from '../shared/social.ts';
import type { Convos } from './convos.ts';
import type { SessionManager } from './sessions.ts';
import { Social, Wakeups, pickWeighted } from './social.ts';
import { Souls } from './souls.ts';
import type { TownBudget } from './town.ts';
import type { World } from './world.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codetown-social-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const NAMES = ['Ann', 'Bo', 'Cy'];
const ids = NAMES.map((_, i) => `farm#${i}`);

/** A town of three with a souls folder each; stats as given (missing = no stats.json). */
function town(stats: (Partial<Record<string, number>> | undefined)[] = [], budget: Partial<TownBudget> = {}) {
  const data = fs.mkdtempSync(path.join(tmp, 't-'));
  fs.mkdirSync(path.join(data, 'residents'));
  const souls = new Souls(data);
  ids.forEach((id, i) => {
    const d = souls.dirFor(id)!;
    if (stats[i]) {
      fs.writeFileSync(path.join(d, 'stats.json'), JSON.stringify(stats[i]));
      fs.writeFileSync(path.join(d, 'SOUL.md'), `# ${NAMES[i]}`);
    }
  });
  const world = {
    buildings: () => [{ id: 'b1', residents: ids.map((id, i) => ({ id, name: NAMES[i], look: { species: 'cat' } })) }],
  } as unknown as World;
  const fake = {
    settings: () => ({ ...TOWN_DEFAULTS, wakeups: true }),
    check: async () => ({}),
    quick: () => ({}),
    known: () => true,
    spend: () => {},
    noteRateLimit: () => {},
    ...budget,
  } as unknown as TownBudget;
  const social = new Social(world, souls, fake, data, data);
  return { social, souls, budget: fake, data };
}

/** Convos and sessions stand-ins that record what the town clock asked for. */
function clock(social: Social, budget: TownBudget, rolls: number[], opts: { convos?: ConvoInfo[]; busy?: string[]; open?: string[] } = {}) {
  const begun: { from: string; to: string; origin?: string; opener?: string }[] = [];
  const convos = {
    list: () => opts.convos ?? [],
    full: () => (opts.convos?.length ?? 0) >= 2,
    whyBusy: (id: string) => (opts.busy?.includes(id) ? 'is busy with a job' : undefined),
    begin: async (from: string, to: string, o: { origin?: string; opener?: string }) => {
      begun.push({ from, to, ...o });
      return 'convo:x';
    },
  } as unknown as Convos;
  const sessions = {
    list: () => (opts.open ?? []).map((characterId) => ({ characterId, status: 'idle' }) as SessionSummary),
  } as unknown as SessionManager;
  let i = 0;
  const toasts: string[] = [];
  const w = new Wakeups(social, convos, budget, sessions, () => true, () => rolls[i++ % rolls.length]);
  w.onToast = (t) => toasts.push(t);
  return { w, begun, toasts };
}

test('weighted dice: chance follows weight, zero weight never wins', () => {
  const items = [{ item: 'a', w: 1 }, { item: 'b', w: 0 }, { item: 'c', w: 3 }];
  assert.equal(pickWeighted(items, 0), 'a');
  assert.equal(pickWeighted(items, 0.24), 'a');
  assert.equal(pickWeighted(items, 0.26), 'c');
  assert.equal(pickWeighted(items, 0.999), 'c');
  assert.equal(pickWeighted([{ item: 'x', w: 0 }], 0.5), undefined);
  assert.equal(pickWeighted([], 0.5), undefined);
});

test('energy refills with time up to a full tank; the clock and chatty numbers', () => {
  const tank = tankFor({ sociable: 3, chatty: 3, curious: 3, focused: 3 });
  assert.equal(tank, 10);
  const now = 1_000_000_000;
  assert.equal(energyAt(undefined, tank, now), 10);
  assert.equal(energyAt({ value: 2, at: now }, tank, now), 2);
  assert.equal(energyAt({ value: 2, at: now }, tank, now + ENERGY_REFILL_MS / 2), 7);
  assert.equal(energyAt({ value: 2, at: now }, tank, now + ENERGY_REFILL_MS * 3), 10);
  assert.deepEqual(chattyWindow(1), { min: 1, auto: 3 });
  assert.equal(wakeDelayMs(30, 0), 15 * 60_000);
  assert.equal(wakeDelayMs(30, 1), 45 * 60_000);
});

test('stats come from stats.json (clamped), defaults until then; energy drains and the file stays small', () => {
  const { social, data } = town([{ sociable: 5, chatty: 9, curious: 0, focused: 2.4 }]);
  assert.deepEqual(social.statsOf(ids[0]), { sociable: 5, chatty: 5, curious: 3, focused: 2 });
  assert.deepEqual(social.statsOf(ids[1]), { sociable: 3, chatty: 3, curious: 3, focused: 3 });
  assert.deepEqual(social.energyOf(ids[0]), { value: 14, tank: 14 });

  social.drain(ids[0], 4);
  assert.ok(Math.abs(social.energyOf(ids[0]).value - 10) < 0.01);
  assert.equal(social.drain(ids[1], 20), 0);
  assert.ok(social.energyOf(ids[1]).value < 0.001); // a hair refilled already, a moment later
  assert.ok(social.low(ids[1]));
  const saved = JSON.parse(fs.readFileSync(path.join(data, 'convos', 'social.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved.energy).sort(), [ids[0], ids[1]]);

  const s = social.state(true, 123);
  assert.equal(s.nextAt, 123);
  assert.equal(s.villagers[ids[0]].stats?.sociable, 5);
  assert.equal(s.villagers[ids[1]].stats, undefined);
  assert.deepEqual({ value: s.villagers[ids[2]].value, at: s.villagers[ids[2]].at }, { value: 10, at: 0 }); // full: stable
  assert.equal(social.state(false, 123).nextAt, undefined);
});

test('stats are rolled once from the soul; the dice fill what it doesn’t say', async () => {
  const { social, souls } = town();
  let asked = 0;
  social.ask = async () => {
    asked++;
    return { sociable: 4, chatty: 0, curious: 0, focused: 2, why: 'Out every evening, never misses a deadline.' };
  };
  await social.ensureStats(ids[2]); // no SOUL.md yet: no roll, no file
  assert.equal(asked, 0);
  assert.equal(fs.existsSync(path.join(souls.dirFor(ids[2])!, 'stats.json')), false);
  assert.equal(social.hasSoul(ids[2]), false);

  fs.writeFileSync(path.join(souls.dirFor(ids[2])!, 'SOUL.md'), '# Cy\nA night owl.');
  await Promise.all([social.ensureStats(ids[2]), social.ensureStats(ids[2])]);
  await social.ensureStats(ids[2]);
  assert.equal(asked, 1);
  const f = JSON.parse(fs.readFileSync(path.join(souls.dirFor(ids[2])!, 'stats.json'), 'utf8'));
  assert.deepEqual(f.dice, ['chatty', 'curious']);
  assert.equal(f.sociable, 4);
  assert.equal(f.focused, 2);
  for (const k of f.dice) assert.ok(f[k] >= 1 && f[k] <= 5);
  assert.deepEqual(social.statsOf(ids[2]), { sociable: 4, chatty: f.chatty, curious: f.curious, focused: 2 });
});

test('reading stats never creates a soul folder', () => {
  const { social, souls } = town();
  fs.rmSync(souls.dirFor(ids[1])!, { recursive: true });
  social.statsOf(ids[1]);
  social.state(true);
  assert.equal(fs.existsSync(souls.dirFor(ids[1], false)!), false);
});

test('a wakeup: the dice pick a rested villager and someone to visit, and the town says so', async () => {
  const all = { sociable: 3, chatty: 3, curious: 1, focused: 1 };
  const { social, budget } = town([all, all, all]);
  social.drain(ids[0], 6); // Ann has 4/10: too tired to set out, still fine to visit
  const { w, begun, toasts } = clock(social, budget, [0, 0.99, 0.99]);
  const out = await w.nudge();
  assert.equal(out.started, true);
  // First roll (0) among Bo and Cy → Bo; then the visit roll (0.99) among Ann and Cy → Cy; curious 1 at 0.99 → catch up.
  assert.deepEqual(begun, [{ from: ids[1], to: ids[2], origin: 'wakeup', opener: 'catch-up' }]);
  assert.equal(out.text, 'Bo → Cy');
  assert.match(toasts[0], /Bo wandered over to Cy's/);
  assert.equal(social.last?.text, 'Bo → Cy');
  assert.ok(social.pairCooling(ids[1], ids[2]));
});

test('only villagers with a soul wander off on their own', async () => {
  const all = { sociable: 3, chatty: 3, curious: 3, focused: 1 };
  const { social, budget, souls } = town([all, all, all]);
  fs.rmSync(path.join(souls.dirFor(ids[0])!, 'SOUL.md'));
  fs.rmSync(path.join(souls.dirFor(ids[1])!, 'SOUL.md'));
  const { w, begun } = clock(social, budget, [0]);
  const out = await w.nudge();
  assert.equal(out.text, 'Cy looked around, but nobody was free to visit.');
  assert.equal(begun.length, 0);
});

test('a wakeup respects the gates: unknown usage, budget, a chat going, cooling pairs, busy and focused villagers', async () => {
  const all = { sociable: 3, chatty: 3, curious: 3, focused: 5 };
  {
    const { social, budget } = town([all, all, all], { known: () => false });
    const { w, begun } = clock(social, budget, [0]);
    assert.match((await w.nudge()).text, /plan usage is unknown/);
    assert.equal(begun.length, 0);
  }
  {
    const { social, budget } = town([all, all, all], { check: async () => ({ blocked: 'The week is 90% used.' }) });
    const { w } = clock(social, budget, [0]);
    assert.match((await w.nudge()).text, /The week is 90% used/);
  }
  {
    const { social, budget } = town([all, all, all]);
    const going = { origin: 'wakeup', status: 'talking' } as ConvoInfo;
    const { w } = clock(social, budget, [0], { convos: [going] });
    assert.match((await w.nudge()).text, /wandering chat is still going/);
  }
  {
    // Ann is on a job, Bo and Cy just chatted: Bo sets out and finds nobody.
    const { social, budget } = town([all, all, all]);
    social.pairChatted(ids[1], ids[2]);
    const { w, begun } = clock(social, budget, [0], { busy: [ids[0]] });
    const out = await w.nudge();
    assert.equal(out.started, false);
    assert.match(out.text, /Bo looked around, but nobody was free/);
    assert.equal(begun.length, 0);
  }
  {
    // Ann has an open job and focused 5 (90%): a low roll keeps her in.
    const { social, budget } = town([all, all, all]);
    const { w } = clock(social, budget, [0, 0.1], { open: [ids[0]] });
    assert.equal((await w.nudge()).text, 'Ann stayed in, focused on work.');
  }
});
