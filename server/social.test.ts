// Social life: stats, energy and the town clock. Run with `npm test`. No model is ever called here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { TOWN_DEFAULTS, type ConvoInfo, type SessionSummary } from '../shared/protocol.ts';
import {
  ENERGY_REFILL_MS, TIES_MAX, TIE_COOL_MS, affinityAt, chattyWindow, energyAt, nextTie, partnerWeight, pruneTies, rippleChance, tankFor, wakeDelayMs,
  type Felt, type Tie,
} from '../shared/social.ts';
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
  const begun: { from: string; to: string; origin?: string; opener?: string; topic?: string; gen?: number }[] = [];
  const convos = {
    list: () => opts.convos ?? [],
    full: () => (opts.convos?.length ?? 0) >= 2,
    whyBusy: (id: string) => (opts.busy?.includes(id) ? 'is busy with a job' : undefined),
    begin: async (from: string, to: string, o: { origin?: string; opener?: string; topic?: string; gen?: number }) => {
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
  w.rippleDelayMs = 0;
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

// ── Stage 3b: relationships and ripples ─────────────────────────────────

test('ties: gains shrink near the top, cooler costs a point, facts newest first, six days apart cools one', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  let tie = nextTie(undefined, { name: 'Bo', felt: 'warmer', fact: 'loves trains' }, now);
  assert.deepEqual(tie, { name: 'Bo', affinity: 1.5, talks: 1, last: new Date(now).toISOString(), facts: ['loves trains'] });
  tie = nextTie(tie, { name: 'Bo', fact: 'naps at noon' }, now); // same: 0.4 × 0.85 = 0.34
  assert.equal(tie.affinity, 1.84);
  tie = nextTie(tie, { name: 'Bo', felt: 'cooler', fact: 'hums a lot' }, now);
  assert.equal(tie.affinity, 0.84);
  assert.equal(tie.talks, 3);
  assert.deepEqual(tie.facts, ['hums a lot', 'naps at noon']);
  assert.equal(nextTie({ ...tie, affinity: 0.5 }, { name: 'Bo', felt: 'cooler' }, now).affinity, 0);
  const four = { ...tie, affinity: 4 };
  assert.equal(affinityAt(four, now + TIE_COOL_MS), 3);
  assert.equal(affinityAt(four, now + 10 * TIE_COOL_MS), 0);
  assert.equal(affinityAt(undefined, now), 0);
  // Near the top a warm chat barely moves it, and nothing passes 10.
  assert.equal(nextTie({ ...tie, affinity: 9 }, { name: 'Bo', felt: 'warmer' }, now).affinity, 9.15);
  assert.equal(nextTie({ ...tie, affinity: 10 }, { name: 'Bo', felt: 'warmer' }, now).affinity, 10);
  // A pair chatting daily, mostly 'same', settles as good friends rather than maxing out in a fortnight.
  let daily: Tie | undefined;
  const felts: (Felt | undefined)[] = ['warmer', 'same', 'same', 'same', 'cooler', 'same', 'warmer', 'same', 'same', 'same'];
  for (let d = 0; d < 30; d++) daily = nextTie(daily, { name: 'Bo', felt: felts[d % felts.length] }, now + d * 86_400_000);
  const a = affinityAt(daily, now + 29 * 86_400_000);
  assert.ok(a > 2 && a < 7, `daily chats settle mid-range, got ${a}`);
  const many: Record<string, Tie> = {};
  for (let k = 0; k < TIES_MAX + 3; k++) many[`v${k}`] = { name: `V${k}`, affinity: k / 2, talks: 1, last: new Date(now).toISOString(), facts: [] };
  const kept = pruneTies(many, now);
  assert.equal(Object.keys(kept).length, TIES_MAX);
  assert.ok(!('v0' in kept) && !('v1' in kept) && 'v17' in kept);
  assert.equal(Object.keys(kept)[0], 'v17');
  assert.equal(partnerWeight(0), 1);
  assert.equal(partnerWeight(10), 3);
});

test('ripples: the most curious go 100% → 50% → 25%, the least 20% → 10% → 5%, and it stops after three', () => {
  assert.deepEqual([0, 1, 2, 3].map((g) => rippleChance(5, g)), [1, 0.5, 0.25, 0]);
  assert.deepEqual([0, 1, 2].map((g) => Math.round(rippleChance(1, g) * 100)), [20, 10, 5]);
});

test('relationships.json: a chat writes both sides, they read back, friends come strongest first', () => {
  const s = { sociable: 3, chatty: 3, curious: 3, focused: 3 };
  const { social, souls } = town([s, s, s]);
  social.recordChat(ids[0], [{ id: ids[1], name: 'Bo', felt: 'warmer', fact: 'grows radishes' }, { id: ids[2], name: 'Cy' }]);
  social.recordChat(ids[0], [{ id: ids[1], name: 'Bo' }]);
  const ties = social.tiesOf(ids[0]);
  assert.ok(Math.abs(ties[ids[1]].affinity - 1.84) < 0.01); // warmer 1.5, then same 0.4 × 0.85
  assert.deepEqual(ties[ids[1]].facts, ['grows radishes']);
  assert.ok(Math.abs(ties[ids[2]].affinity - 0.4) < 0.01);
  assert.deepEqual(social.friends(ids[0]).map((f) => f.name), ['Bo', 'Cy']);
  assert.ok(Math.abs(social.affinity(ids[0], ids[1]) - 1.84) < 0.01);
  assert.equal(social.affinity(ids[1], ids[0]), 0); // each side keeps their own
  const file = JSON.parse(fs.readFileSync(path.join(souls.dirFor(ids[0], false)!, 'relationships.json'), 'utf8'));
  assert.equal(file[ids[1]].name, 'Bo');
  assert.deepEqual(social.state(true).villagers[ids[0]].friends?.map((f) => f.id), [ids[1], ids[2]]);
  // No soul folder, no ties (and none gets created).
  social.recordChat('farm#9', [{ id: ids[0], name: 'Ann' }]);
  assert.ok(!fs.existsSync(souls.dirFor('farm#9', false)!));
});

test('friends visit friends: affinity weighs who a wakeup goes to see', async () => {
  const s = { sociable: 3, chatty: 3, curious: 3, focused: 3 };
  const strangers = town([s, s, s]);
  const a = clock(strangers.social, strangers.budget, [0, 0.3, 0.9]);
  await a.w.nudge();
  assert.equal(a.begun[0].to, ids[1]); // equal weights: 0.3 lands on Bo

  const friends = town([s, s, s]);
  friends.social.recordChat(ids[0], [{ id: ids[2], name: 'Cy', felt: 'warmer' }]);
  for (let k = 0; k < 4; k++) friends.social.recordChat(ids[0], [{ id: ids[2], name: 'Cy', felt: 'warmer' }]);
  assert.ok(Math.abs(friends.social.affinity(ids[0], ids[2]) - 5.56) < 0.01); // five warm chats: good friends, not maxed
  const b = clock(friends.social, friends.budget, [0, 0.4, 0.9]);
  await b.w.nudge();
  assert.equal(b.begun[0].to, ids[2]); // Cy weighs 2.1× Bo: 0.4 lands on them (it'd be Bo between equals)
});

const ended = (villagers: string[], tellers: { id: string; news: string }[], gen?: number) => ({
  info: { id: 'convo:old', kind: 'social', origin: 'wakeup', ...(gen ? { gen } : {}), buildingId: 'b1', villagers, gone: [], player: false, playerTyping: false, status: 'ended', lines: 6, maxLines: 8, startedAt: 0, updatedAt: 0, costUsd: 0 } as ConvoInfo,
  tellers,
});
const settle = () => new Promise((r) => setTimeout(r, 20));

test('a ripple: the teller takes their news to someone who wasn’t there, and it borrows the next wakeup', async () => {
  const curious = { sociable: 3, chatty: 3, curious: 5, focused: 3 };
  const { social, budget } = town([curious, curious, curious]);
  const { w, begun, toasts } = clock(social, budget, [0.99, 0, 0]);
  w.start();
  w.stop();
  const before = w.nextAt;
  await settle();
  w.ripple(ended([ids[0], ids[1]], [{ id: ids[1], news: 'Ann is learning the banjo.' }]));
  await settle();
  assert.equal(begun.length, 1);
  assert.deepEqual(begun[0], { from: ids[1], to: ids[2], origin: 'ripple', topic: 'Ann is learning the banjo.', gen: 1 });
  assert.match(toasts[0], /Bo hurried over to Cy's with some news/);
  assert.notEqual(w.nextAt, before); // the clock started its countdown again
  assert.match(social.last!.text, /Bo → Cy \(news\)/);
});

test('no ripple: switched off, nothing to tell, the dice say no, the third generation, or nobody left to tell', async () => {
  const s = (curious: number) => ({ sociable: 3, chatty: 3, curious, focused: 3 });
  const news = [{ id: ids[0], news: 'Bo found a four-leaf clover.' }];

  const off = town([s(5), s(5), s(5)], { settings: () => ({ ...TOWN_DEFAULTS, wakeups: false }) } as never);
  const c1 = clock(off.social, off.budget, [0]);
  c1.w.ripple(ended([ids[0], ids[1]], news));

  const on = town([s(1), s(5), s(5)]);
  const c2 = clock(on.social, on.budget, [0.5, 0, 0]);
  c2.w.ripple(ended([ids[0], ids[1]], [])); // nobody had news
  c2.w.ripple(ended([ids[0], ids[1]], news)); // Ann (curious 1): 20%, rolled 0.5
  c2.w.ripple(ended([ids[0], ids[1]], [{ id: ids[1], news: 'x' }], 3)); // generation 3: the chain stops
  await settle();
  assert.equal(c1.begun.length + c2.begun.length, 0);

  // Everyone else was in the chat: a roll that hits still finds nobody to tell.
  const full = town([s(5), s(5), s(5)]);
  const c3 = clock(full.social, full.budget, [0, 0, 0]);
  c3.w.ripple(ended([ids[0], ids[1], ids[2]], news));
  await settle();
  assert.equal(c3.begun.length, 0);
  assert.match(full.social.last!.text, /nobody was free to hear it/);
});
